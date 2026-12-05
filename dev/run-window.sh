#!/bin/sh
# Opens Drag Timer in a second GNOME Shell that runs inside a window on your
# desktop, loading the code straight from this folder. Close the window (or
# press Ctrl+C here) and run it again to pick up edits: no logging out.
#
# The second shell has its own D-Bus session and its own settings and data
# folders, so it does not see or touch your real timers and settings. Timers
# and settings made in the window are kept between runs in the work folder.
#
#   dev/run-window.sh [work-dir]     default: ~/.cache/drag-timer-dev
#
# Needs the viewer from the mutter-dev-bin package.
set -eu

ROOT=$(cd "$(dirname "$0")/.." && pwd)
EXT="$ROOT/drag-timer@open-ges-timer"
WORK=${1:-${XDG_CACHE_HOME:-$HOME/.cache}/drag-timer-dev}

if [ ! -x /usr/libexec/mutter-devkit ]; then
    echo "The development window viewer is missing. Install it with:" >&2
    echo "    sudo apt install mutter-dev-bin" >&2
    exit 1
fi

mkdir -p "$WORK/data/gnome-shell/extensions" "$WORK/config" "$WORK/cache"
ln -sfn "$EXT" "$WORK/data/gnome-shell/extensions/$(basename "$EXT")"
# Pick up edits to the settings schema too.
glib-compile-schemas --strict "$EXT/schemas"

# Carry the clock format over, since it changes the texts the timer shows.
CLOCK_FORMAT=$(gsettings get org.gnome.desktop.interface clock-format)
export CLOCK_FORMAT

# The runtime folder stays shared: the viewer needs the real session's
# display and PipeWire sockets from it.
export XDG_DATA_HOME="$WORK/data"
export XDG_CONFIG_HOME="$WORK/config"
export XDG_CACHE_HOME="$WORK/cache"

echo "Starting a development shell; its log is $WORK/shell.log"
exec dbus-run-session -- sh -c '
    gsettings set org.gnome.shell disable-user-extensions false
    gsettings set org.gnome.shell enabled-extensions "[\"drag-timer@open-ges-timer\"]"
    gsettings set org.gnome.shell welcome-dialog-last-shown-version "999"
    gsettings set org.gnome.desktop.interface clock-format "$CLOCK_FORMAT"
    # The file chooser starts the desktop file indexer on this private
    # session, where it would index the whole home folder all over again
    # into the work folder. Give it nothing to index.
    gsettings set org.freedesktop.Tracker3.Miner.Files index-recursive-directories "[]"
    gsettings set org.freedesktop.Tracker3.Miner.Files index-single-directories "[]"
    exec gnome-shell --devkit --wayland-display=drag-timer-dev
' > "$WORK/shell.log" 2>&1
