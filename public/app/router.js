// @ts-check
/**
 * The router: which page, which tab, from the URL hash.
 *
 * Only the pages in `NAV` (below) are in the menu. A hash naming anything else is treated as
 * Overview, so a stale link cannot land on a page that does not exist. `NAV` is the one list:
 * add a page there when it has a page that works, and nowhere else.
 */

/** @typedef {"overview" | "prs" | "work" | "pods" | "stats" | "lessons" | "alerts" | "how" | "settings"} PageKey */

/**
 * @typedef {object} NavEntry
 * @property {PageKey} key
 * @property {string} label  the reference's wording, unchanged
 * @property {string} icon
 */

/** @type {NavEntry[]} */
export const NAV = [
  { key: "overview", label: "Overview", icon: "layout-dashboard" },
  { key: "prs", label: "Pull requests", icon: "git-pull-request" },
  // lane A / M4b: Find work, straight after the pull requests.
  { key: "work", label: "Find work", icon: "compass" },
  // M4 drew Pods only for a member already in one, and the owner overruled it on 2026-12-13
  // (D21): a member with no pod could not learn that the leaderboard, rotation, peer reviews or
  // credits existed, because those live only as tabs inside a pod. Discoverability wins, and the
  // Pods page explains the four features to a member who has none (T2-2).
  { key: "pods", label: "Pods", icon: "users" },
  { key: "stats", label: "Stats", icon: "chart-column" },
  // lane B / M5: Alerts sits after Stats and before Settings, the order D21 lists the pages in
  // ("... Stats, then Lessons, Alerts, Settings"). It enters the menu in the phase that gives
  // it a page that works.
  // lane B / M6: Lessons, in D21's order (before Alerts).
  { key: "lessons", label: "Lessons", icon: "open-book" },
  { key: "alerts", label: "Alerts", icon: "bell" },
  // T2-3: "How it works", beside Settings and after it, so the configuration page keeps its
  // familiar place and the explanation sits next to it. Linked from the tour's last step and
  // from Settings as well.
  { key: "settings", label: "Settings", icon: "settings" },
  { key: "how", label: "How it works", icon: "help" },
];

/**
 * A pod's pages, in the reference's order: the pod's tab strip, and the list the side menu shows
 * under Pods (FEAT-R, R2). The labels here are the interface's own; the page that draws the strip
 * adds each tab's one-sentence lead from its own list. The list is the count, so nothing here
 * quotes one.
 */
export const POD_PAGES = [
  { key: "activity", label: "Activity" },
  { key: "metrics", label: "Metrics" },
  { key: "leaderboard", label: "Leaderboard" },
  { key: "rotation", label: "Rotation" },
  { key: "reviews", label: "Reviews" },
  { key: "credits", label: "Credits" },
  { key: "members", label: "Members" },
];

/** The five groups, in the order the reference's tabs use. */
export const PR_TABS = [
  { key: "needs", label: "Needs you" },
  { key: "waiting", label: "Waiting on maintainers" },
  { key: "own", label: "In your own repos" },
  { key: "finished", label: "Finished" },
  { key: "hidden", label: "Hidden" },
];

/**
 * @typedef {object} Route
 * @property {PageKey} page
 * @property {string} tab
 */

/**
 * @param {string} hash
 * @returns {Route}
 */
export function parse(hash) {
  // A query inside the hash (`#/pods/leaderboard?pod=abc`) is part of the route, not of the
  // document's URL: the search string is empty for those links, so the pod id has to be read
  // from the hash itself.
  const route = (hash || "").replace(/^#\/?/, "").split("?")[0] ?? "";
  const parts = route.split("/");
  const name = parts[0] ?? "";
  const page = /** @type {PageKey} */ (NAV.some((entry) => entry.key === name) ? name : "overview");
  const tab = parts[1] ?? (page === "prs" ? "needs" : "");
  return { page, tab };
}

/**
 * @param {PageKey} page
 * @param {string} [tab]
 * @returns {string}
 */
export function href(page, tab) {
  return tab ? `#/${page}/${tab}` : `#/${page}`;
}

/**
 * The query inside the hash, as parameters. `#/pods/leaderboard?pod=abc` gives `{ pod: "abc" }`.
 * @param {string} hash
 * @returns {URLSearchParams}
 */
export function hashQuery(hash) {
  const query = (hash || "").split("?")[1] ?? "";
  return new URLSearchParams(query);
}

/**
 * @param {PageKey} page
 * @returns {string}
 */
export function pageLabel(page) {
  return NAV.find((entry) => entry.key === page)?.label ?? "Overview";
}
