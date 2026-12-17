// SPDX-License-Identifier: GPL-2.0-or-later
//
// Wallpaper color analysis for the transparent panel.
//
// The transparent panel from gnome-shell!2961 relies on
// meta_background_get_color_info(), an API proposed for mutter in
// mutter!434 (Jonas Dreßler, Benjamin Berg) which never landed. This file
// reimplements that API on the shell side so the feature can work on a
// stock GNOME Shell: the wallpaper is decoded with glycin (the same loader
// GNOME Shell uses), luminance and acutance statistics are collected in
// 16x16px tiles, and areas of the screen are mapped onto the image using the
// same rules mutter uses to draw the background.
//
// The thresholds and the classification logic are taken unchanged from
// gnome-shell!2961 (js/ui/background.js).

import Cogl from 'gi://Cogl';
import GDesktopEnums from 'gi://GDesktopEnums';
import Gio from 'gi://Gio';
import Gly from 'gi://Gly';

const LUMINANCE_DARK_THRESHOLD = 60;
const LUMINANCE_BRIGHT_THRESHOLD = 140;
const LUMINANCE_STD_NOISY_THRESHOLD = 28;
const ACUTANCE_NOISY_THRESHOLD = 8;
const ACUTANCE_STD_NOISY_THRESHOLD = 6;

const STATS_TILE_SIZE = 16;
const STATS_TILE_SHIFT = 4;

// Keep the statistics of a few images around; slideshows blend between two
// images and switching back and forth between wallpapers is common.
const MAX_CACHED_IMAGES = 4;

const PRIMARY_COLOR_KEY = 'primary-color';
const SECONDARY_COLOR_KEY = 'secondary-color';
const COLOR_SHADING_TYPE_KEY = 'color-shading-type';

/**
 * Classifies an area from its luminance and acutance statistics.
 *
 * @param {object} info the statistics of the area
 * @returns {object} the characteristics of the area
 */
function characterize(info) {
    const {meanLuminance, luminanceVariance, meanAcutance, acutanceVariance} = info;

    let areaIsNoisy = false;
    let areaIsDark = false;
    let areaIsBright = false;

    const luminanceStd = Math.sqrt(Math.max(luminanceVariance, 0));
    const acutanceStd = Math.sqrt(Math.max(acutanceVariance, 0));

    if (meanLuminance < LUMINANCE_DARK_THRESHOLD)
        areaIsDark = true;
    else if (meanLuminance > LUMINANCE_BRIGHT_THRESHOLD)
        areaIsBright = true;

    if (meanAcutance > ACUTANCE_NOISY_THRESHOLD ||
        (meanAcutance * 4 > ACUTANCE_NOISY_THRESHOLD &&
         acutanceStd > ACUTANCE_STD_NOISY_THRESHOLD) ||
        luminanceStd > LUMINANCE_STD_NOISY_THRESHOLD ||
        (areaIsDark &&
         meanLuminance + luminanceStd > LUMINANCE_BRIGHT_THRESHOLD) ||
        (areaIsBright &&
         meanLuminance - luminanceStd < LUMINANCE_DARK_THRESHOLD))
        areaIsNoisy = true;

    return {
        success: true,
        areaIsNoisy,
        areaIsDark,
        areaIsBright,
        measured: {
            meanLuminance,
            luminanceStd,
            meanAcutance,
            acutanceStd,
        },
    };
}

/**
 * Per-tile luminance and acutance sums for a horizontal band of an image.
 */
class TileStats {
    constructor(width, rowStart, rowEnd) {
        this.width = width;
        this.rowStart = rowStart;
        this.rowEnd = rowEnd;
        this.tilesX = Math.ceil(width / STATS_TILE_SIZE);
        this.tilesY = Math.ceil(Math.max(rowEnd - rowStart, 0) / STATS_TILE_SIZE);

        const nTiles = this.tilesX * this.tilesY;
        this.luminanceSum = new Float64Array(nTiles);
        this.luminanceSumSquares = new Float64Array(nTiles);
        this.acutanceSum = new Float64Array(nTiles);
        this.acutanceSumSquares = new Float64Array(nTiles);
        this.acutanceWeight = new Float64Array(nTiles);
        this.count = new Float64Array(nTiles);
    }

    covers(rowStart, rowEnd) {
        return rowStart >= this.rowStart && rowEnd <= this.rowEnd;
    }

    query(x, y, width, height) {
        const tx0 = Math.max(Math.floor(x / STATS_TILE_SIZE), 0);
        const tx1 = Math.min(Math.ceil((x + width) / STATS_TILE_SIZE), this.tilesX);
        const ty0 = Math.max(Math.floor((y - this.rowStart) / STATS_TILE_SIZE), 0);
        const ty1 = Math.min(Math.ceil((y + height - this.rowStart) / STATS_TILE_SIZE), this.tilesY);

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
 * Collects tile statistics for the rows [rowStart, rowEnd) of an image.
 *
 * Luminance uses the weights from https://www.w3.org/TR/AERT/#color-contrast
 * and acutance is the mean absolute luminance difference to the four
 * neighbouring pixels, both computed the same way as in mutter!434.
 *
 * @param {Uint8Array} data pixel data, RGB or RGBA with 8 bits per channel
 * @param {number} stride bytes per row
 * @param {number} bpp bytes per pixel
 * @param {number} width image width
 * @param {number} height image height
 * @param {number} rowStart first row to analyze
 * @param {number} rowEnd row after the last one to analyze
 * @returns {TileStats}
 */
function computeTileStats(data, stride, bpp, width, height, rowStart, rowEnd) {
    rowStart = Math.max(Math.floor(rowStart / STATS_TILE_SIZE) * STATS_TILE_SIZE, 0);
    rowEnd = Math.min(Math.ceil(rowEnd / STATS_TILE_SIZE) * STATS_TILE_SIZE, height);

    const stats = new TileStats(width, rowStart, rowEnd);
    if (rowEnd <= rowStart || width <= 0)
        return stats;

    // Luminance of the analyzed rows plus one row above and below for the
    // acutance of the edge rows
    const lumStart = Math.max(rowStart - 1, 0);
    const lumEnd = Math.min(rowEnd + 1, height);
    const lum = new Uint8Array((lumEnd - lumStart) * width);

    for (let y = lumStart; y < lumEnd; y++) {
        let src = y * stride;
        const dst = (y - lumStart) * width;
        for (let x = 0; x < width; x++, src += bpp)
            lum[dst + x] = (0.299 * data[src] + 0.587 * data[src + 1] + 0.114 * data[src + 2]) | 0;
    }

    const {tilesX} = stats;
    for (let y = rowStart; y < rowEnd; y++) {
        const row = (y - lumStart) * width;
        const tileRow = ((y - rowStart) >> STATS_TILE_SHIFT) * tilesX;
        const hasAbove = y > 0;
        const hasBelow = y < height - 1;

        for (let x = 0; x < width; x++) {
            const l = lum[row + x];
            let acutance = 0, acutanceSquares = 0, neighbours = 0, d;

            if (x > 0) {
                d = Math.abs(l - lum[row + x - 1]);
                acutance += d >> 2;
                acutanceSquares += (d * d) >> 2;
                neighbours++;
            }
            if (x < width - 1) {
                d = Math.abs(l - lum[row + x + 1]);
                acutance += d >> 2;
                acutanceSquares += (d * d) >> 2;
                neighbours++;
            }
            if (hasAbove) {
                d = Math.abs(l - lum[row - width + x]);
                acutance += d >> 2;
                acutanceSquares += (d * d) >> 2;
                neighbours++;
            }
            if (hasBelow) {
                d = Math.abs(l - lum[row + width + x]);
                acutance += d >> 2;
                acutanceSquares += (d * d) >> 2;
                neighbours++;
            }

            const t = tileRow + (x >> STATS_TILE_SHIFT);
            stats.luminanceSum[t] += l;
            stats.luminanceSumSquares[t] += l * l;
            stats.acutanceSum[t] += acutance;
            stats.acutanceSumSquares[t] += acutanceSquares;
            stats.acutanceWeight[t] += neighbours / 4;
            stats.count[t]++;
        }
    }

    return stats;
}

/**
 * Returns where a texture is drawn on a monitor, in physical pixels relative
 * to the monitor, mirroring get_texture_area() in mutter's meta-background.c.
 *
 * @param {number} style a GDesktopEnums.BackgroundStyle
 * @param {object} monitor the monitor geometry, in logical pixels
 * @param {number} scale the monitor scale
 * @param {number} texWidth texture width
 * @param {number} texHeight texture height
 * @returns {object} the texture area
 */
function getTextureArea(style, monitor, scale, texWidth, texHeight) {
    const monitorWidth = Math.trunc(monitor.width * scale);
    const monitorHeight = Math.trunc(monitor.height * scale);

    switch (style) {
    case GDesktopEnums.BackgroundStyle.CENTERED:
        return {
            x: Math.trunc(monitorWidth / 2) - Math.trunc(texWidth / 2),
            y: Math.trunc(monitorHeight / 2) - Math.trunc(texHeight / 2),
            width: texWidth,
            height: texHeight,
        };

    case GDesktopEnums.BackgroundStyle.SCALED:
    case GDesktopEnums.BackgroundStyle.ZOOM: {
        const xScale = monitorWidth / texWidth;
        const yScale = monitorHeight / texHeight;
        const fitWidth =
            (style === GDesktopEnums.BackgroundStyle.SCALED && xScale < yScale) ||
            (style === GDesktopEnums.BackgroundStyle.ZOOM && xScale > yScale);

        if (fitWidth) {
            const height = Math.trunc(texHeight * xScale);
            return {
                x: 0,
                y: Math.trunc(monitorHeight / 2) - Math.trunc(height / 2),
                width: monitorWidth,
                height,
            };
        } else {
            const width = Math.trunc(texWidth * yScale);
            return {
                x: Math.trunc(monitorWidth / 2) - Math.trunc(width / 2),
                y: 0,
                width,
                height: monitorHeight,
            };
        }
    }

    case GDesktopEnums.BackgroundStyle.SPANNED: {
        const [screenWidth, screenHeight] = global.display.get_size();
        return {
            x: -Math.trunc(monitor.x * scale),
            y: -Math.trunc(monitor.y * scale),
            width: Math.trunc(screenWidth * scale),
            height: Math.trunc(screenHeight * scale),
        };
    }

    case GDesktopEnums.BackgroundStyle.STRETCHED:
    default:
        return {x: 0, y: 0, width: monitorWidth, height: monitorHeight};
    }
}

/**
 * Answers area queries for a wallpaper made of one image, or of two images
 * being blended by a slideshow.
 */
class ImageAreaAnalyzer {
    constructor(entries, style, monitor, scale, progress) {
        this._entries = entries;
        this._style = style;
        this._monitor = monitor;
        this._scale = scale;
        this._progress = progress;
    }

    _getInfo(entry, x, y, width, height) {
        // Tiled wallpapers repeat the image across the screen, so the whole
        // image is representative of any area of it.
        if (this._style === GDesktopEnums.BackgroundStyle.WALLPAPER)
            return entry.stats.query(0, 0, entry.width, entry.height);

        const area = getTextureArea(this._style, this._monitor, this._scale,
            entry.width, entry.height);
        const xScale = entry.width / area.width;
        const yScale = entry.height / area.height;

        const imageX = (x * this._scale - area.x) * xScale;
        const imageY = (y * this._scale - area.y) * yScale;
        const imageWidth = width * this._scale * xScale;
        const imageHeight = height * this._scale * yScale;

        // Like mutter!434, refuse areas that are not fully covered by the
        // image, since the background color shows there.
        if (imageX < -0.5 || imageY < -0.5 ||
            imageX + imageWidth > entry.width + 0.5 ||
            imageY + imageHeight > entry.height + 0.5)
            return null;

        const x0 = Math.max(Math.floor(imageX), 0);
        const y0 = Math.max(Math.floor(imageY), 0);
        const x1 = Math.min(Math.ceil(imageX + imageWidth), entry.width);
        const y1 = Math.min(Math.ceil(imageY + imageHeight), entry.height);

        if (!entry.stats.covers(y0, y1))
            return null;

        return entry.stats.query(x0, y0, x1 - x0, y1 - y0);
    }

    getCharacteristicsForArea(x, y, width, height) {
        const results = [];
        for (const entry of this._entries) {
            const info = this._getInfo(entry, x, y, width, height);
            if (!info)
                return {success: false};
            results.push(characterize(info));
        }

        if (results.length === 1)
            return results[0];

        // A slideshow is blending between two images: use the one that
        // dominates, but treat the area as noisy if the two disagree.
        const [first, second] = results;
        const result = this._progress < 0.5 ? first : second;
        if (first.areaIsNoisy || second.areaIsNoisy ||
            first.areaIsDark !== second.areaIsDark ||
            first.areaIsBright !== second.areaIsBright)
            result.areaIsNoisy = true;

        return result;
    }
}

/**
 * Answers area queries for a solid color or gradient background.
 */
class ColorAreaAnalyzer {
    constructor(settings, monitor) {
        const [, primary] = Cogl.Color.from_string(settings.get_string(PRIMARY_COLOR_KEY));
        const [, secondary] = Cogl.Color.from_string(settings.get_string(SECONDARY_COLOR_KEY));

        this._shading = settings.get_enum(COLOR_SHADING_TYPE_KEY);
        this._primary = this._luminance(primary);
        this._secondary = this._luminance(secondary);
        this._monitor = monitor;
    }

    _luminance(color) {
        return (0.299 * color.red + 0.587 * color.green + 0.114 * color.blue) | 0;
    }

    getCharacteristicsForArea(x, y, width, height) {
        if (this._shading === GDesktopEnums.BackgroundShading.SOLID) {
            return characterize({
                meanLuminance: this._primary,
                luminanceVariance: 0,
                meanAcutance: 0,
                acutanceVariance: 0,
            });
        }

        const vertical = this._shading === GDesktopEnums.BackgroundShading.VERTICAL;
        const length = vertical ? this._monitor.height : this._monitor.width;
        const start = vertical ? y : x;
        const size = vertical ? height : width;
        const delta = this._secondary - this._primary;

        // Sample the gradient across the area
        const nSamples = 32;
        let sum = 0, sumSquares = 0;
        for (let i = 0; i < nSamples; i++) {
            const t = (start + (i + 0.5) * size / nSamples) / length;
            const l = this._primary + delta * Math.min(Math.max(t, 0), 1);
            sum += l;
            sumSquares += l * l;
        }

        const meanLuminance = sum / nSamples;
        return characterize({
            meanLuminance,
            luminanceVariance: sumSquares / nSamples - meanLuminance * meanLuminance,
            meanAcutance: (Math.abs(delta) / length) >> 2,
            acutanceVariance: 0,
        });
    }
}

export class BackgroundAnalyzer {
    constructor() {
        this._cache = new Map(); // uri -> {width, height, stats}

        Gio._promisify(Gly.Loader.prototype, 'load_async');
        Gio._promisify(Gly.Image.prototype, 'next_frame_async');
    }

    destroy() {
        this._cache.clear();
    }

    clearCache() {
        this._cache.clear();
    }

    /**
     * Prepares an analyzer for the wallpaper currently shown by a background.
     *
     * @param {Meta.Background} background a background created by
     *   GNOME Shell's BackgroundSource
     * @param {object} monitor the monitor showing the background
     * @param {number} stripHeight height of the band at the top of the
     *   monitor that will be queried, in logical pixels
     * @param {Gio.Cancellable} cancellable a cancellable
     * @returns {Promise<object>} an object with a
     *   getCharacteristicsForArea(x, y, width, height) method, taking
     *   coordinates relative to the monitor
     */
    async analyze(background, monitor, stripHeight, cancellable) {
        // These are set up by GNOME Shell's Background class (background.js)
        const style = background._style;
        const animation = background._animation;

        let files = [];
        let progress = 0;
        if (animation) {
            files = animation.keyFrameFiles ?? [];
            progress = animation.transitionProgress ?? 0;
        } else if (background._file) {
            files = [background._file];
        }

        if (files.length === 0 || style === GDesktopEnums.BackgroundStyle.NONE)
            return new ColorAreaAnalyzer(background._settings, monitor);

        const scale = monitor.geometry_scale ?? 1;
        const entries = [];
        for (const file of files.slice(0, 2)) {
            // eslint-disable-next-line no-await-in-loop
            entries.push(await this._getImageStats(file, style, monitor, scale,
                stripHeight, cancellable));
        }

        return new ImageAreaAnalyzer(entries, style, monitor, scale, progress);
    }

    _getRowRange(style, monitor, scale, width, height, stripHeight) {
        if (style === GDesktopEnums.BackgroundStyle.WALLPAPER)
            return [0, height];

        const area = getTextureArea(style, monitor, scale, width, height);
        const yScale = height / area.height;
        const rowStart = Math.floor((0 - area.y) * yScale);
        const rowEnd = Math.ceil((stripHeight * scale - area.y) * yScale);

        return [
            Math.min(Math.max(rowStart, 0), height),
            Math.min(Math.max(rowEnd, 0), height),
        ];
    }

    async _getImageStats(file, style, monitor, scale, stripHeight, cancellable) {
        const uri = file.get_uri();

        const cached = this._cache.get(uri);
        if (cached) {
            const [rowStart, rowEnd] = this._getRowRange(style, monitor, scale,
                cached.width, cached.height, stripHeight);
            if (cached.stats.covers(rowStart, rowEnd)) {
                // Move to the end of the LRU order
                this._cache.delete(uri);
                this._cache.set(uri, cached);
                return cached;
            }
        }

        const loader = Gly.Loader.new(file);
        loader.set_accepted_memory_formats(
            Gly.MemoryFormatSelection.R8G8B8A8 |
            Gly.MemoryFormatSelection.R8G8B8);

        const image = await loader.load_async(cancellable);
        const frame = await image.next_frame_async(cancellable);

        const width = frame.get_width();
        const height = frame.get_height();
        const stride = frame.get_stride();
        const format = frame.get_memory_format();

        let bpp;
        if (format === Gly.MemoryFormat.R8G8B8A8)
            bpp = 4;
        else if (format === Gly.MemoryFormat.R8G8B8)
            bpp = 3;
        else
            throw new Error(`Unexpected memory format ${format}`);

        const [rowStart, rowEnd] = this._getRowRange(style, monitor, scale,
            width, height, stripHeight);

        const data = frame.get_buf_bytes().get_data();
        const stats = computeTileStats(data, stride, bpp, width, height,
            rowStart, rowEnd);

        const entry = {width, height, stats};
        this._cache.delete(uri);
        this._cache.set(uri, entry);

        while (this._cache.size > MAX_CACHED_IMAGES)
            this._cache.delete(this._cache.keys().next().value);

        return entry;
    }
}
