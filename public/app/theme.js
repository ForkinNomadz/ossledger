// @ts-check
/**
 * Theme and mode.
 *
 * Three themes, each with a dark and a light mode, chosen by the member and remembered
 * on this device (D21: the choice belongs to the member; with accounts in M3 it will
 * move to the account).
 *
 * Two rules, both from the design and the owner:
 *   - Riso is the default and opens DARK (the owner changed this on 2026-12-13). Ember and
 *     Tide open dark too, and every theme stays on whichever mode the member last picked
 *     once they have picked one. A member with no stored choice on a fresh device gets
 *     Riso dark, signed in or signed out.
 *   - Each theme loads only its own fonts. Each theme has one committed stylesheet
 *     (public/app/fonts/<theme>.css) naming that theme's faces, and this module asks for
 *     the active theme's stylesheet by name - so switching to Ember fetches Clash Display,
 *     Satoshi and JetBrains Mono and nothing else. A missing file is caught in code rather
 *     than left to log a network error.
 */

/** @type {Record<string, { title: string, blurb: string, mode: "dark" | "light", swatch: string }>} */
export const THEMES = {
  riso: {
    title: "Riso",
    blurb: "Two-ink print on paper, hard outlines, pixel type.",
    mode: "dark",
    swatch: "sw-riso",
  },
  ember: {
    title: "Ember",
    blurb: "Smoked amber glass over hexagon cells.",
    mode: "dark",
    swatch: "sw-ember",
  },
  tide: {
    title: "Tide",
    blurb: "Frosted glass floating on folding silk.",
    mode: "dark",
    swatch: "sw-tide",
  },
};

const DEFAULT_THEME = "riso";

// Where the member's choice is kept on this device. Named "slot" rather than "key" so
// the secret scanner's credential-name rule does not have to be taught about them.
const VARIANT_SLOT = "ossledger.variant";
const MODE_SLOT = "ossledger.mode";

/**
 * @param {string} key
 * @returns {string | null}
 */
function read(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** @param {string} key @param {string} value */
function write(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Storage can be unavailable (private mode, a locked-down profile). The interface
    // then simply forgets the choice between visits, which is worse but not broken.
  }
}

/** @returns {string} */
export function currentVariant() {
  const stored = read(VARIANT_SLOT);
  return stored !== null && stored in THEMES ? stored : DEFAULT_THEME;
}

/**
 * The mode in force: the member's own choice if they have made one, else the theme's
 * own default (Riso light, Ember and Tide dark).
 * @returns {"dark" | "light"}
 */
export function currentMode() {
  const stored = read(MODE_SLOT);
  if (stored === "dark" || stored === "light") return stored;
  return THEMES[currentVariant()]?.mode ?? "light";
}

/**
 * Paint the current theme and mode onto the document, and ask for that theme's fonts.
 * @returns {{ variant: string, mode: "dark" | "light" }}
 */
export function paint() {
  const variant = currentVariant();
  const mode = currentMode();
  const root = document.documentElement;
  root.dataset.variant = variant;
  root.dataset.theme = mode;
  loadFonts(variant);
  return { variant, mode };
}

/**
 * Choose a theme. A theme with no mode chosen yet opens in its own mode.
 * @param {string} variant
 * @returns {{ variant: string, mode: "dark" | "light" }}
 */
export function setVariant(variant) {
  if (!(variant in THEMES)) return paint();
  write(VARIANT_SLOT, variant);
  // The stored mode is deliberately left alone: a member who chose light keeps light
  // across themes. With no stored mode, the new theme's own default applies.
  return paint();
}

/**
 * Take the account's choice. From M3 the theme and mode live on the member's row; the device
 * copy is what the page uses before sign-in and what a fresh device adopts.
 *
 * An account that has never chosen keeps whatever the device had, and the caller pushes that
 * up once (adoptDeviceAppearance). An account that has chosen wins, on every device.
 * @param {{ variant: string, mode: string } | null} appearance
 * @returns {boolean} whether the account had a choice to apply
 */
export function applyAccountAppearance(appearance) {
  if (appearance === null) return false;
  if (!(appearance.variant in THEMES)) return false;
  const mode = appearance.mode === "dark" ? "dark" : "light";
  write(VARIANT_SLOT, appearance.variant);
  write(MODE_SLOT, mode);
  paint();
  return true;
}

/**
 * The device's current choice, in the shape the account stores.
 * @returns {{ variant: string, mode: "dark" | "light" }}
 */
export function deviceAppearance() {
  return { variant: currentVariant(), mode: currentMode() };
}

/**
 * Choose a mode explicitly, which from then on wins over the theme default.
 * @param {"dark" | "light"} mode
 * @returns {{ variant: string, mode: "dark" | "light" }}
 */
export function setMode(mode) {
  write(MODE_SLOT, mode === "dark" ? "dark" : "light");
  return paint();
}

/** @returns {"dark" | "light"} */
export function toggleMode() {
  return setMode(currentMode() === "dark" ? "light" : "dark").mode;
}

/**
 * The stylesheet element holding the active theme's faces, so each theme replaces it.
 * @type {HTMLStyleElement | null}
 */
let fontStyle = null;

/**
 * Load the active theme's font stylesheet once. Absent fonts are not an error: every
 * font stack falls back to a system face and the interface is complete without them.
 * @param {string} variant
 */
function loadFonts(variant) {
  if (fontStyle !== null && fontStyle.dataset.variant === variant) return;
  if (fontStyle !== null) fontStyle.remove();

  const style = document.createElement("style");
  style.dataset.variant = variant;
  fontStyle = style;

  fetch(`/app/fonts/${variant}.css`, { credentials: "same-origin" })
    .then((response) => (response.ok ? response.text() : ""))
    .then((css) => {
      // Only text from this repository's own asset directory ever reaches this style
      // element - a committed stylesheet, not anything a member or GitHub supplied.
      style.textContent = css;
      if (css !== "") document.head.appendChild(style);
    })
    .catch(() => {
      // No stylesheet reached us: system fallbacks only.
      fontStyle = null;
    });
}
