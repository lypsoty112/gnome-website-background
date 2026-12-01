import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const RENDERER_APP_ID = 'io.github.lypsoty112.WebsiteBackground.Renderer';
const RENDERER_PATH = '/io/github/lypsoty112/WebsiteBackground/Renderer';
const SHORTCUT_KEY = 'toggle-shortcut';

export default class WebsiteBackgroundPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const page = new Adw.PreferencesPage();
        window.add(page);

        // Website ------------------------------------------------------------
        const websiteGroup = new Adw.PreferencesGroup({
            title: 'Website',
            description: 'The page is shown behind your windows. When you are offline or the page fails to load, your normal wallpaper is shown instead.',
        });
        page.add(websiteGroup);

        const urlRow = new Adw.EntryRow({
            title: 'Landing URL',
            text: settings.get_string('url'),
            show_apply_button: true,
            input_purpose: Gtk.InputPurpose.URL,
        });
        urlRow.connect('apply', () => settings.set_string('url', urlRow.text.trim()));
        settings.connect('changed::url', () => {
            if (urlRow.text !== settings.get_string('url'))
                urlRow.text = settings.get_string('url');
        });
        websiteGroup.add(urlRow);

        const activeRow = new Adw.SwitchRow({
            title: 'Show website background',
            subtitle: 'Turn off to use your normal wallpaper',
        });
        settings.bind('active', activeRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        websiteGroup.add(activeRow);

        const reloadRow = new Adw.ActionRow({
            title: 'Reload page',
            subtitle: 'Load the landing URL again right now',
        });
        const reloadButton = new Gtk.Button({
            icon_name: 'view-refresh-symbolic',
            valign: Gtk.Align.CENTER,
            tooltip_text: 'Reload',
        });
        reloadButton.add_css_class('flat');
        reloadButton.connect('clicked', () => this._activateRenderer('reload'));
        reloadRow.add_suffix(reloadButton);
        reloadRow.activatable_widget = reloadButton;
        settings.bind('active', reloadRow, 'sensitive', Gio.SettingsBindFlags.GET);
        websiteGroup.add(reloadRow);

        const signInRow = new Adw.ActionRow({
            title: 'Sign in',
            subtitle: 'Open the page in a normal window to log in. The login is remembered; close the window when you are done',
        });
        const signInButton = new Gtk.Button({
            label: 'Open…',
            valign: Gtk.Align.CENTER,
        });
        signInButton.connect('clicked', () => this._activateRenderer('sign-in'));
        signInRow.add_suffix(signInButton);
        signInRow.activatable_widget = signInButton;
        settings.bind('active', signInRow, 'sensitive', Gio.SettingsBindFlags.GET);
        websiteGroup.add(signInRow);

        // Behaviour ----------------------------------------------------------
        const behaviourGroup = new Adw.PreferencesGroup({title: 'Behaviour'});
        page.add(behaviourGroup);

        const autoStartRow = new Adw.SwitchRow({
            title: 'Auto start',
            subtitle: 'Turn the website background on when you log in',
        });
        settings.bind('auto-start', autoStartRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        behaviourGroup.add(autoStartRow);

        const autoRetryRow = new Adw.SwitchRow({
            title: 'Auto retry',
            subtitle: 'Try again after a failed load and when the network comes back',
        });
        settings.bind('auto-retry', autoRetryRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        behaviourGroup.add(autoRetryRow);

        const retryIntervalRow = new Adw.SpinRow({
            title: 'Retry interval',
            subtitle: 'Seconds between retries',
            adjustment: new Gtk.Adjustment({lower: 2, upper: 3600, step_increment: 1, page_increment: 10}),
        });
        settings.bind('retry-interval', retryIntervalRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        settings.bind('auto-retry', retryIntervalRow, 'sensitive', Gio.SettingsBindFlags.GET);
        behaviourGroup.add(retryIntervalRow);

        const refreshRow = new Adw.SpinRow({
            title: 'Reload every',
            subtitle: 'Minutes between automatic reloads, 0 to never reload',
            adjustment: new Gtk.Adjustment({lower: 0, upper: 1440, step_increment: 1, page_increment: 10}),
        });
        settings.bind('refresh-interval', refreshRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        behaviourGroup.add(refreshRow);

        const muteRow = new Adw.SwitchRow({
            title: 'Mute audio',
            subtitle: 'Silence any sound the page plays',
        });
        settings.bind('mute-audio', muteRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        behaviourGroup.add(muteRow);

        // Shortcut -----------------------------------------------------------
        const shortcutGroup = new Adw.PreferencesGroup({title: 'Keyboard shortcut'});
        page.add(shortcutGroup);
        shortcutGroup.add(this._createShortcutRow(window, settings));
    }

    _activateRenderer(action) {
        try {
            const actions = Gio.DBusActionGroup.get(
                Gio.DBus.session, RENDERER_APP_ID, RENDERER_PATH);
            actions.activate_action(action, null);
        } catch (e) {
            console.error(`[website-background] Renderer action failed: ${e.message}`);
        }
    }

    _createShortcutRow(window, settings) {
        const row = new Adw.ActionRow({
            title: 'Toggle website background',
            subtitle: 'Switches between the website and your normal wallpaper',
        });

        const label = new Gtk.ShortcutLabel({
            disabled_text: 'Disabled',
            valign: Gtk.Align.CENTER,
        });
        const sync = () => {
            label.accelerator = settings.get_strv(SHORTCUT_KEY)[0] ?? '';
            clearButton.sensitive = label.accelerator !== '';
        };

        const editButton = new Gtk.Button({
            label: 'Change…',
            valign: Gtk.Align.CENTER,
        });
        editButton.connect('clicked', () => this._captureShortcut(window, settings));

        const clearButton = new Gtk.Button({
            icon_name: 'edit-clear-symbolic',
            valign: Gtk.Align.CENTER,
            tooltip_text: 'Disable shortcut',
        });
        clearButton.add_css_class('flat');
        clearButton.connect('clicked', () => settings.set_strv(SHORTCUT_KEY, []));

        row.add_suffix(label);
        row.add_suffix(editButton);
        row.add_suffix(clearButton);
        row.activatable_widget = editButton;

        settings.connect(`changed::${SHORTCUT_KEY}`, sync);
        sync();
        return row;
    }

    _captureShortcut(parent, settings) {
        const dialog = new Adw.Window({
            modal: true,
            transient_for: parent,
            default_width: 420,
            default_height: 220,
            title: 'Set shortcut',
        });
        const status = new Adw.StatusPage({
            icon_name: 'preferences-desktop-keyboard-shortcuts-symbolic',
            title: 'Press a key combination',
            description: 'Esc to cancel, Backspace to disable the shortcut',
            vexpand: true,
        });
        const view = new Adw.ToolbarView({content: status});
        view.add_top_bar(new Adw.HeaderBar());
        dialog.content = view;

        const controller = new Gtk.EventControllerKey();
        controller.connect('key-pressed', (_controller, keyval, keycode, state) => {
            const mask = state & Gtk.accelerator_get_default_mod_mask();

            if (mask === 0 && keyval === Gdk.KEY_Escape) {
                dialog.close();
                return Gdk.EVENT_STOP;
            }
            if (mask === 0 && keyval === Gdk.KEY_BackSpace) {
                settings.set_strv(SHORTCUT_KEY, []);
                dialog.close();
                return Gdk.EVENT_STOP;
            }
            // Require at least one modifier and a real (non-modifier) key.
            if (mask === 0 || !Gtk.accelerator_valid(keyval, mask))
                return Gdk.EVENT_STOP;

            const accelerator = Gtk.accelerator_name_with_keycode(null, keyval, keycode, mask);
            settings.set_strv(SHORTCUT_KEY, [accelerator]);
            dialog.close();
            return Gdk.EVENT_STOP;
        });
        dialog.add_controller(controller);
        dialog.present();
    }
}
