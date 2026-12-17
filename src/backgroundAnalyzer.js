// SPDX-License-Identifier: GPL-2.0-or-later
//
// Wallpaper color analysis for the transparent panel.
//
// The transparent panel from gnome-shell!2961 relies on
// meta_background_get_color_info(), an API proposed for mutter in
// mutter!434 (Jonas Dreßler, Benjamin Berg) which never landed. This file
// reimplements that API on the shell side so the feature can work on a
// stock GNOME Shell.
//
// Rather than decoding the wallpaper file again, the strip of the wallpaper
// behind the panel is rendered from the shell's own background actor, so
// it is exactly what is on screen (images in any style, colors, gradients
// and slideshow blends) and is ready as soon as the shell has loaded it.
// Luminance and acutance statistics are then collected in 16x16px tiles by
// a shader, the same way as mutter!434, and only those statistics are read
// back from the GPU.
//
// The acutance thresholds used to detect textured areas are taken unchanged
// from gnome-shell!2961 (js/ui/background.js). Deciding whether text is
// readable on an area is left to panelHeuristic.js.

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const ACUTANCE_NOISY_THRESHOLD = 8;
const ACUTANCE_STD_NOISY_THRESHOLD = 6;

// Size of the tiles the statistics are collected in, in physical pixels
const TILE_SIZE = 16;

// Pixels of the statistics texture holding the statistics of one tile
const PIXELS_PER_TILE = 4;

// Margin that ClutterOffscreenEffect adds above and to the left of an actor
// at integer coordinates, in logical pixels. Its texture is 3 logical pixels
// bigger than the actor in each direction (see
// _clutter_actor_box_enlarge_for_effects() in mutter).
const OFFSCREEN_MARGIN = 2;
const OFFSCREEN_PADDING = 3;

Gio._promisify(Shell.Screenshot, 'composite_to_stream');

/**
 * Describes an area from its luminance and acutance statistics.
 *
 * The luminance range is the mean plus or minus one standard deviation. An
 * area is textured if it has many sharp luminance changes, using the
 * acutance rules of gnome-shell!2961.
 *
 * @param {object} info the statistics of the area
 * @returns {object} the description of the area
 */
function describe(info) {
    const {meanLuminance, luminanceVariance, meanAcutance, acutanceVariance} = info;

    const luminanceStd = Math.sqrt(Math.max(luminanceVariance, 0));
    const acutanceStd = Math.sqrt(Math.max(acutanceVariance, 0));

    const textured =
        meanAcutance > ACUTANCE_NOISY_THRESHOLD ||
        (meanAcutance * 4 > ACUTANCE_NOISY_THRESHOLD &&
         acutanceStd > ACUTANCE_STD_NOISY_THRESHOLD);

    return {
        success: true,
        meanLuminance,
        minLuminance: Math.max(meanLuminance - luminanceStd, 0),
        maxLuminance: Math.min(meanLuminance + luminanceStd, 255),
        textured,
        measured: {
            meanLuminance,
            luminanceStd,
            meanAcutance,
            acutanceStd,
        },
    };
}

// Tells when its actor was painted, which renders the actor into the
// offscreen texture of the effect
const CaptureEffect = GObject.registerClass({
    GTypeName: 'TransparentPanelCaptureEffect',
    Signals: {'painted': {}},
}, class CaptureEffect extends Clutter.OffscreenEffect {
    vfunc_paint(node, paintContext, flags) {
        super.vfunc_paint(node, paintContext, flags);
        this.emit('painted');
    }
});

// Computes the statistics of one tile of the captured strip for each pixel
// of the statistics texture. Luminance uses the weights from
// https://www.w3.org/TR/AERT/#color-contrast and acutance is the mean
// absolute luminance difference to the four neighbouring pixels, both
// computed the same way as in mutter!434. Each statistic is a mean, stored
// as a 16-bit fraction in two color channels; the statistics of a tile are
// spread over the RGB channels of PIXELS_PER_TILE pixels.
const STATS_DECLARATIONS = `
    uniform vec2 tp_texture_size;
    uniform vec2 tp_origin;
    uniform vec2 tp_strip_size;
    uniform vec2 tp_capture_size;
    uniform vec2 tp_output_size;

    float tp_luminance(vec2 p) {
        vec4 c = texture2D(cogl_sampler0, (tp_origin + p + 0.5) / tp_texture_size);
        vec3 rgb = c.a > 0.0 ? c.rgb / c.a : vec3(0.0);
        return floor(dot(floor(rgb * 255.0 + 0.5), vec3(0.299, 0.587, 0.114)));
    }

    void tp_neighbour(float l, vec2 p, inout float a, inout float a2, inout float n) {
        float d = abs(l - tp_luminance(p));
        a += floor(d / 4.0);
        a2 += floor(d * d / 4.0);
        n += 1.0;
    }

    vec2 tp_encode(float v) {
        float q = floor(clamp(v, 0.0, 1.0) * 65535.0 + 0.5);
        float high = floor(q / 256.0);
        return vec2(high, q - high * 256.0) / 255.0;
    }
`;

const STATS_SOURCE = `
    vec2 o = floor(cogl_tex_coord0_in.st * tp_output_size);
    float tile = floor(o.x / ${PIXELS_PER_TILE}.0);
    float part = o.x - tile * ${PIXELS_PER_TILE}.0;
    vec2 base = vec2(tile, o.y) * ${TILE_SIZE}.0;

    float count = 0.0;
    float sum = 0.0;
    float sum2 = 0.0;
    float acutance = 0.0;
    float acutance2 = 0.0;
    float weight = 0.0;

    for (int j = 0; j < ${TILE_SIZE}; j++) {
        for (int i = 0; i < ${TILE_SIZE}; i++) {
            vec2 p = base + vec2(float(i), float(j));
            if (p.x >= tp_strip_size.x || p.y >= tp_strip_size.y)
                continue;

            float l = tp_luminance(p);
            float a = 0.0;
            float a2 = 0.0;
            float n = 0.0;
            if (p.x > 0.0)
                tp_neighbour(l, p - vec2(1.0, 0.0), a, a2, n);
            if (p.x < tp_capture_size.x - 1.0)
                tp_neighbour(l, p + vec2(1.0, 0.0), a, a2, n);
            if (p.y > 0.0)
                tp_neighbour(l, p - vec2(0.0, 1.0), a, a2, n);
            if (p.y < tp_capture_size.y - 1.0)
                tp_neighbour(l, p + vec2(0.0, 1.0), a, a2, n);

            count += 1.0;
            sum += l;
            sum2 += l * l;
            acutance += a;
            acutance2 += a2;
            weight += n / 4.0;
        }
    }

    vec2 meanLuminance = tp_encode(count > 0.0 ? sum / count / 255.0 : 0.0);
    vec2 meanLuminance2 = tp_encode(count > 0.0 ? sum2 / count / 65025.0 : 0.0);
    vec2 meanAcutance = tp_encode(weight > 0.0 ? acutance / weight / 255.0 : 0.0);
    vec2 meanAcutance2 = tp_encode(weight > 0.0 ? acutance2 / weight / 65025.0 : 0.0);
    vec2 meanWeight = tp_encode(count > 0.0 ? weight / count : 0.0);

    vec3 rgb;
    if (part < 1.0)
        rgb = vec3(meanLuminance, meanLuminance2.x);
    else if (part < 2.0)
        rgb = vec3(meanLuminance2.y, meanAcutance);
    else if (part < 3.0)
        rgb = vec3(meanAcutance2, meanWeight.x);
    else
        rgb = vec3(meanWeight.y, 0.0, 0.0);

    cogl_color_out = vec4(rgb, 1.0);
`;

// Position of the high byte of each statistic in the bytes of a tile
const MEAN_LUMINANCE = 0;
const MEAN_LUMINANCE_SQUARES = 2;
const MEAN_ACUTANCE = 4;
const MEAN_ACUTANCE_SQUARES = 6;
const MEAN_WEIGHT = 8;

function cancelledError() {
    return new GLib.Error(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED,
        'Operation was cancelled');
}

/**
 * Per-tile luminance and acutance sums of the captured strip, in physical
 * pixels.
 */
class TileStats {
    constructor(pixels, rowstride, channels, stripWidth, stripHeight) {
        this.tilesX = Math.ceil(stripWidth / TILE_SIZE);
        this.tilesY = Math.ceil(stripHeight / TILE_SIZE);

        const nTiles = this.tilesX * this.tilesY;
        this.luminanceSum = new Float64Array(nTiles);
        this.luminanceSumSquares = new Float64Array(nTiles);
        this.acutanceSum = new Float64Array(nTiles);
        this.acutanceSumSquares = new Float64Array(nTiles);
        this.acutanceWeight = new Float64Array(nTiles);
        this.count = new Float64Array(nTiles);

        for (let ty = 0; ty < this.tilesY; ty++) {
            for (let tx = 0; tx < this.tilesX; tx++) {
                const offset = ty * rowstride + tx * PIXELS_PER_TILE * channels;
                const byte = i => pixels[offset + Math.floor(i / 3) * channels + i % 3];
                const value = i => (byte(i) * 256 + byte(i + 1)) / 65535;

                const width = Math.min(TILE_SIZE, stripWidth - tx * TILE_SIZE);
                const height = Math.min(TILE_SIZE, stripHeight - ty * TILE_SIZE);
                const count = width * height;
                const weight = value(MEAN_WEIGHT) * count;

                const t = tx + ty * this.tilesX;
                this.count[t] = count;
                this.luminanceSum[t] = value(MEAN_LUMINANCE) * 255 * count;
                this.luminanceSumSquares[t] = value(MEAN_LUMINANCE_SQUARES) * 65025 * count;
                this.acutanceSum[t] = value(MEAN_ACUTANCE) * 255 * weight;
                this.acutanceSumSquares[t] = value(MEAN_ACUTANCE_SQUARES) * 65025 * weight;
                this.acutanceWeight[t] = weight;
            }
        }
    }

    query(x, y, width, height) {
        const tx0 = Math.max(Math.floor(x / TILE_SIZE), 0);
        const tx1 = Math.min(Math.ceil((x + width) / TILE_SIZE), this.tilesX);
        const ty0 = Math.max(Math.floor(y / TILE_SIZE), 0);
        const ty1 = Math.min(Math.ceil((y + height) / TILE_SIZE), this.tilesY);

        let luminanceSum = 0, luminanceSumSquares = 0;
        let acutanceSum = 0, acutanceSumSquares = 0;
        let acutanceWeight = 0, count = 0;

        for (let ty = ty0; ty < ty1; ty++) {
            for (let tx = tx0; tx < tx1; tx++) {
                const t = tx + ty * this.tilesX;
                luminanceSum += this.luminanceSum[t];
                luminanceSumSquares += this.luminanceSumSquares[t];
                acutanceSum += this.acutanceSum[t];
                acutanceSumSquares += this.acutanceSumSquares[t];
                acutanceWeight += this.acutanceWeight[t];
                count += this.count[t];
            }
        }

        if (count === 0)
            return null;

        const meanLuminance = luminanceSum / count;
        const meanAcutance = acutanceWeight > 0 ? acutanceSum / acutanceWeight : 0;

        return {
            meanLuminance,
            luminanceVariance: luminanceSumSquares / count - meanLuminance * meanLuminance,
            meanAcutance,
            acutanceVariance: acutanceWeight > 0
                ? acutanceSumSquares / acutanceWeight - meanAcutance * meanAcutance
                : 0,
        };
    }
}

/**
 * Answers area queries on the captured strip, in logical pixels relative to
 * the monitor.
 */
class StripAreaAnalyzer {
    constructor(stats, scale, stripHeight) {
        this._stats = stats;
        this._scale = scale;
        this._stripHeight = stripHeight;
    }

    getCharacteristicsForArea(x, y, width, height) {
        if (y < 0 || y + height > this._stripHeight)
            return {success: false};

        const s = this._scale;
        const info = this._stats.query(x * s, y * s, width * s, height * s);
        return info ? describe(info) : {success: false};
    }
}

export class BackgroundAnalyzer {
    constructor() {
        this._captures = new Set();
    }

    destroy() {
        for (const cancel of [...this._captures])
            cancel();
    }

    /**
     * Prepares an analyzer for the strip at the top of a monitor, as drawn
     * by its background actor.
     *
     * @param {Meta.BackgroundActor} backgroundActor the background actor of
     *   the monitor
     * @param {object} monitor the monitor showing the background
     * @param {number} stripHeight height of the band at the top of the
     *   monitor that will be queried, in logical pixels
     * @param {Gio.Cancellable} [cancellable] a cancellable
     * @returns {Promise<object>} an object with a
     *   getCharacteristicsForArea(x, y, width, height) method, taking
     *   logical coordinates relative to the monitor
     */
    async analyze(backgroundActor, monitor, stripHeight, cancellable = null) {
        stripHeight = Math.min(stripHeight, monitor.height);

        // One more row for the acutance of the bottom row
        const captureHeight = Math.min(stripHeight + 1, monitor.height);
        const {texture, scale} = await this._capture(backgroundActor, monitor,
            captureHeight, cancellable);

        const stats = await this._computeStats(texture, scale,
            monitor.width * scale, stripHeight * scale, captureHeight * scale);

        if (cancellable?.is_cancelled())
            throw cancelledError();

        return new StripAreaAnalyzer(stats, scale, stripHeight);
    }

    _capture(backgroundActor, monitor, height, cancellable) {
        return new Promise((resolve, reject) => {
            if (cancellable?.is_cancelled()) {
                reject(cancelledError());
                return;
            }

            // A copy of the background, clipped to the strip and nearly
            // transparent, below everything else. It has its own content, as
            // the content of the shell's background actor only draws the
            // parts that the window group found visible in the last frame.
            const container = new Clutter.Actor({
                x: monitor.x,
                y: monitor.y,
                width: monitor.width,
                height,
                clip_to_allocation: true,
                opacity: 1,
            });
            const copy = new Meta.BackgroundActor({
                meta_display: global.display,
                monitor: monitor.index,
                width: monitor.width,
                height: monitor.height,
            });
            const {content} = backgroundActor;
            copy.content.set({
                background: content.background,
                vignette: content.vignette,
                vignette_sharpness: content.vignette_sharpness,
                brightness: content.brightness,
            });
            container.add_child(copy);

            const effect = new CaptureEffect();
            container.add_effect(effect);

            let idleId = 0;
            let cancelId = 0;

            const finish = error => {
                if (!this._captures.delete(cancel))
                    return;

                if (idleId)
                    GLib.source_remove(idleId);
                if (cancelId)
                    cancellable.disconnect(cancelId);

                const texture = error ? null : effect.get_texture();
                container.destroy();

                if (error) {
                    reject(error);
                } else if (!texture) {
                    reject(new Error('The wallpaper could not be captured'));
                } else {
                    const scale = Math.round(texture.get_width() /
                        (monitor.width + OFFSCREEN_PADDING));
                    resolve({texture, scale});
                }
            };
            const cancel = () => finish(cancelledError());
            this._captures.add(cancel);

            // The texture is drawn by the paint nodes the effect adds, after
            // its paint vfunc
            effect.connect('painted', () => {
                if (idleId)
                    return;
                idleId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                    idleId = 0;
                    finish(null);
                    return GLib.SOURCE_REMOVE;
                });
            });

            // Not finished from the handler, which may run in the middle of
            // the call to cancel()
            cancelId = cancellable?.connect(() => {
                GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                    cancel();
                    return GLib.SOURCE_REMOVE;
                });
            }) ?? 0;

            Main.layoutManager.uiGroup.insert_child_below(container, null);
        });
    }

    async _computeStats(texture, scale, stripWidth, stripHeight, captureHeight) {
        const tilesX = Math.ceil(stripWidth / TILE_SIZE);
        const tilesY = Math.ceil(stripHeight / TILE_SIZE);
        const outputWidth = tilesX * PIXELS_PER_TILE;
        const outputHeight = tilesY;

        const ctx = global.stage.context.get_backend().get_cogl_context();
        const output = Cogl.Texture2D.new_with_size(ctx, outputWidth, outputHeight);
        const framebuffer = Cogl.Offscreen.new_with_texture(output);
        framebuffer.allocate();
        framebuffer.orthographic(0, 0, outputWidth, outputHeight, -1, 1);

        const pipeline = Cogl.Pipeline.new(ctx);
        pipeline.set_layer_texture(0, texture);
        pipeline.set_layer_filters(0,
            Cogl.PipelineFilter.NEAREST, Cogl.PipelineFilter.NEAREST);
        pipeline.set_blend('RGBA = ADD(SRC_COLOR, 0)');
        pipeline.add_snippet(Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT,
            STATS_DECLARATIONS, STATS_SOURCE));

        const origin = OFFSCREEN_MARGIN * scale;
        const uniforms = {
            tp_texture_size: [texture.get_width(), texture.get_height()],
            tp_origin: [origin, origin],
            tp_strip_size: [stripWidth, stripHeight],
            tp_capture_size: [stripWidth, captureHeight],
            tp_output_size: [outputWidth, outputHeight],
        };
        for (const [name, value] of Object.entries(uniforms)) {
            pipeline.set_uniform_float(pipeline.get_uniform_location(name),
                2, 1, value);
        }

        framebuffer.draw_rectangle(pipeline, 0, 0, outputWidth, outputHeight);

        // Reading the texture back doesn't flush the drawing queued on the
        // framebuffer
        framebuffer.flush();

        // Reads the statistics back, and PNG-encodes them on the side
        const stream = Gio.MemoryOutputStream.new_resizable();
        const pixbuf = await Shell.Screenshot.composite_to_stream(output,
            0, 0, -1, -1, 1, null, 0, 0, 1, stream);
        stream.close(null);

        return new TileStats(pixbuf.get_pixels(), pixbuf.get_rowstride(),
            pixbuf.get_n_channels(), stripWidth, stripHeight);
    }
}
