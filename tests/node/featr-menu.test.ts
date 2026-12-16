import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { NAV, POD_PAGES, PR_TABS, parse } from "../../public/app/router.js";
import { POD_TABS } from "../../public/app/pages/pods.js";

/*
 * FEAT-R, row FR-R11: the nested side menu, and FR-R13: a marker that follows its item.
 *
 * The browser run proves the behaviour - the indent, the fold, the list surviving a redraw, the
 * fold on a phone. What is here is the contract underneath it, which a refactor could quietly
 * break: one list of a pod's pages rather than two that drift, links that the router reads as the
 * page they name, the folded state living outside the DOM (the menu is rebuilt whenever the theme
 * changes), and no nested list for a member with no pod.
 */

const ROOT = fileURLToPath(new URL("../..", import.meta.url).toString());

/** @param {string} name */
function source(name: string): string {
  return readFileSync(join(ROOT, "public", "app", name), "utf8");
}

test("FR-R11: a pod's pages are one list, so the menu and the tab strip cannot drift", () => {
  assert.deepEqual(
    POD_PAGES.map((page) => page.key),
    POD_TABS.map((tab) => tab.key),
    "the menu's list of a pod's pages is not the tab strip's list",
  );
  assert.deepEqual(
    POD_PAGES.map((page) => page.label),
    POD_TABS.map((tab) => tab.label),
    "a page is called one thing in the menu and another on the strip",
  );
  assert.deepEqual(
    POD_PAGES.map((page) => page.key),
    ["activity", "metrics", "leaderboard", "rotation", "reviews", "credits", "members"],
    "the menu's seven pages are not the seven the pod has",
  );
});

test("FR-R11: Pull requests opens into its own five groups", () => {
  assert.deepEqual(
    PR_TABS.map((tab) => tab.key),
    ["needs", "waiting", "own", "finished", "hidden"],
    "the pull requests list is not the five groups the page has",
  );
  const chrome = source("chrome.js");
  assert.match(chrome, /for \(const tab of PR_TABS\)/, "the menu's pull request list is not built from the one list");
});

test("FR-R11: every nested link is a page the router reads back as itself", () => {
  const chrome = source("chrome.js");
  // The pod pages: `#/pods/<page>?pod=<id>`, which the router reads as the pods page and that tab.
  const href = /pageLink\.setAttribute\("href", `([^`]+)`\)/.exec(chrome)?.[1] ?? "";
  assert.equal(href, "#/pods/${page.key}?pod=${encodeURIComponent(pod.id)}", `the menu's pod link is ${href}`);
  for (const page of POD_PAGES) {
    const route = parse(href.replace("${page.key}", page.key).replace("${encodeURIComponent(pod.id)}", "sp-1"));
    assert.equal(route.page, "pods");
    assert.equal(route.tab, page.key, `the menu's ${page.key} link does not land on that tab`);
  }
  // ...and the five pull request groups through the router's own href.
  for (const tab of PR_TABS) {
    const route = parse(`#/prs/${tab.key}`);
    assert.equal(route.page, "prs");
    assert.equal(route.tab, tab.key);
  }
});

test("FR-R11: Pods is still a menu entry of its own, in the menu for every member", () => {
  const keys = NAV.map((entry) => entry.key);
  assert.ok(keys.includes("pods"), "Pods left the menu");
  assert.equal(keys.indexOf("pods"), keys.indexOf("work") + 1, "Pods is not after Find work, where T2-R2 put it");
  // The entry keeps its href and its own name: the fold is a second control beside it, not a
  // replacement for opening the page.
  const chrome = source("chrome.js");
  assert.match(chrome, /link\.setAttribute\("href", href\(entry\.key\)\)/, "the menu entry no longer links to its page");
});

test("FR-R11: the folded state lives outside the DOM, so a redraw cannot lose it", () => {
  const chrome = source("chrome.js");
  // The Light button redraws the whole menu. The fold state is module state for exactly that
  // reason, and the pod the list was open on is carried in the state the menu is drawn from.
  // The fold is module state, declared once at the top level of the module, never on an element.
  assert.match(chrome, /^const folds = \{[^}]*\bpods:[^}]*\bprs:[^}]*\bshut: new Set\(\), open: new Set\(\) \};/m, "the fold state is not module state");
  // Owner, 2026-12-14: a nested list opens on its own section and is folded elsewhere; a hand-made
  // choice survives redraws on the same page. settleFolds is that rule, and drawNav applies it.
  assert.match(chrome, /if \(!folds\.podsChosen\) folds\.pods = page === "pods";/, "Pods' list does not open with its own section");
  assert.match(chrome, /if \(!folds\.prsChosen\) folds\.prs = page === "prs";/, "Pull requests' list does not open with its own section");
  assert.match(chrome, /settleFolds\(state\.page\);/, "the menu does not apply the fold rule when it draws");
  assert.match(chrome, /let lastNavState = /, "the menu does not keep the state it was last drawn from");
  assert.match(chrome, /drawNav\(state\);/, "the Light button no longer redraws the menu");
});

test("FR-R11: a member with no pod gets no nested list, and Pods behaves as it always did", () => {
  const chrome = source("chrome.js");
  // The list is empty and drawn empty: nothing to indent, nothing to fold open.
  assert.match(chrome, /if \(podList\.length === 0\) return list;/, "an empty pod list still draws a nested list");
  assert.match(chrome, /if \(!podsAsked\) \{/, "the menu asks for the member's pods more than once");
});

test("FR-R11: on a phone the nested list stays folded away", () => {
  const css = readFileSync(join(ROOT, "public", "app.css"), "utf8");
  const phone = /@media \(max-width: 760px\) \{[\s\S]*?\.subnav, \.nav-fold \{ display: none; \}[\s\S]*?\}/.exec(css);
  assert.ok(phone !== null, "a phone width does not fold the menu's nested lists away");
});

test("FR-R13: the marker follows the size of the item it marks", () => {
  const effects = source("effects.js");
  assert.match(effects, /new ResizeObserver\(/, "nothing re-places the marker when its item changes size");
  assert.match(effects, /watcher\.observe\(current\)/, "the observer watches nothing");
  // The marker is placed on the list's own items: a nested link marked as current must not take the
  // marker the top-level entry is wearing.
  assert.match(effects, /const CURRENT_ITEM = "\[aria-current\]:not\(\.subnav a\)";/, "the marker's current item is not the list's own");
  assert.match(effects, /box\.querySelector\(CURRENT_ITEM\)/, "the marker does not look for the list's own current item");
});
