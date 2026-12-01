// Website Background renderer.
//
// A tiny GTK4 + WebKit application that the shell extension runs as a separate
// process. Its window is only mapped while the page is successfully loaded; the
// extension paints a clone of that window behind the desktop. No window means
// "show the normal wallpaper".

import Gtk from 'gi://Gtk?version=4.0';
import Gdk from 'gi://Gdk?version=4.0';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import WebKit from 'gi://WebKit?version=6.0';
import Cairo from 'cairo';
import System from 'system';

const APP_ID = 'io.github.lypsoty112.WebsiteBackground.Renderer';
const SCHEMA_ID = 'org.gnome.shell.extensions.website-background';
const WINDOW_TITLE = '@website-background-renderer';
const SIGN_IN_TITLE = 'Website Background: Sign in';
const LOAD_TIMEOUT_SECONDS = 45;

let GdkX11 = null;
try {
    GdkX11 = (await import('gi://GdkX11?version=4.0')).default;
} catch {
    // Not available (Wayland-only systems); that is fine.
}

function log(message) {
    print(`[website-background renderer] ${message}`);
}

function normalizeUrl(raw) {
    const url = raw.trim();
    if (!url)
        return '';
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url) && !/^localhost(:|$)/i.test(url))
        return url;
    if (url.startsWith('/'))
        return `file://${url}`;
    if (/^(localhost|127\.|\[::1\])/i.test(url))
        return `http://${url}`;
    return `https://${url}`;
}

function isLocalUrl(url) {
    if (/^(file|about|data):/i.test(url))
        return true;
    try {
        const host = GLib.Uri.parse(url, GLib.UriFlags.NONE).get_host() ?? '';
        return host === 'localhost' || host === '::1' || host.startsWith('127.');
    } catch {
        return false;
    }
}

class Renderer {
    constructor(schemaDir) {
        const source = Gio.SettingsSchemaSource.new_from_directory(
            schemaDir, Gio.SettingsSchemaSource.get_default(), false);
        this._settings = new Gio.Settings({
            settings_schema: source.lookup(SCHEMA_ID, false),
        });

        this._url = '';
        this._loaded = false;
        this._failed = false;
        this._cancelled = false;
        this._retryId = 0;
        this._refreshId = 0;
        this._timeoutId = 0;

        this._app = new Gtk.Application({
            application_id: APP_ID,
            flags: Gio.ApplicationFlags.ALLOW_REPLACEMENT | Gio.ApplicationFlags.REPLACE,
        });
        this._app.connect('activate', () => this._onActivate());

        const reload = new Gio.SimpleAction({name: 'reload'});
        reload.connect('activate', () => this._load());
        this._app.add_action(reload);

        const signIn = new Gio.SimpleAction({name: 'sign-in'});
        signIn.connect('activate', () => this._openSignInWindow());
        this._app.add_action(signIn);
    }

    run() {
        return this._app.run([]);
    }

    _onActivate() {
        if (this._window)
            return;

        // Keep running while the window is hidden.
        this._app.hold();

        // One on-disk session shared by the background page and the sign-in
        // window, so that a login survives restarts.
        const dataDir = GLib.build_filenamev([GLib.get_user_data_dir(), 'website-background']);
        const cacheDir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'website-background']);
        GLib.mkdir_with_parents(dataDir, 0o700);
        this._session = WebKit.NetworkSession.new(dataDir, cacheDir);
        this._session.get_cookie_manager().set_persistent_storage(
            GLib.build_filenamev([dataDir, 'cookies.sqlite']),
            WebKit.CookiePersistentStorage.SQLITE);

        this._webView = new WebKit.WebView({
            network_session: this._session,
            can_target: false,
            focusable: false,
        });
        this._webView.set_is_muted(this._settings.get_boolean('mute-audio'));
        this._webView.connect('load-changed', (_view, event) => this._onLoadChanged(event));
        this._webView.connect('load-failed', (_view, _event, uri, error) => {
            if (error.matches(WebKit.NetworkError, WebKit.NetworkError.CANCELLED)) {
                // A superseded or stopped load; its FINISHED event means nothing.
                this._cancelled = true;
                return false;
            }
            log(`Failed to load ${uri}: ${error.message}`);
            this._failed = true;
            return true;
        });
        this._webView.connect('load-failed-with-tls-errors', (_view, uri) => {
            log(`TLS errors while loading ${uri}`);
            this._failed = true;
            return true;
        });
        this._webView.connect('web-process-terminated', () => {
            log('Web process terminated');
            this._onFailure();
        });
        // Never let the page open extra windows or permission prompts.
        this._webView.connect('create', () => null);
        this._webView.connect('permission-request', (_view, request) => {
            request.deny();
            return true;
        });
        this._webView.connect('script-dialog', () => true);

        const [width, height] = this._getMonitorSize();
        this._window = new Gtk.Window({
            application: this._app,
            title: WINDOW_TITLE,
            decorated: false,
            resizable: true,
            focusable: false,
            can_focus: false,
            focus_on_click: false,
            default_width: width,
            default_height: height,
            child: this._webView,
        });
        this._window.connect('realize', () => this._onRealize());
        this._window.connect('close-request', () => true);

        this._settings.connect('changed::url', () => this._load());
        this._settings.connect('changed::mute-audio', () =>
            this._webView.set_is_muted(this._settings.get_boolean('mute-audio')));
        this._settings.connect('changed::auto-retry', () => {
            if (this._settings.get_boolean('auto-retry') && !this._loaded)
                this._load();
            else
                this._clearRetry();
        });
        this._settings.connect('changed::refresh-interval', () => this._scheduleRefresh());

        this._network = Gio.NetworkMonitor.get_default();
        this._network.connect('network-changed', () => this._onNetworkChanged());

        this._load();
    }

    // A normal, interactive window on the same session. It is deliberately not
    // attached to the Gtk.Application, so the shell extension does not mistake
    // it for the background window.
    _openSignInWindow() {
        if (this._signInWindow) {
            this._signInWindow.present();
            return;
        }

        const url = normalizeUrl(this._settings.get_string('url'));
        if (!url)
            return;

        const view = new WebKit.WebView({network_session: this._session});
        // Keep pop-ups (e.g. single sign-on) inside this window.
        view.connect('create', (_view, action) => {
            view.load_request(action.get_request());
            return null;
        });

        const window = new Gtk.Window({
            title: SIGN_IN_TITLE,
            default_width: 1100,
            default_height: 800,
            child: view,
        });
        view.connect('notify::title', () => {
            window.title = view.title ? `${SIGN_IN_TITLE} (${view.title})` : SIGN_IN_TITLE;
        });
        window.connect('close-request', () => {
            this._signInWindow = null;
            // Pick up the new login in the background page.
            this._load();
            return false;
        });

        this._signInWindow = window;
        view.load_uri(url);
        window.present();
    }

    _getMonitorSize() {
        const monitor = Gdk.Display.get_default()?.get_monitors().get_item(0);
        if (!monitor)
            return [1920, 1080];
        const geometry = monitor.get_geometry();
        return [geometry.width, geometry.height];
    }

    _onRealize() {
        const surface = this._window.get_surface();

        // Clicks must reach the desktop, never the page.
        try {
            surface.set_input_region(new Cairo.Region());
        } catch (e) {
            log(`Could not set input region: ${e.message}`);
        }

        if (GdkX11 && surface instanceof GdkX11.X11Surface) {
            surface.set_skip_taskbar_hint(true);
            surface.set_skip_pager_hint(true);
        }
    }

    get _online() {
        return this._network.get_network_available();
    }

    _load() {
        this._clearRetry();
        this._clearTimeout();

        this._url = normalizeUrl(this._settings.get_string('url'));
        this._loaded = false;
        this._failed = false;

        if (!this._url) {
            this._hide();
            this._webView.stop_loading();
            return;
        }

        if (!isLocalUrl(this._url) && !this._online) {
            log('Offline, waiting for the network');
            this._hide();
            return;
        }

        log(`Loading ${this._url}`);
        this._timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, LOAD_TIMEOUT_SECONDS, () => {
            this._timeoutId = 0;
            log('Load timed out');
            this._webView.stop_loading();
            this._onFailure();
            return GLib.SOURCE_REMOVE;
        });
        this._webView.load_uri(this._url);
    }

    _onLoadChanged(event) {
        if (event !== WebKit.LoadEvent.FINISHED)
            return;

        if (this._cancelled) {
            this._cancelled = false;
            return;
        }

        // WebKit silently lands on about:blank for URLs it refuses to load
        // (e.g. restricted ports).
        const blocked = !this._failed &&
            this._webView.uri === 'about:blank' && this._url !== 'about:blank';
        if (blocked)
            log(`${this._url} was blocked by WebKit`);

        if (this._failed || blocked)
            this._onFailure();
        else if (this._url)
            this._onSuccess();
    }

    _onSuccess() {
        this._clearRetry();
        this._clearTimeout();
        this._loaded = true;
        this._failed = false;

        if (isLocalUrl(this._url) || this._online)
            this._show();
        this._scheduleRefresh();
    }

    _onFailure() {
        this._clearTimeout();
        this._loaded = false;
        this._failed = false;
        this._hide();
        this._scheduleRefresh();

        if (!this._settings.get_boolean('auto-retry') || this._retryId)
            return;

        const interval = this._settings.get_int('retry-interval');
        log(`Retrying in ${interval}s`);
        this._retryId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, interval, () => {
            this._retryId = 0;
            this._load();
            return GLib.SOURCE_REMOVE;
        });
    }

    _onNetworkChanged() {
        if (!this._url || isLocalUrl(this._url))
            return;

        if (!this._online) {
            log('Network lost, showing the normal wallpaper');
            this._hide();
        } else if (this._loaded) {
            this._show();
        } else if (this._settings.get_boolean('auto-retry') && !this._timeoutId) {
            this._load();
        }
    }

    _scheduleRefresh() {
        if (this._refreshId) {
            GLib.source_remove(this._refreshId);
            this._refreshId = 0;
        }

        const minutes = this._settings.get_int('refresh-interval');
        if (minutes <= 0 || !this._loaded)
            return;

        this._refreshId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, minutes * 60, () => {
            this._refreshId = 0;
            this._load();
            return GLib.SOURCE_REMOVE;
        });
    }

    _clearRetry() {
        if (this._retryId) {
            GLib.source_remove(this._retryId);
            this._retryId = 0;
        }
    }

    _clearTimeout() {
        if (this._timeoutId) {
            GLib.source_remove(this._timeoutId);
            this._timeoutId = 0;
        }
    }

    _show() {
        if (!this._window.get_visible())
            this._window.present();
    }

    _hide() {
        if (this._window.get_visible())
            this._window.set_visible(false);
    }
}

const schemaDir = ARGV[0];
if (!schemaDir) {
    printerr('Usage: gjs -m renderer.js <schema-dir>');
    System.exit(1);
}

System.exit(new Renderer(schemaDir).run());
