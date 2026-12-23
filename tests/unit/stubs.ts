/// <reference types="node" />
import { registerHooks } from 'node:module';

/**
 * Minimal stubs for the parts of GNOME Shell that are used to track the caret, to replay events in a fixed order.
 */

export class Rect {
	x = 0;
	y = 0;
	width = 0;
	height = 0;

	constructor(props: Partial<Rect> = {}) {
		Object.assign(this, props);
	}

	init_from_rect(rect: Rect) {
		return Object.assign(this, rect);
	}

	equal(other: Rect) {
		return this.x === other.x && this.y === other.y && this.width === other.width && this.height === other.height;
	}

	get_x() {
		return this.x;
	}

	get_y() {
		return this.y;
	}

	get_height() {
		return this.height;
	}

	contains_point(x: number, y: number) {
		return x >= this.x && x < this.x + this.width && y >= this.y && y < this.y + this.height;
	}
}

class Emitter {
	private handlers = new Map<string, () => void>();

	connectObject(...args: unknown[]) {
		for (let i = 0; i + 1 < args.length; i += 2) this.handlers.set(args[i] as string, args[i + 1] as () => void);
	}

	disconnectObject() {
		this.handlers.clear();
	}

	emit(signal: string) {
		this.handlers.get(signal)?.();
	}
}

export class Source {
	destroyed = false;
	readyTime = -1;
	callback: () => void = () => {};

	set_callback(callback: () => void) {
		this.callback = callback;
	}

	set_ready_time(time: number) {
		this.readyTime = time;
	}

	attach() {}

	destroy() {
		this.destroyed = true;
	}
}

type AtspiEvent = { type: string; sender: unknown; source: unknown; detail1: number };

export const state = {
	window: null as object | null,
	textScale: 1,
	userAgent: '',
	enabled: true,
	source: null as Source | null,
	onEvent: null as ((event: AtspiEvent) => void) | null,
	grabs: 0,
	releases: 0,
	/** Monotonic time in milliseconds */
	time: 0,
};

export const display = Object.assign(new Emitter(), { get_focus_window: () => state.window });
export const interfaceSettings = Object.assign(new Emitter(), { get_double: () => state.textScale });
export const settings = Object.assign(new Emitter(), { get_boolean: () => state.enabled });

export const inputMethod = {
	currentFocus: {} as object | null,
	preedit: false,
	content_purpose: 0,
	hasPreedit() {
		return this.preedit;
	},
};

export const Main = {
	setActionMode: (_mode: number) => {},
	inputMethod,
	magnifier: null,
	pushModal: () => ++state.grabs,
	popModal: () => ++state.releases,
};

class GLibError {
	matches() {
		return false;
	}
}

class Subprocess {
	static new() {
		return new Subprocess();
	}

	communicate_utf8_async() {
		return Promise.resolve([state.userAgent, null]);
	}

	force_exit() {}
}

const modules: Record<string, unknown> = {
	'gi://Atspi': {
		init: () => 0,
		EventListener: {
			new(callback: (event: AtspiEvent) => void) {
				state.onEvent = callback;
				return { register() {}, deregister() {} };
			},
		},
		StateType: { FOCUSED: 1, EDITABLE: 2 },
		CoordType: { SCREEN: 0 },
	},
	'gi://Clutter': { InputContentPurpose: { PASSWORD: 8 } },
	'gi://GLib': {
		Error: GLibError,
		SOURCE_REMOVE: false,
		get_monotonic_time: () => state.time * 1000,
		timeout_source_new: () => (state.source = new Source()),
	},
	'gi://Gio': {
		_promisify() {},
		IOErrorEnum: { CANCELLED: 19 },
		Cancellable: class {
			cancel() {}
		},
		Settings: function () {
			return interfaceSettings;
		},
		Subprocess,
		SubprocessFlags: {},
	},
	'gi://Graphene': { Rect },
	'gi://Meta': { WindowClientType: { WAYLAND: 0, X11: 1 } },
	'gi://Mtk': { Rectangle: Rect },
	'gi://Shell': { ActionMode: { NORMAL: 1, OVERVIEW: 2, SYSTEM_MODAL: 32 } },
};

Object.assign(globalThis, { stubs: modules, stubMain: Main, global: { display } });

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier in modules || specifier.startsWith('resource://')) return { url: specifier, shortCircuit: true };
		return nextResolve(specifier, context);
	},
	load(url, context, nextLoad) {
		let source: string;
		if (url in modules) source = `export default globalThis.stubs['${url}'];`;
		else if (url === 'resource:///org/gnome/shell/ui/main.js')
			source = `
				export const { inputMethod, magnifier, pushModal, popModal } = stubMain;
				export let actionMode = 1;
				stubMain.setActionMode = (mode) => (actionMode = mode);`;
		else return nextLoad(url, context);

		return { format: 'module', source, shortCircuit: true };
	},
});
