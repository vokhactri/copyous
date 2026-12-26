/// <reference types="node" />
import type Clutter from 'gi://Clutter';
import type Graphene from 'gi://Graphene';

import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import type CopyousExtension from '../../src/extension.js';
import { Main, Rect, display, inputMethod, interfaceSettings, settings, state } from './stubs.js';

const url = new URL('../../lib/misc/caretTracker.js', import.meta.url).href;
const { CaretTracker } = (await import(url)) as typeof import('../../src/lib/misc/caretTracker.js');

const ELECTRON_44 = 'Chrome/152.0.7977.169 Electron/\n';
const ELECTRON_46 = 'Chrome/160.0.8195.45 Electron/\n';

const FOCUSED = 'object:state-changed:focused';
const CARET_MOVED = 'object:text-caret-moved';

let tracker: InstanceType<typeof CaretTracker>;

function createWindow(clientType: number, wmClass: string, gtkApplicationId: string | null = null) {
	return {
		buffer: { x: 0, y: 0 },
		frame: new Rect({ width: 2000, height: 1400 }),
		get_client_type: () => clientType,
		get_wm_class: () => wmClass,
		get_gtk_application_id: () => gtkApplicationId,
		get_pid: () => 1,
		get_buffer_rect() {
			return this.buffer;
		},
		get_frame_rect() {
			return this.frame;
		},
		protocol_to_stage_rect: (rect: Rect) => rect,
	};
}

const wayland = (gtkApplicationId?: string) => createWindow(0, 'wayland', gtkApplicationId);
const x11 = (wmClass = 'TelegramDesktop') => createWindow(1, wmClass);

function focus(window: object | null) {
	state.window = window;
	display.emit('notify::focus-window');
}

function report(x: number, y: number, height = 24) {
	tracker.update(new Rect({ x, y, height }) as unknown as Graphene.Rect);
}

const refocus = (callback = () => {}) => tracker.refocus({} as Clutter.Actor, callback);

/** Open and close the dialog. The input loses its focus until the client responds. */
function openAndClose() {
	tracker.suspend();
	inputMethod.currentFocus = null;
	Main.setActionMode(32);
	state.time += 300;
	Main.setActionMode(1);
	tracker.resume();
}

/** Wait for the Electron version */
const settle = () => new Promise((resolve) => setImmediate(resolve));

beforeEach(() => {
	tracker?.destroy();
	Object.assign(state, { window: null, textScale: 1, userAgent: '', enabled: true, source: null, time: 0 });
	Object.assign(inputMethod, { currentFocus: {}, preedit: false, content_purpose: 0 });
	Main.setActionMode(1);
	tracker = new CaretTracker({ settings, logger: console } as unknown as CopyousExtension);
});

// Wayland

test('remembers the caret of each Wayland window', () => {
	const [a, b] = [wayland(), wayland()];
	focus(a);
	assert.equal(tracker.getCaret(), null);
	report(700, 400);
	focus(b);
	assert.equal(tracker.getCaret(), null);
	report(900, 500);
	assert.equal(tracker.getCaret()?.x, 900);
	focus(a);
	assert.equal(tracker.getCaret()?.x, 700);
	assert.equal(tracker.getCaret()?.y, 400);
});

test('ignores the caret of the previous window after switching', () => {
	const [electron, gtk] = [wayland(), wayland('org.gnome.TextEditor')];
	focus(electron);
	report(700, 400);
	focus(gtk);
	report(200, 250, 34);
	assert.equal(tracker.getCaret(), undefined, 'GTK uses the caret of the input method');
	focus(electron);
	report(200, 250, 34);
	assert.equal(tracker.getCaret()?.x, 700);
});

test('follows the window', () => {
	const window = wayland();
	focus(window);
	report(700, 400);
	window.buffer.x = 200;
	assert.equal(tracker.getCaret()?.x, 900);
	window.buffer.x = 1800;
	assert.equal(tracker.getCaret(), null, 'outside of the window');
});

test('has no caret without a focused input', () => {
	focus(wayland());
	report(700, 400);
	inputMethod.currentFocus = null;
	assert.equal(tracker.getCaret(), null);
});

test('keeps the caret until the client enables its input again', () => {
	focus(wayland());
	report(700, 400);
	for (let i = 0; i < 5; i++) {
		openAndClose();
		state.time += 20;
		assert.equal(tracker.getCaret()?.x, 700, `opened ${i + 1} times before the client responded`);
	}

	state.time += 1000;
	assert.equal(tracker.getCaret(), null, 'the input was blurred while the dialog was open');
	inputMethod.currentFocus = {};
	assert.equal(tracker.getCaret()?.x, 700);
});

test('does not assume an input after closing the dialog', () => {
	const window = wayland();
	focus(window);
	report(700, 400);
	inputMethod.currentFocus = null;
	openAndClose();
	assert.equal(tracker.getCaret(), null, 'the window had no focused input');

	inputMethod.currentFocus = {};
	openAndClose();
	const other = wayland();
	focus(other);
	assert.equal(tracker.getCaret(), null, 'other window');
	focus(window);
	assert.equal(tracker.getCaret(), null, 'returned from another window');
});

test('does not attribute the caret of GNOME Shell to a window', () => {
	focus(wayland());
	report(700, 400);
	Main.setActionMode(2);
	report(900, 70);
	assert.equal(tracker.getCaret(), undefined);
	Main.setActionMode(1);
	assert.equal(tracker.getCaret()?.x, 700);
});

test('does nothing when disabled', () => {
	const window = wayland();
	focus(window);
	report(700, 400);
	state.enabled = false;
	settings.emit('changed::show-at-cursor');
	assert.equal(tracker.getCaret(), undefined);
	assert.equal(refocus(), false);
	state.enabled = true;
	settings.emit('changed::show-at-cursor');
	assert.equal(tracker.getCaret(), null);
});

// Electron

test('scales the caret of affected Electron versions', async () => {
	Object.assign(state, { textScale: 1.2, userAgent: ELECTRON_44 });
	focus(wayland());
	await settle();
	report(719, 474);
	const caret = tracker.getCaret();
	assert.deepEqual([caret?.x, caret?.y, caret?.height], [865, 570, 29]);
	state.textScale = 1;
	assert.equal(tracker.getCaret()?.x, 719);
});

test('detects Electron when the text scale changes', async () => {
	state.userAgent = ELECTRON_44;
	focus(wayland());
	report(719, 474);
	await settle();
	assert.equal(tracker.getCaret()?.x, 719);
	state.textScale = 1.2;
	interfaceSettings.emit('changed::text-scaling-factor');
	await settle();
	assert.equal(tracker.getCaret()?.x, 865);
});

for (const [name, userAgent] of [
	['fixed Electron versions', ELECTRON_46],
	['other clients', ''],
] as const) {
	test(`does not scale the caret of ${name}`, async () => {
		Object.assign(state, { textScale: 1.2, userAgent });
		focus(wayland());
		await settle();
		report(719, 474);
		assert.equal(tracker.getCaret()?.x, 719);
	});
}

// Refocus

test('refocuses an input without a known caret once', () => {
	focus(wayland());
	let opened = 0;
	assert(refocus(() => opened++));
	assert(refocus(), 'a second request waits for the first');
	assert.deepEqual([state.grabs - state.releases, tracker.pending], [0, true]);

	report(300, 200);
	assert.equal(state.source!.readyTime, 0, 'does not wait for the timeout');
	state.source!.callback();
	assert.deepEqual([opened, tracker.pending], [1, false]);
	assert.equal(refocus(), false);
});

test('opens after the timeout and does not refocus again', () => {
	focus(wayland());
	let opened = 0;
	assert(refocus(() => opened++));
	state.source!.callback();
	assert.equal(opened, 1);
	assert.equal(refocus(), false);
});

test('accepts the same caret as the previous window after refocusing', () => {
	focus(wayland());
	report(300, 200);
	focus(wayland());
	report(300, 200);
	assert.equal(tracker.getCaret(), null);
	assert(refocus());
	report(300, 200);
	assert.equal(tracker.getCaret()?.x, 300);
});

test('uses the same caret as the previous window if refocusing does not report another one', () => {
	for (const other of [false, true]) {
		focus(wayland());
		report(300, 200);
		focus(wayland());
		report(300, 200);
		assert.equal(tracker.getCaret(), null, 'could belong to the previous window');
		assert(refocus());
		if (other) report(500, 600);
		state.source!.callback();
		assert.equal(tracker.getCaret()?.x, other ? 500 : 300);
	}
});

test('cancels refocusing', () => {
	const window = wayland();
	focus(window);
	assert(refocus());
	tracker.cancelRefocus();
	assert.deepEqual([state.source!.destroyed, tracker.pending], [true, false]);

	focus(wayland());
	assert(refocus());
	focus(window);
	assert.deepEqual([state.source!.destroyed, tracker.pending], [true, false]);

	assert(refocus());
	tracker.destroy();
	assert.deepEqual([state.source!.destroyed, tracker.pending], [true, false]);
});

test('refocuses again after cancelling', () => {
	const { grabs } = state;
	focus(wayland());
	assert(refocus());
	inputMethod.currentFocus = null;
	tracker.cancelRefocus();

	let opened = 0;
	assert(
		refocus(() => opened++),
		'waits for the client to respond',
	);
	assert.equal(state.grabs - grabs, 1, 'without refocusing it another time');
	inputMethod.currentFocus = {};
	report(300, 200);
	state.source!.callback();
	assert.deepEqual([opened, tracker.getCaret()?.x], [1, 300]);

	focus(wayland());
	assert(refocus());
	tracker.cancelRefocus();
	assert(refocus(), 'the client responded without reporting its caret');
	assert.equal(state.grabs - grabs, 3);
});

test('does not refocus when it would interrupt the user', () => {
	const { grabs } = state;
	focus(wayland());
	inputMethod.preedit = true;
	assert.equal(refocus(), false, 'composing text');
	inputMethod.preedit = false;
	inputMethod.content_purpose = 8;
	assert.equal(refocus(), false, 'password');
	inputMethod.content_purpose = 0;
	inputMethod.currentFocus = null;
	assert.equal(refocus(), false, 'no input');
	inputMethod.currentFocus = {};
	Main.setActionMode(32);
	assert.equal(refocus(), false, 'modal');
	Main.setActionMode(1);
	focus(wayland('org.gnome.TextEditor'));
	assert.equal(refocus(), false, 'GTK');
	focus(x11());
	assert.equal(refocus(), false, 'X11');
	assert.equal(state.grabs, grabs);
});

// X11

const telegram = { get_name: () => 'TelegramDesktop' };
const shell = { get_name: () => 'gnome-shell' };
const frames = { get_name: () => 'mutter-x11-frames' };

function createInput(x: number, y: number, text = '') {
	return {
		focused: true,
		box: { x, y, width: 800, height: 34 },
		get_text_iface() {
			return this;
		},
		get_component_iface() {
			return this;
		},
		get_extents() {
			return this.box;
		},
		get_state_set() {
			return { contains: (type: number) => type !== 1 || this.focused };
		},
		get_caret_offset: () => text.length,
		get_character_count: () => text.length,
		get_character_extents(offset: number) {
			if (offset >= text.length) return { x: 0, y: 0, width: 0, height: 0 };
			return { x: this.box.x + offset * 10, y: this.box.y, width: 10, height: 20 };
		},
	};
}

const widget = { get_text_iface: () => null, get_parent: () => null };

const send = (type: string, sender: object, source: object = widget, detail1 = 1) =>
	state.onEvent!({ type, sender, source, detail1 });

test('finds an X11 input that is focused before its window', () => {
	const input = createInput(900, 1300);
	send('window:activate', telegram);
	send(FOCUSED, telegram, input);
	focus(x11());
	send(FOCUSED, shell);
	assert.equal(tracker.getCaret()?.x, 900);
	assert.equal(tracker.getCaret()?.x, 900, 'opened again');
});

test('finds an X11 input when its title bar is activated afterwards', () => {
	send('window:activate', telegram);
	send(FOCUSED, telegram, createInput(900, 1300));
	focus(x11());
	send('window:activate', frames);
	assert.equal(tracker.getCaret()?.x, 900);
});

test('finds an X11 input that is focused while a Wayland window has focus', () => {
	focus(wayland());
	send('window:activate', telegram);
	send(FOCUSED, telegram, createInput(900, 1300));
	focus(x11());
	assert.equal(tracker.getCaret()?.x, 900);
});

test('follows the focused X11 input', () => {
	const [message, search] = [createInput(900, 1300), createInput(500, 580, 'text')];
	focus(x11());
	send(FOCUSED, telegram, message);
	assert.equal(tracker.getCaret()?.x, 900);
	message.focused = false;
	send(FOCUSED, telegram, message, 0);
	send(CARET_MOVED, telegram, search);
	assert.equal(tracker.getCaret()?.x, 540, 'after the last character');
	send(FOCUSED, telegram, widget);
	assert.equal(tracker.getCaret()?.x, 540, 'after an event of another widget');
	search.box.x = 600;
	assert.equal(tracker.getCaret()?.x, 640, 'after moving the window');
});

test('ignores X11 inputs without a usable caret', () => {
	const input = createInput(900, 1300);
	focus(x11());
	send(FOCUSED, telegram, input);
	input.focused = false;
	assert.equal(tracker.getCaret(), null, 'blurred');
	input.focused = true;
	input.box.x = 5000;
	assert.equal(tracker.getCaret(), null, 'outside of the window');
	input.box = { x: 900, y: 600, width: 800, height: 400 };
	assert.equal(tracker.getCaret(), null, 'empty document');
	input.box.height = 34;
	focus(x11('Other'));
	assert.equal(tracker.getCaret(), null, 'other application');
});

test('forgets the X11 application when it is deactivated', () => {
	send('window:activate', telegram);
	send(FOCUSED, telegram, createInput(900, 1300));
	send('window:deactivate', telegram);
	focus(x11());
	assert.equal(tracker.getCaret(), null);
});

test('does not query applications while handling their events', () => {
	let queries = 0;
	const app = { get_name: () => (++queries, 'TelegramDesktop') };
	const input = createInput(900, 1300);
	const source = new Proxy(input, { get: (target, key) => (++queries, Reflect.get(target, key)) });
	for (const window of [wayland(), x11()]) {
		focus(window);
		send('window:activate', app);
		send(FOCUSED, app, source);
		send(CARET_MOVED, app, source);
		send('window:deactivate', app);
	}
	assert.equal(queries, 0);
});
