import test from "node:test";
import assert from "node:assert/strict";

import { syncLabel } from "../../public/app/syncProgress.js";

/*
 * The Sync button's label (public/app/syncProgress.js), tested without a browser.
 *
 * The regression this guards: the button used to paint a hardcoded "Syncing 0%" before its first
 * status read, so an already-complete import showed "Syncing 0%" while the status said 100%.
 * The label function now never invents a number, and the button (chrome.js) shows the status's
 * own figure each time - including a LOWER one, so a second sync is not frozen at a stale 100%.
 */

test("no reading is a word, never a fabricated 0%", () => {
  assert.equal(syncLabel(null), "Syncing…", "with no reading the button invented a number");
  assert.equal(syncLabel(undefined), "Syncing…");
  assert.doesNotMatch(syncLabel(null), /0%/, "the button said 0% before it had read the status");
});

test("a real percentage is shown exactly as the status reports it", () => {
  assert.equal(syncLabel(0), "Syncing 0%", "a real 0% must read as 0%, not be hidden");
  assert.equal(syncLabel(100), "Syncing 100%");
  assert.equal(syncLabel(83), "Syncing 83%");
});

test("a new sync starts from its real figure, even when that figure is lower", () => {
  // First sync finishes at 100%. A second sync's total grew, so its real figure starts at 83%:
  // the button must show 83%, not freeze at the previous 100% (the clamp this replaced) and not
  // fall back to a fabricated 0%.
  assert.deepEqual(
    [100, 83, 100].map(syncLabel),
    ["Syncing 100%", "Syncing 83%", "Syncing 100%"],
    "a second sync was frozen at a stale figure or faked",
  );
  // The drop from 100 to 83 is the real second figure being shown, which is exactly the point.
  assert.ok(syncLabel(83) !== syncLabel(100));
});
