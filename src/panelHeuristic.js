// SPDX-License-Identifier: GPL-2.0-or-later
//
// Decides whether the panel can be transparent, and with which text color.
//
// gnome-shell!2961 only made the panel transparent when the area behind it
// was notably dark (mean luminance below 60) or notably bright (above 140),
// so smooth mid-tone wallpapers always got the opaque panel. This
// adaptation decides on contrast instead: the text color with the better
// contrast is picked, and the panel only becomes transparent if that color
// keeps a contrast ratio of at least 3:1 behind every part of the panel that
// holds text. 3:1 is the WCAG minimum for large or bold text, and panel text
// is bold.

// Minimum contrast ratio between the panel text and the wallpaper
export const MIN_CONTRAST_RATIO = 3;

// Text colors of the transparent styles, see stylesheet.css
const LIGHT_TEXT_LUMINANCE = 0xee;
const DARK_TEXT_ALPHA = 0.75;

/**
 * Converts a gamma-encoded luminance (0-255) to a WCAG relative luminance.
 *
 * The analyzer measures luma on gamma-encoded values, so this is an
 * approximation of the relative luminance of the actual colors.
 *
 * @param {number} value the luminance, between 0 and 255
 * @returns {number} the relative luminance, between 0 and 1
 */
function relativeLuminance(value) {
    const v = Math.min(Math.max(value, 0), 255) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

function contrastRatio(a, b) {
    const la = relativeLuminance(a);
    const lb = relativeLuminance(b);
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/**
 * Returns the contrast ratio of the panel text on a background luminance.
 *
 * @param {boolean} darkText whether the dark text style is used
 * @param {number} luminance the background luminance, between 0 and 255
 * @returns {number} the contrast ratio
 */
export function textContrast(darkText, luminance) {
    if (darkText) {
        // The dark text is translucent black, blended over the background
        return contrastRatio((1 - DARK_TEXT_ALPHA) * luminance, luminance);
    }

    return contrastRatio(LIGHT_TEXT_LUMINANCE, luminance);
}

/**
 * Decides the panel style from the analyzed areas.
 *
 * @param {object} strip the description of the whole panel strip
 * @param {object[]} textAreas the descriptions of the parts of the panel
 *   that hold text
 * @param {boolean} [force] make the panel transparent even when its text
 *   lacks contrast with the wallpaper
 * @returns {object} whether the panel can be transparent, and whether it
 *   needs dark text
 */
export function evaluatePanel(strip, textAreas, force = false) {
    const opaque = {transparent: false, darkText: false};

    if (!strip?.success)
        return opaque;

    // Pick the text color that stands out best from the panel as a whole
    const darkText =
        textContrast(true, strip.meanLuminance) >
        textContrast(false, strip.meanLuminance);

    if (force)
        return {transparent: true, darkText};

    if (textAreas.length === 0)
        return opaque;

    for (const area of textAreas) {
        if (!area?.success || area.textured)
            return opaque;

        // Check the worst case within the area: its brightest part for light
        // text, its darkest part for dark text
        const luminance = darkText ? area.minLuminance : area.maxLuminance;
        if (textContrast(darkText, luminance) < MIN_CONTRAST_RATIO)
            return opaque;
    }

    return {transparent: true, darkText};
}
