// @ts-check
// Whether a tour should start by itself and what this device remembers about each one: four
// tours (TOUR_IDS), each with its own `ossledger.tour.<id>` key (done/skipped); the legacy
// `ossledger.tour` still settles the first-visit offer. Nothing goes to the server.

/** The legacy key: "this device has seen the first-visit offer". */
export const TOUR_KEY = "ossledger.tour";
export const TOUR_DONE = "done";
export const TOUR_SKIPPED = "skipped";

/** The four tours, in picker order. */
export const TOUR_IDS = /** @type {const} */ (["start", "pod", "turns", "tools"]);

/**
 * @param {string} id
 * @returns {string}
 */
export function tourKey(id) {
  return `${TOUR_KEY}.${id}`;
}

/**
 * @param {string | null | undefined} stored
 * @returns {boolean} whether this value counts as seen
 */
export function tourSeen(stored) {
  return stored === TOUR_DONE || stored === TOUR_SKIPPED;
}

/**
 * That key's own status: `done`, `skipped` or null. Getting started also honours the legacy key.
 * @param {string} id
 * @returns {string | null}
 */
export function tourStatus(id) {
  const own = readStored(tourKey(id));
  if (own !== null) return own;
  if (id === "start") return readStored(TOUR_KEY);
  return null;
}

/**
 * Whether this tour was finished (not merely skipped) - the picker's mark.
 * @param {string} id
 * @returns {boolean}
 */
export function tourFinished(id) {
  return tourStatus(id) === TOUR_DONE;
}

/**
 * The first-visit offer (Getting started) starts by itself only on Overview, and only when this
 * device has not seen the old tour or the Getting started tour.
 * @param {{ stored?: string | null, start?: string | null, page: string, open?: boolean }} state
 * @returns {boolean}
 */
export function shouldAutoStart(state) {
  if (state.open === true) return false;
  if (state.page !== "overview") return false;
  if (tourSeen(state.stored ?? null)) return false;
  if (tourSeen(state.start ?? null)) return false;
  return true;
}

/**
 * @param {number} index zero-based
 * @param {number} total
 * @returns {string} e.g. "Step 3 of 8"
 */
export function stepCounter(index, total) {
  return `Step ${index + 1} of ${total}`;
}

/**
 * @param {number} index zero-based
 * @param {number} total
 * @returns {number} 0-100, for the progress bar
 */
export function progressPercent(index, total) {
  if (total <= 0) return 0;
  const percent = Math.round(((index + 1) / total) * 100);
  return Math.max(0, Math.min(100, percent));
}

/**
 * @param {string} key
 * @returns {string | null}
 */
function readStored(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** @returns {string | null} the legacy key's value */
export function readSeen() {
  return readStored(TOUR_KEY);
}

/**
 * @param {string} id
 * @returns {string | null} this tour's own status
 */
export function readTour(id) {
  return readStored(tourKey(id));
}

/**
 * @param {string} id
 * @param {string} value
 * @returns {void}
 */
export function writeTour(id, value) {
  try {
    localStorage.setItem(tourKey(id), value);
    // The first-visit offer is Getting started: finishing or skipping it also settles the old
    // key, so a browser that only knows the legacy flag never sees the offer twice.
    if (id === "start") localStorage.setItem(TOUR_KEY, value);
  } catch {
    // Storage can be unavailable (private mode, a locked-down profile). The tour then starts
    // again next visit, which is worse but not broken, and it never fails the reader's action.
  }
}

/** Forget every tour this device has seen (a deleted account is a new member). */
export function forgetTour() {
  try {
    localStorage.removeItem(TOUR_KEY);
    for (const id of TOUR_IDS) localStorage.removeItem(tourKey(id));
  } catch {
    // Nothing to clear.
  }
}
