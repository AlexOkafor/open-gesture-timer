// Plays a sound file. No shell imports: used by both the extension and its
// preferences window, which is a separate program.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

// PipeWire's player. It reads WAV, OGG, Opus, FLAC and MP3, and runs as its
// own process, so a broken file cannot take the shell down with it.
const PLAYER = 'pw-play';

// Starts playing the file at `path`. Returns a handle with stop(), or null
// if the player could not be started. `onFailed`, if given, is called when
// the player gives up on its own (missing or unreadable file, no audio), but
// not after stop().
export function playFile(path, onFailed = null) {
    if (!path || !GLib.find_program_in_path(PLAYER))
        return null;

    let proc;
    try {
        proc = Gio.Subprocess.new(
            [PLAYER, '--media-role', 'Notification', path],
            Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE);
    } catch {
        return null;
    }

    let stopped = false;
    proc.wait_async(null, (_proc, result) => {
        try {
            proc.wait_finish(result);
        } catch {
            return;
        }
        if (!stopped && !proc.get_successful())
            onFailed?.();
    });

    return {
        stop() {
            stopped = true;
            proc.force_exit();
        },
    };
}
