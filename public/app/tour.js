// @ts-check
// The guided tour: one layer (spotlight + modal box), no library, no request; a step highlights
// a real element on a real page; rules FT-R3..R9 (controls, focus, box never over target).

import { buttonOf, clear, el, text } from "./dom.js";
import { FALLBACK_TARGET, tourById } from "./tourSteps.js";
import {
  forgetTour,
  progressPercent,
  readSeen,
  readTour,
  shouldAutoStart,
  stepCounter,
  TOUR_DONE,
  TOUR_SKIPPED,
  writeTour,
} from "./tourState.js";

// Deleting an account makes this device a new member again (FT-R4), so the shell can clear it.
export { forgetTour };

/** @typedef {import("./tourSteps.js").TourStep} TourStep */

/**
 * @typedef {object} OpenTour
 * @property {string} id
 * @property {import("./tourSteps.js").TourStep[]} steps
 * @property {number} index
 * @property {HTMLElement | null} lastFocus
 * @property {string} openedHash  the hash the reader was on when the tour opened
 * @property {{ node: HTMLElement, selector: string, fallback: boolean } | null} target
 */

/** @type {OpenTour | null} */
let tour = null;

/** @type {HTMLElement | null} */ let host = null;
/** @type {HTMLElement | null} */ let spot = null;
/** @type {HTMLElement | null} */ let box = null;
/** @type {HTMLElement | null} */ let countLabel = null;
/** @type {HTMLElement | null} */ let bar = null;
/** @type {HTMLElement | null} */ let textLine = null;
/** @type {HTMLElement | null} */ let tryLine = null;
/** @type {HTMLButtonElement | null} */ let backButton = null;
/** @type {HTMLButtonElement | null} */ let nextButton = null;
/** A step's way out of the tour to a real page (the last step offers How it works). */
/** @type {HTMLButtonElement | null} */ let linkButton = null;
/** @type {{ label: string, href: string } | null} */ let linkTarget = null;

/** @type {(() => void) | null} */ let onResize = null;
/** @type {ResizeObserver | null} */ let boxObserver = null;
/** Watches the step's target: a card that grows after it is drawn (charts, late rows) must not
 * leave the spotlight behind at its old height. @type {ResizeObserver | null} */
let targetObserver = null;
/** Watches the page's content: a card added or grown above the target moves it without
 * resizing the target itself. @type {MutationObserver | null} */
let pageObserver = null;
/** @type {MutationObserver | null} */ let sideObserver = null;
/** @type {ResizeObserver | null} */ let sideResize = null;
/** One measure per frame, however many observers ask for it. @type {number} */
let followFrame = 0;
/** @type {number} */ let renderSeq = 0;
/** The step token whose page wait (goToPage) is in flight, or 0. @type {number} */
let pendingNav = 0;
/** @type {number} */ let reflowTimer = 0;
/** Polls the target's rectangle while the tour is open: content above the target can appear or
 * wrap after the first frame (notes, late rows) and move it without resizing it, which no
 * ResizeObserver would see. Re-measures only when the rectangle (or the page's scroll) moved. */
/** @type {number} */ let spotTimer = 0;
/** @type {string} */ let spotSignature = "";

/** Whether this page load has already offered the tour by itself. */
let autoOffered = false;

/**
 * Build the layer once, hidden.
 * @returns {{ host: HTMLElement, spot: HTMLElement, box: HTMLElement }}
 */
function layer() {
  if (host !== null && spot !== null && box !== null) return { host, spot, box };

  host = el("div");
  host.id = "tour";
  host.hidden = true;

  spot = el("div", "tour-spot");
  spot.setAttribute("aria-hidden", "true");

  box = el("section", "tour-box");
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-modal", "true");
  box.setAttribute("aria-label", "Guided tour");
  // The count and the step's own words are what a screen reader announces with the label.
  box.setAttribute("aria-describedby", "tour-count tour-text");
  box.setAttribute("tabindex", "-1");

  const top = el("div", "tour-top");
  countLabel = el("span", "tour-count");
  countLabel.id = "tour-count";
  const skip = buttonOf("Skip tour", "tour-skip");
  skip.addEventListener("click", () => finish(TOUR_SKIPPED));
  top.appendChild(countLabel);
  top.appendChild(skip);

  bar = el("div", "tour-bar");
  bar.setAttribute("role", "progressbar");
  bar.setAttribute("aria-valuemin", "0");
  bar.setAttribute("aria-valuemax", "100");
  bar.appendChild(el("i"));

  textLine = document.createElement("p");
  textLine.className = "tour-text";
  textLine.id = "tour-text";

  tryLine = el("p", "tour-try");
  tryLine.hidden = true;

  const nav = el("div", "tour-nav");
  // A button rather than a link, so it is inside the focus trap like every other control here.
  linkButton = buttonOf("", "tour-go");
  linkButton.hidden = true;
  linkButton.addEventListener("click", () => {
    const target = linkTarget;
    if (target === null || tour === null) return;
    // The tour is finished first, then the page is opened: the box must not sit over the page it
    // has just sent the reader to.
    writeTour(tour.id, TOUR_DONE);
    close();
    window.location.hash = target.href;
  });
  backButton = buttonOf("Back", "tour-back");
  backButton.addEventListener("click", () => stepBy(-1));
  nextButton = buttonOf("Next", "tour-next primary");
  nextButton.addEventListener("click", () => {
    if (tour === null) return;
    if (tour.index >= tour.steps.length - 1) finish(TOUR_DONE);
    else stepBy(1);
  });
  nav.appendChild(linkButton);
  nav.appendChild(backButton);
  nav.appendChild(nextButton);

  box.appendChild(top);
  box.appendChild(bar);
  box.appendChild(textLine);
  box.appendChild(tryLine);
  box.appendChild(nav);

  host.appendChild(spot);
  host.appendChild(box);
  document.body.appendChild(host);
  return { host, spot, box };
}

/**
 * Start one of the themed tours at its first step. Does nothing while one is already open.
 * @param {string} [id]  one of TOURS (tourSteps.js); "start" (Getting started) by default
 * @returns {void}
 */
export function startTour(id = "start") {
  if (tour !== null) return;
  const chosen = tourById(id) ?? tourById("start");
  if (chosen === undefined) return;
  const built = layer();
  built.host.hidden = false;
  tour = {
    id: chosen.id,
    steps: chosen.steps,
    index: 0,
    lastFocus: document.activeElement instanceof HTMLElement ? document.activeElement : null,
    openedHash: window.location.hash,
    target: null,
  };
  onResize = () => layout();
  document.addEventListener("keydown", onKey, true);
  window.addEventListener("resize", onResize);
  // A theme's faces arrive from a stylesheet fetched at boot, and changing theme fetches
  // another. When one lands after the first frames, the box re-wraps and its top edge moves, so
  // the spotlight is measured again rather than left a few pixels under the box.
  if (typeof document.fonts?.addEventListener === "function") {
    document.fonts.addEventListener("loadingdone", onResize);
  }
  // The box's own height is what decides where its top edge is, so a change to it (a word
  // wrapping, a face arriving, the window narrowing) is the moment to measure again. Watching it
  // directly is exact, where a handful of timers only guesses.
  if (typeof ResizeObserver === "function" && box !== null) {
    boxObserver = new ResizeObserver(() => layout());
    boxObserver.observe(box);
  }
  // A target that moves because something above it grew is not seen by any observer: the
  // spotlight syncs on a light poll for as long as the tour is open.
  if (spotTimer === 0) spotTimer = startSpotSync();
  // While the tour is open the pages do not animate in: a highlight that follows an element
  // rising from 10px below would be in the wrong place for half a second on every step.
  document.documentElement.classList.add("tour-open");
  void renderStep(0, true);
  built.box.focus();
}

/**
 * Offer the tour by itself: only on Overview, only once per device, only once per page load.
 * @param {string} page
 * @returns {boolean} whether it started
 */
export function maybeAutoStart(page) {
  if (autoOffered || tour !== null) return false;
  if (shouldAutoStart({ stored: readSeen(), start: readTour("start"), page, open: false }) === false) return false;
  autoOffered = true;
  startTour("start");
  return true;
}

/**
 * Stop the tour and remember why, so it never starts by itself again on this device.
 * @param {string} reason
 * @returns {void}
 */
function finish(reason) {
  if (tour === null) return;
  const lastFocus = tour.lastFocus;
  const stayed = tour.openedHash === window.location.hash;
  writeTour(tour.id, reason);
  close();
  // Focus returns to the opener only when the tour stayed on its page (FT-R7); a tour moves to
  // its first step's page, so an opener on another page (the picker on How it works) is going.
  const back = stayed ? lastFocus : null;
  if (back !== null && back.isConnected) back.focus();
  else document.getElementById("main")?.focus();
}

/** Tear the layer down. Nothing is recorded here: the caller decides what "seen" means. */
function close() {
  tour = null;
  renderSeq += 1;
  window.clearTimeout(reflowTimer);
  window.clearInterval(spotTimer);
  spotTimer = 0;
  spotSignature = "";
  stopFollowing();
  document.documentElement.classList.remove("tour-open");
  const main = document.getElementById("main");
  if (main !== null) main.style.paddingBottom = "";
  document.removeEventListener("keydown", onKey, true);
  if (boxObserver !== null) {
    boxObserver.disconnect();
    boxObserver = null;
  }
  if (onResize !== null) {
    window.removeEventListener("resize", onResize);
    if (typeof document.fonts?.removeEventListener === "function") {
      document.fonts.removeEventListener("loadingdone", onResize);
    }
  }
  onResize = null;
  if (host !== null) {
    host.hidden = true;
    clear(host);
    host.remove();
  }
  host = null;
  spot = null;
  box = null;
  countLabel = null;
  bar = null;
  textLine = null;
  tryLine = null;
  backButton = null;
  nextButton = null;
  linkButton = null;
  linkTarget = null;
}

/**
 * @param {number} delta
 * @returns {void}
 */
function stepBy(delta) {
  if (tour === null) return;
  const next = tour.index + delta;
  if (next < 0 || next >= tour.steps.length) return;
  void renderStep(next, true);
}

/**
 * The hash a step's page lives at: its page, and its tab where the element lives inside one (the
 * pod's leaderboard, rotation, reviews and credits are tabs, not pages).
 * @param {TourStep} step
 * @returns {string}
 */
function pageHash(step) {
  return step.tab === undefined ? `#/${step.page}` : `#/${step.page}/${step.tab}`;
}

/**
 * Move to the step's page and wait until it has actually rendered (its own heading on screen),
 * so a slow read is not mistaken for "the element is not there".
 *
 * A pod's tabs share one page, so `data-page` is already right when the tour moves from Activity
 * to Leaderboard: the page is drawn but that tab's own card is not yet. Where the step has an
 * element of its own, the wait therefore also covers that element (bounded, so a genuinely absent
 * element - a new member's - falls back promptly rather than stalling the tour).
 * @param {TourStep} step
 * @returns {Promise<void>}
 */
async function goToPage(step) {
  const wanted = pageHash(step);
  if (window.location.hash !== wanted) window.location.hash = wanted;
  const started = Date.now();
  let nudges = 0;
  while (Date.now() - started < 9000) {
    const main = document.getElementById("main");
    // The shell marks the page it has actually rendered on `#main` (data-page): the Pods page's
    // heading is the pod's name, so the heading is not a reliable signal for every page.
    const drawn = window.location.hash === wanted && main !== null && main.dataset.page === step.page;
    if (drawn) {
      const own = document.querySelector(step.selector);
      const instead = step.fallbackSelector === undefined ? null : document.querySelector(step.fallbackSelector);
      // The step's own element, or the one it falls back to, or a patience that fits the step.
      // A step with a fallback selector can afford to wait: a member with no pod already has the
      // fallback element (so it returns at once), while a member with a pod waits for a slow
      // self-reading tab (the pod's Metrics and Leaderboard arrive after their reads) instead of
      // falling back mid-read. A step without one gives up sooner, because on the brand-new-member
      // path its element genuinely is not there.
      if (own !== null || instead !== null || Date.now() - started > (step.fallbackSelector !== undefined ? 8000 : 2000)) return;
    }
    // Two page loads can finish out of order (a slower earlier read landing after a later one).
    // When that leaves the wrong page drawn, ask for the page again rather than waiting out the
    // clock: the tour needs the page it is talking about. Never while the right page is drawn:
    // the nudge reloads the page, which would restart the very reading wait we are in (a pod
    // tab's own element arrives after its read) on every tick it is slow.
    if (!drawn && nudges < 6 && Date.now() - started > 350 * (nudges + 1)) {
      nudges += 1;
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    }
    await new Promise((resolve) => window.setTimeout(resolve, 50));
  }
}

/**
 * The element a step points at: its own selector, else the step's fallback selector (the pod
 * steps point at the explainer card for their feature, which a member with no pod does have),
 * else the page header, else the page itself.
 * @param {TourStep} step
 * @returns {{ node: HTMLElement, selector: string, fallback: boolean }}
 */
function resolveTarget(step) {
  const own = document.querySelector(step.selector);
  if (own instanceof HTMLElement && own.getClientRects().length > 0) {
    return { node: own, selector: step.selector, fallback: false };
  }
  if (step.fallbackSelector !== undefined) {
    const instead = document.querySelector(step.fallbackSelector);
    if (instead instanceof HTMLElement && instead.getClientRects().length > 0) {
      return { node: instead, selector: step.fallbackSelector, fallback: true };
    }
  }
  const header = document.querySelector(FALLBACK_TARGET) ?? document.getElementById("main");
  const node = header instanceof HTMLElement ? header : document.body;
  return { node, selector: FALLBACK_TARGET, fallback: true };
}

/**
 * Whether a step's "try it" can actually be tried: its control is on the page, drawn, and not
 * disabled. Step 6 of round T invited a click on "Mark all as read" over an empty list, where the
 * button is drawn disabled - so the invitation did nothing, which is what the owner reported as
 * glitchy. The fix is here rather than in the wording: a try-it that names a control is offered
 * only while that control can act.
 * @param {TourStep} step
 * @returns {boolean}
 */
function canTry(step) {
  if (step.tryIt === undefined) return false;
  const control = document.querySelector(step.tryIt.control);
  if (!(control instanceof HTMLElement) || control.getClientRects().length === 0) return false;
  if (control instanceof HTMLButtonElement && control.disabled) return false;
  if (control.getAttribute("aria-disabled") === "true") return false;
  return true;
}

/**
 * Ask for one measure on the next frame, however many changes arrive together. A tab's content
 * often lands a moment after the step is drawn (a second read, a chart, a card above it) and
 * moves the target without changing the tour box, the window or the fonts.
 * @returns {void}
 */
function relayoutSoon() {
  if (followFrame !== 0) return;
  followFrame = window.requestAnimationFrame(() => {
    followFrame = 0;
    layout();
  });
}

/** Watch the target's size, the page's content and the side panel above it.
 * @param {{ node: HTMLElement } | null} target */
function follow(target) {
  stopFollowing();
  if (target !== null && typeof ResizeObserver === "function") {
    targetObserver = new ResizeObserver(relayoutSoon);
    targetObserver.observe(target.node);
  }
  const main = document.getElementById("main");
  if (main !== null && typeof MutationObserver === "function") {
    pageObserver = new MutationObserver(relayoutSoon);
    pageObserver.observe(main, { childList: true, subtree: true, characterData: true });
  }
  const side = document.querySelector(".side");
  if (side !== null && typeof ResizeObserver === "function") {
    sideResize = new ResizeObserver(relayoutSoon);
    sideResize.observe(side);
  }
  if (side !== null && typeof MutationObserver === "function") {
    sideObserver = new MutationObserver(relayoutSoon);
    sideObserver.observe(side, { childList: true, subtree: true, characterData: true, attributes: true });
  }
}

/** Disconnect the watchers and drop any measure they queued. @returns {void} */
function stopFollowing() {
  if (targetObserver !== null) {
    targetObserver.disconnect();
    targetObserver = null;
  }
  if (pageObserver !== null) {
    pageObserver.disconnect();
    pageObserver = null;
  }
  if (sideResize !== null) {
    sideResize.disconnect();
    sideResize = null;
  }
  if (sideObserver !== null) {
    sideObserver.disconnect();
    sideObserver = null;
  }
  if (followFrame !== 0) {
    window.cancelAnimationFrame(followFrame);
    followFrame = 0;
  }
}

/**
 * Point the target watcher at the step's element again after the tour re-finds it (the element
 * was replaced by a redraw); the page watcher stays on the page.
 * @returns {void}
 */
function observeTarget() {
  if (typeof ResizeObserver !== "function") return;
  if (targetObserver === null) targetObserver = new ResizeObserver(relayoutSoon);
  else targetObserver.disconnect();
  if (tour !== null && tour.target !== null) targetObserver.observe(tour.target.node);
}

/**
 * Draw one step: move to its page if asked, then its text, counter, progress and spotlight.
 * @param {number} index
 * @param {boolean} navigate  false when the page under the tour changed by itself
 * @returns {Promise<void>}
 */
async function renderStep(index, navigate) {
  if (tour === null) return;
  const step = tour.steps[index];
  if (step === undefined) return;
  const token = ++renderSeq;
  tour.index = index;

  // Every step, the first included, goes to its own page: a tour chosen from How it works opens
  // on the screen its first step is about. While that wait is in flight the step is "navigating".
  if (navigate) {
    pendingNav = token;
    try {
      await goToPage(step);
    } finally {
      if (pendingNav === token) pendingNav = 0;
    }
  }
  if (tour === null || token !== renderSeq) return;

  const target = resolveTarget(step);
  tour.target = target;
  follow(target);

  if (countLabel !== null) countLabel.textContent = stepCounter(index, tour.steps.length);
  if (bar !== null) {
    const percent = progressPercent(index, tour.steps.length);
    bar.setAttribute("aria-valuenow", String(percent));
    const fill = bar.querySelector("i");
    if (fill instanceof HTMLElement) fill.style.width = `${percent}%`;
  }
  if (textLine !== null) {
    clear(textLine);
    textLine.appendChild(text(target.fallback && step.fallback !== undefined ? step.fallback : step.text));
  }
  if (tryLine !== null) {
    // A try-it is offered only where its control is present and can act (see canTry): the box
    // never invites a click that does nothing.
    const show = step.tryIt !== undefined && target.fallback === false && canTry(step);
    tryLine.hidden = show === false;
    clear(tryLine);
    if (show && step.tryIt !== undefined) {
      tryLine.setAttribute("data-tour-try", step.tryIt.control);
      tryLine.appendChild(el("b", undefined, "Try it: "));
      tryLine.appendChild(text(step.tryIt.text));
    } else {
      tryLine.removeAttribute("data-tour-try");
    }
  }
  if (backButton !== null) {
    backButton.disabled = index === 0;
    backButton.setAttribute("aria-disabled", String(index === 0));
  }
  if (nextButton !== null) nextButton.textContent = index === tour.steps.length - 1 ? "Finish" : "Next";
  if (linkButton !== null) {
    linkTarget = step.link ?? null;
    linkButton.hidden = linkTarget === null;
    linkButton.textContent = linkTarget === null ? "" : linkTarget.label;
    linkButton.setAttribute("data-tour-link", linkTarget === null ? "" : linkTarget.href);
  }

  if (box !== null) {
    box.setAttribute("data-tour-id", tour.id);
    box.setAttribute("data-tour-step", String(index));
    box.setAttribute("data-tour-page", step.page);
    box.setAttribute("data-tour-target", target.selector);
    box.setAttribute("data-tour-fallback", String(target.fallback));
  }
  layout();
  // Fonts and late rows can move the element after the first frame; two settled re-measures cost
  // nothing and stop the highlight from sitting a few pixels off.
  window.setTimeout(() => layout(), 350);
  window.setTimeout(() => layout(), 820);
  // The theme's own faces arrive from a stylesheet fetched at boot, so the first frame is in a
  // fallback face. Re-measure once they are in, or the spotlight sits on the old metrics.
  if (document.fonts !== undefined && typeof document.fonts.ready?.then === "function") {
    void document.fonts.ready.then(() => layout());
  }
}

/**
 * Put the spotlight over the target and the box out of its way, at whatever width is in force.
 * @returns {void}
 */
function layout() {
  if (tour === null || tour.target === null || box === null || spot === null) return;
  let node = tour.target.node;
  if (!node.isConnected) {
    // The tab drew its element again (a loading card replaced by the real one): point at the new
    // one. Keeping the old, detached node left the spotlight frozen where the loading card had
    // been until the next step.
    const step = tour.steps[tour.index];
    const again = step === undefined ? null : resolveTarget(step);
    if (again === null || !again.node.isConnected) return;
    tour.target = again;
    node = again.node;
    box.setAttribute("data-tour-target", again.selector);
    box.setAttribute("data-tour-fallback", String(again.fallback));
    observeTarget();
  }

  // The box first: where its top edge is decides how much room the spotlight has. Its own entry
  // animation moves it down for a third of a second, so its resting edge is worked out from the
  // height and the fixed offset rather than from the animated rectangle - otherwise a step
  // measured during that third of a second leaves the spotlight a few pixels under the box.
  const boxHeight = box.offsetHeight;
  const restBottom = Number.parseFloat(getComputedStyle(box).bottom) || 0;
  const boxTop = window.innerHeight - boxHeight - restBottom;

  const main = document.getElementById("main");
  // Room below the page's last element, so the last control can be scrolled clear of the box.
  // Without it, a step pointing at the bottom of a long page could never show its target above
  // the box at a phone width. The padding is removed when the tour closes.
  if (main !== null) {
    const room = `${Math.round(boxHeight + 48)}px`;
    if (main.style.paddingBottom !== room) main.style.paddingBottom = room;
  }

  let targetRect = node.getBoundingClientRect();
  const topFloor = 8;
  const bottomCeiling = boxTop - 12;

  if (targetRect.top < topFloor || targetRect.bottom > bottomCeiling) {
    // An element taller than the room above the box is shown from its top: lining its bottom
    // up instead would push its top off the screen, and the next measure would scroll it back.
    const tooTall = targetRect.height > bottomCeiling - topFloor;
    const shift = targetRect.top < topFloor || tooTall ? targetRect.top - topFloor : targetRect.bottom - bottomCeiling;
    if (main !== null && main.contains(node)) {
      main.scrollTop += shift;
    } else {
      node.scrollIntoView({ block: "center", inline: "nearest" });
    }
    targetRect = node.getBoundingClientRect();
  }

  const pad = 6;
  let top = Math.max(4, targetRect.top - pad);
  let bottom = Math.min(window.innerHeight - 4, targetRect.bottom + pad);
  // Only the part of the screen the box does not occupy may be pointed at, whatever the
  // horizontal geometry: a highlight under the box is never useful, and the box's height changes
  // as its own words wrap.
  if (bottom > boxTop - 6) {
    bottom = boxTop - 6;
    if (bottom - top < 18) top = Math.max(4, bottom - 18);
  }

  spot.style.top = `${Math.round(top)}px`;
  spot.style.left = `${Math.round(Math.max(4, targetRect.left - pad))}px`;
  spot.style.width = `${Math.round(Math.max(8, targetRect.width + pad * 2))}px`;
  spot.style.height = `${Math.round(Math.max(8, bottom - top))}px`;
  spotSignature = `${Math.round(targetRect.top)}|${Math.round(targetRect.bottom)}|${Math.round(targetRect.left)}|${Math.round(targetRect.width)}|${Math.round(main?.scrollTop ?? 0)}`;
}

/**
 * Re-measure the spotlight when the target's rectangle moved for any reason the observers miss
 * (content above it appearing or wrapping). The tour runs for a handful of steps, so one cheap
 * read a few times a second while it is open costs nothing; it stops when the tour closes.
 * @returns {number}
 */
function startSpotSync() {
  return window.setInterval(() => {
    if (tour === null || box === null || spot === null || tour.target === null) return;
    const node = tour.target.node;
    if (!(node instanceof HTMLElement) || !node.isConnected) {
      layout();
      return;
    }
    const rect = node.getBoundingClientRect();
    const main = document.getElementById("main");
    const key = `${Math.round(rect.top)}|${Math.round(rect.bottom)}|${Math.round(rect.left)}|${Math.round(rect.width)}|${Math.round(main?.scrollTop ?? 0)}`;
    if (key !== spotSignature) layout();
  }, 250);
}

/**
 * Esc, and the focus trap (FT-R7).
 * @param {KeyboardEvent} event
 */
function onKey(event) {
  if (tour === null || box === null) return;
  if (event.key === "Escape") {
    // A drawer opened from inside the tour (the reader took a "try it" action) owns Esc: it
    // closes the drawer, and the tour is still there when it closes.
    const panel = document.getElementById("panel");
    if (panel !== null && panel.hidden === false) return;
    event.preventDefault();
    finish(TOUR_SKIPPED);
    return;
  }
  if (event.key !== "Tab") return;
  const focusable = [...box.querySelectorAll("button")].filter(
    (candidate) => candidate instanceof HTMLButtonElement && candidate.disabled === false,
  );
  if (focusable.length === 0) {
    event.preventDefault();
    box.focus();
    return;
  }
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (first === undefined || last === undefined) {
    event.preventDefault();
    box.focus();
    return;
  }
  const active = document.activeElement;
  // Focus that has wandered out of the dialog (a click on the page behind it) is brought back
  // rather than allowed to walk the page under the tour.
  if (!box.contains(active)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
    return;
  }
  if (event.shiftKey && (active === first || active === box)) {
    event.preventDefault();
    last.focus();
    return;
  }
  if (!event.shiftKey && (active === last || active === box || active === null)) {
    event.preventDefault();
    first.focus();
  }
}

/**
 * Called by the shell after a page has rendered: the page under an open tour may have changed
 * (the reader followed a link), so the current step is re-pointed at what is now on screen.
 * @returns {void}
 */
export function reflowAfterPage() {
  if (tour === null) return;
  const index = tour.index;
  const seq = renderSeq;
  window.clearTimeout(reflowTimer);
  reflowTimer = window.setTimeout(() => {
    // Only the step that is still current is re-pointed: a reflow scheduled by the page that
    // step N lived on must not pull a reader who has already pressed Next on step N+1 back. And
    // not while that step's own navigation wait is still in flight: it is already going to point
    // at the element when it arrives; resolving now would see the page before its read landed.
    if (tour === null || tour.index !== index || renderSeq !== seq || pendingNav === seq) return;
    void renderStep(index, false);
  }, 90);
}
