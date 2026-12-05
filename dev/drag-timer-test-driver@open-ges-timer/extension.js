// Development only: see metadata.json. Loaded by dev/run-headless.sh.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const TARGET = 'drag-timer@open-ges-timer';
// Frame rate of the recorded demo.
const FPS = 60;

function sleep(ms) {
    return new Promise(resolve => {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            resolve();
            return GLib.SOURCE_REMOVE;
        });
    });
}

export default class DragTimerTestDriver extends Extension {
    enable() {
        this._outDir = GLib.getenv('DRAG_TIMER_TEST_OUT');
        if (!this._outDir) {
            console.error('Drag Timer test driver: DRAG_TIMER_TEST_OUT not set, doing nothing');
            return;
        }

        this._checks = [];
        this._frames = [];
        const demo = GLib.getenv('DRAG_TIMER_TEST_MODE') === 'demo';
        (demo ? this._demo() : this._run())
            .catch(e => this._check('driver ran without throwing', false, `${e}\n${e.stack}`))
            .finally(() => {
                this._writeResults();
                global.context.terminate();
            });
    }

    disable() {
    }

    _check(name, pass, detail = '') {
        this._checks.push({name, pass: Boolean(pass), detail: String(detail)});
    }

    _writeResults() {
        GLib.file_set_contents(
            GLib.build_filenamev([this._outDir, 'results.json']),
            JSON.stringify(this._checks, null, 2));
    }

    async _screenshot(name) {
        // Let the frame with the latest changes reach the screen first.
        await sleep(250);
        const file = Gio.File.new_for_path(GLib.build_filenamev([this._outDir, name]));
        const stream = file.replace(null, false, Gio.FileCreateFlags.NONE, null);
        const shot = new Shell.Screenshot();
        await new Promise((resolve, reject) => {
            shot.screenshot(true, stream, (obj, res) => {
                try {
                    obj.screenshot_finish(res);
                    resolve();
                } catch (e) {
                    reject(e);
                }
            });
        });
        stream.close(null);
    }

    async _move(x, y) {
        this._pointer.notify_absolute_motion(GLib.get_monotonic_time(), x, y);
        await sleep(30);
    }

    async _glide(fromX, fromY, toX, toY, steps = 12) {
        for (let i = 1; i <= steps; i++) {
            await this._move(
                fromX + (toX - fromX) * i / steps,
                fromY + (toY - fromY) * i / steps);
        }
    }

    async _button(pressed) {
        this._pointer.notify_button(
            GLib.get_monotonic_time(), Clutter.BUTTON_PRIMARY,
            pressed ? Clutter.ButtonState.PRESSED : Clutter.ButtonState.RELEASED);
        await sleep(80);
    }

    async _key(keyval) {
        this._keyboard.notify_keyval(GLib.get_monotonic_time(), keyval, Clutter.KeyState.PRESSED);
        await sleep(40);
        this._keyboard.notify_keyval(GLib.get_monotonic_time(), keyval, Clutter.KeyState.RELEASED);
        await sleep(80);
    }

    async _type(text) {
        for (const char of text)
            await this._key(Clutter.unicode_to_keysym(char.codePointAt(0)));
    }

    async _click() {
        await this._button(true);
        await this._button(false);
    }

    _centerOf(actor) {
        const [x, y] = actor.get_transformed_position();
        const [w, h] = actor.get_transformed_size();
        return {x: x + w / 2, y: y + h / 2};
    }

    async _setUp() {
        await sleep(3000);
        if (Main.overview.visible) {
            Main.overview.hide();
            await sleep(800);
        }

        const seat = Clutter.get_default_backend().get_default_seat();
        this._pointer = seat.create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
        this._keyboard = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
    }

    // --- Demo recording -------------------------------------------------
    // Frames are screenshots listed in an ffmpeg concat file with a duration
    // each, so playback speed does not depend on how fast capture runs.

    async _frame(duration) {
        const name = `frame-${String(this._frames.length).padStart(5, '0')}.png`;
        const file = Gio.File.new_for_path(GLib.build_filenamev([this._framesDir, name]));
        const stream = file.replace(null, false, Gio.FileCreateFlags.NONE, null);
        const shot = new Shell.Screenshot();
        await new Promise((resolve, reject) => {
            shot.screenshot(true, stream, (obj, res) => {
                try {
                    obj.screenshot_finish(res);
                    resolve();
                } catch (e) {
                    reject(e);
                }
            });
        });
        stream.close(null);
        this._frames.push({name, duration});
    }

    // Note where in the video something happens, for cutting contact sheets.
    _mark(label) {
        const seconds = this._frames.reduce((sum, f) => sum + f.duration, 0);
        this._check(`mark: ${label}`, true, `t=${seconds.toFixed(3)}s`);
    }

    // Capture is much slower than real time, so during the animated parts
    // the recorder owns the clock: each frame advances the overlay by exactly
    // one frame of video time (the indicator's debugManualClock is set).
    async _tickFrame() {
        this._indicator.debugAdvance(1 / FPS);
        // Give the shell a frame to paint the new state before capturing.
        await sleep(34);
        await this._frame(1 / FPS);
    }

    // Move the pointer along an eased path, one captured frame per tick.
    async _glideRec(from, to, ms) {
        const steps = Math.max(1, Math.round(ms / (1000 / FPS)));
        for (let i = 1; i <= steps; i++) {
            const t = i / steps;
            const eased = t * t * (3 - 2 * t);
            this._pointer.notify_absolute_motion(
                GLib.get_monotonic_time(),
                from.x + (to.x - from.x) * eased,
                from.y + (to.y - from.y) * eased);
            await sleep(12);
            await this._tickFrame();
        }
        return to;
    }

    // Hold still for `ms` of video time while the overlay keeps animating.
    async _stepRec(ms) {
        const steps = Math.max(1, Math.round(ms / (1000 / FPS)));
        for (let i = 0; i < steps; i++)
            await this._tickFrame();
    }

    // Record in real time for `ms`. With `speedup`, the wait is shown that
    // many times faster than it happened.
    async _holdRec(ms, speedup = 1) {
        const end = GLib.get_monotonic_time() + ms * 1000;
        let last = GLib.get_monotonic_time();
        while (GLib.get_monotonic_time() < end) {
            await sleep(speedup > 1 ? 400 : 40);
            const now = GLib.get_monotonic_time();
            await this._frame((now - last) / 1e6 / speedup);
            last = now;
        }
    }

    async _demo() {
        this._framesDir = GLib.getenv('DRAG_TIMER_TEST_FRAMES');
        await this._setUp();

        const target = Main.extensionManager.lookup(TARGET);
        const indicator = Main.panel.statusArea[TARGET];
        this._check('indicator is in the top bar', indicator);
        if (!indicator)
            return;

        // The button grows when the countdown appears, so measure it each
        // time rather than once.
        const icon = () => {
            const [x, y] = indicator._icon.get_transformed_position();
            const [w, h] = indicator._icon.get_transformed_size();
            const [, by] = indicator.get_transformed_position();
            const [, bh] = indicator.get_transformed_size();
            return {x: x + w / 2, y: y + h / 2, bottom: by + bh};
        };
        const below = (dx, dy) => ({x: icon().x + dx, y: icon().bottom + dy});
        // The point `dx` to the side whose distance from the bar lands in
        // the middle of step number `steps` of the scale (80 steps for the
        // default 12 hours; 12 px is the extension's BOTTOM_MARGIN).
        const atStep = (steps, dx) => {
            const span = global.stage.height - 12 - icon().bottom;
            const distance = (steps + 0.5) * span / 80;
            return below(dx, Math.sqrt(distance ** 2 - dx ** 2));
        };

        this._indicator = indicator;
        indicator.debugManualClock = true;

        let at = {x: 820, y: 330};
        await this._move(at.x, at.y);
        await this._holdRec(600);
        at = await this._glideRec(at, icon(), 800);
        await this._holdRec(300);

        // Pull the cord out, swing it sideways to show the bend, overshoot
        // into the hours, then come back to 45 minutes and let go.
        this._mark('press');
        await this._button(true);
        at = await this._glideRec(at, below(-40, 200), 900);
        await this._stepRec(500);
        this._mark('swing');
        at = await this._glideRec(at, below(-330, 230), 380);
        at = await this._glideRec(at, below(40, 250), 420);
        at = await this._glideRec(at, below(-120, 270), 360);
        await this._stepRec(900);
        at = await this._glideRec(at, below(-300, 540), 1100);
        await this._stepRec(500);
        // Step 33 of the scale: 30 one-minute steps, then 3 of five minutes.
        at = await this._glideRec(at, atStep(33, -110), 1200);
        await this._stepRec(700);
        const picked = indicator._drag?.minutes;
        this._mark('release');
        await this._button(false);
        this._check('demo drag set a 45 minute timer', picked === 45, `minutes=${picked}`);
        await this._stepRec(700);
        this._check('cord has reeled back in', !indicator._retracting);
        await this._holdRec(1500);

        // Click the icon to show the list, then click the timer and name it.
        at = await this._glideRec(at, icon(), 700);
        await this._click();
        await this._holdRec(1200);
        at = await this._glideRec(at, this._centerOf(indicator._menuRows[0]._title), 600);
        await this._click();
        await this._holdRec(600);
        for (const char of 'Tea with Sam') {
            await this._type(char);
            await this._holdRec(60);
        }
        await this._holdRec(500);
        await this._key(Clutter.KEY_Return);
        await this._holdRec(1600);
        this._check('demo named the timer', target.stateObj._store.timers[0]?.name === 'Tea with Sam',
            `name=${target.stateObj._store.timers[0]?.name}`);
        await this._key(Clutter.KEY_Escape);
        await this._holdRec(500);

        // A one-minute timer, then wait for it to fire (shown sped up).
        at = await this._glideRec(at, icon(), 500);
        await this._button(true);
        at = await this._glideRec(at, atStep(1, -6), 500);
        await this._stepRec(800);
        const short = indicator._drag?.minutes;
        await this._button(false);
        this._check('demo drag set a 1 minute timer', short === 1, `minutes=${short}`);
        await this._stepRec(500);
        await this._holdRec(900);
        at = await this._glideRec(at, {x: 760, y: 420}, 800);

        const store = target.stateObj._store;
        const dueIn = store.next().due - Date.now();
        await this._holdRec(Math.max(0, dueIn - 2500), 12);
        await this._holdRec(6500);
        this._check('demo timer raised a notification',
            target.stateObj._source?.notifications.length === 1);

        const list = ['ffconcat version 1.0'];
        for (const frame of this._frames)
            list.push(`file ${frame.name}`, `duration ${frame.duration.toFixed(4)}`);
        list.push(`file ${this._frames.at(-1).name}`);
        GLib.file_set_contents(
            GLib.build_filenamev([this._framesDir, 'frames.txt']), list.join('\n'));
    }

    // --- Scripted checks ------------------------------------------------

    async _run() {
        await this._setUp();

        const target = Main.extensionManager.lookup(TARGET);
        const indicator = Main.panel.statusArea[TARGET];
        this._check('extension is enabled without error',
            target?.stateObj && !target.error, target?.error ?? '');
        this._check('indicator is in the top bar', indicator);
        if (!indicator)
            return;
        const store = target.stateObj._store;
        const animated = St.Settings.get().enable_animations;
        this._check('animations are enabled in this shell', animated);

        const [bx, by] = indicator.get_transformed_position();
        const [bw, bh] = indicator.get_transformed_size();
        const cx = bx + bw / 2;
        const cy = by + bh / 2;

        await this._move(cx, cy);
        await this._screenshot('01-idle.png');

        // 0. A plain click opens the list, before any drag has happened.
        await this._button(true);
        this._check('press alone does not open the menu', !indicator.menu.isOpen);
        await this._button(false);
        await sleep(400);
        this._check('first click opens the menu', indicator.menu.isOpen);
        await this._screenshot('01b-empty-menu.png');
        await this._key(Clutter.KEY_Escape);
        await sleep(300);

        // 1. Press and drag down: overlay appears and tracks the pointer.
        await this._button(true);
        await this._glide(cx, cy, cx - 60, cy + 150);
        this._check('drag shows the overlay', indicator._overlay);
        this._check('icon gives way to the cord socket', indicator._icon.opacity === 0);
        await sleep(500);
        const bob = indicator._overlay?.bob;
        const gap = bob ? Math.hypot(bob.x - (cx - 60), bob.y - (cy + 150)) : NaN;
        this._check('bob settles on the pointer', gap < 2, `gap=${gap.toFixed(2)}px`);
        const bubble = indicator._overlay?._bubble;
        const edge = bubble ? bubble.x + bubble.translation_x + bubble.width : NaN;
        this._check('bubble sits just left of the bob',
            Math.abs(edge - (bob.x - 24)) < 1.5, `edge=${edge} bob=${bob?.x}`);
        this._check('short drag reads as minutes',
            indicator._drag?.minutes > 0 && indicator._drag?.minutes <= 30,
            `minutes=${indicator._drag?.minutes}`);
        const shortBox = bubble ? [bubble.x - bob.x, bubble.width, bubble.height] : [];
        await this._screenshot('02-drag-short.png');

        await this._glide(cx - 60, cy + 150, cx - 260, cy + 520);
        const farMinutes = indicator._drag?.minutes;
        this._check('longer drag reads as hours', farMinutes > 120, `minutes=${farMinutes}`);
        await sleep(300);
        const farBob = indicator._overlay?.bob;
        const farBox = bubble ? [bubble.x - farBob.x, bubble.width, bubble.height] : [];
        this._check('bubble keeps its size and place as the text changes',
            shortBox.length === 3 && shortBox.every((v, i) => Math.abs(v - farBox[i]) < 0.01),
            `short=${shortBox} long=${farBox}`);
        await this._screenshot('03-drag-long.png');

        // 2. Release: one timer exists with the duration shown at release.
        await this._button(false);
        this._check('release creates one timer',
            store.timers.length === 1 && store.timers[0].minutes === farMinutes,
            JSON.stringify(store.timers));
        this._check('overlay is gone after release', !indicator._overlay);
        await sleep(600);
        this._check('cord reels in and the icon comes back',
            !indicator._retracting && indicator._icon.opacity === 255,
            `retracting=${Boolean(indicator._retracting)} opacity=${indicator._icon.opacity}`);
        this._check('countdown is shown in the top bar', indicator._countdown.visible,
            indicator._countdown.text);
        await this._screenshot('04-countdown.png');

        // 3. Drag out, then back up into the bar and release: cancelled.
        await this._move(cx, cy);
        await this._button(true);
        await this._glide(cx, cy, cx, cy + 200);
        await this._glide(cx, cy + 200, cx, cy);
        this._check('pointer back in the bar reads as cancel',
            indicator._overlay && indicator._drag?.minutes === 0,
            `minutes=${indicator._drag?.minutes}`);
        await this._screenshot('05-cancel-zone.png');
        await this._button(false);
        this._check('release in the bar adds no timer', store.timers.length === 1,
            `count=${store.timers.length}`);
        this._check('cancelled drag does not open the menu', !indicator.menu.isOpen);

        // 4. Escape during a drag cancels it.
        await this._button(true);
        await this._glide(cx, cy, cx, cy + 200);
        this._check('second drag shows the overlay', indicator._overlay);

        // 4b. The bottom of the screen is the configured number of hours.
        const bottom = global.stage.height - 1;
        await this._glide(cx, cy + 200, cx, bottom);
        this._check('bottom of the screen reads as 12 hours',
            indicator._drag?.minutes === 720, `minutes=${indicator._drag?.minutes}`);
        await this._screenshot('05b-bottom-12h.png');
        await this._move(cx, by + bh + (bottom - by - bh) / 2);
        const halfway = indicator._drag?.minutes;
        this._check('halfway down is well under half the time (finer steps first)',
            halfway > 30 && halfway < 240, `minutes=${halfway}`);
        indicator._settings.set_int('hours-per-screen', 6);
        await this._move(cx, bottom - 1);
        await this._move(cx, bottom);
        this._check('the setting changes what the bottom of the screen means',
            indicator._drag?.minutes === 360, `minutes=${indicator._drag?.minutes}`);
        indicator._settings.reset('hours-per-screen');
        await this._key(Clutter.KEY_Escape);
        this._check('Escape removes the overlay', !indicator._overlay);
        await this._button(false);
        this._check('Escape adds no timer', store.timers.length === 1,
            `count=${store.timers.length}`);

        // 5. A plain click opens the list.
        await this._move(cx, cy);
        await this._button(true);
        await this._button(false);
        await sleep(400);
        this._check('click after drags opens the menu', indicator.menu.isOpen);
        await this._screenshot('06-menu.png');

        // 5b. Clicking a timer turns its title into a name field.
        const row = indicator._menuRows[0];
        const title = this._centerOf(row._title);
        await this._move(title.x, title.y);
        await this._click();
        await sleep(200);
        this._check('clicking a timer keeps the menu open', indicator.menu.isOpen);
        this._check('clicking a timer opens its name field', row.editing && row._entry.visible);
        await this._type('Tea with Sam');
        await this._screenshot('06b-naming.png');
        await this._key(Clutter.KEY_Return);
        this._check('Enter saves the name', store.timers[0].name === 'Tea with Sam',
            `name=${JSON.stringify(store.timers[0].name)}`);
        this._check('the row shows the name and the menu stays open',
            !row.editing && row._title.visible && row._title.text === 'Tea with Sam' &&
            indicator.menu.isOpen, `title=${row._title.text}`);
        const [, saved] = GLib.file_get_contents(GLib.build_filenamev(
            [GLib.get_user_data_dir(), 'drag-timer', 'timers.json']));
        this._check('the name is saved to disk',
            JSON.parse(new TextDecoder().decode(saved))[0]?.name === 'Tea with Sam');
        await this._screenshot('06c-named.png');

        // 5c. Escape in the field drops the edit but not the menu.
        await this._click();
        await sleep(200);
        await this._type('zzz');
        await this._key(Clutter.KEY_Escape);
        this._check('Escape in the name field discards the edit',
            !row.editing && store.timers[0].name === 'Tea with Sam',
            `name=${JSON.stringify(store.timers[0].name)}`);
        this._check('Escape in the name field keeps the menu open', indicator.menu.isOpen);

        // 5d. Closing the menu mid-edit keeps what was typed.
        await this._click();
        await sleep(200);
        await this._type('Tea');
        await this._move(300, 500);
        await this._click();
        await sleep(400);
        this._check('clicking away closes the menu and saves the name',
            !indicator.menu.isOpen && store.timers[0].name === 'Tea',
            `open=${indicator.menu.isOpen} name=${JSON.stringify(store.timers[0].name)}`);

        await this._move(cx, cy);
        await this._click();
        await sleep(400);
        await this._key(Clutter.KEY_Escape);
        await sleep(300);
        this._check('Escape closes the menu', !indicator.menu.isOpen);

        // 6. A timer coming due raises a notification, titled with its name
        // and using the chosen sound file (half a second of silence here).
        // Named like a real choice because it shows in the settings screenshot.
        const tone = GLib.build_filenamev([this._outDir, 'soft-chime.wav']);
        const wav = new Uint8Array(44 + 8000);
        const view = new DataView(wav.buffer);
        [...'RIFF'].forEach((c, i) => wav[i] = c.charCodeAt(0));
        view.setUint32(4, 36 + 8000, true);
        [...'WAVEfmt '].forEach((c, i) => wav[8 + i] = c.charCodeAt(0));
        view.setUint32(16, 16, true);
        view.setUint16(20, 1, true);        // PCM
        view.setUint16(22, 1, true);        // mono
        view.setUint32(24, 8000, true);     // sample rate
        view.setUint32(28, 16000, true);    // bytes per second
        view.setUint16(32, 2, true);        // bytes per frame
        view.setUint16(34, 16, true);       // bits per sample
        [...'data'].forEach((c, i) => wav[36 + i] = c.charCodeAt(0));
        view.setUint32(40, 8000, true);
        GLib.file_set_contents(tone, wav);
        indicator._settings.set_string('sound-file', tone);

        store.add(2 / 60, 'Kettle');
        await sleep(3500);
        const source = target.stateObj._source;
        this._check('the notification uses the chosen sound file',
            source?.notifications[0]?.sound?.path === tone,
            `sound=${source?.notifications[0]?.sound?.constructor.name}`);
        this._check('due timer raises a notification', source?.notifications.length === 1,
            `notifications=${source?.notifications.length}`);
        this._check('the notification carries the timer name',
            source?.notifications[0]?.title === 'Kettle', source?.notifications[0]?.title);
        this._check('fired timer left the list', store.timers.length === 1,
            `count=${store.timers.length}`);
        await sleep(600);
        await this._screenshot('07-notification.png');
        source?.notifications[0]?.destroy();
        await sleep(600);

        // 7. The remove button removes the timer without starting an edit.
        await this._move(cx, cy);
        await this._click();
        await sleep(400);
        const removeButton = this._centerOf(indicator._menuRows[0].get_last_child());
        await this._move(removeButton.x, removeButton.y);
        await this._click();
        await sleep(300);
        this._check('remove button deletes the timer', store.timers.length === 0,
            `count=${store.timers.length}`);
        this._check('the list is rebuilt empty and still open',
            indicator._menuRows.length === 0 && indicator.menu.isOpen);
        await this._key(Clutter.KEY_Escape);
        await sleep(300);

        // 8. The preferences window opens (it is a separate GTK process).
        target.stateObj.openPreferences();
        let prefsWindow = null;
        for (let i = 0; i < 40 && !prefsWindow; i++) {
            await sleep(250);
            prefsWindow = global.get_window_actors()[0]?.meta_window ?? null;
        }
        this._check('preferences window opens', prefsWindow, prefsWindow?.title ?? 'no window');
        if (prefsWindow) {
            await sleep(1500);
            await this._screenshot('08-preferences.png');
        }
    }
}
