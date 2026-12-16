import { test } from "node:test";
import assert from "node:assert/strict";
import { deriveMove } from "../../src/whose-move.ts";
import type { StoredEvent } from "../../src/sync.ts";
import { FakeGitHub } from "./fake-github.ts";
import { sqliteDb, seedMember } from "./sqlite-d1.ts";
import worker from "../../src/index.ts";
import { createGithubClient, newBudget } from "../../src/github.ts";
import { runSyncChunk, type Member } from "../../src/sync.ts";
import { MEMBER, NOW, PRS, searchItem } from "../../fixtures/metrics-fixture.ts";
import type { Env } from "../../src/env.ts";

/**
 * "Whose move is it?" - one test per reason, plus the cases that make it more than a
 * label: a PR that changes court between two syncs, a member's own repository being a
 * separate group, and the reason surviving the round trip through GET /prlist.
 */

const MEMBER_ROW: Member = { id: MEMBER.id, githubId: MEMBER.githubId, login: MEMBER.login };

function event(overrides: Partial<StoredEvent> & { type: string; at: string }): StoredEvent {
  return {
    actor_login: "fixture-dev",
    actor_is_bot: 0,
    actor_association: null,
    review_state: null,
    ...overrides,
  };
}

const NO_PREVIOUS = { state: null, reason: null, since: null };
const CLEAN = { mergeableState: "clean", ciState: "unknown", reviewDecision: "none" };

test("own repository is its own group, never 'your move'", () => {
  const move = deriveMove({
    repoOwner: "fixture-dev",
    memberLogin: "fixture-dev",
    facts: { ...CLEAN, mergeableState: "dirty" }, // even conflicting, it is not "your move"
    events: [],
    openedAt: "2026-12-01T00:00:00Z",
    previous: NO_PREVIOUS,
    now: NOW,
  });
  assert.equal(move.state, "own_repo");
  assert.equal(move.reason, "own_repository");
  assert.equal(move.since, "2026-12-01T00:00:00Z");
});

test("a conflict with the base branch is your move", () => {
  const move = deriveMove({
    repoOwner: "acme",
    memberLogin: "fixture-dev",
    facts: { ...CLEAN, mergeableState: "dirty" },
    events: [event({ type: "merged", at: "2026-11-01T00:00:00Z" })].slice(0, 0),
    openedAt: "2026-12-01T00:00:00Z",
    previous: { state: "their_move", reason: "awaiting_first_response", since: "2026-12-01T00:00:00Z" },
    now: NOW,
  });
  assert.equal(move.state, "your_move");
  assert.equal(move.reason, "conflicts_with_base");
  assert.equal(move.since, NOW, "a newly observed state starts its clock now");
});

test("a failing check on the head commit is your move", () => {
  const move = deriveMove({
    repoOwner: "acme",
    memberLogin: "fixture-dev",
    facts: { ...CLEAN, ciState: "failing" },
    events: [],
    openedAt: "2026-12-01T00:00:00Z",
    previous: NO_PREVIOUS,
    now: NOW,
  });
  assert.equal(move.reason, "failing_checks");
});

test("changes requested with no push since is your move, timed from the review", () => {
  const move = deriveMove({
    repoOwner: "acme",
    memberLogin: "fixture-dev",
    facts: { ...CLEAN, reviewDecision: "changes_requested" },
    events: [
      event({ type: "committed", at: "2026-12-01T09:00:00Z" }),
      event({ type: "reviewed", actor_login: "maintainer-ana", actor_association: "MEMBER", review_state: "changes_requested", at: "2026-12-02T10:00:00Z" }),
    ],
    openedAt: "2026-12-01T08:00:00Z",
    previous: NO_PREVIOUS,
    now: NOW,
  });
  assert.equal(move.state, "your_move");
  assert.equal(move.reason, "changes_requested_unaddressed");
  assert.equal(move.since, "2026-12-02T10:00:00Z");
});

test("a maintainer comment after the last push is your move", () => {
  const move = deriveMove({
    repoOwner: "acme",
    memberLogin: "fixture-dev",
    facts: CLEAN,
    events: [
      event({ type: "committed", at: "2026-12-01T09:00:00Z" }),
      event({ type: "commented", actor_login: "maintainer-bo", actor_association: "COLLABORATOR", at: "2026-12-03T09:00:00Z" }),
    ],
    openedAt: "2026-12-01T08:00:00Z",
    previous: NO_PREVIOUS,
    now: NOW,
  });
  assert.equal(move.state, "your_move");
  assert.equal(move.reason, "maintainer_commented");
  assert.equal(move.since, "2026-12-03T09:00:00Z");
});

test("a bot comment or a non-maintainer comment does not put the PR on you", () => {
  const move = deriveMove({
    repoOwner: "acme",
    memberLogin: "fixture-dev",
    facts: CLEAN,
    events: [
      event({ type: "committed", at: "2026-12-01T09:00:00Z" }),
      event({ type: "commented", actor_login: "dependabot[bot]", actor_is_bot: 1, actor_association: "NONE", at: "2026-12-02T09:00:00Z" }),
      event({ type: "commented", actor_login: "passer-by", actor_association: "NONE", at: "2026-12-02T10:00:00Z" }),
    ],
    openedAt: "2026-12-01T08:00:00Z",
    previous: NO_PREVIOUS,
    now: NOW,
  });
  assert.equal(move.state, "their_move");
  assert.equal(move.reason, "awaiting_first_response");
});

test("a push after changes were requested hands it back to the reviewers", () => {
  const move = deriveMove({
    repoOwner: "acme",
    memberLogin: "fixture-dev",
    facts: CLEAN,
    events: [
      event({ type: "reviewed", actor_login: "maintainer-ana", actor_association: "MEMBER", review_state: "changes_requested", at: "2026-12-02T10:00:00Z" }),
      event({ type: "committed", at: "2026-12-02T12:00:00Z" }),
    ],
    openedAt: "2026-12-01T08:00:00Z",
    previous: { state: "your_move", reason: "changes_requested_unaddressed", since: "2026-12-02T10:00:00Z" },
    now: NOW,
  });
  assert.equal(move.state, "their_move");
  assert.equal(move.reason, "awaiting_review_after_push");
  assert.equal(move.since, "2026-12-02T12:00:00Z", "the clock restarts at the push that answered the review");
});

test("approved but unmerged is their move", () => {
  const move = deriveMove({
    repoOwner: "acme",
    memberLogin: "fixture-dev",
    facts: { ...CLEAN, reviewDecision: "approved" },
    events: [
      event({ type: "committed", at: "2026-12-01T09:00:00Z" }),
      event({ type: "reviewed", actor_login: "maintainer-ana", actor_association: "MEMBER", review_state: "approved", at: "2026-12-02T10:00:00Z" }),
    ],
    openedAt: "2026-12-01T08:00:00Z",
    previous: NO_PREVIOUS,
    now: NOW,
  });
  assert.equal(move.state, "their_move");
  assert.equal(move.reason, "awaiting_merge");
  assert.equal(move.since, "2026-12-02T10:00:00Z");
});

test("a review with no verdict is awaiting_verdict, not awaiting_first_response", () => {
  // Found in the live data: a PR with a COMMENTED review (reached_review = 1,
  // reviewDecision = null) was labelled "awaiting_first_response", which says nobody has
  // looked. Someone has; they just left no approval or change request.
  const move = deriveMove({
    repoOwner: "acme",
    memberLogin: "fixture-dev",
    facts: CLEAN,
    events: [
      event({ type: "committed", at: "2026-12-01T09:00:00Z" }),
      event({ type: "reviewed", actor_login: "maintainer-ana", actor_association: "MEMBER", review_state: "commented", at: "2026-12-02T10:00:00Z" }),
    ],
    openedAt: "2026-12-01T08:00:00Z",
    previous: NO_PREVIOUS,
    now: NOW,
  });
  assert.equal(move.state, "their_move");
  assert.equal(move.reason, "awaiting_verdict");
  assert.equal(move.since, "2026-12-02T10:00:00Z");
});

test("a PR changes court between two syncs, and the clock restarts only when it does", () => {
  const events = [
    event({ type: "committed", at: "2026-12-01T09:00:00Z" }),
    event({ type: "reviewed", actor_login: "maintainer-ana", actor_association: "MEMBER", review_state: "changes_requested", at: "2026-12-02T10:00:00Z" }),
  ];
  const first = deriveMove({
    repoOwner: "acme",
    memberLogin: "fixture-dev",
    facts: CLEAN,
    events,
    openedAt: "2026-12-01T08:00:00Z",
    previous: { state: "their_move", reason: "awaiting_first_response", since: "2026-12-01T09:00:00Z" },
    now: "2026-12-02T11:00:00Z",
  });
  assert.equal(first.state, "your_move");
  assert.equal(first.reason, "changes_requested_unaddressed");
  assert.equal(first.since, "2026-12-02T10:00:00Z");

  // Nothing changed on the next sync: the clock must not move.
  const again = deriveMove({
    repoOwner: "acme",
    memberLogin: "fixture-dev",
    facts: CLEAN,
    events,
    openedAt: "2026-12-01T08:00:00Z",
    previous: { state: first.state, reason: first.reason, since: first.since },
    now: "2026-12-03T11:00:00Z",
  });
  assert.equal(again.since, "2026-12-02T10:00:00Z", "an unchanged state restarted its clock");

  // The member pushes: back to the reviewers' court.
  const afterPush = deriveMove({
    repoOwner: "acme",
    memberLogin: "fixture-dev",
    facts: CLEAN,
    events: [...events, event({ type: "committed", at: "2026-12-03T12:00:00Z" })],
    openedAt: "2026-12-01T08:00:00Z",
    previous: { state: again.state, reason: again.reason, since: again.since },
    now: "2026-12-03T13:00:00Z",
  });
  assert.equal(afterPush.state, "their_move");
  assert.equal(afterPush.reason, "awaiting_review_after_push");
  assert.equal(afterPush.since, "2026-12-03T12:00:00Z");
});

test("GET /prlist carries the move state, reason and since for an open PR", async () => {
  const handle = sqliteDb();
  seedMember(handle, MEMBER_ROW);
  const gh = new FakeGitHub();
  const target = PRS[1]; // two change requests, one push, approved, merged
  assert.ok(target !== undefined);
  gh.repos.set("acme/rocket", { id: 5001, full_name: "acme/rocket", language: "Rust" });
  gh.totalCount = 1;
  // An open PR with an unanswered change request.
  gh.searchPages = [[{ ...searchItem(target, 0), state: "open", pull_request: { merged_at: null, base: { ref: "main" } } }]];
  // The two change-request reviews only: no push has answered them yet.
  gh.timelines.set("acme/rocket#2", [target.timeline.slice(0, 2)]);
  gh.pullRequests.set("acme/rocket#2", { reviewDecision: "CHANGES_REQUESTED" });

  const client = createGithubClient({
    base: "http://fake.local",
    token: "x",
    budget: newBudget(1000),
    fetchImpl: gh.fetch as unknown as typeof fetch,
    sleep: async () => {},
  });
  await runSyncChunk({ db: handle.db, github: client, member: MEMBER_ROW, now: () => NOW, queryBudget: 1000 });

  const env: Env = {
    DB: handle.db,
    ENVIRONMENT: "development",
    ENABLE_SPIKE_ROUTES: "0",
    GITHUB_API_BASE: "http://fake.local",
    DEV_USER_GITHUB_ID: MEMBER.githubId,
    DEV_USER_LOGIN: MEMBER.login,
    OSSLEDGER_TEST_GITHUB_TOKEN: "",
  };
  const response = await worker.fetch(new Request("https://ossledger.test/api/v1/prlist?state=open"), env);
  const body = (await response.json()) as {
    prs: { number: number; move_state: string; move_reason: string; move_since: string }[];
  };

  assert.equal(body.prs.length, 1);
  assert.equal(body.prs[0]?.move_state, "your_move");
  assert.equal(body.prs[0]?.move_reason, "changes_requested_unaddressed");
  assert.equal(body.prs[0]?.move_since, "2026-11-25T10:00:00Z", "the clock should start at the review");
  handle.close();
});

test("a PR in the member's own repo is grouped as own_repo on the PR list", async () => {
  const handle = sqliteDb();
  seedMember(handle, MEMBER_ROW);
  const gh = new FakeGitHub();
  const target = PRS[3]; // the self-merge PR, in fixture-dev/own-project
  assert.ok(target !== undefined);
  gh.repos.set("fixture-dev/own-project", { id: 5003, full_name: "fixture-dev/own-project", language: "Rust" });
  gh.totalCount = 1;
  gh.searchPages = [[{ ...searchItem(target, 0), state: "open", pull_request: { merged_at: null, base: { ref: "main" } } }]];
  gh.timelines.set("fixture-dev/own-project#1", [[]]);

  const client = createGithubClient({
    base: "http://fake.local",
    token: "x",
    budget: newBudget(1000),
    fetchImpl: gh.fetch as unknown as typeof fetch,
    sleep: async () => {},
  });
  await runSyncChunk({ db: handle.db, github: client, member: MEMBER_ROW, now: () => NOW, queryBudget: 1000 });

  const row = handle.raw
    .prepare("SELECT move_state, move_reason FROM pull_requests WHERE number = 1")
    .get() as { move_state: string; move_reason: string };
  assert.equal(row.move_state, "own_repo");
  assert.equal(row.move_reason, "own_repository");
  handle.close();
});
