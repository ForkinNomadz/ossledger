// @ts-check
/**
 * The interface's entry point: paint the theme, start the background, route the hash to
 * a page, and dispatch the actions back to the API.
 *
 * Order matters in one place: the theme is painted before the first request, so the first
 * paint is already in the member's chosen theme rather than flashing the default.
 *
 * State that is not in the URL (the filter text, the sort, the page offset) lives here
 * and is reset when the page changes, exactly as the reference resets it on a hashchange.
 */

import { api, SIGN_IN_URL } from "./api.js";
import { plainReason } from "./errors.js";
import {
  capNotice,
  closeDrawer,
  noticeElements,
  drawNav,
  shell,
  syncButton,
  toast,
} from "./chrome.js";
import { append, buttonOf, clear, el } from "./dom.js";
import {
  applyFlair,
  observeCharts,
  pageEnter,
  paintBackground,
  runLoadBar,
  slideMarker,
  startBackground,
  wirePointer,
} from "./effects.js";
import { hashQuery, parse, pageLabel } from "./router.js";
import { applyAccountAppearance, currentVariant, deviceAppearance, paint } from "./theme.js";
import { maybeAutoStart, reflowAfterPage } from "./tour.js";
import { showDetail, showFollowUp } from "./drawer.js";
import { render as renderOverview } from "./pages/overview.js";
import { render as renderPrs } from "./pages/prs.js";
import { render as renderStats } from "./pages/stats.js";
import { render as renderPods } from "./pages/pods.js";
import { render as renderWork } from "./pages/work.js";
import { render as renderSettings } from "./pages/settings.js";
// lane B / M5: the alerts page.
import { render as renderAlerts } from "./pages/alerts.js";
// lane B / M6: the lessons page.
import { render as renderLessons } from "./pages/lessons.js";
// T2-3: the How it works page (static; it reads nothing from the server).
import { render as renderHow } from "./pages/how.js";

/**
 * The pages of the current list that are on screen: "Show 25 more" grows the list rather
 * than turning the page, which is what the design's counter ("Showing 50 of 120") means.
 * @typedef {{ page: string, tab: string, q: string, sort: string, outcome: string, long: boolean, pages: number, needs: string | null }} State
 */

/** @type {State} */
const state = { page: "overview", tab: "", q: "", sort: "", outcome: "", long: false, pages: 1, needs: null };

/** @type {any} */
let lastSync = null;
/** @type {string | null} */
let accountLogin = null;

const PAGE_SIZE = 25;

/* --------------------------------------------------------------------------- */
/* Loading and rendering                                                         */
/* --------------------------------------------------------------------------- */

/** A failure that means "sign in again": the signed-out page, not an error. */
const AUTH_ERROR = /auth_required|revoked_token|invalid_token/;

/**
 * The Overview read, borrowed by the pages that draw the sync banner and the menu badge from it.
 * A page with its own data still opens when this read fails, but the failure is carried back to
 * the page and shown (AUD-23): it is never turned into an empty answer without a word. A session
 * that has gone is still a sign-in, so that error is rethrown.
 * @returns {Promise<any>}
 */
async function readChrome() {
  try {
    return await api.overview();
  } catch (error) {
    if (error instanceof Error && AUTH_ERROR.test(error.message)) throw error;
    return { sync: null, chrome_error: plainReason(error) };
  }
}

/**
 * @param {string} page
 * @returns {Promise<{ payload: any, chrome: any }>}
 */
async function load(page) {
  if (page === "prs") {
    const query = new URLSearchParams();
    query.set("group", state.tab === "" ? "needs" : state.tab);
    if (state.sort !== "") query.set("sort", state.sort);
    if (state.q !== "") query.set("q", state.q);
    if (state.outcome !== "") query.set("outcome", state.outcome);
    if (state.long) query.set("long", "1");
    query.set("limit", String(PAGE_SIZE * state.pages));
    query.set("offset", "0");
    const payload = await api.prs(query.toString());
    return { payload, chrome: payload };
  }

  if (page === "overview") {
    const payload = await api.overview();
    return { payload, chrome: payload };
  }

  if (page === "work") {
    // Find work is a pod's page: the caller's first pod, or the one named in the hash.
    const pods = await api.pods();
    const chosenId = hashQuery(window.location.hash).get("pod") ?? "";
    const id = chosenId !== "" ? chosenId : (pods.spaces?.[0]?.id ?? "");
    // Followed repositories are the member’s own, whether or not there is a pod.
    const [chrome, followed] = await Promise.all([readChrome(), api.followed().catch(() => null)]);
    if (id === "") {
      return {
        payload: { pods, pod: null, followed },
        chrome: { sync: chrome?.sync ?? null, chrome_error: chrome?.chrome_error ?? null },
      };
    }

    try {
      const [tasks, repos] = await Promise.all([api.podTasks(id), api.podRepos(id)]);
      const list = pods.spaces.find(/** @param {any} entry */ (entry) => entry.id === id);
      return {
        payload: {
          pods,
          pod: { id, name: list?.name ?? tasks.name ?? "" },
          filter: state.tab === "mine" ? "mine" : "all",
          tasks: tasks.tasks ?? [],
          tasks_display: tasks.tasks_display,
          free_display: tasks.free_display,
          claimed_display: tasks.claimed_display,
          repos: repos.repos ?? [],
          issue_refresh: repos.issue_refresh ?? null,
          can_release: list?.role === "owner",
          followed,
        },
        chrome: { sync: chrome?.sync ?? null, chrome_error: chrome?.chrome_error ?? null },
      };
    } catch (error) {
      if (error instanceof Error && /not_found/.test(error.message)) {
        return { payload: { pods: { spaces: [] }, pod: null, followed }, chrome: { sync: chrome?.sync ?? null, chrome_error: chrome?.chrome_error ?? null } };
      }
      throw error;
    }
  }

  if (page === "pods") {
    // Which pod, then that pod's tab. The list is one call; the tab's data is one more. Both
    // are scoped to the member by the Worker, so an id in the URL that is not theirs answers
    // 404 and the page says so rather than showing an empty pod.
    const pods = await api.pods();
    // The pod id is in the hash (`#/pods/leaderboard?pod=abc`), not in the document's search.
    const chosenId = hashQuery(window.location.hash).get("pod") ?? "";
    const first = pods.spaces?.[0]?.id ?? "";
    const id = chosenId !== "" ? chosenId : first;
    const tab = state.tab === "" ? "activity" : state.tab;

    if (id === "") {
      return { payload: { tab, pods, pod: null }, chrome: { sync: null } };
    }

    const chrome = await readChrome();
    /** @type {any} */
    const payload = {
      tab,
      pods,
      pod: null,
      role: "member",
      activity: null,
      metrics: null,
      rotation: null,
      credits: null,
      audit: null,
      leaderboard: null,
      members: null,
      channel: null,
    };
    try {
      const list = pods.spaces.find(/** @param {any} entry */ (entry) => entry.id === id);
      payload.pod = { id, name: list?.name ?? "" };
      // Whether the caller shares with this pod, so an empty page can offer the switch rather
      // than looking broken (sharing is opt-in).
      payload.you_share = list?.sharing === true;
      // The caller's role, for every tab: the tab strip offers the owner-only audit view only to
      // the pod's owner, and the route refuses anyone else anyway (A8).
      payload.role = list?.role ?? "member";
      // FEAT-AML: the Activity, Metrics and Leaderboard tabs read for themselves, the way the
      // Credits and Rotation tabs do, so each can say "loading" and then "that read failed, try
      // again" inside itself instead of failing the whole page.
      if (tab === "metrics") payload.metrics = null;
      // FEAT-R (item 5): the Reviews tab reads for itself, so it can say "loading" and then "that
      // read failed, try again" inside the tab. Handing it data here would make a failed read a
      // failed page, which is the one thing FR-R10 forbids.
      else if (tab === "reviews") payload.reviews = null;
      // FEAT-CR: the Credits and Rotation tabs read for themselves, the way the Reviews tab does, so
      // each can say "loading" and then "that read failed, try again" inside itself instead of
      // failing the whole page.
      else if (tab === "rotation") payload.rotation = null;
      else if (tab === "credits") payload.credits = null;
      else if (tab === "audit") {
        // The audit view is the owner's: the route answers 403 to anybody else, which is not an
        // error worth a red card, so it is only asked for by an owner and refused plainly if it
        // somehow arrives otherwise.
        if (payload.role === "owner") payload.audit = await api.creditsAudit(id);
        else payload.audit = "refused";
      }
      else if (tab === "leaderboard") payload.leaderboard = null;
      else if (tab === "members") {
        payload.members = await api.podMembers(id);
        // FEAT-PDC (D26): the pod's Discord channel state, read beside the member list. A failed
        // read is said plainly in the card rather than failing the whole tab.
        try {
          payload.channel = await api.podChannel(id);
        } catch {
          payload.channel = null;
        }
      }
      else {
        // `?member=<login>` was the old activity page's "See all N" link; the new board carries it
        // as the initial Member filter, so a link that predates this round still opens on that
        // member's cards.
        payload.member = hashQuery(window.location.hash).get("member") ?? "";
        payload.activity = null;
      }
    } catch (error) {
      // Not a member (or the pod is gone): the page shows the create-or-join card again,
      // which is the only honest thing it can say.
      if (error instanceof Error && /not_found/.test(error.message)) {
        return { payload: { tab, pods: { spaces: [] }, pod: null }, chrome: { sync: null } };
      }
      throw error;
    }
    return { payload, chrome: { sync: chrome?.sync ?? null, chrome_error: chrome?.chrome_error ?? null } };
  }

  if (page === "stats") {
    // The Stats page carries no group counts of its own, so the menu badge and the
    // banner come from the Overview read model, which is one cheap call.
    const [payload, chrome] = await Promise.all([api.stats(), api.overview()]);
    return { payload, chrome };
  }

  if (page === "settings") {
    // lane B / M5: the settings page also carries the alert opt-in and the follow-up
    // threshold, so one more read comes with it. A failure there must not take the whole page
    // down: the tokens and the account are the older surfaces, and an alerts read that fails
    // shows the card's own error instead.
    const [tokens, me, alerts, followed] = await Promise.all([
      api.tokens(), api.me(), api.alertSettings().catch(() => null), api.followed().catch(() => null),
    ]);
    return {
      payload: { tokens: tokens.tokens ?? [], recentCalls: tokens.recent_calls ?? [], account: me.user ?? null, sync: me.sync ?? null, alerts, followed },
      chrome: { sync: me.sync, login: me.user?.login ?? null },
    };
  }

  // lane B / M5: the alerts page reads two models: the unseen ones (with the counts the
  // filter shows) and the history for the chosen kind. The kind lives in the hash, so a
  // filtered page can be linked to and survives a reload.
  if (page === "alerts") {
    const kind = hashQuery(window.location.hash).get("kind") ?? "";
    const [pending, history, chrome] = await Promise.all([
      api.alerts(),
      api.alertHistory(kind),
      readChrome(),
    ]);
    return { payload: { pending, history, kind }, chrome };
  }

  // T2-3: How it works is static, so the page needs nothing: the shell's own reads (the needs
  // badge and the sync banner) are the only ones it borrows, and a failure there is carried to
  // the page rather than taking it down.
  if (page === "how") {
    const chrome = await readChrome();
    return { payload: {}, chrome };
  }

  // lane B / M6: the lessons page. The queue is fetched only when the caller is the instance
  // owner: a 403 for everybody else is not an error worth showing, so the read is conditional
  // on the answer the lessons read already gave.
  if (page === "lessons") {
    const lessons = await api.lessons();
    const queue = lessons.is_owner === true ? await api.lessonQueue().catch(() => null) : null;
    const chrome = await readChrome();
    return { payload: { lessons, queue }, chrome };
  }

  const chrome = await api.overview();
  return { payload: { sync: chrome.sync }, chrome };
}

/**
 * @param {string} page
 * @param {any} payload
 * @returns {HTMLElement[]}
 */
function renderPage(page, payload) {
  const handlers = {
    handle: (/** @type {string} */ id) => act("handle", id),
    snooze: (/** @type {string} */ id) => act("snooze", id),
    restore: (/** @type {string} */ id) => act("restore", id),
    followUp: (/** @type {string} */ id) => openFollowUp(id),
  };

  const ctx = {
    openDetail: (/** @type {string} */ id) => openDetail(id),
    handlers,
    sync: () => syncButton({ onDone: (/** @type {string} */ message) => finishSync(message) }),
    onRetry: () => runSync(),
    reload: () => void route(true),
    role: typeof payload.role === "string" ? payload.role : "member",
    signOut: () => void route(false),
    setFilter: (/** @type {string} */ q) => {
      state.q = q;
      state.pages = 1;
      void route(true);
    },
    setSort: (/** @type {string} */ sort) => {
      state.sort = sort;
      state.pages = 1;
      void route(true);
    },
    setOutcome: (/** @type {string} */ outcome) => {
      state.outcome = outcome;
      state.pages = 1;
      void route(true);
    },
    setLong: (/** @type {boolean} */ on) => {
      state.long = on;
      state.pages = 1;
      void route(true);
    },
    showMore: () => {
      state.pages += 1;
      void route(true);
    },
  };

  if (page === "prs") return renderPrs(payload, ctx);
  if (page === "work") return renderWork(payload, ctx);
  if (page === "pods") return renderPods(payload, ctx);
  if (page === "stats") return renderStats(payload, ctx);
  if (page === "settings") return renderSettings(payload, ctx);
  if (page === "alerts") return renderAlerts(payload, ctx);
  if (page === "lessons") return renderLessons(payload, ctx);
  if (page === "how") return renderHow(payload, ctx);
  return renderOverview(payload, ctx);
}

/**
 * What the menu needs to draw itself: the page and its tab, the pod the page is showing, and the
 * member's pods when the page's own read already carried them. A page whose read failed passes
 * `null`, and the menu keeps the list it drew last.
 * @param {any} payload
 * @returns {{ page: string, needs: string | null, tab: string, pod?: string, pods?: { id: string, name: string }[] }}
 */
function navState(payload) {
  /** @type {{ page: string, needs: string | null, tab: string, pod?: string, pods?: { id: string, name: string }[] }} */
  const next = { page: state.page, needs: state.needs, tab: state.tab };
  const pod = payload?.pod;
  if (pod !== null && pod !== undefined && typeof pod.id === "string") next.pod = pod.id;
  const list = payload?.pods?.spaces;
  if (Array.isArray(list)) next.pods = list.map((/** @type {any} */ entry) => ({ id: String(entry.id), name: String(entry.name) }));
  return next;
}

/**
 * Render the current route. `sameRoute` keeps the filter, sort and page offset, which is
 * what an action or a paging step wants; a hash change resets them.
 * @param {boolean} [sameRoute]
 * @returns {Promise<void>}
 */
/**
 * The route read in flight, so a slow earlier route can never draw over a newer one (the tour's
 * hash nudges and quick Back/Next moves can leave two loads running; only the last one asked for
 * is the page the reader is on).
 */
let routeSeq = 0;

async function route(sameRoute = false) {
  const seq = (routeSeq += 1);
  const { main } = shell();
  const next = parse(window.location.hash);
  if (!sameRoute) {
    state.page = next.page;
    state.tab =
      next.page === "prs"
        ? (next.tab === "" ? "needs" : next.tab)
        : next.page === "pods"
          ? (next.tab === "" ? "activity" : next.tab)
          : "";
    state.q = "";
    state.sort = "";
    state.outcome = "";
    state.long = false;
    state.pages = 1;
  } else {
    state.page = next.page;
    if (next.page === "prs") state.tab = next.tab === "" ? "needs" : next.tab;
  }

  runLoadBar();
  closeDrawer();

  // The filter, the sort and the threshold are re-rendered on every keystroke, so the
  // field that had focus is remembered and focused again afterwards - otherwise typing
  // loses the caret after the first character.
  const active = document.activeElement;
  const focused =
    active instanceof HTMLElement && main.contains(active) ? (Object.keys(active.dataset)[0] ?? null) : null;

  try {
    const { payload, chrome } = await load(state.page);
    // A newer route was asked for while this one was reading: let it be the one that draws.
    if (seq !== routeSeq) return;
    lastSync = chrome.sync ?? payload.sync ?? lastSync;
    state.needs = firstTile(chrome, "needs");

    // FEAT-R (R2): the menu draws the nested lists too, so it is told which pod and tab the page is
    // showing and, where the page already has them, the member's pods.
    drawNav(navState(payload));
    const who = document.getElementById("brand-who");
    const login = typeof payload.login === "string" ? payload.login : accountLogin;
    if (who !== null && login !== null) who.textContent = login;

    clear(main);
    // Which page has actually been rendered. The guided tour waits on this rather than on a
    // heading (the Pods page's heading is the pod's name), and the browser run compares it with
    // the page a step says it is about.
    main.dataset.page = state.page;
    for (const notice of noticeElements(lastSync, { retry: () => runSync() })) main.appendChild(notice);
    const cap = capNotice(lastSync);
    if (cap !== null) main.appendChild(cap);
    const missing = chromeNotice(chrome.chrome_error);
    if (missing !== null) main.appendChild(missing);
    append(main, renderPage(state.page, payload));

    document.title = `OSSLedger · ${pageLabel(/** @type {any} */ (state.page))}`;
    afterRender();

    // FEAT-T: the tour starts by itself the first time a member lands on Overview (once per
    // device, never again after it has been finished or skipped), and a page that renders
    // underneath an open tour is re-pointed at what is now on screen.
    reflowAfterPage();
    maybeAutoStart(state.page);

    if (focused !== null) {
      const field = main.querySelector(`[data-${focused}]`);
      if (field instanceof HTMLElement) {
        field.focus();
        if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) {
          const end = field.value.length;
          try {
            field.setSelectionRange(end, end);
          } catch {
            // A number input has no selection; focusing it is enough.
          }
        }
      }
    }
  } catch (error) {
    // A stale route's failure must not replace the page a newer route has already drawn.
    if (seq !== routeSeq) return;
    // A session that has gone is not an error page: it is the signed-out page, with the
    // sign-in button. Anything else is shown as it is, with a way to try again.
    if (error instanceof Error && AUTH_ERROR.test(error.message)) {
      renderSignedOut();
      return;
    }
    clear(main);
    main.appendChild(errorCard(error));
    drawNav(navState(null));
  }
}

/* --------------------------------------------------------------------------- */
/* Signed out                                                                    */
/* --------------------------------------------------------------------------- */

/** The sentence for each sign-in failure the Worker redirects back with. */
const SIGN_IN_ERRORS = {
  state_mismatch: "That sign-in link had expired or came from another site, so it was refused. Try again.",
  scopes_present: "GitHub gave this site a token with a permission on it. It was refused and never stored. Try again.",
  not_configured:
    "This instance has no GitHub sign-in app configured yet. Whoever runs it needs to set OAUTH_CLIENT_ID and OAUTH_CLIENT_SECRET (see the README). Until then, the development identity headers still work.",
  exchange_failed: "GitHub did not complete the sign-in. Try again.",
  code_missing: "GitHub sent no code back. Try again.",
  profile_failed: "GitHub did not return your profile. Try again.",
};

/**
 * The signed-out page, from the design reference: who this is for, the one button, and the
 * four promises about what signing in does and does not do.
 */
function renderSignedOut() {
  const { main, side } = shell();
  const side2 = side.querySelector("#nav");
  if (side2 instanceof HTMLElement) clear(side2);

  clear(main);
  document.title = "OSSLedger · Sign in";

  const card = el("div", "signin");
  card.appendChild(el("h1", undefined, "OSSLedger"));
  card.appendChild(
    el(
      "p",
      undefined,
      "See which of your pull requests need you, find work without colliding with your pod, and track how your contributions go.",
    ),
  );

  const error = new URLSearchParams(window.location.search).get("signin_error");
  if (error !== null) {
    const code = /** @type {keyof typeof SIGN_IN_ERRORS} */ (error);
    const message = SIGN_IN_ERRORS[code] ?? "That sign-in did not complete. Try again.";
    const box = el("div", "banner bad");
    box.setAttribute("role", "alert");
    box.appendChild(document.createTextNode(message));
    card.appendChild(box);
  }

  const signIn = el("a", "btn primary big", "Sign in with GitHub");
  signIn.setAttribute("href", SIGN_IN_URL);
  card.appendChild(signIn);

  const list = el("ul");
  for (const line of [
    "Asks GitHub for no permissions. It cannot change anything on your account.",
    "Reads public activity only. Private repositories are never included.",
    "You see only your own data unless you choose to share with a pod.",
    "You can delete everything about you at any time.",
  ]) {
    const item = el("li");
    if (line.startsWith("Asks GitHub for")) {
      item.appendChild(document.createTextNode("Asks GitHub for "));
      item.appendChild(el("b", undefined, "no permissions"));
      item.appendChild(document.createTextNode(". It cannot change anything on your account."));
    } else if (line.startsWith("Reads public")) {
      item.appendChild(document.createTextNode("Reads "));
      item.appendChild(el("b", undefined, "public"));
      item.appendChild(document.createTextNode(" activity only. Private repositories are never included."));
    } else {
      item.appendChild(document.createTextNode(line));
    }
    list.appendChild(item);
  }
  card.appendChild(list);
  main.appendChild(card);
}

/**
 * The menu badge's number, from whichever read model answered: the Overview tile or the
 * Pull requests group counts.
 * @param {any} chrome
 * @param {string} key
 * @returns {string | null}
 */
function firstTile(chrome, key) {
  const tile = Array.isArray(chrome?.tiles) ? chrome.tiles.find((/** @type {any} */ entry) => entry.key === key) : null;
  if (tile !== undefined && tile !== null) return String(tile.display);
  if (chrome?.counts_display !== undefined) return String(chrome.counts_display[key] ?? "0");
  return null;
}

function afterRender() {
  const { main } = shell();
  const tabs = main.querySelector(".tabs");
  if (tabs instanceof HTMLElement) slideMarker(tabs, "tabs", state.tab);
  observeCharts(main, main);
  pageEnter(main);
}

/**
 * @param {unknown} error
 * @returns {HTMLElement}
 */
function errorCard(error) {
  const card = el("section", "card");
  card.appendChild(el("h2", undefined, "That page could not be loaded"));
  const reason = plainReason(error);
  card.appendChild(el("p", "hint", `Nothing has been lost. The page could not be read because ${reason}.`));
  const retry = buttonOf("Try again");
  retry.addEventListener("click", () => void route(true));
  card.appendChild(retry);
  return card;
}

/**
 * The banner for a failed Overview read on a page that only borrows it (AUD-23): the page
 * opened, but the sync status is missing, and it says so with a way to try again.
 * @param {string | null | undefined} reason
 * @returns {HTMLElement | null}
 */
function chromeNotice(reason) {
  if (typeof reason !== "string" || reason === "") return null;
  const box = el("div", "banner bad");
  box.setAttribute("role", "alert");
  box.appendChild(el("span", undefined, `The sync status could not be loaded because ${reason}. The rest of this page loaded.`));
  const retry = buttonOf("Try again");
  retry.addEventListener("click", () => void route(true));
  box.appendChild(retry);
  return box;
}

/* --------------------------------------------------------------------------- */
/* Actions                                                                       */
/* --------------------------------------------------------------------------- */

/**
 * @param {"handle" | "snooze" | "restore"} action
 * @param {string} id
 * @returns {Promise<void>}
 */
async function act(action, id) {
  try {
    if (action === "handle") {
      await api.handle(id);
      toast("Hidden as handled.", { label: "Undo", run: () => void act("restore", id) });
    } else if (action === "snooze") {
      await api.snooze(id);
      toast("Snoozed for 3 days.", { label: "Undo", run: () => void act("restore", id) });
    } else {
      await api.restore(id);
      toast("Brought back.");
    }
    await route(true);
  } catch (error) {
    toast(error instanceof Error ? error.message : "That action did not go through.");
  }
}

/**
 * @param {string} id
 * @returns {Promise<void>}
 */
async function openDetail(id) {
  try {
    const detail = await api.detail(id);
    showDetail(detail, drawerHandlers());
  } catch (error) {
    toast(error instanceof Error ? error.message : "That pull request could not be opened.");
  }
}

/**
 * @param {string} id
 * @returns {Promise<void>}
 */
async function openFollowUp(id) {
  try {
    const detail = await api.detail(id);
    showFollowUp(detail, drawerHandlers());
  } catch (error) {
    toast(error instanceof Error ? error.message : "That draft could not be prepared.");
  }
}

/**
 * lane B / M6: the drawer's full handler set, in one place so the two drawers cannot drift.
 * Saving a lesson is the only one that writes from inside the drawer.
 * @returns {any}
 */
function drawerHandlers() {
  return {
    handle: (/** @type {string} */ prId) => void act("handle", prId),
    snooze: (/** @type {string} */ prId) => void act("snooze", prId),
    restore: (/** @type {string} */ prId) => void act("restore", prId),
    saveLesson: (/** @type {{ text: string, target: string, pr_id: string }} */ input) =>
      api.createLesson(input).then(() => undefined),
    lessonSaved: () => {
      closeDrawer();
      toast("Lesson saved privately. See it under Lessons.");
      void route(true);
    },
    lessonFailed: (/** @type {string} */ message) => toast(message),
    reload: () => void route(true),
    close: () => closeDrawer(),
  };
}

/** A sync started from the failed banner's "Try again". */
function runSync() {
  const button = document.querySelector(".ph button");
  if (button instanceof HTMLElement) button.click();
}

/**
 * @param {string} message
 * @returns {void}
 */
function finishSync(message) {
  toast(message);
  void route(true);
}

/* --------------------------------------------------------------------------- */
/* Boot                                                                          */
/* --------------------------------------------------------------------------- */

async function boot() {
  paint();
  applyFlair(currentVariant());

  wirePointer();
  runLoadBar();
  await startBackground();

  // Who is this? The account's theme wins over the device's, and an account that has never
  // chosen adopts what this device has (D21: the choice belongs to the member; M3 moves it
  // off the device).
  try {
    const me = await api.me();
    accountLogin = me.user?.login ?? null;
    const stored = await api.appearance();
    if (applyAccountAppearance(stored.appearance ?? null) === false) {
      const device = deviceAppearance();
      await api.saveAppearance(device.variant, device.mode).catch(() => undefined);
    }
  } catch (error) {
    const unauthorised = error instanceof Error && /auth_required|revoked_token|invalid_token/.test(error.message);
    if (unauthorised) {
      renderSignedOut();
      return;
    }
    // Anything else (a network blip, a misconfigured instance) still gets the signed-out
    // page rather than a blank screen: it is the only page that works without an account.
    renderSignedOut();
    return;
  }

  window.addEventListener("hashchange", () => {
    void route(false);
  });
  // The mode and theme buttons repaint the shader; a change from Settings also redraws
  // the page, because the picker shows which theme and mode are on.
  document.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (target === null) return;
    if (target.closest("[data-theme-pick], [data-mode-pick], #fx-theme") !== null) {
      void paintBackground();
      // The choice belongs to the member, so it is written to the account as well as kept on
      // this device: another browser picks it up on its next load.
      const device = deviceAppearance();
      void api.saveAppearance(device.variant, device.mode).catch(() => undefined);
    }
  });

  await route(false);
}

void boot();