import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  APP_WORDS,
  PAGE_OF_TARGET,
  TOURS,
  allTourSteps,
  bannedTermUses,
  firstUnexplainedWord,
  sentenceCount,
  tourById,
} from "../../public/app/tourSteps.js";
import {
  TOUR_DONE,
  TOUR_IDS,
  TOUR_KEY,
  TOUR_SKIPPED,
  forgetTour,
  progressPercent,
  readTour,
  shouldAutoStart,
  stepCounter,
  tourFinished,
  tourKey,
  tourStatus,
} from "../../public/app/tourState.js";
import { NAV } from "../../public/app/router.js";

/* FEAT-HOW (HOW-4, HOW-5, HOW-6): the four themed tours and the rules their wording keeps. The
 * browser run proves each tour draws, walks its pages, traps focus and remembers its finish;
 * this file proves the decisions - step counts, every target on its own page, fallbacks where a
 * page needs a pod, wording, per-tour memory, and the first-visit offer. */

const ROOT = fileURLToPath(new URL("../..", import.meta.url).toString());

test("four themed tours, in the picker's order, with the owner's step counts", () => {
  assert.deepEqual(TOURS.map((tour) => tour.id), ["start", "pod", "turns", "tools"]);
  assert.deepEqual(TOURS.map((tour) => tour.title), ["Getting started", "Your pod", "Turns and points", "Alerts and agents"]);
  assert.deepEqual(TOURS.map((tour) => tour.steps.length), [6, 7, 6, 5]);
  assert.equal(TOUR_IDS.join(","), "start,pod,turns,tools");
  for (const tour of TOURS) {
    assert.ok(tour.blurb.length > 20, `${tour.id} has no blurb for the picker`);
    assert.equal(tourById(tour.id), tour);
    const ids = tour.steps.map((step) => step.id);
    assert.equal(new Set(ids).size, ids.length, `${tour.id} repeats a step id`);
  }
});

test("the tour pages are the interface's own pages", () => {
  const keys = NAV.map((entry) => String(entry.key));
  for (const step of allTourSteps()) {
    assert.ok(keys.includes(step.page), `${step.id} is about ${step.page}, which is not a page`);
  }
  const podTabs = ["activity", "metrics", "leaderboard", "rotation", "reviews", "credits", "members"];
  for (const step of allTourSteps()) {
    if (step.tab === undefined) continue;
    assert.equal(step.page, "pods", `${step.id} names a tab but is not on the pod page`);
    assert.ok(podTabs.includes(step.tab), `${step.id} names an unknown pod tab ${step.tab}`);
  }
});

test("every step's element and try-it control is on the step's own page", () => {
  for (const step of allTourSteps()) {
    assert.equal(PAGE_OF_TARGET[step.selector], step.page, `${step.id} highlights ${step.selector}, not a ${step.page} element`);
    if (step.fallbackSelector !== undefined) {
      assert.equal(PAGE_OF_TARGET[step.fallbackSelector], step.page, `${step.id}'s fallback highlight is on another page`);
    }
    if (step.tryIt !== undefined) {
      assert.match(step.tryIt.text, /^Click /, `${step.id}'s try-it is not an action`);
      assert.equal(sentenceCount(step.tryIt.text), 1, `${step.id}'s try-it is more than one sentence`);
      assert.equal(PAGE_OF_TARGET[step.tryIt.control], step.page, `${step.id}'s try-it names a control on another page`);
    }
  }
  const withTry = allTourSteps()
    .filter((step) => step.tryIt !== undefined)
    .map((step) => step.id);
  assert.ok(withTry.includes("row"), "the click-a-row try-it is missing");
  assert.ok(withTry.includes("alerts"), "the alerts try-it is missing");
  assert.ok(withTry.length >= 3, "too few steps offer a real action");
});

test("every step on a pod page has a no-pod fallback, pointing at the explainer cards", () => {
  for (const step of allTourSteps()) {
    if (step.page !== "pods") continue;
    assert.ok((step.fallback ?? "").length > 40, `${step.id} has no fallback wording for a member with no pod`);
    assert.match(
      String(step.fallbackSelector),
      /^\[data-tour="pod-explainer/,
      `${step.id} has no explainer card to point at when the member has no pod`,
    );
    assert.equal(PAGE_OF_TARGET[String(step.fallbackSelector)], "pods");
  }
});

test("every step is short, has fallback wording, and says one plain thing", () => {
  for (const step of allTourSteps()) {
    const text = step.text;
    const count = sentenceCount(text);
    assert.ok(count >= 1 && count <= 2, `${step.id} is ${count} sentences`);
    assert.ok(text.length <= 260, `${step.id} is ${text.length} characters`);
    for (const clause of text.split(/(?<=[.!?])\s+/)) {
      const words = clause.trim().split(/\s+/).length;
      assert.ok(words <= 32, `${step.id} has a ${words}-word sentence`);
    }
    assert.ok((step.fallback ?? "").length > 40, `${step.id} has no fallback wording`);
    assert.ok(sentenceCount(step.fallback ?? "") <= 2, `${step.id}'s fallback is more than two sentences`);
    assert.ok((step.fallback ?? "").length <= 260, `${step.id}'s fallback is too long`);
  }
});

test("each tour explains every app word where it first appears, on both paths", () => {
  for (const tour of TOURS) {
    const main = firstUnexplainedWord(tour.steps);
    assert.equal(main, null, `${tour.id} uses "${main?.word}" at step ${main?.step} before explaining it`);
    const firstTime = tour.steps.map((step) => ({ ...step, text: step.fallback ?? step.text }));
    const fallback = firstUnexplainedWord(firstTime);
    assert.equal(fallback, null, `${tour.id} (no-pod path) uses "${fallback?.word}" at step ${fallback?.step} before explaining it`);
    assert.deepEqual(bannedTermUses(tour.steps), [], `${tour.id} uses an internal word`);
    assert.deepEqual(bannedTermUses(firstTime), [], `${tour.id}'s fallback uses an internal word`);
  }
  assert.equal(APP_WORDS.length, 10, "the words the tours must explain changed");
});

test("each tour's last step links to How it works", () => {
  for (const tour of TOURS) {
    const last = tour.steps[tour.steps.length - 1];
    assert.ok(last !== undefined);
    assert.equal(last.link?.href, "#/how", `${tour.id} does not end with a way to How it works`);
    assert.match(String(last.link?.label), /how it works/i);
  }
});

test("the spotlight re-measures when the target moves, grows or is replaced", () => {
  const tour = readFileSync(join(ROOT, "public", "app", "tour.js"), "utf8");
  assert.match(tour, /new ResizeObserver\(relayoutSoon\)/, "the tour no longer watches the target's size");
  assert.match(tour, /new MutationObserver\(relayoutSoon\)/, "the tour no longer watches the page's content");
  assert.match(tour, /document\.querySelector\("\.side"\)/, "the tour no longer watches the side panel above the target");
  assert.match(tour, /function relayoutSoon\(/, "there is no next-frame re-measure");
  assert.match(tour, /const tooTall = targetRect\.height > bottomCeiling - topFloor;/, "a too-tall target is not shown from its top");
  assert.match(tour, /function observeTarget\(/, "a redrawn target is never re-observed");
});

test("a try-it is shown only while its control can act (the step-6 rule)", () => {
  const tour = readFileSync(join(ROOT, "public", "app", "tour.js"), "utf8");
  assert.match(
    tour,
    /target\.fallback === false && canTry\(step\)/,
    "the try-it is not gated on the control being able to act",
  );
});

test("the tour is built in-house: no library and no request", () => {
  const tour = readFileSync(join(ROOT, "public", "app", "tour.js"), "utf8");
  for (const forbidden of [/fetch\s*\(/, /XMLHttpRequest/, /https?:\/\//]) {
    assert.ok(forbidden.test(tour) === false, `tour.js reaches outside the page: ${String(forbidden)}`);
  }
  for (const match of tour.matchAll(/from\s+"([^"]+)"/g)) {
    assert.match(String(match[1]), /^\.\//, `tour.js imports ${String(match[1])}`);
  }
  assert.match(tour, /setAttribute\("role", "dialog"\)/);
  assert.match(tour, /aria-modal/);
  assert.match(tour, /lastFocus/);
  assert.match(tour, /Skip tour/);
  assert.match(tour, /function canTry\(/);
  assert.match(tour, /target\.fallback === false && canTry\(step\)/);
  assert.match(tour, /data-tour-id/, "the box does not say which tour is open");
});

test("per-tour memory: each tour remembers its own finish, and the legacy key still settles the offer", () => {
  const store = new Map<string, string>();
  const g = globalThis as any;
  const previous = g.localStorage;
  g.localStorage = {
    getItem: (k: string) => (store.has(k) ? (store.get(k) as string) : null),
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  };
  try {
    assert.equal(TOUR_KEY, "ossledger.tour");
    assert.equal(tourKey("pod"), "ossledger.tour.pod");
    assert.equal(tourStatus("pod"), null);
    assert.equal(tourFinished("pod"), false);
    // Finishing Getting started settles the first-visit offer and its own key.
    store.set(tourKey("start"), TOUR_DONE);
    assert.equal(tourStatus("start"), TOUR_DONE);
    assert.equal(tourFinished("start"), true);
    // A finished other tour does not settle the first-visit offer.
    store.clear();
    store.set(tourKey("pod"), TOUR_DONE);
    assert.equal(tourFinished("pod"), true);
    assert.equal(tourFinished("turns"), false);
    assert.equal(tourStatus("turns"), null);
    assert.equal(tourStatus("start"), null);
    // The legacy key from the old tour stops the offer but marks no new tour finished.
    store.clear();
    store.set(TOUR_KEY, TOUR_SKIPPED);
    assert.equal(tourStatus("start"), TOUR_SKIPPED);
    assert.equal(tourFinished("start"), false);
    assert.equal(shouldAutoStart({ stored: store.get(TOUR_KEY) ?? null, start: null, page: "overview" }), false);
    // A skipped tour counts as seen for the offer.
    store.clear();
    store.set(tourKey("start"), TOUR_SKIPPED);
    assert.equal(shouldAutoStart({ stored: null, start: readTour("start"), page: "overview" }), false);
    // A device that never saw any tour is offered Getting started, on Overview only.
    store.clear();
    assert.equal(shouldAutoStart({ stored: null, start: null, page: "overview" }), true);
    assert.equal(shouldAutoStart({ stored: null, start: null, page: "settings" }), false);
    assert.equal(shouldAutoStart({ stored: null, start: null, page: "overview", open: true }), false);
    // Forget clears every tour's key.
    store.set(tourKey("start"), TOUR_DONE);
    store.set(tourKey("tools"), TOUR_DONE);
    store.set(TOUR_KEY, TOUR_DONE);
    forgetTour();
    assert.equal(store.size, 0);
  } finally {
    if (previous === undefined) delete g.localStorage;
    else g.localStorage = previous;
  }
});

test("the counter and the progress bar follow the tour's own length", () => {
  assert.equal(stepCounter(0, 6), "Step 1 of 6");
  assert.equal(stepCounter(6, 7), "Step 7 of 7");
  assert.equal(progressPercent(0, 6), 17);
  assert.equal(progressPercent(5, 6), 100);
  assert.equal(progressPercent(0, 0), 0);
});
