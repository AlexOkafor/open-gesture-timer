import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {playFile} from './sound.js';

export default class DragTimerPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const page = new Adw.PreferencesPage();
        page.add(this._draggingGroup(settings));
        page.add(this._soundGroup(settings, window));
        window.add(page);
    }

    _draggingGroup(settings) {
        const range = settings.settings_schema.get_key('hours-per-screen').get_range()
            .deep_unpack()[1].deep_unpack();

        const group = new Adw.PreferencesGroup({
            title: 'Dragging',
            description: 'Short timers get one-minute steps; the steps grow as the timer gets longer.',
        });
        const hours = Adw.SpinRow.new_with_range(range[0], range[1], 1);
        hours.title = 'Hours for a full-height drag';
        hours.subtitle = 'Timer length when you drag from the top bar to the bottom of the screen';
        settings.bind('hours-per-screen', hours, 'value', Gio.SettingsBindFlags.DEFAULT);
        group.add(hours);
        return group;
    }

    _soundGroup(settings, window) {
        const group = new Adw.PreferencesGroup({
            title: 'Sound',
            description: 'Played when a timer finishes. WAV, OGG, Opus, FLAC and MP3 files work.',
        });
        const row = new Adw.ActionRow({title: 'Timer sound'});

        const button = (iconName, tooltip) => new Gtk.Button({
            icon_name: iconName,
            tooltip_text: tooltip,
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
        });
        const play = button('media-playback-start-symbolic', 'Play this sound');
        const choose = button('document-open-symbolic', 'Choose a sound file');
        const reset = button('edit-undo-symbolic', 'Go back to the system alarm sound');
        row.add_suffix(play);
        row.add_suffix(choose);
        row.add_suffix(reset);

        const sync = () => {
            const path = settings.get_string('sound-file');
            if (!path) {
                row.subtitle = 'System alarm sound';
            } else if (GLib.file_test(path, GLib.FileTest.IS_REGULAR)) {
                row.subtitle = GLib.path_get_basename(path);
            } else {
                row.subtitle = `${GLib.path_get_basename(path)} is missing; ` +
                    'the system alarm sound plays instead';
            }
            row.tooltip_text = path;
            play.sensitive = path !== '';
            reset.sensitive = path !== '';
        };
        const changedId = settings.connect('changed::sound-file', sync);
        sync();

        let playing = null;
        const stop = () => {
            playing?.stop();
            playing = null;
        };
        play.connect('clicked', () => {
            stop();
            playing = playFile(settings.get_string('sound-file'));
        });
        reset.connect('clicked', () => {
            stop();
            settings.reset('sound-file');
        });
        choose.connect('clicked', () => {
            const filter = new Gtk.FileFilter({name: 'Audio files'});
            filter.add_mime_type('audio/*');
            const filters = new Gio.ListStore({item_type: Gtk.FileFilter});
            filters.append(filter);

            const dialog = new Gtk.FileDialog({
                title: 'Choose a timer sound',
                filters,
                default_filter: filter,
            });
            const current = settings.get_string('sound-file');
            if (current)
                dialog.initial_file = Gio.File.new_for_path(current);

            dialog.open(window, null, (_dialog, result) => {
                let file;
                try {
                    file = dialog.open_finish(result);
                } catch {
                    // Dismissed without choosing.
                    return;
                }
                const path = file.get_path();
                if (!path)
                    return;
                stop();
                settings.set_string('sound-file', path);
            });
        });

        window.connect('close-request', () => {
            stop();
            settings.disconnect(changedId);
            return false;
        });

        group.add(row);
        return group;
    }
}
