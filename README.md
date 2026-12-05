# Drag Timer

A GNOME Shell extension: drag the top-bar icon down to set a timer. The
further you drag, the longer the timer. Prototype, for GNOME Shell 50.

Inspired by [Gestimer](https://maddin.io/gestimer/), a reminder app for
macOS with the same drag-from-the-menu-bar gesture. This is an independent
project written from scratch for GNOME; it is not affiliated with Gestimer
and uses none of its code or artwork.

![Dragging the icon down to set a 45-minute timer, naming it from the list, then a one-minute timer finishing](docs/demo.gif)

The same recording as a sharper, smaller video: [docs/demo.webm](docs/demo.webm).

## Using it

- **Drag the icon down** to set a timer. An elastic cord stretches from the
  icon to the pointer, bending when you move sideways, and a bubble shows the
  duration and the time it will go off. Release to start it; the cord reels
  back into the icon.
- **Cancel a drag** by pressing Escape, or by releasing with the pointer back
  in the top bar.
- **Click the icon** to list pending timers and remove them.
- **Click a timer in the list** to name it. Enter saves, Escape drops the
  edit, and clicking elsewhere keeps what you typed. The name becomes the
  title of the notification.
- The soonest timer counts down next to the icon. When a timer is due you get
  a notification that stays up until dismissed, with a "Remind me in 5
  minutes" button.

| Dragging | Naming a timer | When it finishes |
| :---: | :---: | :---: |
| <img src="docs/images/drag.png" alt="The cord stretched from the top-bar icon to the pointer, with a bubble reading 5 h" width="260"> | <img src="docs/images/naming.png" alt="The timer list with a name being typed into a timer's row" width="260"> | <img src="docs/images/notification.png" alt="A notification titled with the timer's name and a Remind me in 5 minutes button" width="300"> |

Dragging from the top bar to the bottom of the screen covers 12 hours. The
scale is made of equally long steps that grow in value: 1-minute steps up to
30 min, 5-minute steps up to 2 h, 15-minute steps up to 8 h, 30-minute steps
beyond that. So roughly the top third of the screen covers the first half
hour, and short timers stay easy to hit.

## Settings

The list has a **Settings** entry (or run
`gnome-extensions prefs drag-timer@open-ges-timer`). Both options apply
straight away, without logging out:

<img src="docs/images/settings.png" alt="The settings window, with the hours for a full-height drag and the timer sound" width="520">

- **Hours for a full-height drag**, 1 to 24, default 12.
- **Timer sound**: an audio file to play when a timer finishes, instead of
  the system alarm sound. WAV, OGG, Opus, FLAC and MP3 work. The row has
  buttons to play the file, choose another, and go back to the system sound.
  Dismissing the notification stops a sound that is still playing. If the
  file is missing or cannot be played, the system sound plays instead.

Files are played with `pw-play`, PipeWire's player, which Ubuntu installs
by default (package `pipewire-bin`).

From a terminal:

```bash
gsettings --schemadir ~/.local/share/gnome-shell/extensions/drag-timer@open-ges-timer/schemas set org.gnome.shell.extensions.drag-timer hours-per-screen 8
```

```bash
gsettings --schemadir ~/.local/share/gnome-shell/extensions/drag-timer@open-ges-timer/schemas set org.gnome.shell.extensions.drag-timer sound-file "$HOME/Music/chime.ogg"
```

After editing the schema file in `schemas/`, recompile it with
`glib-compile-schemas drag-timer@open-ges-timer/schemas/` (the compiled file
is kept next to it because the extension is installed by symlink).

## Install into your session

```bash
ln -s "$PWD/drag-timer@open-ges-timer" ~/.local/share/gnome-shell/extensions/
```

Log out and back in (Wayland cannot reload the shell in place), then:

```bash
gnome-extensions enable drag-timer@open-ges-timer
```

To move the icon next to the clock, set `PANEL_BOX = 'center'` at the top of
`extension.js`. The gesture constants (drag threshold, cancel margin) are
there too, and the scale's zones are at the top of `duration.js`. The cord's
look and feel (spring stiffness and damping, bob size,
reel-in time) are constants at the top of `overlay.js`. The cord takes its
colour from the system accent colour.

## Trying edits without logging out

The shell loads an extension's code once per session, so the installed copy
only changes at the next login. To try edits straight away:

```bash
dev/run-window.sh
```

opens a second GNOME Shell inside a window on your desktop, running the code
from this folder. Close the window and run it again after each edit. It has
its own settings and timers (kept in `~/.cache/drag-timer-dev` between runs),
so your real ones are not touched. It needs the `mutter-dev-bin` package.

## Testing without touching your session

`dev/run-headless.sh` starts a separate headless GNOME Shell on a virtual
1280x800 monitor, with its own D-Bus session and its own settings and data
directories, and drives the extension with a virtual pointer and keyboard.

```bash
dev/run-headless.sh test
```

runs the scripted checks and writes screenshots and `results.json` to
`dev/screenshots/`.

```bash
dev/run-headless.sh demo
```

records `dev/screenshots/demo.mp4` (needs ffmpeg, takes about six minutes).

`dev/screenshots/` is not kept in Git. The pictures in this README are
copies under `docs/`: cropped screenshots in `docs/images/`, and the demo
converted with ffmpeg (cropped to the right-hand 960x620 of the screen,
scaled to 768 wide and 15 frames a second for the GIF).

The driver lives in `dev/drag-timer-test-driver@open-ges-timer`. It quits the
shell when it finishes, so never enable it in a real session.

## Known limits of the prototype

- Timers are saved to `~/.local/share/drag-timer/timers.json` and survive
  logout and suspend, but the extension does not run on the lock screen: a
  timer that comes due while locked fires when you unlock.
- Timers can be named from the list, but there is no prompt for a name
  right after a drag, and no Shift modifier for coarse steps.
- Escape in a name field relies on this extension's key handler running
  before the shell's own menu handler (see the comment in `extension.js`).
  If Escape starts closing the whole menu after a shell upgrade, look there.
- Only tested headless with scripted input, on GNOME Shell 50.1.
- It changes a private field of the shell's panel button (`_clickGesture`) so
  the menu opens on release instead of press. Recheck that on shell upgrades.
