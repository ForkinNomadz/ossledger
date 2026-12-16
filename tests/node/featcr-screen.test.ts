import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { CREDIT_WEEKS, NEVER_COUNTS, POINTS_MAX, POINTS_MIN, REVIEW_POINTS } from "../../src/credits.ts";
import { EXTENSION_DAYS, MAX_EXTENSIONS, QUIET_DAYS, QUIET_RETURN_DAYS, TURN_LENGTHS } from "../../src/rotation.ts";
import { allTourSteps } from "../../public/app/tourSteps.js";
import { HOW_FACTS, howTopic, topicStrings } from "../../public/app/howFacts.js";

/*
 * FEAT-CR, rows CR-1, CR-2, CR-4, CR-6, CR-8, CR-9, CR-16 and CR-18: the two screens the browser run
 * drives, pinned where a refactor could quietly break them without any page looking wrong for a day -
 * the owner's order of sections, the statement folded by default, the rule and its figures read from
 * the server, no internal name in anything a member reads, and the copy that explains the new rules.
 */

const ROOT = fileURLToPath(new URL("../..", import.meta.url).toString());
const read = (...parts: string[]): string => readFileSync(join(ROOT, ...parts), "utf8");

const CREDITS = read("public", "app", "pages", "pod-credits.js");
const ROTATION = read("public", "app", "pages", "pod-rotation.js");
const TOUR = read("public", "app", "tourSteps.js");
const HOW = read("public", "app", "howFacts.js");

/** Every user-facing string in a client file: the text arguments of `el(...)` and `buttonOf(...)`. */
function copyOf(source: string): string {
  const strings: string[] = [];
  for (const match of source.matchAll(/(?:el|buttonOf)\(\s*"[a-z0-9-]+"\s*,\s*(?:[a-zA-Z]+\s*,\s*)?"([^"\\]*(?:\\.[^"\\]*)*)"/g)) {
    if (match[1] !== undefined) strings.push(match[1]);
  }
  for (const match of source.matchAll(/`([^`\\]*(?:\\.[^`\\]*)*)`/g)) {
    if (match[1] !== undefined) strings.push(match[1]);
  }
  return strings.join("\n");
}

test("CR-1: the Credits tab is four sections, in the owner's order, and nothing else", () => {
  // The render builds them in this order and appends them in one call.
  assert.match(
    CREDITS,
    /append\(body, \[balanceCard\(\), podCard\(\), statementNode, weeksCard\(\)\]\)/,
    "the four sections are not built and appended in the owner's order",
  );
  for (const [fn, marker] of [
    ["balanceCard", 'card.setAttribute("data-section", "balance")'],
    ["podCard", 'card.setAttribute("data-section", "pod")'],
    ["statement", 'card.setAttribute("data-section", "statement")'],
    ["weeksCard", 'card.setAttribute("data-section", "weeks")'],
  ] as [string, string][]) {
    assert.ok(CREDITS.includes(marker), `${fn} does not declare its section`);
  }
  // Nothing else is on the tab: the render appends four nodes and no fifth card.
  const appended = /append\(body, \[([^\]]*)\]\)/.exec(CREDITS)?.[1] ?? "";
  assert.equal(appended.split(",").length, 4, `the tab appends ${appended.split(",").length} sections, not four`);
});

test("CR-2, CR-4: the statement is folded by default, and both fold-outs start closed", () => {
  assert.match(CREDITS, /const view = \{ open: false,/, "the statement does not start folded");
  assert.match(CREDITS, /if \(view\.open\) card\.appendChild\(statementBody\(\)\);/, "the statement's body is drawn while folded");
  assert.match(CREDITS, /foldOut\("How each credit is worked out"/, "the rule's fold-out is missing");
  assert.match(CREDITS, /foldOut\("What never counts"/, "the never-counts fold-out is missing");
  // A fold-out is a <details>, which is closed until it is opened: no `open` attribute is set.
  assert.match(CREDITS, /const details = el\("details", "cr-fold"\);/, "the fold-outs are not <details>");
  assert.doesNotMatch(CREDITS, /details\.open = true/, "a fold-out is opened by the code");
});

test("CR-8: a click replaces the part that changed, never the tab", () => {
  // A filter swaps the rows, a week swaps the week's list, an entry swaps itself.
  assert.match(CREDITS, /box\.querySelector\("\.cr-rows"\)\?\.replaceWith\(rowsList\(\)\)/, "a filter does not swap only the rows");
  assert.match(CREDITS, /card\.querySelector\("\.cr-wk-list"\)\?\.replaceWith\(weekList\(\)\)/, "picking a week does not swap only the week's list");
  assert.match(CREDITS, /li\.replaceWith\(entryRow\(entry\)\)/, "opening an entry does not swap only that row");
  // The only whole-tab render is the first one: one call site, inside start().
  assert.equal((CREDITS.match(/\brender\(\);/g) ?? []).length, 1, "the whole tab is rendered from more than one place");
});

test("CR-6: every figure and every reason comes from the route, and no internal name is in the copy", () => {
  // The figures the copy states are the route's own fields, never literals.
  assert.match(CREDITS, /A finished pod review is always \$\{data\.rules\.review_points\} credits/, "the copy types a credit figure in");
  assert.match(CREDITS, /`Task points \(\$\{data\.rules\.points_min\}–\$\{data\.rules\.points_max\}\)`/, "the points range is typed into the copy");
  assert.match(CREDITS, /for \(const reason of data\.rules\.never_counts\)/, "the never-counts list is written in the page instead of read from the route");
  assert.match(ROTATION, /Extend \$\{data\.limits\.extension_days\} days \(\$\{mine\.extensions_left\} left\)/, "the extension's length is typed into the copy");
  assert.match(ROTATION, /Extended \$\{turn\.extensions_used\} of \$\{data\.limits\.max_extensions\}/, "the extension count's limit is typed into the copy");
  assert.match(ROTATION, /no activity for \$\{data\.limits\.quiet_days\} days the pod sees it flagged; at \$\{data\.limits\.quiet_return_days\}/, "the quiet thresholds are typed into the copy");

  // And nothing a member reads carries an internal name.
  for (const [name, copy] of [
    ["pod-credits.js", copyOf(CREDITS)],
    ["pod-rotation.js", copyOf(ROTATION)],
  ] as [string, string][]) {
    assert.doesNotMatch(copy, /\b(?:AUD-\d+|D2\d|F2-R\d+|FR-R\d+|CR-\d+)\b/, `${name} shows an internal name to a member`);
  }
});

test("CR-9: the Rotation tab is built in the owner's order (standing, your turn, Who's next, in progress, recently)", () => {
  assert.match(
    ROTATION,
    /append\(body, \[standingNode, turnNode, nextNode, progressNode, lowerCards\(\), rulesCard\(\)\]\)/,
    "the rotation page is not built in the owner's order",
  );
  assert.match(ROTATION, /"Take it", "primary"\)/, "the offered turn does not offer Take it");
  assert.match(ROTATION, /Not now \(\$\{left\} left\)/, "the offered turn does not say how many passes are left");
  assert.match(ROTATION, /"Skip this repo"\)/, "the offered turn does not offer Skip this repo");
  assert.match(ROTATION, /data-act", "rejoin"/, "a skipped repository cannot be rejoined");
  assert.match(ROTATION, /"Join the rotation", "primary"\)/, "a member who is out cannot join");
});

test("CR-10, CR-11: Who's next draws the server's forecast, in a list and a calendar", () => {
  assert.match(ROTATION, /data\.forecast\.offers/, "the forecast is not read from the route");
  assert.doesNotMatch(ROTATION, /forecastTurns|chooseMember|isEligible/, "the page works the forecast out itself");
  assert.match(ROTATION, /Can't be offered tonight/, "the repositories nobody can take are not listed");
  assert.match(ROTATION, /If \$\{offer\.login === data\.you \? "you pass" : `\$\{offer\.login\} passes`\}/, "the row does not say who is after the person named");
  assert.match(ROTATION, /rt-cal-bar k-\$\{String\(bar\.kind\)\}/, "the calendar does not draw its bars by kind");
  assert.match(ROTATION, /rt-today/, "the calendar has no Today line");
});

test("CR-16: the turn in progress carries its span, its extensions, its pull request and its activity", () => {
  for (const [needle, what] of [
    ["`Day ${turn.day_of} of ${span} · ends ${whenLabel(String(turn.deadline_at))}`", "day x of y and the end date"],
    ["`Extended ${turn.extensions_used} of ${data.limits.max_extensions}`", "the extensions used"],
    ['"No pull request yet"', "the missing pull request"],
    ["`Quiet for ${turn.activity_days} days`", "the quiet line"],
  ] as [string, string][]) {
    assert.ok(ROTATION.includes(needle), `the turn in progress does not state ${what}`);
  }
  assert.match(ROTATION, /extend\.disabled = mine\.can_extend !== true;/, "Extend is not disabled when there is no pull request");
  assert.match(ROTATION, /track\.setAttribute\("aria-label", `Day \$\{turn\.day_of\} of \$\{span\}`\)/, "the track has no accessible label");
});

test("CR-18: the tour and How it works describe the new screens, with their fallbacks", () => {
  const steps = allTourSteps();
  const next = steps.find((step) => step.id === "turns-next");
  const credits = steps.find((step) => step.id === "turns-credits");
  const weeks = steps.find((step) => step.id === "turns-weeks");
  assert.ok(next !== undefined && credits !== undefined && weeks !== undefined, "a turns step is missing");
  assert.match(next.text, /Who's next runs the same rule forward/, "the tour's rotation step does not describe the forecast");
  assert.match(next.fallback ?? "", /A rotation takes turns across a pod's repositories/, "the tour's rotation step lost its fallback");
  assert.match(credits.text, /balance and how it is worked out/, "the tour's credits step does not describe the new screen");
  assert.match(weeks.text, /Week by week/, "the tour's credits step does not describe the week history");
  const rotation = topicStrings(howTopic("rotation")!).join(" ");
  assert.match(rotation, /An offer arrives overnight/, "How it works does not say offers are automatic");
  assert.match(rotation, new RegExp(`extend by ${HOW_FACTS.extensionDays / HOW_FACTS.turnDays} week, ${HOW_FACTS.extendLimit} times`), "How it works does not say a turn can be extended");
  assert.match(rotation, /goes back to the queue/, "How it works does not say a quiet turn returns");
  const creditText = topicStrings(howTopic("credits")!).join(" ");
  assert.match(creditText, new RegExp(`${HOW_FACTS.creditWeeks} weeks`), "How it works does not mention the week by week history");
});

test("CR-6, CR-7: the constants the screens state are the server's own", () => {
  assert.equal(REVIEW_POINTS, 3);
  assert.equal(POINTS_MIN, 1);
  assert.equal(POINTS_MAX, 10);
  assert.equal(NEVER_COUNTS.length, 5, "the never-counts list is not five reasons");
  assert.equal(CREDIT_WEEKS, 8, "the chart is not eight weeks");
  assert.deepEqual([...TURN_LENGTHS], [7, 14, 28]);
  assert.equal(EXTENSION_DAYS, 7);
  assert.equal(MAX_EXTENSIONS, 2);
  assert.equal(QUIET_RETURN_DAYS, QUIET_DAYS * 2);
});
