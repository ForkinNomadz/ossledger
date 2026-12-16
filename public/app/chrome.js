// @ts-check
/**
 * The shell around every page: the menu, the theme control, the banner, the toast, the
 * drawer, and the Sync button.
 *
 * This module owns the pieces that are not a page: it draws them, it keeps the menu's
 * "needs you" count and the banner in step with the server, and it is the one place that
 * opens and closes the drawer (including Esc and focus, so the drawer is usable from a
 * keyboard).
 */

import { append, buttonOf, clear, el, text } from "./dom.js";
import { icon } from "./icons.js";
import { api, SIGN_IN_URL } from "./api.js";
import { currentMode, currentVariant, setMode, setVariant, THEMES, toggleMode } from "./theme.js";
import { href, NAV, POD_PAGES, PR_TABS } from "./router.js";
import { paintBackground, slideMarker } from "./effects.js";
import { syncLabel } from "./syncProgress.js";

/**
 * @typedef {object} Chrome
 * @property {HTMLElement} main
 * @property {HTMLElement} nav
 * @property {HTMLElement} panel
 * @property {HTMLElement} toast
 * @property {HTMLElement} side
 */

/** @type {Chrome | null} */
let chrome = null;

/** @type {((event: KeyboardEvent) => void) | null} */
let escapeHandler = null;

/**
 * @returns {Chrome}
 */
export function shell() {
  if (chrome !== null) return chrome;
  const main = document.getElementById("main");
  const nav = document.getElementById("nav");
  const panel = document.getElementById("panel");
  const toast = document.getElementById("toast");
  const side = document.querySelector(".side");
  if (
    !(main instanceof HTMLElement) ||
    !(nav instanceof HTMLElement) ||
    !(panel instanceof HTMLElement) ||
    !(toast instanceof HTMLElement) ||
    !(side instanceof HTMLElement)
  ) {
    throw new Error("the shell is missing an element the interface needs");
  }
  chrome = { main, nav, panel, toast, side };
  return chrome;
}

/* --------------------------------------------------------------------------- */
/* Menu and theme control                                                        */
/* --------------------------------------------------------------------------- */

/** @typedef {{ id: string, name: string }} PodEntry */

/** The member's pods, as the menu's nested list needs them, and whether the one free read has been made. */
/** @type {PodEntry[]} */
let podList = [];
let podsAsked = false;

/** The last state the menu was drawn from, so a late answer can draw it again. */
/** @type {{ page: string, needs?: string | null, tab?: string, pod?: string, pods?: PodEntry[] }} */
let lastNavState = { page: "overview", needs: null };

/**
 * Which nested lists are open (R2). Module state, not DOM state: the Light button redraws the whole
 * menu, and a list that lived only in the DOM would be folded shut again every time.
 */
const folds = { pods: false, prs: false, podsChosen: false, prsChosen: false, page: "", shut: new Set(), open: new Set() };

/**
 * Each nested list opens on its own section and stays folded elsewhere (owner, 2026-12-14: "if I
 * select Pods, I should see an indented nested list"). A fold or unfold the member makes by hand
 * holds while they stay on that page, through every redraw, and lapses when they move on.
 * @param {string} page
 */
function settleFolds(page) {
  if (page !== folds.page) {
    folds.page = page;
    folds.podsChosen = false;
    folds.prsChosen = false;
  }
  if (!folds.podsChosen) folds.pods = page === "pods";
  if (!folds.prsChosen) folds.prs = page === "prs";
}

/**
 * The control that folds a nested list, beside its own entry.
 * @param {"pods" | "prs"} kind
 * @returns {HTMLElement}
 */
function foldButton(kind) {
  const button = buttonOf();
  button.classList.add("nav-fold");
  button.dataset.fold = kind;
  button.setAttribute("aria-expanded", String(folds[kind]));
  button.setAttribute("aria-controls", `nav-${kind}-list`);
  button.setAttribute("aria-label", kind === "pods" ? "Show or hide the pages of your pods" : "Show or hide the pull request pages");
  button.appendChild(el("i", "nav-chev"));
  button.addEventListener("click", () => {
    folds[kind] = !folds[kind];
    if (kind === "prs") folds.prsChosen = true;
    else folds.podsChosen = true;
    button.setAttribute("aria-expanded", String(folds[kind]));
    const list = document.getElementById(`nav-${kind}-list`);
    if (list !== null) list.hidden = !folds[kind];
  });
  return button;
}

/**
 * Is this pod's own list of pages open? The current pod is open unless the member shut it.
 * @param {string} id
 * @param {string} current
 * @returns {boolean}
 */
function podOpen(id, current) {
  if (folds.shut.has(id)) return false;
  if (folds.open.has(id)) return true;
  return id === current;
}

/**
 * The indented list under Pods: each pod the member is in, and - for the pod whose pages they are
 * looking at - its seven pages, with the current one marked.
 * @param {{ page: string, tab?: string, pod?: string }} state
 * @returns {HTMLElement}
 */
function podsNested(state) {
  const list = el("div", "subnav");
  list.id = "nav-pods-list";
  list.hidden = !folds.pods;
  if (podList.length === 0) return list;

  const current = state.page === "pods" || state.page === "work" ? (state.pod ?? "") : "";
  const openId = current !== "" ? current : (podList[0]?.id ?? "");

  for (const pod of podList) {
    const group = el("div", "subnav-pod");
    const open = podOpen(pod.id, openId);
    const head = /** @type {HTMLButtonElement} */ (el("button", "subnav-head"));
    head.type = "button";
    head.setAttribute("aria-expanded", String(open));
    head.appendChild(el("span", undefined, pod.name));
    head.appendChild(el("i", "nav-chev"));
    const pages = el("div", "subnav-pages");
    pages.hidden = !open;

    head.addEventListener("click", () => {
      const next = !podOpen(pod.id, openId);
      if (next) {
        folds.shut.delete(pod.id);
        folds.open.add(pod.id);
      } else {
        folds.open.delete(pod.id);
        folds.shut.add(pod.id);
      }
      head.setAttribute("aria-expanded", String(next));
      pages.hidden = !next;
    });

    for (const page of POD_PAGES) {
      const pageLink = el("a", undefined, page.label);
      pageLink.setAttribute("href", `#/pods/${page.key}?pod=${encodeURIComponent(pod.id)}`);
      // `true`, not "page": the marker on the top-level entry is the one that says where you are,
      // and two items claiming `page` would be two answers to one question.
      if (state.page === "pods" && pod.id === current) {
        const tab = state.tab === undefined || state.tab === "" ? "activity" : state.tab;
        if (tab === page.key) pageLink.setAttribute("aria-current", "true");
      }
      pages.appendChild(pageLink);
    }

    group.appendChild(head);
    group.appendChild(pages);
    list.appendChild(group);
  }
  return list;
}

/**
 * The indented list under Pull requests: the five groups the list is sorted into.
 * @param {{ page: string, tab?: string }} state
 * @returns {HTMLElement}
 */
function prsNested(state) {
  const list = el("div", "subnav");
  list.id = "nav-prs-list";
  list.hidden = !folds.prs;
  for (const tab of PR_TABS) {
    const link = el("a", undefined, tab.label);
    link.setAttribute("href", href("prs", tab.key));
    if (state.page === "prs" && (state.tab ?? "needs") === tab.key) link.setAttribute("aria-current", "true");
    list.appendChild(link);
  }
  return list;
}

/**
 * @param {{ page: string, needs?: string | null, tab?: string, pod?: string, pods?: PodEntry[] }} state
 */
export function drawNav(state) {
  const { nav, side } = shell();
  lastNavState = state;
  settleFolds(state.page);
  clear(nav);

  // The member's pods, for the menu's nested list. A page that loaded them hands them over; any
  // other page asks once, and the menu draws again when the answer arrives. Without a pod the list
  // is empty and Pods behaves as it always has: one entry that opens the explainer page (T2-R2).
  if (Array.isArray(state.pods)) podList = state.pods.map((pod) => ({ id: String(pod.id), name: String(pod.name) }));
  else if (!podsAsked) {
    podsAsked = true;
    void api.pods().then(
      (list) => {
        podList = (list?.spaces ?? []).map((/** @type {any} */ pod) => ({ id: String(pod.id), name: String(pod.name) }));
        drawNav(lastNavState);
      },
      () => {
        // Signed out, or the read failed: the menu keeps its top-level entries and no nested list.
      },
    );
  }

  for (const entry of NAV) {
    // How it works left the page list for the side panel's footer (D27, S2); it is still a page
    // in NAV, so the router and pageLabel know it, but the list draws the other entries.
    if (entry.key === "how") continue;
    const link = el("a");
    link.setAttribute("href", href(entry.key));
    if (entry.key === state.page) link.setAttribute("aria-current", "page");
    link.appendChild(icon(entry.icon, currentVariant()));
    link.appendChild(text(entry.label));

    if (entry.key === "prs" && state.needs !== null && state.needs !== undefined && state.needs !== "0") {
      const badge = el("span", undefined, state.needs);
      badge.setAttribute("title", "Pull requests that need you");
      link.appendChild(badge);
    }

    // R2: Pods opens into each pod and its pages, and Pull requests into its own groups. The entry
    // itself keeps opening its page - that is how the menu has always worked, and T2-R2 keeps it
    // in the menu for everybody - so folding is its own control beside it, in the same row.
    if (entry.key === "pods" || entry.key === "prs") {
      const pair = el("div", "nav-pair");
      pair.appendChild(link);
      pair.appendChild(foldButton(entry.key));
      nav.appendChild(pair);
      nav.appendChild(entry.key === "pods" ? podsNested(state) : prsNested(state));
      continue;
    }
    nav.appendChild(link);
  }

  // D27: the top cluster (Light, Themes, Tour) is gone. Themes stay in Settings; How it works and
  // the light/dark switch sit at the foot of the panel, as a real switch that says which mode is on.
  const control = side.querySelector(".fx-ctl");
  if (control instanceof HTMLElement) clear(control);

  let foot = /** @type {HTMLElement | null} */ (side.querySelector(".side-foot"));
  if (foot === null) {
    foot = el("div", "side-foot");
    foot.id = "side-foot";
    side.appendChild(foot);
  }
  clear(foot);
  const howEntry = NAV.find((entry) => entry.key === "how");
  const howLink = el("a", "side-how");
  howLink.setAttribute("href", href("how"));
  if (state.page === "how") howLink.setAttribute("aria-current", "page");
  howLink.appendChild(icon(howEntry?.icon ?? "help", currentVariant()));
  howLink.appendChild(text(howEntry?.label ?? "How it works"));
  foot.appendChild(howLink);

  const dark = currentMode() === "dark";
  const sw = buttonOf("", "mode-switch");
  // The shell's own appearance listener saves any #fx-theme click to the account (see main.js).
  sw.id = "fx-theme";
  sw.setAttribute("role", "switch");
  sw.setAttribute("aria-checked", String(dark));
  sw.setAttribute("aria-label", "Dark mode");
  const modeIcon = el("span", "mode-ico");
  modeIcon.appendChild(icon(dark ? "moon" : "sun", currentVariant()));
  const track = el("span", "mode-track");
  track.appendChild(el("i"));
  append(sw, [modeIcon, el("span", "mode-lab", dark ? "Dark" : "Light"), track]);
  sw.addEventListener("click", () => {
    toggleMode();
    drawNav(state);
    void paintBackground();
    // Settings shows which mode is on, so it is redrawn when the mode moves.
    if (window.location.hash.startsWith("#/settings")) {
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    }
  });
  foot.appendChild(sw);

  // The marker never sits in the list when the current page is in the footer: How it works marks
  // itself with aria-current and the list has no current item to slide to.
  if (state.page === "how") {
    nav.querySelector(":scope > .fx-ind")?.remove();
  } else {
    slideMarker(nav, "nav", "nav");
  }
}

/* --------------------------------------------------------------------------- */
/* The banner: first import, or the last sync failed                             */
/* --------------------------------------------------------------------------- */

/**
 * The banners a member sees above their figures, most urgent first, straight from the
 * API's `notices`. Each carries the one action it is about: reconnect GitHub (a full-page
 * navigation, because sign-in is a redirect), or try the sync again. A notice with no action
 * is information - the import in progress, or a rate limit that lifts by itself.
 *
 * The old single `banner` field is still read as a fallback, so a Worker from M2u and this
 * interface still agree.
 * @param {any} sync  the sync view from the API
 * @param {{ retry: () => void }} handlers
 * @returns {HTMLElement[]}
 */
export function noticeElements(sync, handlers) {
  if (!sync) return [];

  /** @type {{ kind: string, text: string, action: string | null, at_utc: string | null }[]} */
  const notices = Array.isArray(sync.notices)
    ? sync.notices
    : sync.banner
      ? [{ kind: sync.banner.kind, text: sync.banner.text, action: sync.banner.kind === "failed" ? "retry" : null, at_utc: sync.banner.at_utc ?? null }]
      : [];

  const elements = [];
  for (const notice of notices) {
    const bad = notice.kind === "failed" || notice.kind === "reconnect" || notice.kind === "rate_limited";
    const element = el("div", bad ? "banner bad" : "banner");
    element.setAttribute("role", "status");
    element.setAttribute("data-notice", notice.kind);
    element.appendChild(text(notice.text));

    if (notice.action === "reconnect") {
      const link = el("a", "btn", "Sign in again");
      link.setAttribute("href", SIGN_IN_URL);
      element.appendChild(link);
    } else if (notice.action === "retry") {
      const button = buttonOf("Try again");
      button.addEventListener("click", handlers.retry);
      element.appendChild(button);
    }
    if (notice.kind === "import" && typeof sync.progress?.percent === "number") {
      element.setAttribute("data-progress", String(sync.progress.percent));
    }
    elements.push(element);
  }
  return elements;
}

/**
 * The search-cap notice (M2's honesty rule kept): GitHub's search returns at most 1,000
 * results, so an import past that is a partial one and the page says so rather than
 * looking complete. The numbers are the sync status's own.
 * @param {any} sync
 * @returns {HTMLElement | null}
 */
export function capNotice(sync) {
  if (!sync || sync.capped !== true || typeof sync.cap !== "number") return null;
  const note = el("div", "banner");
  note.setAttribute("role", "status");
  note.appendChild(
    text(
      `Showing your most recent ${sync.cap.toLocaleString("en-GB")} pull requests; ` +
        "GitHub's search returns no more.",
    ),
  );
  return note;
}

/* --------------------------------------------------------------------------- */
/* Toast                                                                         */
/* --------------------------------------------------------------------------- */

/** @type {number} */
let toastTimer = 0;

/**
 * @param {string} message
 * @param {{ label: string, run: () => void } | null} [undo]
 */
export function toast(message, undo = null) {
  const { toast: element } = shell();
  clear(element);
  element.appendChild(el("span", undefined, message));
  if (undo !== null) {
    const button = buttonOf(undo.label);
    button.addEventListener("click", () => {
      element.hidden = true;
      undo.run();
    });
    element.appendChild(button);
  }
  element.hidden = false;
  window.clearTimeout(toastTimer);
  // The timer bar is a 7s CSS animation; hiding is the same 7s in script.
  toastTimer = window.setTimeout(() => {
    element.hidden = true;
  }, 7000);
}

/* --------------------------------------------------------------------------- */
/* The drawer                                                                    */
/* --------------------------------------------------------------------------- */

/** @type {HTMLElement | null} */
let lastFocus = null;

/**
 * @param {Node[]} children
 */
export function openDrawer(children) {
  const { panel } = shell();
  lastFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  clear(panel);

  const scrim = el("div", "scrim");
  scrim.setAttribute("data-close", "");
  scrim.addEventListener("click", () => closeDrawer());

  const aside = el("aside");
  aside.setAttribute("role", "dialog");
  aside.setAttribute("aria-modal", "true");
  aside.setAttribute("aria-label", "Details");
  aside.setAttribute("tabindex", "-1");
  append(aside, children);

  panel.appendChild(scrim);
  panel.appendChild(aside);
  panel.hidden = false;
  aside.focus();

  if (escapeHandler === null) {
    escapeHandler = (event) => {
      if (event.key === "Escape") closeDrawer();
    };
    document.addEventListener("keydown", escapeHandler);
  }
}

/** @returns {boolean} whether anything was open */
export function closeDrawer() {
  const { panel } = shell();
  if (panel.hidden) return false;
  panel.hidden = true;
  clear(panel);
  if (lastFocus !== null && lastFocus.isConnected) lastFocus.focus();
  lastFocus = null;
  return true;
}

/**
 * The drawer's own top row: what the pull request is, and a way out.
 * @param {string} repoLabel
 * @returns {HTMLElement}
 */
export function drawerHeader(repoLabel) {
  const row = el("div", "ch");
  row.appendChild(el("span", "hint", repoLabel));
  const close = buttonOf("Close");
  close.setAttribute("data-close", "");
  close.addEventListener("click", () => closeDrawer());
  row.appendChild(close);
  return row;
}

/* --------------------------------------------------------------------------- */
/* Sync now                                                                      */
/* --------------------------------------------------------------------------- */

/**
 * The Sync button: it starts real sync chunks and shows the progress the API reports.
 *
 * One press runs chunks until the Worker says it is done or its budget stopped it, so
 * the percentage on screen is the import's own progress, not a decoration. A press that
 * cannot start (no GitHub token in this environment) ends on the refusal the API gave.
 *
 * @param {{ onDone: (message: string) => void }} options
 * @returns {HTMLButtonElement}
 */
export function syncButton(options) {
  const button = buttonOf();
  button.textContent = "Sync now";

  let running = false;
  button.addEventListener("click", async () => {
    if (running) return;
    running = true;
    button.classList.add("busy");
    clear(button);
    const track = el("span", "fx-prog");
    const fill = el("i");
    track.appendChild(fill);
    const label = el("span", "fx-pt", syncLabel(null));
    button.appendChild(track);
    button.appendChild(label);

    /** @param {number | null} percent */
    const show = (percent) => {
      // The label is the import's own percentage, exactly as the status reports it, and it may
      // rise OR fall: a new sync whose total grew starts below the last one's 100%, and the
      // button must show that real figure rather than freeze at a stale 100%. A clamp that
      // "never goes below what was shown" would freeze a second sync and hide a stale status,
      // so there is none: no number until the status gives one, then always its real number.
      if (typeof percent !== "number") return;
      fill.style.width = `${percent}%`;
      label.textContent = syncLabel(percent);
    };

    try {
      // Ask the status for its figure first: the button then shows the import's real
      // percentage from the first frame instead of a decorative zero.
      const opening = await api.sync();
      if (typeof opening.progress?.percent === "number") show(opening.progress.percent);

      for (let chunk = 0; chunk < 12; chunk += 1) {
        const result = await api.syncChunk();
        const status = await api.sync();
        const percent = typeof status.progress?.percent === "number" ? status.progress.percent : null;
        if (percent !== null) show(percent);

        const stopped = result.status !== "ok" && result.status !== "budget_exhausted";
        if (stopped) throw new Error(typeof result.error === "string" ? result.error : String(result.status));
        if (status.state !== "importing" && status.progress?.awaiting_detail === 0) break;
      }

      button.classList.remove("busy");
      button.classList.add("done");
      clear(button);
      button.appendChild(icon("check", currentVariant()));
      button.appendChild(el("span", "fx-pt", "Synced just now"));

      // The success state stays on screen for a moment before the page reloads its
      // figures: a refresh that lands in the same frame would replace the button (and the
      // confirmation) with a fresh "Sync now", which reads as though nothing happened.
      window.setTimeout(() => {
        button.classList.remove("done");
        button.textContent = "Sync now";
        running = false;
        options.onDone("Synced just now.");
      }, 1200);
    } catch (error) {
      button.classList.remove("busy");
      clear(button);
      button.textContent = "Sync now";
      running = false;
      options.onDone(error instanceof Error ? `The sync could not run: ${error.message}` : "The sync could not run.");
    }
  });

  return button;
}

/* --------------------------------------------------------------------------- */
/* Theme picker (Settings > Appearance)                                          */
/* --------------------------------------------------------------------------- */

/**
 * @param {() => void} afterChange
 * @returns {HTMLElement}
 */
export function appearanceCard(afterChange) {
  const variant = currentVariant();
  const mode = currentMode();

  const card = el("section", "card");
  // The guided tour points at the picker (FEAT-T, step "settings").
  card.setAttribute("data-tour", "appearance");
  card.appendChild(el("h2", undefined, "Appearance"));
  card.appendChild(
    el("p", "hint", "Choose how OSSLedger looks. Your choice is remembered on this device."),
  );

  const themes = el("div", "themes");
  for (const [key, theme] of Object.entries(THEMES)) {
    const button = buttonOf(undefined, "theme");
    button.setAttribute("data-theme-pick", key);
    button.setAttribute("aria-pressed", String(key === variant));
    const swatch = el("span", `sw ${theme.swatch}`);
    button.appendChild(swatch);
    button.appendChild(el("b", undefined, theme.title));
    button.appendChild(el("span", undefined, theme.blurb));
    button.addEventListener("click", () => {
      setVariant(key);
      afterChange();
    });
    themes.appendChild(button);
  }
  card.appendChild(themes);

  const modes = el("div", "row modes");
  modes.appendChild(el("span", "hint", "Mode"));
  for (const option of /** @type {const} */ (["light", "dark"])) {
    const button = buttonOf(option === "light" ? "Light" : "Dark");
    button.setAttribute("data-mode-pick", option);
    button.setAttribute("aria-pressed", String(option === mode));
    button.addEventListener("click", () => {
      setMode(option);
      afterChange();
    });
    modes.appendChild(button);
  }
  card.appendChild(modes);

  return card;
}