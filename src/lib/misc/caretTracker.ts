import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Graphene from 'gi://Graphene';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import type CopyousExtension from '../../extension.js';
import { AccessibleCaret } from './accessibleCaret.js';
import { reportsUnscaledCaret, scaleCaret } from './electron.js';

/** Time to wait for a client to report its caret after refocusing it */
const REFOCUS_TIMEOUT = 50;

type InputMethod = Clutter.InputMethod & {
	currentFocus: Clutter.InputFocus | null;
	hasPreedit(): boolean;
};

/** Caret relative to the buffer of the window */
type WindowCaret = { x: number; y: number; height: number };

/**
 * Tracks the caret of the focused window.
 *
 * GNOME Shell only knows about the last caret reported by any Wayland client. This is not enough to locate the caret
 * after switching between windows, or for X11 clients.
 */
export class CaretTracker {
	private readonly _interfaceSettings: Gio.Settings;
	private _enabled: boolean = false;
	private _accessibleCaret: AccessibleCaret | null = null;

	/** Last caret reported by each Wayland window */
	private _carets = new WeakMap<Meta.Window, WindowCaret>();
	private _lastReport: { window: Meta.Window; rect: Graphene.Rect } | null = null;

	/** Whether the caret of a Wayland window lacks the text scale, or undefined if it is not known yet */
	private _unscaled = new WeakMap<Meta.Window, boolean>();
	private _cancellable: Gio.Cancellable | null = null;

	private _refocused: Meta.Window | null = null;
	private _pending: { window: Meta.Window; source: GLib.Source } | null = null;

	constructor(private ext: CopyousExtension) {
		this._interfaceSettings = new Gio.Settings({ schema_id: 'org.gnome.desktop.interface' });
		this._interfaceSettings.connectObject('changed::text-scaling-factor', this.detectScaling.bind(this), this);

		this.ext.settings.connectObject(
			'changed::show-at-pointer',
			this.updateEnabled.bind(this),
			'changed::show-at-cursor',
			this.updateEnabled.bind(this),
			this,
		);

		global.display.connectObject('notify::focus-window', this.focusWindowChanged.bind(this), this);

		this.updateEnabled();
	}

	destroy() {
		this._interfaceSettings.disconnectObject(this);
		this.ext.settings.disconnectObject(this);
		global.display.disconnectObject(this);
		this.disable();
	}

	/** Whether the tracker is waiting for the focused client to report its caret */
	get pending(): boolean {
		return this._pending !== null;
	}

	private updateEnabled() {
		const enabled =
			this.ext.settings.get_boolean('show-at-pointer') && this.ext.settings.get_boolean('show-at-cursor');
		if (enabled === this._enabled) return;

		if (enabled) this.enable();
		else this.disable();
	}

	private enable() {
		this._enabled = true;
		this._cancellable = new Gio.Cancellable();

		try {
			this._accessibleCaret = new AccessibleCaret();
		} catch (e) {
			this.ext.logger.warn('Failed to track the caret of X11 windows', e);
		}

		this.detectScaling();
	}

	private disable() {
		this._enabled = false;
		this.cancelRefocus();
		this._cancellable?.cancel();
		this._cancellable = null;
		this._accessibleCaret?.destroy();
		this._accessibleCaret = null;
		this._carets = new WeakMap();
		this._unscaled = new WeakMap();
		this._lastReport = null;
		this._refocused = null;
	}

	private focusWindowChanged() {
		// Opening the dialog can temporarily leave the display without a focused window
		const window = global.display.get_focus_window();
		if (!window) return;

		if (this._pending && this._pending.window !== window) this.cancelRefocus();
		if (this._refocused !== window) this._refocused = null;
		this._accessibleCaret?.focusWindow(window);
		this.detectScaling();
	}

	/**
	 * GTK reliably reports its caret whenever it receives focus and does not need to be tracked
	 */
	private isTracked(window: Meta.Window | null): window is Meta.Window {
		return window?.get_client_type() === Meta.WindowClientType.WAYLAND && !window.get_gtk_application_id();
	}

	/**
	 * Whether the input focus belongs to a window instead of to GNOME Shell, e.g. the search entry of the overview
	 */
	private get isWindowFocused(): boolean {
		return (Main.actionMode as Shell.ActionMode) === Shell.ActionMode.NORMAL;
	}

	private detectScaling() {
		const window = global.display.get_focus_window();
		if (!this._cancellable || !this.isTracked(window) || this._unscaled.has(window)) return;
		if (this._interfaceSettings.get_double('text-scaling-factor') === 1) return;

		const unscaled = this._unscaled;
		unscaled.set(window, false);
		reportsUnscaledCaret(window.get_pid(), this._cancellable)
			.then((value) => unscaled.set(window, value))
			.catch((e) => {
				if (e instanceof GLib.Error && e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) return;
				this.ext.logger.warn('Failed to detect the Electron version', e);
			});
	}

	/**
	 * Remember the caret reported to the input method for the focused window
	 */
	public update(rect: Graphene.Rect) {
		const window = global.display.get_focus_window();
		if (!this._enabled || !this.isWindowFocused || !window || rect.get_height() <= 0) return;

		// Mutter can repeat the caret of the previous window after another window receives focus
		const last = this._lastReport;
		if (!this._pending && last && last.window !== window && last.rect.equal(rect)) return;
		this._lastReport = { window, rect: new Graphene.Rect().init_from_rect(rect) };

		if (!this.isTracked(window)) return;

		const buffer = window.get_buffer_rect();
		this._carets.set(window, {
			x: rect.get_x() - buffer.x,
			y: rect.get_y() - buffer.y,
			height: rect.get_height(),
		});

		// Do not wait for the timeout
		if (this._pending?.window === window) this._pending.source.set_ready_time(0);
	}

	/**
	 * Get the caret of the focused window in stage coordinates.
	 *
	 * @returns null if the window has no caret, or undefined if the caret reported to the input method should be used
	 */
	public getCaret(): Mtk.Rectangle | null | undefined {
		const window = global.display.get_focus_window();
		if (!this._enabled || !window || !this.isWindowFocused) return undefined;

		if (window.get_client_type() === Meta.WindowClientType.X11) {
			return this._accessibleCaret?.getCaret(window) ?? null;
		}

		if (!this.isTracked(window)) return undefined;

		const caret = this._carets.get(window);
		if (!caret || !(Main.inputMethod as InputMethod).currentFocus) return null;

		const scale = this._unscaled.get(window) ? this._interfaceSettings.get_double('text-scaling-factor') : 1;
		const buffer = window.get_buffer_rect();
		const x = buffer.x + scaleCaret(caret.x, scale);
		const y = buffer.y + scaleCaret(caret.y, scale);
		if (!window.get_frame_rect().contains_point(x, y)) return null;

		return new Mtk.Rectangle({ x, y, width: 1, height: scaleCaret(caret.height, scale) });
	}

	/**
	 * Refocus the window if it has an input whose caret is not known yet.
	 *
	 * Mutter only forwards a caret after the next frame of the client, but a client with an empty input might not have
	 * anything to draw until it is focused again.
	 *
	 * @param actor The actor that temporarily takes the focus
	 * @param callback Called when the caret is reported, or after a timeout
	 * @returns Whether the callback will be called
	 */
	public refocus(actor: Clutter.Actor, callback: () => void): boolean {
		if (this._pending) return true;

		const window = global.display.get_focus_window();
		if (!this._enabled || !this.isWindowFocused || !this.isTracked(window)) return false;
		if (this._carets.has(window) || this._refocused === window) return false;

		// Refocusing would discard text that is being composed
		const inputMethod = Main.inputMethod as InputMethod;
		if (!inputMethod.currentFocus || inputMethod.hasPreedit()) return false;
		if (inputMethod.content_purpose === Clutter.InputContentPurpose.PASSWORD) return false;

		this._refocused = window;
		Main.popModal(Main.pushModal(actor, { actionMode: Shell.ActionMode.SYSTEM_MODAL }));

		const source = GLib.timeout_source_new(REFOCUS_TIMEOUT);
		this._pending = { window, source };
		source.set_callback(() => {
			this._pending = null;
			if (global.display.get_focus_window() === window && this.isWindowFocused) callback();
			return GLib.SOURCE_REMOVE;
		});
		source.attach(null);

		return true;
	}

	public cancelRefocus() {
		this._pending?.source.destroy();
		this._pending = null;
	}
}
