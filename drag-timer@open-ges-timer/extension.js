import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import {formatTime} from 'resource:///org/gnome/shell/misc/dateUtils.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {distanceToMinutes, formatCountdown, formatDuration} from './duration.js';
import {DragOverlay} from './overlay.js';
import {playFile} from './sound.js';

// Where the icon sits: 'right' (left end of the status icons) or 'center'
// (just after the clock).
const PANEL_BOX = 'right';

const ICON_NAME = 'alarm-symbolic';

// How far the pointer must move before a press becomes a drag, not a click.
const DRAG_THRESHOLD = 10;
// Releasing this close below the top bar cancels the drag.
const CANCEL_MARGIN = 6;
// The scale tops out this far above the bottom of the screen, so the
// longest timer does not need the pointer on the very last row of pixels.
const BOTTOM_MARGIN = 12;

const NAME_MAX_LENGTH = 80;

const SNOOZE_MINUTES = 5;
// The system sound for a finished timer, when no sound file is set or the
// file cannot be played.
const ALARM_SOUND = 'alarm-clock-elapsed';

// The 12-hour format pads single-digit hours with a space; drop it.
function clockText(dateTime) {
    return formatTime(dateTime, {timeOnly: true}).trim();
}

function dueTimeText(dueMs) {
    return clockText(GLib.DateTime.new_from_unix_local(Math.floor(dueMs / 1000)));
}

// Shown in the drag bubble while releasing would discard the drag.
const CANCEL_TEXT = {title: 'Cancel', subtitle: 'Release to discard'};

// The widest texts the drag bubble has to show, for sizing it once.
function bubbleSizingTexts(maxMinutes) {
    const widestDuration = maxMinutes > 600 ? '88 h 58 min' : '8 h 58 min';
    const texts = [10, 22].map(hour => ({
        title: widestDuration,
        subtitle: `at ${clockText(GLib.DateTime.new_local(2000, 1, 1, hour, 58, 0))}`,
    }));
    return [...texts, CANCEL_TEXT];
}

// Holds the pending timers, saves them to disk, and fires them. One ticker
// compares each due time against the wall clock, so timers survive suspend
// and the extension being disabled while the screen is locked.
class TimerStore {
    constructor(onChanged, onFired) {
        this._onChanged = onChanged;
        this._onFired = onFired;
        this._path = GLib.build_filenamev(
            [GLib.get_user_data_dir(), 'drag-timer', 'timers.json']);
        this._tickId = 0;
        this.timers = this._load();
    }

    start() {
        this._tick();
        this._syncTicker();
    }

    // Returns the new timer, or null for a zero-length request.
    add(minutes, name = '') {
        if (!(minutes > 0))
            return null;

        const now = Date.now();
        const timer = {
            id: `${now}-${Math.floor(Math.random() * 1e6)}`,
            name,
            minutes,
            created: now,
            due: now + Math.round(minutes * 60000),
        };
        this.timers.push(timer);
        this._commit();
        return timer;
    }

    rename(id, name) {
        const timer = this.timers.find(t => t.id === id);
        if (!timer)
            return;
        timer.name = name;
        this._commit();
    }

    remove(id) {
        this.timers = this.timers.filter(t => t.id !== id);
        this._commit();
    }

    // The timer that fires soonest, or null.
    next() {
        return this.timers.reduce(
            (best, t) => !best || t.due < best.due ? t : best, null);
    }

    destroy() {
        if (this._tickId)
            GLib.source_remove(this._tickId);
        this._tickId = 0;
    }

    _commit() {
        this._save();
        this._syncTicker();
        this._onChanged();
    }

    _tick() {
        const now = Date.now();
        const fired = this.timers.filter(t => t.due <= now);

        if (fired.length > 0) {
            this.timers = this.timers.filter(t => t.due > now);
            this._save();
            fired.forEach(t => this._onFired(t));
        }
        this._onChanged();
    }

    _syncTicker() {
        const wanted = this.timers.length > 0;

        if (wanted && !this._tickId) {
            this._tickId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
                this._tick();
                if (this.timers.length > 0)
                    return GLib.SOURCE_CONTINUE;
                this._tickId = 0;
                return GLib.SOURCE_REMOVE;
            });
        } else if (!wanted && this._tickId) {
            GLib.source_remove(this._tickId);
            this._tickId = 0;
        }
    }

    _load() {
        try {
            const [ok, bytes] = GLib.file_get_contents(this._path);
            if (!ok)
                return [];
            const data = JSON.parse(new TextDecoder().decode(bytes));
            return Array.isArray(data)
                ? data.filter(t => t && typeof t.id === 'string' && Number.isFinite(t.due))
                : [];
        } catch {
            // No file yet, or an unreadable one: start empty.
            return [];
        }
    }

    _save() {
        try {
            GLib.mkdir_with_parents(GLib.path_get_dirname(this._path), 0o700);
            GLib.file_set_contents(this._path, JSON.stringify(this.timers));
        } catch (e) {
            console.error(`Drag Timer: could not save timers: ${e.message}`);
        }
    }
}

// A notification sound that comes from a file of the user's choosing. The
// shell's own player only reads WAV and OGG, so this goes through sound.js.
// If the file cannot be played, the system alarm sound plays instead: a
// finished timer should never be silent because a file was moved.
const FileSound = GObject.registerClass(
class DragTimerFileSound extends MessageTray.Sound {
    constructor(path) {
        super(null, ALARM_SOUND);
        this.path = path;
        this._playing = null;
    }

    play() {
        this.stop();
        this._playing = playFile(this.path, () => super.play());
        if (!this._playing)
            super.play();
    }

    stop() {
        this._playing?.stop();
        this._playing = null;
    }
});

// One pending timer in the list. Clicking it (or Enter/Space on it) turns
// its title into a text field for naming the timer.
const TimerRow = GObject.registerClass(
class DragTimerRow extends PopupMenu.PopupBaseMenuItem {
    _init(timer, store, onEditDone) {
        // hover: false, because a hovered menu item takes the keyboard
        // focus, which would pull it out of a name being typed in another
        // row. The stylesheet supplies the hover highlight instead.
        super._init({hover: false, style_class: 'drag-timer-row'});
        this._timer = timer;
        this._store = store;
        this._onEditDone = onEditDone;
        this.editing = false;

        const text = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._title = new St.Label({style_class: 'drag-timer-row-title'});
        this._entry = new St.Entry({
            style_class: 'drag-timer-row-entry',
            hint_text: 'Name this timer',
            can_focus: true,
            x_expand: true,
            visible: false,
        });
        this._detail = new St.Label({style_class: 'drag-timer-row-detail'});
        text.add_child(this._title);
        text.add_child(this._entry);
        text.add_child(this._detail);
        this.add_child(text);

        const remove = new St.Button({
            style_class: 'drag-timer-remove',
            accessible_name: 'Remove timer',
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({
                icon_name: 'edit-delete-symbolic',
                style_class: 'popup-menu-icon',
            }),
        });
        remove.connect('clicked', () => this._store.remove(this._timer.id));
        this.add_child(remove);

        const input = this._entry.clutter_text;
        input.max_length = NAME_MAX_LENGTH;
        input.connect('activate', () => this._endEditing({save: true, refocus: true}));
        // Clicking away, or the menu closing, keeps what was typed.
        input.connect('key-focus-out', () => this._endEditing({save: true, refocus: false}));
        // Once the row is going away its field loses focus too; ignore that.
        this.connect('destroy', () => (this.editing = false));

        this.refresh();
    }

    // Replaces the stock behaviour, which emits 'activate' and thereby
    // closes the menu.
    activate() {
        this.startEditing();
    }

    startEditing() {
        if (this.editing)
            return;
        this.editing = true;
        this._entry.text = this._timer.name ?? '';
        this._title.hide();
        this._entry.show();
        this._entry.grab_key_focus();
        this._entry.clutter_text.set_selection(0, -1);
    }

    // Drop what was typed and go back to showing the title.
    cancelEditing() {
        this._endEditing({save: false, refocus: true});
    }

    _endEditing({save, refocus}) {
        if (!this.editing)
            return;
        // Cleared first: hiding the field makes it lose focus, which lands
        // back here.
        this.editing = false;

        const name = this._entry.text.trim();
        this._entry.hide();
        this._title.show();
        if (refocus)
            this.grab_key_focus();

        // Last, because either call can rebuild the list and destroy this row.
        if (save && name !== (this._timer.name ?? ''))
            this._store.rename(this._timer.id, name);
        else
            this._onEditDone();
    }

    refresh() {
        const {name, minutes, due} = this._timer;
        const left = formatCountdown((due - Date.now()) / 1000);
        this._title.text = name || `${formatDuration(minutes)} timer`;
        this._detail.text = `${left} left  ·  at ${dueTimeText(due)}`;
    }
});

const Indicator = GObject.registerClass(
class DragTimerIndicator extends PanelMenu.Button {
    _init(store, settings, openPreferences) {
        super._init(0.5, 'Drag Timer');
        this._store = store;
        this._settings = settings;
        this._openPreferences = openPreferences;
        this._grab = null;
        this._overlay = null;
        this._retracting = null;
        this._drag = null;
        // Set by the headless demo recorder, which then drives the overlay
        // animation itself through debugAdvance().
        this.debugManualClock = false;

        const box = new St.BoxLayout({style_class: 'panel-status-indicators-box'});
        this._icon = new St.Icon({
            icon_name: ICON_NAME,
            style_class: 'system-status-icon',
        });
        this._icon.set_pivot_point(0.5, 0.5);
        box.add_child(this._icon);
        this._countdown = new St.Label({
            style_class: 'drag-timer-countdown',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        // A change of font or text size makes the reserved width stale.
        this._countdown.connect('style-changed', () => (this._countdownLength = null));
        box.add_child(this._countdown);
        this.add_child(box);

        // The stock panel button opens its menu on press. Open on release
        // instead, so a press that moves can become a drag. `_clickGesture`
        // is private to PanelMenu.Button; recheck this on shell upgrades.
        this._clickGesture.set_recognize_on_press(false);

        this._pan = new Clutter.PanGesture({begin_threshold: DRAG_THRESHOLD});
        this._pan.connect('recognize', this._onDragBegin.bind(this));
        this._pan.connect('pan-update', this._onDragUpdate.bind(this));
        this._pan.connect('end', () => this._finishDrag(true));
        this._pan.connect('cancel', () => this._finishDrag(false));
        this.add_action(this._pan);

        this.connect('key-press-event', (_actor, event) => {
            if (!this._grab || event.get_key_symbol() !== Clutter.KEY_Escape)
                return Clutter.EVENT_PROPAGATE;
            this._pan.cancel();
            return Clutter.EVENT_STOP;
        });

        // Escape while naming a timer should leave the name field, not close
        // the menu. The shell's menu manager closes the menu from a
        // captured-event handler on this same actor, before the key ever
        // reaches the field. It connects when the button joins the panel,
        // which is after this, so this handler sees the key first.
        this.menu.actor.connect('captured-event', (_actor, event) => {
            if (event.type() !== Clutter.EventType.KEY_PRESS ||
                event.get_key_symbol() !== Clutter.KEY_Escape)
                return Clutter.EVENT_PROPAGATE;
            const row = this._menuRows?.find(r => r.editing);
            if (!row)
                return Clutter.EVENT_PROPAGATE;
            row.cancelEditing();
            return Clutter.EVENT_STOP;
        });

        // Countdowns in the list only tick while it is showing, so bring
        // them up to date as it opens.
        this.menu.connect('open-state-changed', (_menu, open) => {
            if (open)
                this._refreshMenuLabels();
        });

        this.sync();
    }

    // Refresh the countdown, and the menu if it is showing.
    sync() {
        const next = this._store.next();

        // While the cord is reeling in, hold off showing a new countdown:
        // it widens the button and would yank the cord's anchor sideways.
        if (!this._retracting)
            this._countdown.visible = next !== null;
        if (next)
            this._setCountdown(formatCountdown((next.due - Date.now()) / 1000));

        // The menu must always have content: an empty PopupMenu refuses
        // to open. Rebuild only when the set of timers changes, and not
        // while a name is being typed: the row would vanish mid-word.
        // (A row calls back here when its edit ends.)
        const key = this._store.timers.map(t => t.id).join(',');
        if (key !== this._menuKey) {
            if (!this._menuRows?.some(row => row.editing)) {
                this._menuKey = key;
                this._rebuildMenu();
            }
        } else if (this.menu.isOpen) {
            this._refreshMenuLabels();
        }
    }

    // Reserve room for the widest digits at this text length, so the top
    // bar does not shuffle sideways as the countdown ticks.
    _setCountdown(text) {
        if (text.length !== this._countdownLength && this._countdown.get_stage()) {
            this._countdownLength = text.length;
            this._countdown.set_width(-1);
            let width = 0;
            for (const digit of ['0', '8']) {
                this._countdown.text = text.replace(/\d/g, digit);
                width = Math.max(width, this._countdown.get_preferred_width(-1)[1]);
            }
            this._countdown.set_width(Math.ceil(width));
        }
        this._countdown.text = text;
    }

    _rebuildMenu() {
        this.menu.removeAll();
        this._menuRows = [];

        const timers = [...this._store.timers].sort((a, b) => a.due - b.due);
        for (const timer of timers) {
            const row = new TimerRow(timer, this._store, () => this.sync());
            this.menu.addMenuItem(row);
            this._menuRows.push(row);
        }

        if (timers.length === 0) {
            const empty = new PopupMenu.PopupMenuItem('No timers', {reactive: false});
            this.menu.addMenuItem(empty);
        }

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        const hint = new PopupMenu.PopupMenuItem(
            timers.length === 0
                ? 'Drag this icon down to set a timer'
                : 'Click a timer to name it', {reactive: false});
        hint.label.add_style_class_name('drag-timer-hint');
        this.menu.addMenuItem(hint);
        this.menu.addAction('Settings', () => this._openPreferences());
    }

    _refreshMenuLabels() {
        this._menuRows?.forEach(row => row.refresh());
    }

    _iconCenter() {
        const [x, y] = this._icon.get_transformed_position();
        const [width, height] = this._icon.get_transformed_size();
        return {x: x + width / 2, y: y + height / 2};
    }

    _readDrag() {
        const pointer = this._pan.get_centroid_abs();
        const [, y] = this.get_transformed_position();
        const [, height] = this.get_transformed_size();
        // Time is measured from the bottom edge of the bar, under the icon,
        // so the bar's own height does not count as drag distance.
        const origin = {x: this._iconCenter().x, y: y + height};

        // Inside or just under the top bar counts as "changed my mind".
        const armed = pointer.y > origin.y + CANCEL_MARGIN;
        const distance = Math.hypot(pointer.x - origin.x, pointer.y - origin.y);

        // The scale runs from the bar to the bottom of the bar's monitor.
        const monitor = Main.layoutManager.findMonitorForActor(this) ??
            Main.layoutManager.primaryMonitor;
        const span = monitor.y + monitor.height - BOTTOM_MARGIN - origin.y;

        return {
            pointer: {x: pointer.x, y: pointer.y},
            minutes: armed ? distanceToMinutes(distance, span, this._maxMinutes()) : 0,
        };
    }

    // The timer length a full-height drag reaches.
    _maxMinutes() {
        return this._settings.get_int('hours-per-screen') * 60;
    }

    _onDragBegin() {
        this.menu.close();
        this._endRetract();
        // Keep receiving motion and release once the pointer leaves the icon.
        this._grab = global.stage.grab(this);

        const [, y] = this.get_transformed_position();
        const [, height] = this.get_transformed_size();
        this._overlay = new DragOverlay({
            getAnchor: () => this._iconCenter(),
            floorY: y + height + 8,
            sizing: bubbleSizingTexts(this._maxMinutes()),
            manualClock: this.debugManualClock,
        });
        // The overlay draws a socket where the icon is while the cord is out.
        this._icon.opacity = 0;
        this._onDragUpdate();
    }

    _onDragUpdate() {
        if (!this._overlay)
            return;
        this._drag = this._readDrag();

        const {pointer, minutes} = this._drag;
        this._overlay.setPointer(pointer, minutes > 0 ? {
            armed: true,
            title: formatDuration(minutes),
            subtitle: `at ${dueTimeText(Date.now() + minutes * 60000)}`,
        } : {
            armed: false,
            ...CANCEL_TEXT,
        });
    }

    _finishDrag(commit) {
        // The last update is the release position; the gesture has no
        // points left to read by the time it ends.
        const minutes = this._drag?.minutes ?? 0;
        const started = commit && minutes > 0;

        this._grab?.dismiss();
        this._grab = null;
        this._drag = null;

        // No overlay means the press never became a drag (a plain click
        // also ends the pan gesture); leave any retract in progress alone.
        const overlay = this._overlay;
        this._overlay = null;
        if (overlay)
            this._retracting = overlay;

        // The timer starts now; the cord reeling back in is only for show.
        // (_retracting is already set, so sync() holds the countdown back.)
        if (started)
            this._store.add(minutes);

        overlay?.release(() => {
            this._retracting = null;
            this._icon.opacity = 255;
            this.sync();
            if (started)
                this._pulseIcon();
        });
    }

    // Drop a retract that is still playing, e.g. because a new drag began.
    _endRetract() {
        this._retracting?.destroy();
        this._retracting = null;
        this._icon.opacity = 255;
        this.sync();
    }

    // A small bounce as the bob lands back in the icon.
    _pulseIcon() {
        this._icon.set_scale(1.5, 1.5);
        this._icon.ease({
            scale_x: 1,
            scale_y: 1,
            duration: 420,
            mode: Clutter.AnimationMode.EASE_OUT_BACK,
        });
    }

    debugAdvance(dt) {
        this._overlay?.advance(dt);
        this._retracting?.advance(dt);
    }

    _onDestroy() {
        this._grab?.dismiss();
        this._grab = null;
        this._overlay?.destroy();
        this._overlay = null;
        this._endRetract();
        super._onDestroy();
    }
});

export default class DragTimerExtension extends Extension {
    enable() {
        this._source = null;
        this._store = new TimerStore(
            () => this._indicator?.sync(),
            timer => this._notify(timer));
        this._settings = this.getSettings();
        this._indicator = new Indicator(
            this._store, this._settings, () => this.openPreferences());
        Main.panel.addToStatusArea(
            this.uuid, this._indicator, PANEL_BOX === 'center' ? 1 : 0, PANEL_BOX);
        this._store.start();
    }

    disable() {
        // Pending timers stay on disk and are picked up again on enable().
        this._store.destroy();
        this._store = null;
        this._indicator.destroy();
        this._indicator = null;
        this._source?.destroy();
        this._source = null;
        this._settings = null;
    }

    _notify(timer) {
        if (!this._source) {
            this._source = new MessageTray.Source({
                title: 'Drag Timer',
                iconName: ICON_NAME,
            });
            this._source.connect('destroy', () => (this._source = null));
            Main.messageTray.add(this._source);
        }

        const soundFile = this._settings.get_string('sound-file');
        const sound = soundFile
            ? new FileSound(soundFile)
            : new MessageTray.Sound(null, ALARM_SOUND);

        const notification = new MessageTray.Notification({
            source: this._source,
            title: timer.name || 'Timer finished',
            body: `${formatDuration(timer.minutes)} timer, set at ${dueTimeText(timer.created)}`,
            // Critical keeps the banner up until it is dismissed.
            urgency: MessageTray.Urgency.CRITICAL,
            sound,
        });
        // Dismissing the notification cuts a long sound short.
        if (sound instanceof FileSound)
            notification.connect('destroy', () => sound.stop());
        notification.addAction(
            `Remind me in ${SNOOZE_MINUTES} minutes`,
            () => this._store?.add(SNOOZE_MINUTES, timer.name));
        this._source.addNotification(notification);
    }
}
