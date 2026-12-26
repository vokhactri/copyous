import Atspi from 'gi://Atspi';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const FOCUSED = 'object:state-changed:focused';
const CARET_MOVED = 'object:text-caret-moved';
const ACTIVATE = 'window:activate';
const DEACTIVATE = 'window:deactivate';
const EVENTS = [FOCUSED, CARET_MOVED, ACTIVATE, DEACTIVATE];

/** Maximum height of an empty input for which the caret position can be derived from the input itself */
const MAX_INPUT_HEIGHT = 64;

type Magnifier = {
	getZoomRegions?(): { _focusCaretTracker?: { _initAtspi?(): boolean } }[];
};

/**
 * Locates the caret of X11 windows using AT-SPI.
 *
 * X11 clients talk to the input method directly, so GNOME Shell never receives their caret position.
 */
export class AccessibleCaret {
	private readonly _listener: Atspi.EventListener;

	/** Window that had focus during the last event, and the accessible that sent it */
	private _window: Meta.Window | null = null;
	private _source: Atspi.Accessible | null = null;

	/** Last accessible of the window with a caret, since later events can come from widgets without text */
	private _lastText: Atspi.Accessible | null = null;

	/**
	 * Active applications according to AT-SPI, and the last accessible in each that received focus.
	 *
	 * There can be more than one, since Mutter draws the title bars of X11 windows using a separate application.
	 */
	private readonly _active = new Map<Atspi.Accessible, Atspi.Accessible | null>();

	constructor() {
		// The magnifier expects to be the first to initialize AT-SPI, otherwise it never registers its own listeners
		(Main.magnifier as Magnifier | null)?.getZoomRegions?.()[0]?._focusCaretTracker?._initAtspi?.();
		Atspi.init();

		this._listener = Atspi.EventListener.new(this.onEvent.bind(this));
		for (const event of EVENTS) this._listener.register(event);
	}

	destroy() {
		for (const event of EVENTS) this._listener.deregister(event);
		this._active.clear();
		this.clear();
	}

	/**
	 * Forget the accessibles of the previous window when another window receives focus
	 */
	focusWindow(window: Meta.Window) {
		if (window !== this._window) this.clear();
	}

	private clear() {
		this._window = null;
		this._source = null;
		this._lastText = null;
	}

	/**
	 * Must not query the client. AT-SPI blocks GNOME Shell until the client responds, while the client can be waiting for
	 * GNOME Shell to draw its next frame.
	 */
	private onEvent(event: Atspi.Event) {
		// A client can focus its input before Mutter focuses its window. Track the active applications separately, so that
		// the first input is not lost.
		if (event.type === ACTIVATE) {
			this._active.set(event.sender, null);
			return;
		}

		if (event.type === DEACTIVATE) {
			this._active.delete(event.sender);
			return;
		}

		// Opening the dialog temporarily blurs the input. Ignore it here, since the focus is verified in getCaret.
		if (event.type === FOCUSED && !event.detail1) return;

		if (this._active.has(event.sender)) this._active.set(event.sender, event.source);

		const window = global.display.get_focus_window();
		if (window?.get_client_type() !== Meta.WindowClientType.X11) return;

		this._window = window;
		this._source = event.source;
	}

	/**
	 * Get the caret of a window in stage coordinates
	 */
	getCaret(window: Meta.Window): Mtk.Rectangle | null {
		const candidates = new Set(window === this._window ? [this._source, this._lastText] : []);
		for (const source of candidates) {
			const caret = source && this.getSourceCaret(source, window);
			if (caret) return caret;
		}

		for (const [app, source] of this._active) {
			if (!source || candidates.has(source)) continue;

			// Match by name, since the AT-SPI proxy of a Flatpak has a different PID than its window
			if (this.getName(app) !== window.get_wm_class()) continue;

			const caret = this.getSourceCaret(source, window);
			if (!caret) continue;

			this._window = window;
			this._source = source;
			return caret;
		}

		return null;
	}

	private getName(app: Atspi.Accessible): string | null {
		try {
			return app.get_name();
		} catch {
			// The client closed or stopped responding
			return null;
		}
	}

	private getSourceCaret(source: Atspi.Accessible, window: Meta.Window): Mtk.Rectangle | null {
		try {
			// Qt can focus the viewport of an input instead of the input itself
			const accessible = source.get_text_iface() ? source : source.get_parent();
			const text = accessible?.get_text_iface();
			if (!accessible || !text) return null;
			if (!accessible.get_state_set().contains(Atspi.StateType.FOCUSED)) return null;

			const extents = this.getExtents(accessible, text);
			if (!extents || extents.height <= 0) return null;

			const { x, y, height } = extents;
			const caret = window.protocol_to_stage_rect(new Mtk.Rectangle({ x, y, width: 1, height }));
			if (!window.get_frame_rect().contains_point(caret.x, caret.y)) return null;

			this._lastText = accessible;
			return caret;
		} catch {
			// The client closed or stopped responding
			return null;
		}
	}

	private getExtents(accessible: Atspi.Accessible, text: Atspi.Text) {
		const offset = text.get_caret_offset();
		if (offset < 0) return null;

		const { x, y, height } = text.get_character_extents(offset, Atspi.CoordType.SCREEN);
		if (height > 0) return { x, y, height };

		// Qt reports empty extents after the last character
		if (offset !== text.get_character_count()) return null;
		if (offset > 0) {
			const last = text.get_character_extents(offset - 1, Atspi.CoordType.SCREEN);
			return { x: last.x + last.width, y: last.y, height: last.height };
		}

		// An empty input has no characters, use its leading edge unless the caret could be anywhere in a large document
		if (!accessible.get_state_set().contains(Atspi.StateType.EDITABLE)) return null;
		const input = accessible.get_component_iface()?.get_extents(Atspi.CoordType.SCREEN);
		return input && input.width > 0 && input.height <= MAX_INPUT_HEIGHT ? input : null;
	}
}
