import { test } from "node:test";
import assert from "node:assert/strict";
import { deriveMove, type MoveInput } from "../../src/whose-move.ts";
import type { StoredEvent } from "../../src/sync.ts";

/**
 * AUD-25: whose-move never read `dismissed` reviews, although `src/graphql-timeline.ts` maps
 * DISMISSED and persists it. A withdrawn "changes requested" kept the pull request at
 * your_move / changes_requested_unaddressed - telling the member to act on a verdict that had been
 * taken back - and a withdrawn approval kept it at their_move / awaiting_merge.
 */

const NOW = "2026-12-12T00:00:00Z";
const OPENED = "2026-12-01T00:00:00Z";

function review(login: string, at: string, state: string): StoredEvent {
  return { type: "reviewed", actor_login: login, actor_is_bot: 0, actor_association: "MEMBER", at, review_state: state };
}

function input(events: StoredEvent[], facts: Partial<MoveInput["facts"]> = {}): MoveInput {
  return {
    repoOwner: "acme",
    memberLogin: "alpha",
    facts: { mergeableState: "clean", ciState: "passing", reviewDecision: "none", ...facts },
    events,
    openedAt: OPENED,
    previous: { state: null, reason: null, since: null },
    now: NOW,
  };
}

test("AUD-25: a dismissed 'changes requested' review is no longer an outstanding change request", () => {
  const events = [
    review("maintainer-ana", "2026-12-02T00:00:00Z", "changes_requested"),
    review("maintainer-ana", "2026-12-03T00:00:00Z", "dismissed"),
  ];
  const move = deriveMove(input(events));
  assert.notEqual(move.reason, "changes_requested_unaddressed", "a withdrawn review is still treated as outstanding");
  assert.equal(move.state, "their_move", "the member is being told to act on a review that was withdrawn");
  assert.equal(move.reason, "awaiting_verdict");
});

test("AUD-25: without the dismissal the same review is still the member's move", () => {
  const events = [review("maintainer-ana", "2026-12-02T00:00:00Z", "changes_requested")];
  const move = deriveMove(input(events));
  assert.equal(move.state, "your_move");
  assert.equal(move.reason, "changes_requested_unaddressed");
});

test("AUD-25: a dismissal by another reviewer does not clear somebody else's request", () => {
  const events = [
    review("maintainer-ana", "2026-12-02T00:00:00Z", "changes_requested"),
    review("maintainer-bo", "2026-12-03T00:00:00Z", "dismissed"),
  ];
  const move = deriveMove(input(events));
  assert.equal(move.reason, "changes_requested_unaddressed", "one reviewer's dismissal cleared another's request");
});

test("AUD-25: a dismissed review whose record carries no actor clears the request it withdrew", () => {
  const events = [
    review("maintainer-ana", "2026-12-02T00:00:00Z", "changes_requested"),
    review("", "2026-12-03T00:00:00Z", "dismissed"),
  ];
  const move = deriveMove(input(events));
  assert.notEqual(move.reason, "changes_requested_unaddressed");
});

test("AUD-25: a dismissed approval is not an approval, so the merge is not 'their move'", () => {
  const events = [
    review("maintainer-ana", "2026-12-02T00:00:00Z", "approved"),
    review("maintainer-ana", "2026-12-03T00:00:00Z", "dismissed"),
  ];
  const move = deriveMove(input(events));
  assert.notEqual(move.reason, "awaiting_merge", "a withdrawn approval still reads as 'waiting for the merge'");
  assert.equal(move.reason, "awaiting_verdict");
});

test("AUD-25: a later real review after a dismissal still decides", () => {
  const events = [
    review("maintainer-ana", "2026-12-02T00:00:00Z", "changes_requested"),
    review("maintainer-ana", "2026-12-03T00:00:00Z", "dismissed"),
    review("maintainer-bo", "2026-12-04T00:00:00Z", "changes_requested"),
  ];
  const move = deriveMove(input(events));
  assert.equal(move.state, "your_move");
  assert.equal(move.reason, "changes_requested_unaddressed");
  // And the trigger is the review that stands, not the withdrawn one.
  assert.equal(move.since, "2026-12-04T00:00:00Z");
});

test("AUD-25: a dismissal recorded on the sync's own review_decision still lets the facts lead", () => {
  // reviewDecision is GitHub's own answer and already accounts for dismissals; the derived state
  // must not contradict it.
  const events = [
    review("maintainer-ana", "2026-12-02T00:00:00Z", "changes_requested"),
    review("maintainer-ana", "2026-12-03T00:00:00Z", "dismissed"),
  ];
  const move = deriveMove(input(events, { reviewDecision: "REVIEW_REQUIRED" }));
  assert.equal(move.state, "their_move");
});
