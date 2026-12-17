// SPDX-License-Identifier: GPL-2.0-or-later
//
// Recolors the status icons of the AppIndicator extension (AppIndicator,
// KStatusNotifierItem and legacy XEmbed tray icons) as silhouettes in the
// panel text color, so that full-color icons match the transparent panel.
//
// Symbolic icons already follow the panel text color through CSS; this is for
// the pixmap and legacy icons, which CSS can't recolor.

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';

// Prefix of the AppIndicator extension's entries in Main.panel.statusArea
const INDICATOR_PREFIX = 'appindicator-';

const EFFECT_NAME = 'transparent-panel-silhouette';

// Opacity of the parts of an icon that stand out from the rest of it, such as
// a white glyph on a colored disc. They are cut out of the silhouette, to keep
// the icon recognizable.
const DETAIL_ALPHA = 0.4;

// Luminance difference from the icon's average at which a part starts being
// cut out, and is fully cut out
const DETAIL_START = 0.15;
const DETAIL_END = 0.45;

// Samples per side of the grid the icon's average luminance is computed on
const GRID_SIZE = 12;

// Pixels this close to the text color are left as they are
const TEXT_COLOR_DISTANCE = 0.1;

const f = n => n.toFixed(4);

// Tints an actor with a color, keeping its shape. Parts with about the icon's
// average luminance are opaque, so single-color icons become solid whatever
// their color; parts that stand out are cut out.
const SilhouetteEffect = GObject.registerClass(
class SilhouetteEffect extends Clutter.ShaderEffect {
    _init() {
        super._init();
        this.setColor(new Cogl.Color({red: 255, green: 255, blue: 255, alpha: 255}));
    }

    setColor(color) {
        this.set_uniform_float('tint', 4, [
            color.red / 255, color.green / 255, color.blue / 255, color.alpha / 255,
        ]);
        this.queue_repaint();
    }

    vfunc_get_static_snippet() {
        const decl = `
            uniform vec4 tint;

            // Luminance of a premultiplied color, and whether it counts as
            // part of the icon rather than text-colored content
            float tp_weight(vec4 c, out float l) {
                vec3 rgb = c.a > 0.0 ? c.rgb / c.a : vec3(0.0);
                l = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
                return distance(rgb, tint.rgb) > ${f(TEXT_COLOR_DISTANCE)} ? c.a : 0.0;
            }
        `;
        const src = `
            float l;
            float own = tp_weight(cogl_color_out, l);

            // Symbolic icons and labels are already drawn in the text color
            if (own > 0.0) {
                // Alpha-weighted average luminance of the whole icon
                float sum = 0.0;
                float total = 0.0;
                for (int i = 0; i < ${GRID_SIZE}; i++) {
                    for (int j = 0; j < ${GRID_SIZE}; j++) {
                        vec2 pos = (vec2(float(i), float(j)) + 0.5) / ${f(GRID_SIZE)};
                        float sl;
                        float w = tp_weight(texture2D(cogl_sampler0, pos), sl);
                        sum += w * sl;
                        total += w;
                    }
                }
                float mean = total > 0.0 ? sum / total : l;

                float detail = smoothstep(${f(DETAIL_START)}, ${f(DETAIL_END)}, abs(l - mean));
                float alpha = cogl_color_out.a * mix(1.0, ${f(DETAIL_ALPHA)}, detail) * tint.a;
                cogl_color_out = vec4(tint.rgb * alpha, alpha);
            }
        `;
        return Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, decl, src);
    }
});

export class TrayIconSilhouettes {
    constructor(panel) {
        this._panel = panel;
        this._enabled = false;
        // Indicator button → silhouette effect, on the box holding its icon
        this._indicators = new Map();

        // Indicators are added to and moved between the panel boxes
        this._boxes = [panel._leftBox, panel._centerBox, panel._rightBox]
            .filter(box => box);
        for (const box of this._boxes) {
            box.connectObject(
                'child-added', () => this._sync(),
                'child-removed', () => this._sync(),
                this);
        }
    }

    destroy() {
        for (const box of this._boxes)
            box.disconnectObject(this);
        this._boxes = [];

        this._enabled = false;
        this._sync();
        this._panel = null;
    }

    // Silhouettes are drawn only while enabled. Their color follows the panel
    // text color through the indicators' style.
    setEnabled(enabled) {
        if (enabled === this._enabled)
            return;

        this._enabled = enabled;
        this._sync();
    }

    _getIndicators() {
        return Object.entries(this._panel.statusArea)
            .filter(([key, indicator]) => key.startsWith(INDICATOR_PREFIX) && indicator)
            .map(([, indicator]) => indicator);
    }

    _sync() {
        const current = this._enabled ? new Set(this._getIndicators()) : new Set();

        for (const indicator of this._indicators.keys()) {
            if (!current.has(indicator))
                this._untrack(indicator);
        }

        for (const indicator of current) {
            if (this._indicators.has(indicator))
                this._updateColor(indicator);
            else
                this._track(indicator);
        }
    }

    _track(indicator) {
        // The box holding the icon, along with its overlay icon and label
        const target = indicator.icon?.get_parent() ?? indicator.get_first_child();
        if (!target)
            return;

        const effect = new SilhouetteEffect();
        target.add_effect_with_name(EFFECT_NAME, effect);
        this._indicators.set(indicator, {target, effect});

        // The text color changes with hover and press states
        indicator.connectObject(
            'style-changed', () => this._updateColor(indicator),
            'destroy', () => this._indicators.delete(indicator),
            this);

        this._updateColor(indicator);
    }

    _untrack(indicator) {
        const {target, effect} = this._indicators.get(indicator);
        this._indicators.delete(indicator);

        indicator.disconnectObject(this);
        target.remove_effect(effect);
    }

    _updateColor(indicator) {
        // The style is not computed yet while the indicator is unmapped;
        // style-changed is emitted once it is
        const themeNode = indicator.peek_theme_node();
        if (!themeNode)
            return;

        const {effect} = this._indicators.get(indicator);
        effect.setColor(themeNode.get_foreground_color());
    }
}
