// SPDX-License-Identifier: GPL-2.0-or-later
//
// Recolors the status icons of the AppIndicator extension (AppIndicator,
// KStatusNotifierItem and legacy XEmbed tray icons) as silhouettes in the
// panel text color, so that full-color icons match the transparent panel.
//
// Symbolic icons already follow the panel text color through CSS; this is for
// the pixmap and legacy icons, which CSS can't recolor.
//
// Also removes the solid background of the legacy icons that have no alpha
// channel, which shows as a square on the transparent panel.

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';

// Prefix of the AppIndicator extension's entries in Main.panel.statusArea
const INDICATOR_PREFIX = 'appindicator-';

const SILHOUETTE_EFFECT_NAME = 'transparent-panel-silhouette';
const KEY_EFFECT_NAME = 'transparent-panel-background-key';

// Position of the samples taken in the corners of a legacy icon, as a fraction
// of its size. Far enough from the edges for the samples not to be blended
// with what is around the icon.
const KEY_CORNER_INSET = 0.12;

// Largest color difference between the corners of a legacy icon for them to
// be taken as its background
const KEY_CORNER_SPREAD = 0.02;

// Color distance from the background at which a pixel of a legacy icon starts
// being opaque, and is fully opaque
const KEY_START = 0.04;
const KEY_END = 0.3;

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

// Draws its actor through a fragment shader snippet, which edits
// cogl_color_out. Clutter.ShaderEffect only takes snippets since GNOME 51, and
// Shell.GLSLEffect, which did before, was removed in 51, so the snippet is
// added here to the pipeline of the offscreen texture on all versions.
const SnippetEffect = GObject.registerClass(
class SnippetEffect extends Clutter.OffscreenEffect {
    _init(params) {
        super._init(params);
        this._uniforms = new Map();
        this._pipeline = null;
    }

    // Returns the snippet of the effect, created once per class so that its
    // shader program is shared
    _getSnippet() {
        const klass = this.constructor;
        if (!Object.hasOwn(klass, '_snippet'))
            klass._snippet = this.createSnippet();
        return klass._snippet;
    }

    // Takes effect on the next paint
    setUniform(name, value) {
        this._uniforms.set(name, value);
    }

    vfunc_paint_target(node, paintContext) {
        // The pipeline is created again along with the offscreen texture
        const pipeline = this.get_pipeline();
        if (pipeline && pipeline !== this._pipeline) {
            pipeline.add_snippet(this._getSnippet());
            this._pipeline = pipeline;
        }

        if (pipeline) {
            for (const [name, value] of this._uniforms) {
                pipeline.set_uniform_float(pipeline.get_uniform_location(name),
                    value.length, 1, value);
            }
        }

        super.vfunc_paint_target(node, paintContext);
    }
});

// Tints an actor with a color, keeping its shape. Parts with about the icon's
// average luminance are opaque, so single-color icons become solid whatever
// their color; parts that stand out are cut out.
const SilhouetteEffect = GObject.registerClass(
class SilhouetteEffect extends SnippetEffect {
    _init() {
        super._init();
        this.setColor(new Cogl.Color({red: 255, green: 255, blue: 255, alpha: 255}));
    }

    setColor(color) {
        this.setUniform('tint', [
            color.red / 255, color.green / 255, color.blue / 255, color.alpha / 255,
        ]);
        this.queue_repaint();
    }

    createSnippet() {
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

// Makes the solid background of a legacy icon transparent. Legacy icons with no
// alpha channel are drawn on the color of the panel at the time the tray was
// set up, and are opaque all over. For those, the background color is read
// from the corners of the icon and keyed out. Icons with an alpha channel have
// transparent corners and are left as they are.
const BackgroundKeyEffect = GObject.registerClass(
class BackgroundKeyEffect extends SnippetEffect {
    vfunc_paint(node, paintContext, flags) {
        // The offscreen texture covers the paint box of the icon, which can be
        // bigger than the icon itself. Pass where the icon is in it.
        const actor = this.get_actor();
        const [hasBox, box] = actor?.get_paint_box() ?? [false, null];
        if (hasBox && box.get_width() > 0 && box.get_height() > 0) {
            const {origin, size} = actor.get_transformed_extents();
            const w = box.get_width();
            const h = box.get_height();
            this.setUniform('content', [
                (origin.x - box.x1) / w,
                (origin.y - box.y1) / h,
                (origin.x + size.width - box.x1) / w,
                (origin.y + size.height - box.y1) / h,
            ]);
        }

        super.vfunc_paint(node, paintContext, flags);
    }

    createSnippet() {
        const inset = f(KEY_CORNER_INSET);
        const decl = `
            uniform vec4 content;

            vec4 tp_corner(float x, float y) {
                vec2 pos = mix(content.xy, content.zw, vec2(x, y));
                return texture2D(cogl_sampler0, pos);
            }
        `;
        const src = `
            vec4 c0 = tp_corner(${inset}, ${inset});
            vec4 c1 = tp_corner(1.0 - ${inset}, ${inset});
            vec4 c2 = tp_corner(${inset}, 1.0 - ${inset});
            vec4 c3 = tp_corner(1.0 - ${inset}, 1.0 - ${inset});

            float opaque = min(min(c0.a, c1.a), min(c2.a, c3.a));
            float spread = max(max(distance(c0.rgb, c1.rgb), distance(c0.rgb, c2.rgb)),
                               distance(c0.rgb, c3.rgb));

            if (opaque > 0.99 && spread < ${f(KEY_CORNER_SPREAD)}) {
                vec3 key = c0.rgb;
                vec4 c = cogl_color_out;
                float alpha = c.a * smoothstep(${f(KEY_START)}, ${f(KEY_END)},
                                               distance(c.rgb / max(c.a, 0.0001), key));

                // Remove the background blended into antialiased edges
                cogl_color_out = vec4(max(c.rgb - (c.a - alpha) * key, 0.0), alpha);
            }
        `;
        return Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, decl, src);
    }
});

export class TrayIcons {
    constructor(panel) {
        this._panel = panel;
        this._transparent = false;
        this._silhouettes = false;
        // Indicator button → {silhouette, key} effects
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

        this._transparent = false;
        this._sync();
        this._panel = null;
    }

    // While the panel is transparent, legacy icons have their background
    // removed, and with silhouettes, all icons are drawn in the panel text
    // color. That color is read from the indicators' style.
    setState(transparent, silhouettes) {
        if (transparent === this._transparent && silhouettes === this._silhouettes)
            return;

        this._transparent = transparent;
        this._silhouettes = silhouettes;
        this._sync();
    }

    _getIndicators() {
        return Object.entries(this._panel.statusArea)
            .filter(([key, indicator]) => key.startsWith(INDICATOR_PREFIX) && indicator)
            .map(([, indicator]) => indicator);
    }

    _sync() {
        const current = this._transparent ? new Set(this._getIndicators()) : new Set();

        for (const indicator of this._indicators.keys()) {
            if (!current.has(indicator))
                this._untrack(indicator);
        }

        for (const indicator of current) {
            if (!this._indicators.has(indicator))
                this._track(indicator);
            this._updateEffects(indicator);
        }
    }

    _track(indicator) {
        this._indicators.set(indicator, {silhouette: null, key: null});

        // The text color changes with hover and press states
        indicator.connectObject(
            'style-changed', () => this._updateColor(indicator),
            'destroy', () => this._indicators.delete(indicator),
            this);
    }

    _untrack(indicator) {
        this._setSilhouette(indicator, false);
        this._setKey(indicator, false);
        this._indicators.delete(indicator);
        indicator.disconnectObject(this);
    }

    _updateEffects(indicator) {
        this._setSilhouette(indicator, this._silhouettes);
        this._setKey(indicator, indicator.icon instanceof Shell.TrayIcon);
        this._updateColor(indicator);
    }

    _setSilhouette(indicator, enabled) {
        const effects = this._indicators.get(indicator);

        // The box holding the icon, along with its overlay icon and label
        const target = indicator.icon?.get_parent() ?? indicator.get_first_child();

        if (enabled && !effects.silhouette && target) {
            effects.silhouette = new SilhouetteEffect();
            target.add_effect_with_name(SILHOUETTE_EFFECT_NAME, effects.silhouette);
        } else if (!enabled && effects.silhouette) {
            effects.silhouette.get_actor()?.remove_effect(effects.silhouette);
            effects.silhouette = null;
        }
    }

    _setKey(indicator, enabled) {
        const effects = this._indicators.get(indicator);
        const target = indicator.icon;

        if (enabled && !effects.key && target) {
            effects.key = new BackgroundKeyEffect();
            target.add_effect_with_name(KEY_EFFECT_NAME, effects.key);
        } else if (!enabled && effects.key) {
            effects.key.get_actor()?.remove_effect(effects.key);
            effects.key = null;
        }
    }

    _updateColor(indicator) {
        const {silhouette} = this._indicators.get(indicator) ?? {};

        // The style is not computed yet while the indicator is unmapped;
        // style-changed is emitted once it is
        const themeNode = indicator.peek_theme_node();
        if (!silhouette || !themeNode)
            return;

        silhouette.setColor(themeNode.get_foreground_color());
    }
}
