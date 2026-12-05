#!/bin/sh
# Runs Drag Timer in a headless GNOME Shell on a virtual monitor and drives
# it with a virtual pointer. It uses its own D-Bus session and its own
# config, data and runtime directories, so the real desktop session and
# settings are untouched.
#
#   dev/run-headless.sh test [work-dir]   scripted checks; screenshots and
#                                         results.json go to dev/screenshots
#   dev/run-headless.sh demo [work-dir]   records dev/screenshots/demo.mp4
#                                         (needs ffmpeg; takes ~6 minutes)
set -eu

MODE=${1:-test}
case "$MODE" in
    test|demo) ;;
    *) echo "usage: $0 [test|demo] [work-dir]" >&2; exit 2 ;;
esac

ROOT=$(cd "$(dirname "$0")/.." && pwd)
WORK=${2:-$(mktemp -d)}
OUT="$ROOT/dev/screenshots"

# Each run gets fresh result, frame and timer-data directories inside the
# work directory, so nothing from an earlier run needs deleting.
RUN="$WORK/run-$(date +%Y%m%d-%H%M%S)-$$"
mkdir -p "$OUT" "$RUN/results" "$RUN/frames" "$RUN/data/gnome-shell/extensions" \
    "$WORK/config" "$WORK/cache" "$WORK/rt"
chmod 700 "$WORK/rt"

for ext in "$ROOT/drag-timer@open-ges-timer" "$ROOT/dev/drag-timer-test-driver@open-ges-timer"; do
    ln -sfn "$ext" "$RUN/data/gnome-shell/extensions/$(basename "$ext")"
done

export XDG_DATA_HOME="$RUN/data"
export XDG_CONFIG_HOME="$WORK/config"
export XDG_CACHE_HOME="$WORK/cache"
export XDG_RUNTIME_DIR="$WORK/rt"
export DRAG_TIMER_TEST_MODE="$MODE"
export DRAG_TIMER_TEST_OUT="$RUN/results"
export DRAG_TIMER_TEST_FRAMES="$RUN/frames"
unset WAYLAND_DISPLAY DISPLAY

dbus-run-session -- sh -c '
    gsettings set org.gnome.shell disable-user-extensions false
    gsettings set org.gnome.shell enabled-extensions \
        "[\"drag-timer@open-ges-timer\", \"drag-timer-test-driver@open-ges-timer\"]"
    gsettings set org.gnome.shell welcome-dialog-last-shown-version "999"
    # Lets the preferences window, a separate program started over D-Bus,
    # find the headless display.
    dbus-update-activation-environment WAYLAND_DISPLAY=drag-timer-test
    exec timeout 900 gnome-shell --headless --no-x11 \
        --wayland-display=drag-timer-test --virtual-monitor 1280x800
' > "$RUN/shell.log" 2>&1 || echo "gnome-shell exited with status $? (log: $RUN/shell.log)"

if [ ! -f "$RUN/results/results.json" ]; then
    echo "No results written. Shell log: $RUN/shell.log"
    exit 1
fi

cat "$RUN/results/results.json"
echo
echo "Shell log: $RUN/shell.log"

if [ "$MODE" = test ]; then
    cp -f "$RUN/results"/* "$OUT/"
    echo "Screenshots: $OUT"
elif [ -f "$RUN/frames/frames.txt" ]; then
    ffmpeg -y -loglevel error -f concat -i "$RUN/frames/frames.txt" \
        -vf "fps=60,format=yuv420p" -c:v libx264 -crf 20 -movflags +faststart \
        "$OUT/demo.mp4"
    echo "Video: $OUT/demo.mp4"
else
    echo "No frames recorded."
    exit 1
fi

! grep -q '"pass": false' "$RUN/results/results.json"
