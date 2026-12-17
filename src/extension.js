// SPDX-License-Identifier: GPL-2.0-or-later
//
// Transparent Panel
//
// Makes the top bar transparent when the wallpaper behind it provides enough
// contrast for the panel text, and opaque again when it does not or when a
// window is close to the panel.
//
// This is an adaptation, packaged as an extension, of the transparent panel
// implemented by Jonas Dreßler for GNOME Shell (gnome-shell!2961, with
// contributions by Alexander Mikhaylenko and Adrian Vovk). The logic below is
// ported from js/ui/panel.js of that merge request. All credit for the
// feature goes to its original authors; this extension only exists until the
// feature is merged into GNOME Shell.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {BackgroundAnalyzer} from './backgroundAnalyzer.js';

// Width of the area checked at the left of the panel. The left box of the
// panel changes its size too often, so a fixed width is used there.
const BACKGROUND_CHECK_AREA_WIDTH = 300;

// Distance from the panel, in logical pixels, at which a window makes the
// panel opaque
const WINDOW_NEAR_DISTANCE = 5;

// Delay before re-analyzing the wallpaper after it changed, to coalesce the
// frequent updates of blending slideshows
const ANALYZE_DELAY_MS = 250;

// Delay before re-evaluating the panel after its layout changed
const EVALUATE_DELAY_MS = 100;

const STYLE_TRANSPARENT = 'transparent-panel';
const STYLE_ON_DARK = 'transparent-panel-on-dark';
const STYLE_ON_BRIGHT = 'transparent-panel-on-bright';

class PanelTransparency {
    constructor() {
        this._panel = Main.panel;
        this._analyzer = new BackgroundAnalyzer();
        this._areaAnalyzer = null;
        this._analyzedStripHeight = 0;
        this._cancellable = null;

        this._bgManager = null;
        this._background = null;
        this._backgroundState = null;

        this._inOverview = Main.overview.visible;
        this._windowNear = false;
        this._trackedActors = new Set();
        this._sourceIds = new Set();
        this._analyzeId = 0;
        this._evaluateId = 0;
        this._connectId = 0;

        Main.overview.connectObject(
            'showing', () => {
                this._inOverview = true;
                this._sync();
            },
            'hiding', () => {
                this._inOverview = false;
                this._updateWindowNearState();
                this._sync();
            }, this);

        Main.layoutManager.connectObject(
            'monitors-changed', () => this._queueConnectBackground(),
            'startup-complete', () => this._queueConnectBackground(),
            this);

        St.Settings.get().connectObject('notify::high-contrast',
            () => this._sync(), this);

        global.display.connectObject('window-created',
            (display, metaWindow) => this._onWindowCreated(metaWindow), this);
        global.window_manager.connectObject('switch-workspace',
            () => this._updateWindowNearState(), this);

        for (const actor of global.get_window_actors())
            this._trackWindowActor(actor);

        // The checked areas depend on the panel layout
        for (const actor of [this._panel, this._panel._centerBox, this._panel._rightBox]) {
            actor?.connectObject('notify::allocation',
                () => this._queueEvaluate(), this);
        }

        this._connectBackground();
        this._updateWindowNearState();
    }

    destroy() {
        this._cancellable?.cancel();
        this._cancellable = null;

        for (const id of [this._analyzeId, this._evaluateId, this._connectId, ...this._sourceIds]) {
            if (id)
                GLib.source_remove(id);
        }
        this._sourceIds.clear();
        this._analyzeId = this._evaluateId = this._connectId = 0;

        Main.overview.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        St.Settings.get().disconnectObject(this);
        global.display.disconnectObject(this);
        global.window_manager.disconnectObject(this);
        for (const actor of [this._panel, this._panel._centerBox, this._panel._rightBox])
            actor?.disconnectObject(this);

        for (const actor of this._trackedActors)
            actor.disconnectObject(this);
        this._trackedActors.clear();

        this._bgManager?.disconnectObject(this);
        this._bgManager = null;
        this._background?.disconnectObject(this);
        this._background = null;

        this._analyzer.destroy();
        this._analyzer = null;
        this._areaAnalyzer = null;

        this._setStyle(null);
        this._panel = null;
    }

    _setStyle(onBright) {
        const transparent = onBright !== null;

        if (transparent)
            this._panel.add_style_class_name(STYLE_TRANSPARENT);
        else
            this._panel.remove_style_class_name(STYLE_TRANSPARENT);

        if (transparent && onBright)
            this._panel.add_style_class_name(STYLE_ON_BRIGHT);
        else
            this._panel.remove_style_class_name(STYLE_ON_BRIGHT);

        if (transparent && !onBright)
            this._panel.add_style_class_name(STYLE_ON_DARK);
        else
            this._panel.remove_style_class_name(STYLE_ON_DARK);
    }

    _sync() {
        const state = this._backgroundState;

        // The overview, lock and login screens have their own panel styles.
        // Like in gnome-shell!2961, the panel is only transparent on
        // backgrounds that are notably dark or bright and not noisy.
        const transparent =
            !this._inOverview &&
            !this._windowNear &&
            !St.Settings.get().high_contrast &&
            state !== null &&
            !state.noisy &&
            (state.dark || state.bright);

        this._setStyle(transparent ? state.bright : null);
    }

    // Background tracking

    _queueConnectBackground() {
        // Let the layout manager recreate its background managers first
        if (this._connectId)
            return;

        this._connectId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._connectId = 0;
            this._connectBackground();
            return GLib.SOURCE_REMOVE;
        });
        GLib.Source.set_name_by_id(this._connectId,
            '[transparent-panel] connectBackground');
    }

    _connectBackground() {
        this._bgManager?.disconnectObject(this);

        const {primaryIndex} = Main.layoutManager;
        this._bgManager = Main.layoutManager._bgManagers?.[primaryIndex] ?? null;

        this._bgManager?.connectObject(
            'changed', () => {
                // The wallpaper itself changed, its file may have been
                // modified in place
                this._analyzer.clearCache();
                this._onBackgroundChanged();
            },
            'loaded', () => this._onBackgroundChanged(),
            this);

        this._onBackgroundChanged();
    }

    _onBackgroundChanged() {
        const background =
            this._bgManager?.backgroundActor?.content?.background ?? null;

        if (background !== this._background) {
            this._background?.disconnectObject(this);
            this._background = background;

            // Emitted when a slideshow moves on to new images
            this._background?.connectObject('changed',
                () => this._queueAnalyze(), this);
        }

        this._queueAnalyze();
    }

    _queueAnalyze() {
        if (this._analyzeId)
            GLib.source_remove(this._analyzeId);

        this._analyzeId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ANALYZE_DELAY_MS, () => {
            this._analyzeId = 0;
            this._analyze().catch(logError);
            return GLib.SOURCE_REMOVE;
        });
        GLib.Source.set_name_by_id(this._analyzeId,
            '[transparent-panel] analyze');
    }

    _getStripHeight() {
        // The panel area is checked with a slightly bigger height to factor
        // in sudden color changes right beneath the panel
        return Math.ceil(this._panel.height * 1.2) + 1;
    }

    async _analyze() {
        this._cancellable?.cancel();
        const cancellable = new Gio.Cancellable();
        this._cancellable = cancellable;

        const monitor = Main.layoutManager.primaryMonitor;
        const stripHeight = this._getStripHeight();

        let areaAnalyzer = null;
        if (monitor && this._background && this._panel.height > 0) {
            try {
                areaAnalyzer = await this._analyzer.analyze(this._background,
                    monitor, stripHeight, cancellable);
            } catch (e) {
                if (cancellable.is_cancelled())
                    return;
                console.warn(`Transparent Panel: Failed to analyze the wallpaper: ${e.message}`);
            }
        }

        if (cancellable.is_cancelled())
            return;

        this._cancellable = null;
        this._areaAnalyzer = areaAnalyzer;
        this._analyzedStripHeight = stripHeight;
        this._evaluate();
    }

    _queueEvaluate() {
        if (this._evaluateId)
            return;

        this._evaluateId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, EVALUATE_DELAY_MS, () => {
            this._evaluateId = 0;
            this._evaluate();
            return GLib.SOURCE_REMOVE;
        });
        GLib.Source.set_name_by_id(this._evaluateId,
            '[transparent-panel] evaluate');
    }

    _evaluate() {
        if (this._getStripHeight() > this._analyzedStripHeight &&
            this._panel.height > 0) {
            // The panel grew past the analyzed area
            this._queueAnalyze();
            return;
        }

        this._backgroundState = this._computeBackgroundState();
        this._updateWindowNearState();
        this._sync();
    }

    _computeBackgroundState() {
        const analyzer = this._areaAnalyzer;
        const monitor = Main.layoutManager.primaryMonitor;

        // Always assume the background is noisy if it can't be checked
        const noisy = {noisy: true, dark: false, bright: false};
        if (!analyzer || !monitor)
            return noisy;

        // Coordinates relative to the monitor. The panel sits at the top of
        // the primary monitor; its vertical position is not read from the
        // actor since it is animated during startup.
        const panelX = this._panel.get_transformed_position()[0] - monitor.x;
        const panelWidth = this._panel.width;
        const panelHeight = this._panel.height;

        if (panelWidth <= 0 || panelHeight <= 0)
            return noisy;

        const characteristics = analyzer.getCharacteristicsForArea(
            panelX, 0, panelWidth, Math.trunc(panelHeight * 1.2));

        if (!characteristics.success)
            return noisy;

        let bgIsNoisy = characteristics.areaIsNoisy;

        // Additionally, check the areas where widgets are most likely to be
        // in, we want to have a stricter check for noisy wallpapers in these
        // areas.
        const additionalCheckAreas = [{x: panelX, width: BACKGROUND_CHECK_AREA_WIDTH}];
        for (const box of [this._panel._centerBox, this._panel._rightBox]) {
            if (!box || box.width <= 0)
                continue;
            additionalCheckAreas.push({
                x: box.get_transformed_position()[0] - monitor.x,
                width: box.width,
            });
        }

        for (const area of additionalCheckAreas) {
            const x = Math.max(area.x, panelX);
            const width = Math.min(area.x + area.width, panelX + panelWidth) - x;
            if (width <= 0)
                continue;

            const boxCharacteristics = analyzer.getCharacteristicsForArea(
                x, 0, width, panelHeight);

            if (!boxCharacteristics.success)
                continue;

            bgIsNoisy ||= boxCharacteristics.areaIsNoisy;

            // In case one area should have the opposite text color of the
            // color we decided to use, always call the image noisy.
            bgIsNoisy ||=
                characteristics.areaIsBright !== boxCharacteristics.areaIsBright &&
                Math.abs(characteristics.measured.meanLuminance -
                         boxCharacteristics.measured.meanLuminance) > 15;
        }

        return {
            noisy: bgIsNoisy,
            dark: characteristics.areaIsDark,
            bright: characteristics.areaIsBright,
        };
    }

    // Window tracking

    _onWindowCreated(metaWindow) {
        const actor = metaWindow.get_compositor_private();
        if (actor) {
            this._trackWindowActor(actor);
            return;
        }

        // The actor is not always available yet when the window is created
        // (https://gitlab.gnome.org/GNOME/mutter/issues/156)
        const id = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._sourceIds.delete(id);
            const windowActor = metaWindow.get_compositor_private();
            if (windowActor)
                this._trackWindowActor(windowActor);
            return GLib.SOURCE_REMOVE;
        });
        GLib.Source.set_name_by_id(id, '[transparent-panel] trackWindow');
        this._sourceIds.add(id);
    }

    _trackWindowActor(actor) {
        if (this._trackedActors.has(actor))
            return;

        this._trackedActors.add(actor);
        actor.connectObject(
            'notify::allocation', () => this._updateWindowNearState(),
            'notify::visible', () => this._updateWindowNearState(),
            'destroy', () => {
                this._trackedActors.delete(actor);
                this._updateWindowNearState();
            }, this);

        this._updateWindowNearState();
    }

    _updateWindowNearState() {
        // Windows opened from the overview might be placed near the panel,
        // but the style should only be updated once the overview is hidden.
        if (this._inOverview)
            return;

        // Get all the windows in the active workspace that are in the
        // primary monitor and visible
        const activeWorkspace = global.workspace_manager.get_active_workspace();
        const windows = activeWorkspace.list_windows().filter(metaWindow => {
            return metaWindow.is_on_primary_monitor() &&
                   metaWindow.showing_on_its_workspace() &&
                   metaWindow.get_window_type() !== Meta.WindowType.DESKTOP;
        });

        // Check if at least one window is near enough to the panel
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;

        // The panel is animated in during startup, so its position is taken
        // from the monitor rather than from the actor
        const panelBottom = monitor.y + this._panel.height;
        const scaleFactor = St.ThemeContext.get_for_stage(global.stage).scale_factor;

        const windowNear = windows.some(metaWindow => {
            const verticalPosition = metaWindow.get_frame_rect().y;
            return verticalPosition < panelBottom + WINDOW_NEAR_DISTANCE * scaleFactor;
        });

        if (windowNear === this._windowNear)
            return;

        this._windowNear = windowNear;
        this._sync();
    }
}

export default class TransparentPanelExtension extends Extension {
    enable() {
        this._transparency = new PanelTransparency();
    }

    disable() {
        this._transparency.destroy();
        this._transparency = null;
    }
}
