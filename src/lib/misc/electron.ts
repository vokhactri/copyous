import Gio from 'gi://Gio';

Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async');

/**
 * Chromium applies the desktop's text scale to its Wayland surfaces since M139, but until M158 it reported the caret in
 * unscaled coordinates.
 */
const FIRST_UNSCALED_CARET = 139;
const FIRST_SCALED_CARET = 158;

/**
 * Whether an Electron process reports its caret without the desktop's text scale.
 *
 * AT-SPI does not expose the Chromium version, so read it from the user agent that is compiled into the executable.
 * Browsers build their user agent at runtime and do not match, but they update often enough to include the fix.
 */
export async function reportsUnscaledCaret(pid: number, cancellable: Gio.Cancellable): Promise<boolean> {
	if (pid <= 0) return false;

	const process = Gio.Subprocess.new(
		['grep', '-aoEm1', 'Chrome/[0-9]+[0-9.]* Electron/', `/proc/${pid}/exe`],
		Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE,
	);

	try {
		const [stdout] = await process.communicate_utf8_async(null, cancellable);
		const version = Number(/^Chrome\/(\d+)/.exec(stdout ?? '')?.[1]);
		return version >= FIRST_UNSCALED_CARET && version < FIRST_SCALED_CARET;
	} catch (e) {
		process.force_exit();
		throw e;
	}
}

/**
 * Convert a length reported by an affected Electron process to logical pixels
 */
export function scaleCaret(length: number, textScale: number): number {
	// Chromium rounds the text scale to increments of 1/64
	return Math.round((length * Math.round(textScale * 64)) / 64);
}
