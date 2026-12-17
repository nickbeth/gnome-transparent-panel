// SPDX-License-Identifier: GPL-2.0-or-later
//
// Extends the wallpaper of the overview behind the panel.
//
// In the overview, each workspace shows the wallpaper in a box that covers
// the work area, which stops below the panel. Behind a transparent panel,
// the plain overview background would then show up at once when entering
// the overview, and disappear only when leaving it is over.
//
// gnome-shell!2961 makes the box cover the whole monitor when the overview
// is hidden, in C. Here the wallpaper, which is already laid out behind the
// panel but clipped to the box, has its clip extended up to the top of the
// monitor when the overview is hidden, and back to the box as it is shown.
//
// This is only done when the panel is transparent outside the overview: an
// opaque panel fades out when entering it, and the wallpaper would then show
// up as a gap above the windows.

import Graphene from 'gi://Graphene';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Workspace from 'resource:///org/gnome/shell/ui/workspace.js';

export class OverviewBackground {
    constructor() {
        this._backgrounds = new Set();
        this._enabled = false;

        // Called by each workspace background when it is created and when
        // the work area changes, resetting the clip of the wallpaper. If it
        // is missing, the stock overview is kept.
        this._proto = Workspace.WorkspaceBackground.prototype;
        this._updateRoundedClipBounds = this._proto._updateRoundedClipBounds;
        if (typeof this._updateRoundedClipBounds !== 'function')
            return;

        const self = this;
        this._proto._updateRoundedClipBounds = function () {
            self._updateRoundedClipBounds.call(this);
            self._track(this);
            self._extend(this);
        };
    }

    destroy() {
        if (typeof this._updateRoundedClipBounds === 'function')
            this._proto._updateRoundedClipBounds = this._updateRoundedClipBounds;

        for (const background of this._backgrounds) {
            background.disconnectObject(this);
            background._bin.disconnectObject(this);
            this._reset(background);
        }
        this._backgrounds.clear();
    }

    /**
     * Sets whether the wallpaper is extended behind the panel, that is
     * whether the panel is transparent outside the overview.
     *
     * @param {boolean} enabled whether to extend the wallpaper
     */
    setEnabled(enabled) {
        if (this._enabled === enabled)
            return;

        this._enabled = enabled;
        for (const background of this._backgrounds)
            this._extend(background);
    }

    _track(background) {
        if (this._backgrounds.has(background))
            return;

        this._backgrounds.add(background);

        // The box is laid out again on every step of the overview animation
        background._bin.connectObject('notify::allocation',
            () => this._extend(background), this);
        background.connectObject('destroy',
            () => this._backgrounds.delete(background), this);
    }

    _reset(background) {
        background._bin.remove_clip();
        background._bin.clip_to_allocation = true;
        this._updateRoundedClipBounds.call(background);
    }

    _extend(background) {
        const {_bin: bin, _workarea: workarea} = background;
        const monitor = Main.layoutManager.monitors[background._monitorIndex];
        const content = background._bgManager?.backgroundActor?.content;
        const [binWidth, binHeight] = bin.get_size();

        // Height of the panel above the work area
        const topOffset = monitor ? workarea.y - monitor.y : 0;

        if (!this._enabled || !content || topOffset <= 0 || binHeight <= 0) {
            this._reset(background);
            return;
        }

        // 0 when the overview is hidden, 1 in the window picker and beyond
        const progress = Math.clamp(background._stateAdjustment.value, 0, 1);
        const hidden = 1 - progress;

        // The box shows the work area, scaled: extend it upwards by the part
        // of the panel area that the overview does not cover yet
        const extraHeight = topOffset * (binHeight / workarea.height) * hidden;

        bin.clip_to_allocation = false;
        bin.set_clip(0, -extraHeight, binWidth, binHeight + extraHeight);

        // The rounded corners follow the top of the visible area. The bounds
        // are in wallpaper pixels, relative to the monitor.
        content.set_rounded_clip_bounds(new Graphene.Rect().init(
            workarea.x - monitor.x, topOffset * progress,
            workarea.width, workarea.height + topOffset * hidden));
    }
}
