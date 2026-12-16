import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { allTourSteps, bannedTermUses, firstUnexplainedWord, sentenceCount } from "../../public/app/tourSteps.js";
import { HOW_TOPICS, topicStrings } from "../../public/app/howFacts.js";
import { compareSort, compareValue, foldRuns, seasonSort } from "../../public/app/pages/pod-aml-logic.js";

/*
 * FEAT-AML, rows AML-14 (member colours, nothing replays) and AML-16 (the tour and How it works),
 * plus the pure rules the three tabs share. The browser run proves the pixels; these hold the
 * decisions a refactor could quietly undo without a page looking wrong for a day.
 */

const ROOT = fileURLToPath(new URL("../..", import.meta.url).toString());
const read = (...parts: string[]): string => readFileSync(join(ROOT, ...parts), "utf8");

const ACTIVITY = read("public", "app", "pages", "pod-activity.js");
const METRICS = read("public", "app", "pages", "pod-metrics.js");
const LEADERBOARD = read("public", "app", "pages", "pod-leaderboard.js");
const UI = read("public", "app", "pages", "pod-aml-ui.js");
const CSS = read("public", "app.css");
const RISI = read("public", "themes", "riso.css");
const EMBER = read("public", "themes", "ember.css");
const TIDE = read("public", "themes", "tide.css");

/** Every user-facing string in a client file: the text arguments of `el(...)` and `buttonOf(...)`. */
function copyOf(source: string): string {
  const strings: string[] = [];
  for (const match of source.matchAll(/(?:el|buttonOf)\(\s*"[a-z0-9-]+"\s*,\s*(?:[a-zA-Z]+\s*,\s*)?(?:"([^"\\]*(?:\\.[^"\\]*)*)"|`([^`\\]*(?:\\.[^`\\]*)*)`)/g)) {
    strings.push(match[1] ?? match[2] ?? "");
  }
  for (const match of source.matchAll(/`([^`\\]*(?:\\.[^`\\]*)*)`/g)) strings.push(match[1] ?? "");
  return strings.join("\n");
}

test("AML-3: the kinds, the fold and the filters - within a day, one person doing the same thing in the same project folds into one line", () => {
  const events = [
    { login: "alpha", kind: "opened", repo: "acme/rocket", at: "2026-12-15T10:00:00Z" },
    { login: "beta", kind: "opened", repo: "acme/rocket", at: "2026-12-15T09:00:00Z" },
    { login: "alpha", kind: "opened", repo: "acme/rocket", at: "2026-12-15T08:00:00Z" },
    { login: "alpha", kind: "merged", repo: "acme/rocket", at: "2026-12-15T07:00:00Z" },
    { login: "alpha", kind: "opened", repo: "acme/other", at: "2026-12-15T06:00:00Z" },
  ];
  const groups = foldRuns(events);
  assert.deepEqual(groups.map((run) => run.length), [2, 1, 1, 1], "similar events were not folded into one line");
  assert.equal(groups[0]?.[0]?.at, "2026-12-15T10:00:00Z", "a folded run does not stay newest first");
  assert.equal(groups[0]?.[1]?.at, "2026-12-15T08:00:00Z");
  assert.equal(groups[3]?.[0]?.repo, "acme/other", "the same person and kind in another project folded together");
});

test("AML-7: compare sorts by the measure - time to merge shortest first, nobody last", () => {
  const members = [
    { login: "alpha", merged: 2, opened: 5, rate: 0.5, median_days: 3 },
    { login: "beta", merged: 4, opened: 4, rate: 0.8, median_days: 1 },
    { login: "gamma", merged: 1, opened: 1, rate: null, median_days: null },
  ];
  assert.deepEqual(compareSort(members, "merged").map((m) => m.login), ["beta", "alpha", "gamma"]);
  assert.deepEqual(compareSort(members, "opened").map((m) => m.login), ["alpha", "beta", "gamma"]);
  assert.deepEqual(compareSort(members, "rate").map((m) => m.login), ["beta", "alpha", "gamma"]);
  assert.deepEqual(compareSort(members, "median").map((m) => m.login), ["beta", "alpha", "gamma"], "shorter is quicker, nobody last");
  assert.equal(compareValue(members[2], "median"), null);
  assert.equal(compareValue(members[0], "opened"), 5);
});

test("AML-12: the season sorts by total, weeks won or streak, then total, then name", () => {
  const members = [
    { login: "alpha", total: 10, weeks_won: 1, streak: 2 },
    { login: "beta", total: 8, weeks_won: 2, streak: 0 },
    { login: "gamma", total: 8, weeks_won: 2, streak: 3 },
  ];
  assert.deepEqual(seasonSort(members, "total").map((m) => m.login), ["alpha", "beta", "gamma"]);
  assert.deepEqual(seasonSort(members, "won").map((m) => m.login), ["beta", "gamma", "alpha"]);
  assert.deepEqual(seasonSort(members, "streak").map((m) => m.login), ["gamma", "alpha", "beta"]);
});

test("AML-14: one fixed six-colour set per look, in the theme files, used everywhere", () => {
  for (const [name, source] of [["riso", RISI], ["ember", EMBER], ["tide", TIDE]] as [string, string][]) {
    for (const n of [1, 2, 3, 4, 5, 6]) {
      const uses = source.match(new RegExp(`--m${n}:`, "g"))?.length ?? 0;
      assert.equal(uses, 2, `${name}.css does not define --m${n} once for dark and once for light`);
    }
  }
  assert.match(UI, /% 6\) \+ 1/, "the member palette is not the fixed six-colour cycle");
  assert.match(UI, /Math\.floor\(\(index\.get\(login\) \?\? 0\) \/ 6\)/, "nothing patterns a member past the sixth");
  assert.match(UI, /dash:.*return "5 3"/s, "a cycled member has no line pattern");
  for (const [name, source] of [["pod-activity.js", ACTIVITY], ["pod-metrics.js", METRICS], ["pod-leaderboard.js", LEADERBOARD]] as [string, string][]) {
    assert.match(source, /memberColors\([^)]*data\.members_order/, `${name} does not colour members from the pod's own order`);
  }
  // The FEAT-AML stylesheet names no raw colour: theme tokens only.
  const block = CSS.slice(CSS.indexOf("FEAT-AML: the Activity, Metrics and Leaderboard tabs"));
  assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b/, "the FEAT-AML stylesheet types a raw colour in");
});

test("AML-14: nothing replays on a click - the parts swap in place and the charts are built once", () => {
  // Activity: a board filter swaps only the lanes; a timeline filter swaps only the timeline body;
  // the whole tab is rendered from one place.
  assert.match(ACTIVITY, /const old = board\.querySelector\('\[data-part="lanes"\]'\);\s*\n\s*if \(old !== null\) old\.replaceWith\(lanes\(\)\);/, "a board filter rebuilds more than the lanes");
  assert.match(ACTIVITY, /function swapTimeline\(\)[\s\S]*?old\.replaceWith\(timelineBody\(\)\)/, "a timeline filter rebuilds more than the timeline body");
  assert.equal((ACTIVITY.match(/\brender\(\);/g) ?? []).length, 1, "the whole Activity tab is rendered from more than one place");
  assert.match(ACTIVITY, /append\(body, \[nowCard\(\), boardCard\(\), timelineCard\(\)\]\)/, "the counts and the board are not built once on arrival");

  // Metrics: the sparkline is drawn in buildCard only; a period or measure click updates in place.
  assert.equal((METRICS.match(/sparkline\(/g) ?? []).length, 1, "the sparkline is built more than once");
  assert.match(METRICS, /function applyCompare\(\)[\s\S]*?list\.appendChild\(refs\.li\)/, "compare does not update its bars in place");
  assert.match(METRICS, /function applyCards\(\)[\s\S]*?cardsGrid\.appendChild\(refs\.card\)/, "the cards do not update in place");

  // Leaderboard: picking a name swaps the chart svg only; sorting swaps the rows only.
  assert.match(LEADERBOARD, /chartWrap\.replaceChildren\(buildChartSvg\(\)\)/, "picking a name rebuilds more than the chart");
  assert.match(LEADERBOARD, /old\.replaceWith\(seasonRows\(\)\)/, "sorting rebuilds more than the season rows");
  assert.match(LEADERBOARD, /append\(body, \[liveCard\(\), chartCardNode\(\), seasonCard\(\)\]\)/, "the live strip and the chart are not built once on arrival");
});

test("AML-15/16: the tour and How it works - the three tabs carry their tour markers, and the tour steps describe them", () => {
  assert.match(ACTIVITY, /root\.setAttribute\("data-tour", "pod-activity"\)/);
  assert.match(ACTIVITY, /root\.setAttribute\("data-card", "activity"\)/);
  assert.match(METRICS, /root\.setAttribute\("data-card", "metrics"\)/);
  assert.match(LEADERBOARD, /root\.setAttribute\("data-card", "leaderboard"\)/);

  const steps = allTourSteps();
  const boardStep = steps.find((step) => step.id === "pod-board");
  const timeline = steps.find((step) => step.id === "pod-timeline");
  const metrics = steps.find((step) => step.id === "pod-metrics");
  const board = steps.find((step) => step.id === "pod-leaderboard");
  assert.ok(boardStep !== undefined && timeline !== undefined && metrics !== undefined && board !== undefined, "a step is missing");
  assert.equal(boardStep.tab, "activity");
  assert.equal(timeline.tab, "activity");
  assert.equal(metrics.tab, "metrics");
  assert.equal(board.tab, "leaderboard");
  assert.match(boardStep.text, /board/, "the board step does not describe the board");
  assert.match(timeline.text, /timeline/, "the timeline step does not describe the timeline");
  assert.match(metrics.text, /compare/, "the Metrics step does not describe the compare chart");
  assert.match(board.text, /season/, "the Leaderboard step does not describe the season");
  for (const step of [boardStep, timeline, metrics, board]) {
    assert.ok((step.fallback ?? "").length > 40, `${step.id} has no no-pod fallback`);
    assert.ok(sentenceCount(step.text) >= 1 && sentenceCount(step.text) <= 2, `${step.id} is not at most two sentences`);
    assert.ok(sentenceCount(step.fallback ?? "") <= 2, `${step.id}'s fallback is more than two sentences`);
  }
  assert.equal(firstUnexplainedWord(steps), null, "an app word is unexplained on a tour path");
  const firstTime = steps.map((step) => ({ ...step, text: step.fallback ?? step.text }));
  assert.equal(firstUnexplainedWord(firstTime), null, "an app word is unexplained on the brand-new-member path");
  assert.deepEqual(bannedTermUses(firstTime), [], "a fallback uses an internal word");
});

test("AML-16: How it works has an Activity, Metrics and Leaderboard topic describing the new screens", () => {
  const find = (id: string) => HOW_TOPICS.find((topic) => topic.id === id);
  const activity = find("activity");
  const metrics = find("metrics");
  const board = find("leaderboard");
  assert.ok(activity !== undefined && metrics !== undefined && board !== undefined, "a topic is missing");
  const activityText = topicStrings(activity).join(" ");
  assert.match(activityText, /board/i, "the Activity topic does not describe the board");
  assert.match(activityText, /timeline/i, "the Activity topic does not describe the timeline");
  assert.match(activityText, /Stats page/, "the Activity topic does not point to Stats");
  const metricsText = topicStrings(metrics).join(" ");
  assert.match(metricsText, /compare/i, "the Metrics topic does not describe the compare chart");
  assert.match(metricsText, /median/i, "the Metrics topic does not describe the median time to merge");
  const boardText = topicStrings(board).join(" ");
  assert.match(boardText, /season/i, "the Leaderboard topic does not describe the season");
  assert.match(boardText, /weeks won/i, "the Leaderboard topic does not describe weeks won");
  assert.match(boardText, /streak/i, "the Leaderboard topic does not describe the streak");
});

test("AML-16: the tour waits for a slow self-reading pod tab before falling back", () => {
  const tour = read("public", "app", "tour.js");
  assert.match(tour, /step\.fallbackSelector !== undefined \? 8000 : 2000/, "the tour no longer gives a pod tab its longer wait");
  assert.match(tour, /Date\.now\(\) - started < 9000/, "the tour's page wait is shorter than the pod tab's patience");
  assert.match(tour, /if \(!drawn && nudges < 6/, "the tour nudges the page while the right page is already drawn mid-read");
  assert.match(tour, /pendingNav === seq\) return;/, "a reflow can pre-empt the step's own page wait mid-read");
  assert.match(tour, /targetObserver\.observe\(tour\.target\.node\)/, "a growing target does not re-measure the spotlight");
  assert.match(tour, /if \(key !== spotSignature\) layout\(\);/, "a target that moves without resizing is never re-measured");
});

test("AML-16: the shell never draws a route read that a newer route has superseded", () => {
  const main = read("public", "app", "main.js");
  assert.match(main, /let routeSeq = 0;/, "the route has no in-flight ticket");
  assert.match(main, /if \(seq !== routeSeq\) return;/, "a slow earlier route can still draw over a newer page");
});

test("AML-14: no user-facing copy in the three tabs names an internal id", () => {
  for (const [name, source] of [["pod-activity.js", ACTIVITY], ["pod-metrics.js", METRICS], ["pod-leaderboard.js", LEADERBOARD], ["pod-aml-ui.js", UI]] as [string, string][]) {
    const copy = copyOf(source);
    assert.doesNotMatch(copy, /\b(?:AUD-\d+|D2\d|F2-R\d+|FR-R\d+|CR-\d+|AML-\d+)\b/, `${name} shows an internal name to a member`);
  }
});
