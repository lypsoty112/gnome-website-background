import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Background from 'resource:///org/gnome/shell/ui/background.js';
import * as Workspace from 'resource:///org/gnome/shell/ui/workspace.js';
import * as WorkspaceThumbnail from 'resource:///org/gnome/shell/ui/workspaceThumbnail.js';
import {Extension, InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';

const RENDERER_APP_ID = 'io.github.lypsoty112.WebsiteBackground.Renderer';
const RENDERER_TITLE = '@website-background-renderer';
const FADE_DURATION = 400;
const RESPAWN_DELAY_SECONDS = 3;
const MAX_QUICK_CRASHES = 5;

// Survives disable()/enable() cycles (e.g. the lock screen) so that "auto
// start" is only applied once per session.
let sessionInitialized = false;

// Mutter skips its occlusion culling for actors that have an effect. The
// renderer window is painted through clones at other positions and scales, so
// regions culled for the real window would show up as holes in the clones.
const NoCullEffect = GObject.registerClass(
    class WebsiteBackgroundNoCullEffect extends Clutter.Effect {});

function isRendererWindow(metaWindow) {
    return metaWindow?.get_gtk_application_id() === RENDERER_APP_ID ||
        metaWindow?.get_title() === RENDERER_TITLE;
}

/**
 * Allocates its children (clones of the renderer window) so that they cover
 * the container while keeping the aspect ratio of the cloned window.
 */
const CoverLayout = GObject.registerClass(
    class WebsiteBackgroundCoverLayout extends Clutter.LayoutManager {
        vfunc_get_preferred_width() {
            return [0, 0];
        }

        vfunc_get_preferred_height() {
            return [0, 0];
        }

        vfunc_allocate(container, box) {
            const [width, height] = box.get_size();

            for (const child of container.get_children()) {
                const [sourceWidth, sourceHeight] = child.source?.get_size() ?? [0, 0];
                const childBox = new Clutter.ActorBox();

                if (sourceWidth > 0 && sourceHeight > 0) {
                    const scale = Math.max(width / sourceWidth, height / sourceHeight);
                    const childWidth = Math.round(sourceWidth * scale);
                    const childHeight = Math.round(sourceHeight * scale);
                    childBox.set_origin(
                        Math.round((width - childWidth) / 2),
                        Math.round((height - childHeight) / 2));
                    childBox.set_size(childWidth, childHeight);
                }
                child.allocate(childBox);
            }
        }
    });

/**
 * Paints a clone of the renderer window on top of one background actor,
 * scaled to cover it.
 */
class BackgroundLayer {
    constructor(backgroundActor, onDestroy) {
        this._source = null;
        this._sourceSignals = [];

        this._container = new Clutter.Actor({
            layout_manager: new CoverLayout(),
            clip_to_allocation: true,
            x_expand: true,
            y_expand: true,
            opacity: 0,
        });
        this._clone = new Clutter.Clone();
        this._container.add_child(this._clone);
        this._container.connect('destroy', () => {
            this._disconnectSource();
            this._container = null;
            onDestroy(this);
        });

        backgroundActor.layout_manager = new Clutter.BinLayout();
        backgroundActor.add_child(this._container);
    }

    setSource(windowActor, animate = true) {
        if (!this._container || this._source === windowActor)
            return;

        this._disconnectSource();
        this._source = windowActor;
        this._container.remove_all_transitions();

        if (!windowActor) {
            this._clone.set_source(null);
            this._container.opacity = 0;
            return;
        }

        this._clone.set_source(windowActor);
        const relayout = () => this._container?.queue_relayout();
        this._sourceSignals = [
            windowActor.connect('notify::width', relayout),
            windowActor.connect('notify::height', relayout),
        ];
        relayout();

        if (animate) {
            this._container.ease({
                opacity: 255,
                duration: FADE_DURATION,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        } else {
            this._container.opacity = 255;
        }
    }

    _disconnectSource() {
        for (const id of this._sourceSignals)
            this._source.disconnect(id);
        this._sourceSignals = [];
        this._source = null;
    }

    destroy() {
        this._container?.destroy();
    }
}

export default class WebsiteBackgroundExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._layers = new Set();
        this._window = null;
        this._windowSignals = [];
        this._actor = null;
        this._actorDestroyId = 0;
        this._process = null;
        this._respawnId = 0;
        this._quickCrashes = 0;

        if (!sessionInitialized) {
            sessionInitialized = true;
            const autoStart = this._settings.get_boolean('auto-start');
            if (this._settings.get_boolean('active') !== autoStart)
                this._settings.set_boolean('active', autoStart);
        }

        this._injectionManager = new InjectionManager();
        const extension = this;

        // Every background actor (desktop, overview, workspace thumbnails)
        // gets a layer that can show the website.
        this._injectionManager.overrideMethod(
            Background.BackgroundManager.prototype, '_createBackgroundActor',
            original => function (...args) {
                const backgroundActor = original.apply(this, args);
                extension._addLayer(backgroundActor);
                return backgroundActor;
            });

        // Keep the renderer window out of the overview, the workspace
        // thumbnails and Alt+Tab.
        for (const proto of [
            Workspace.Workspace.prototype,
            WorkspaceThumbnail.WorkspaceThumbnail.prototype,
        ]) {
            this._injectionManager.overrideMethod(proto, '_isOverviewWindow',
                original => function (window, ...args) {
                    const metaWindow = window?.get_meta_window?.() ?? window;
                    if (isRendererWindow(metaWindow))
                        return false;
                    return original.call(this, window, ...args);
                });
        }
        this._injectionManager.overrideMethod(Meta.Display.prototype, 'get_tab_list',
            original => function (...args) {
                return original.apply(this, args).filter(w => !isRendererWindow(w));
            });

        this._displaySignals = [
            global.display.connect('window-created', (_display, metaWindow) =>
                this._onWindowCreated(metaWindow)),
            global.display.connect('notify::focus-window', () => this._onFocusChanged()),
        ];
        this._monitorsChangedId = Main.layoutManager.connect('monitors-changed',
            () => this._placeWindow());

        Main.wm.addKeybinding('toggle-shortcut', this._settings,
            Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
            () => this._settings.set_boolean('active', !this._settings.get_boolean('active')));

        this._activeChangedId = this._settings.connect('changed::active', () => this._sync());

        Main.layoutManager._updateBackgrounds();

        for (const actor of global.get_window_actors())
            this._onWindowCreated(actor.meta_window);

        this._sync();
    }

    disable() {
        Main.wm.removeKeybinding('toggle-shortcut');

        this._settings.disconnect(this._activeChangedId);
        for (const id of this._displaySignals)
            global.display.disconnect(id);
        Main.layoutManager.disconnect(this._monitorsChangedId);

        this._stopRenderer();
        this._setWindow(null);

        this._injectionManager.clear();
        this._injectionManager = null;

        for (const layer of [...this._layers])
            layer.destroy();
        this._layers = null;
        this._settings = null;
    }

    // Renderer process -------------------------------------------------------

    _sync() {
        if (this._settings.get_boolean('active')) {
            this._quickCrashes = 0;
            this._startRenderer();
        } else {
            this._stopRenderer();
        }
    }

    _startRenderer() {
        if (this._process)
            return;
        this._clearRespawn();

        const script = this.dir.get_child('renderer').get_child('renderer.js').get_path();
        const schemaDir = this.dir.get_child('schemas').get_path();

        let process;
        try {
            process = Gio.Subprocess.new(['gjs', '-m', script, schemaDir],
                Gio.SubprocessFlags.NONE);
        } catch (e) {
            console.error(`[website-background] Could not start the renderer: ${e.message}`);
            return;
        }

        const startTime = GLib.get_monotonic_time();
        this._process = process;
        process.wait_async(null, (proc, result) => {
            try {
                proc.wait_finish(result);
            } catch (e) {
                console.error(`[website-background] ${e.message}`);
            }

            if (this._process !== proc)
                return;
            this._process = null;

            // The renderer died on its own: bring it back, unless it keeps
            // crashing right after start.
            const ranSeconds = (GLib.get_monotonic_time() - startTime) / 1e6;
            this._quickCrashes = ranSeconds < 10 ? this._quickCrashes + 1 : 0;
            if (this._quickCrashes >= MAX_QUICK_CRASHES) {
                console.error('[website-background] The renderer keeps crashing, giving up');
                return;
            }
            this._respawnId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT,
                RESPAWN_DELAY_SECONDS, () => {
                    this._respawnId = 0;
                    if (this._settings?.get_boolean('active'))
                        this._startRenderer();
                    return GLib.SOURCE_REMOVE;
                });
        });
    }

    _stopRenderer() {
        this._clearRespawn();
        const process = this._process;
        this._process = null;
        process?.send_signal(15);
    }

    _clearRespawn() {
        if (this._respawnId) {
            GLib.source_remove(this._respawnId);
            this._respawnId = 0;
        }
    }

    // Renderer window --------------------------------------------------------

    _onWindowCreated(metaWindow) {
        if (!metaWindow || metaWindow === this._window)
            return;

        if (isRendererWindow(metaWindow)) {
            this._setWindow(metaWindow);
            return;
        }

        // On Wayland the title and application id may arrive after creation.
        if (metaWindow.get_title() && metaWindow.get_gtk_application_id())
            return;
        const ids = [];
        const check = () => {
            if (!isRendererWindow(metaWindow))
                return;
            ids.forEach(id => metaWindow.disconnect(id));
            ids.length = 0;
            this._setWindow(metaWindow);
        };
        ids.push(
            metaWindow.connect('notify::title', check),
            metaWindow.connect('notify::gtk-application-id', check),
            metaWindow.connect('unmanaged', () => {
                ids.forEach(id => metaWindow.disconnect(id));
                ids.length = 0;
            }));
    }

    _setWindow(metaWindow) {
        if (this._window === metaWindow)
            return;

        if (this._window) {
            for (const id of this._windowSignals)
                this._window.disconnect(id);
        }
        // The opacity pin deliberately stays on the old actor so the window
        // never flashes while it is closing.
        if (this._actor && this._actorDestroyId)
            this._actor.disconnect(this._actorDestroyId);
        this._actorDestroyId = 0;
        this._windowSignals = [];
        this._window = metaWindow;
        this._actor = metaWindow?.get_compositor_private() ?? null;

        if (!metaWindow || !this._actor) {
            this._window = null;
            this._actor = null;
            this._updateLayers();
            return;
        }

        const actor = this._actor;
        // The real window stays mapped (so it keeps rendering) but invisible;
        // only its clones in the background layers are painted. The shell's
        // window-open animation would make it visible again, so pin it.
        actor.opacity = 0;
        actor.add_effect(new NoCullEffect());
        actor.connect('notify::opacity', () => {
            if (actor.opacity !== 0)
                actor.opacity = 0;
        });
        this._actorDestroyId = actor.connect('destroy', () => {
            if (this._actor === actor) {
                this._actorDestroyId = 0;
                this._actor = null;
                this._setWindow(null);
            }
        });
        // Mutter may auto-maximize or re-place the window after it is mapped.
        const replace = () => this._placeWindow();
        this._windowSignals = [
            metaWindow.connect('unmanaged', () => {
                if (this._window === metaWindow)
                    this._setWindow(null);
            }),
            metaWindow.connect('notify::maximized-horizontally', replace),
            metaWindow.connect('notify::maximized-vertically', replace),
            metaWindow.connect('position-changed', replace),
            metaWindow.connect('size-changed', replace),
        ];

        metaWindow.stick();
        metaWindow.lower();
        this._placeWindow();
        this._updateLayers();
        this._onFocusChanged();
    }

    _placeWindow() {
        if (!this._window)
            return;

        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;
        if (this._window.get_maximized())
            this._window.unmaximize(Meta.MaximizeFlags.BOTH);

        const rect = this._window.get_frame_rect();
        if (rect.x === monitor.x && rect.y === monitor.y &&
            rect.width === monitor.width && rect.height === monitor.height)
            return;
        if (this._placing)
            return;
        this._placing = true;
        this._window.move_resize_frame(true,
            monitor.x, monitor.y, monitor.width, monitor.height);
        this._placing = false;
    }

    _onFocusChanged() {
        if (!this._window || global.display.focus_window !== this._window)
            return;

        // The invisible window must never keep keyboard focus.
        const workspace = global.workspace_manager.get_active_workspace();
        const next = global.display.get_tab_list(Meta.TabList.NORMAL, workspace)[0];
        if (next)
            next.activate(global.get_current_time());
        else
            global.stage.set_key_focus(null);
    }

    // Background layers ------------------------------------------------------

    _addLayer(backgroundActor) {
        const layer = new BackgroundLayer(backgroundActor,
            destroyed => this._layers?.delete(destroyed));
        this._layers.add(layer);
        layer.setSource(this._actor ?? null, false);
    }

    _updateLayers() {
        for (const layer of this._layers)
            layer.setSource(this._actor ?? null);
    }
}
