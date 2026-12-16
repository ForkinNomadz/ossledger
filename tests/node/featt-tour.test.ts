import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { APP_WORDS, PAGE_OF_TARGET, TOURS, allTourSteps, tourById } from "../../public/app/tourSteps.js";
import { shouldAutoStart, stepCounter, progressPercent } from "../../public/app/tourState.js";

/*
 * The guided tour's runtime rules (FEAT-T FT-R3 to FT-R9, kept by FEAT-HOW's four tours). The
 * four tours' wording and step lists are proved in tests/node/feathow-tours.test.ts; this file
 * holds the decisions tour.js itself must keep: a dialog with a focus trap, the controls, no
 * library, no request, and the try-it gating.
 */

const ROOT = fileURLToPath(new URL("../..", import.meta.url).toString());
const APP = join(ROOT, "public", "app");

/** @param {string} name */
function source(name: string): string {
  return readFileSync(join(APP, name), "utf8");
}

test("the tours are four, and every step's selector is mapped to its own page", () => {
  assert.equal(TOURS.length, 4);
  for (const tour of TOURS) {
    assert.equal(tourById(tour.id), tour);
    for (const step of tour.steps) {
      assert.equal(PAGE_OF_TARGET[step.selector], step.page, `${tour.id}/${step.id} is on the wrong page`);
    }
  }
});

test("the tour box is a modal dialog and offers Back, Next and Skip", () => {
  const tour = source("tour.js");
  assert.match(tour, /setAttribute\("role", "dialog"\)/);
  assert.match(tour, /aria-modal/);
  assert.match(tour, /lastFocus/);
  assert.match(tour, /Skip tour/);
  assert.match(tour, /"Back"/);
  assert.match(tour, /"Next"/);
  assert.match(tour, /linkButton/);
  assert.match(tour, /window\.location\.hash = target\.href/);
  assert.equal(APP_WORDS.length, 10, "the words the tours must explain changed");
});

test("the tour is built in-house: no library and no request", () => {
  const tour = source("tour.js");
  for (const forbidden of [/fetch\s*\(/, /XMLHttpRequest/, /https?:\/\//]) {
    assert.ok(forbidden.test(tour) === false, `the tour reaches outside the page: ${String(forbidden)}`);
  }
  for (const match of tour.matchAll(/from\s+"([^"]+)"/g)) {
    assert.match(String(match[1]), /^\.\//, `the tour imports ${String(match[1])}, which is not its own folder`);
  }
});

test("a try-it names a real control, on the step's own page, and is gated on it acting", () => {
  for (const step of allTourSteps()) {
    if (step.tryIt === undefined) continue;
    assert.match(step.tryIt.text, /^Click /, `${step.id}'s try-it is not an action`);
    assert.equal(PAGE_OF_TARGET[step.tryIt.control], step.page, `${step.id}'s try-it names a control on another page`);
  }
  const alerts = allTourSteps().find((step) => step.id === "alerts");
  assert.ok(alerts !== undefined);
  assert.equal(alerts.tryIt?.control, "[data-readall]:not([disabled])");
  assert.match(alerts.tryIt?.text ?? "", /Mark all as read/);
  const tour = source("tour.js");
  assert.match(tour, /function canTry\(/);
  assert.match(tour, /control\.disabled/);
  assert.match(tour, /target\.fallback === false && canTry\(step\)/);
});

test("a skipped tour counts as seen, so it does not start again", () => {
  assert.equal(shouldAutoStart({ stored: null, start: null, page: "overview" }), true);
  assert.equal(shouldAutoStart({ stored: "skipped", start: null, page: "overview" }), false);
  assert.equal(shouldAutoStart({ stored: "done", start: null, page: "overview" }), false);
  assert.equal(shouldAutoStart({ stored: null, start: "skipped", page: "overview" }), false);
  assert.equal(shouldAutoStart({ stored: null, start: null, page: "settings" }), false);
  assert.equal(shouldAutoStart({ stored: null, start: null, page: "overview", open: true }), false);
});

test("the counter and the progress bar are the reader's place in the tour", () => {
  assert.equal(stepCounter(0, 6), "Step 1 of 6");
  assert.equal(stepCounter(5, 6), "Step 6 of 6");
  assert.equal(progressPercent(0, 6), 17);
  assert.equal(progressPercent(5, 6), 100);
  assert.equal(progressPercent(0, 0), 0);
});

test("tour state lives in tourState.js alone", () => {
  const state = source("tourState.js");
  assert.match(state, /ossledger\.tour/);
  for (const other of ["tour.js", "tourSteps.js"]) {
    assert.doesNotMatch(source(other), /localStorage\./, `${other} keeps state of its own`);
  }
});
