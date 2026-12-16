import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { NAV } from "../../public/app/router.js";
import { sentenceCount } from "../../public/app/tourSteps.js";
import { POD_FEATURES, POD_TABS } from "../../public/app/pages/pods.js";

/*
 * T2-R2 and T2-R3: Pods in the menu, the pod features explained without a pod, and every tab
 * reachable.
 *
 * What can be proved without a browser is the data and the wiring: the menu entry exists for
 * every member; the four features each say what they are in one or two short sentences and each
 * carries an example labelled "Example"; and the tab strip is built from one list with no tab
 * conditioned on a role. The browser run (scripts/featt2_e2e.mjs) proves the page really draws
 * them for a member with no pod.
 */

const ROOT = fileURLToPath(new URL("../..", import.meta.url).toString());

/** @param {string} name */
function source(name: string): string {
  return readFileSync(join(ROOT, "public", "app", name), "utf8");
}

test("Pods is in the menu for every member, after Find work", () => {
  const keys = NAV.map((entry) => entry.key);
  const pods = keys.indexOf("pods");
  const work = keys.indexOf("work");
  assert.notEqual(pods, -1, "Pods is not in the menu at all");
  assert.equal(pods, work + 1, "Pods does not sit straight after Find work");

  // The menu builder draws every entry in NAV: no entry may be skipped for a member without a pod.
  const chrome = source("chrome.js");
  assert.doesNotMatch(chrome, /hasPod/, "the menu still asks whether the member has a pod");
  assert.doesNotMatch(chrome, /entry\.key === "pods" &&/, "an entry is still filtered out of the menu");
  assert.match(chrome, /for \(const entry of NAV\)/, "the menu is not built from the one list");
});

test("Find work no longer tells a member to find Pods by clicking around", () => {
  const work = source("pages/work.js");
  assert.doesNotMatch(work, /two clicks on the Pods page/, "the old wording survived");
  assert.match(work, /in the menu/, "the no-pod card does not say where Pods is");
});

test("a member with no pod is told what the four features are, one card each", () => {
  assert.deepEqual(
    POD_FEATURES.map((feature) => feature.key),
    ["leaderboard", "rotation", "reviews", "credits"],
    "the four pod features are not the owner's four",
  );
  for (const feature of POD_FEATURES) {
    assert.ok(feature.title.length > 3, `${feature.key} has no title`);
    const count = sentenceCount(feature.body);
    assert.ok(count >= 1 && count <= 2, `${feature.key} is ${count} sentences; the limit is two`);
    assert.ok(feature.body.length <= 320, `${feature.key} is long: ${feature.body.length} characters`);
    // The card says the word "Example" itself, so the example's own words do not have to.
    assert.doesNotMatch(feature.example, /\bExample\b/, `${feature.key}'s example repeats its own label`);
  }
});

test("the explainer card is drawn on the page a member with no pod lands on", () => {
  const pods = source("pages/pods.js");
  // The no-pod branch is the one that pushes the explainer, before the create-or-join card.
  const noPod = /if \(pods\.length === 0\) \{([\s\S]*?)return children;/.exec(pods);
  assert.ok(noPod !== null, "the Pods page no longer has a no-pod branch");
  const branch = noPod?.[1] ?? "";
  assert.match(branch, /explainerCard\(\)/, "a member with no pod is not shown the four features");
  assert.match(branch, /noPodCard\(ctx\)/, "the create-or-join card is gone");
  assert.ok(
    branch.indexOf("explainerCard()") < branch.indexOf("noPodCard(ctx)"),
    "the create-or-join card comes before the explanation, which is the order the owner asked to change",
  );
  assert.match(pods, /data-tour", "pod-explainer"/, "the explainer card has no hook for the tour");
  for (const key of ["leaderboard", "rotation", "reviews", "credits"]) {
    assert.match(
      pods,
      new RegExp(`data-tour", \`pod-explainer-\\$\\{feature\\.key\\}\``),
      `the ${key} card cannot be pointed at on its own`,
    );
  }
});

test("every pod tab is in the strip, and the strip is never filtered by role", () => {
  assert.deepEqual(
    POD_TABS.map((tab) => tab.key),
    ["activity", "metrics", "leaderboard", "rotation", "reviews", "credits", "members"],
    "the tab strip is not the seven the pages have",
  );
  const pods = source("pages/pods.js");
  const strip = /function tabsNav\(([\s\S]*?)\n\}/.exec(pods)?.[1] ?? "";
  assert.match(strip, /for \(const tab of POD_TABS\)/, "the strip is not built from the one list");
  assert.doesNotMatch(strip, /role/, "the tab strip is still conditioned on the member's role");
  assert.doesNotMatch(strip, /continue/, "a tab is skipped in the strip");
});

test("each tab opens with one sentence saying what it is", () => {
  for (const tab of POD_TABS) {
    assert.ok(tab.lead.length > 20, `${tab.key} has no lead sentence`);
    assert.equal(sentenceCount(tab.lead), 1, `${tab.key}'s lead is ${sentenceCount(tab.lead)} sentences`);
  }
  const pods = source("pages/pods.js");
  assert.match(pods, /const current = POD_TABS\.find/, "the page does not look up the current tab's lead");
  assert.match(pods, /el\("p", "lead", current\.lead\)/, "the lead sentence is not drawn");
});

test("Overview carries a compact Your pod card, either way", () => {
  const overview = source("pages/overview.js");
  assert.match(overview, /data-tour", "overview-pod"/, "Overview has no Your pod card");
  for (const href of ["#/pods/reviews", "#/pods/rotation", "#/pods/credits", "#/pods"]) {
    assert.ok(overview.includes(`"${href}"`), `the Your pod card never links to ${href}`);
  }
  assert.match(overview, /payload\.has_pod !== true/, "the card does not tell a member without a pod where to go");
});
