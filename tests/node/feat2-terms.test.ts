import { test } from "node:test";
import assert from "node:assert/strict";
import { A, B, OUT, OWNER, OTHER_POD, POD, REPO, addMember, bodyOf, call, claim, fresh, ownPr, task } from "./feat2-helpers.ts";
import { decideCredits } from "../../src/credits.ts";

/**
 * Feature lane 2 (FEAT-2): editable task terms (D24, F2-T1..T6).
 *
 * The repository in the fixture is `acme/rocket`, so its owner is the member whose login is
 * `acme` - not the pod's owner. That is the point of the rule: the terms belong to the people who
 * maintain the repository.
 */

const ACME = { id: "u-acme", githubId: "9009", login: "acme" };

/** The pod tracks `acme/rocket` (the claim route needs the link; the fixture does not add it). */
function trackRepo(handle: ReturnType<typeof fresh>, spaceId = POD): void {
  handle.raw
    .prepare("INSERT OR IGNORE INTO space_repos (space_id, repo_id, added_by, added_at) VALUES (?, ?, ?, '2026-12-02T00:00:00Z')")
    .run(spaceId, REPO, OWNER.id);
}

function terms(handle: ReturnType<typeof fresh>, as: { id: string }, payload: Record<string, unknown>, spaceId = POD): Promise<Response> {
  return call(handle, "PUT", `/api/v1/spaces/${spaceId}/tasks/terms`, as, payload);
}

function changes(handle: ReturnType<typeof fresh>): Record<string, unknown>[] {
  return handle.raw
    .prepare("SELECT repo_id, issue_number, user_id, points_before, points_after, done_when_before, done_when_after FROM task_term_changes ORDER BY changed_at ASC, id ASC")
    .all() as Record<string, unknown>[];
}

test("F2-T1: only the repository's owner sets the terms, and the terms are validated", async () => {
  const handle = fresh();
  addMember(handle, ACME);
  trackRepo(handle);
  task(handle, { number: 1 });

  // Another pod member, however senior in the pod, is refused; an outsider is "not found".
  const member = await bodyOf(await terms(handle, A, { repo: "acme/rocket", issue: 1, points: 5 }));
  assert.equal(member.error, "repo_owner_only");
  assert.equal((await terms(handle, OWNER, { repo: "acme/rocket", issue: 1, points: 5 })).status, 403, "the pod's owner is not the repository's owner");
  assert.equal((await terms(handle, OUT, { repo: "acme/rocket", issue: 1, points: 5 })).status, 404);

  // The repository must be tracked by this pod, and the issue must exist.
  assert.equal((await bodyOf(await terms(handle, ACME, { repo: "nope/rocket", issue: 1, points: 5 }))).error, "repo_not_in_pod");
  assert.equal((await bodyOf(await terms(handle, ACME, { repo: "acme/rocket", issue: 99, points: 5 }))).error, "issue_not_found");

  // Bad values.
  for (const [points, error] of [
    [0, "points_invalid"],
    [11, "points_invalid"],
    [2.5, "points_invalid"],
    ["5", "points_invalid"],
  ] as [unknown, string][]) {
    const refused = await bodyOf(await terms(handle, ACME, { repo: "acme/rocket", issue: 1, points }));
    assert.equal(refused.error, error);
  }
  for (const [doneWhen, error] of [
    ["one line\ntwo lines", "done_when_multiline"],
    ["x".repeat(241), "done_when_too_long"],
    [12, "done_when_invalid"],
  ] as [unknown, string][]) {
    const refused = await bodyOf(await terms(handle, ACME, { repo: "acme/rocket", issue: 1, done_when: doneWhen }));
    assert.equal(refused.error, error);
  }

  const set = await terms(handle, ACME, { repo: "acme/rocket", issue: 1, points: 5, done_when: "  One test covers it.  " });
  const body = await bodyOf(set);
  assert.equal(set.status, 200, JSON.stringify(body));
  assert.equal(body.changed, true);
  assert.equal(body.terms.points, 5);
  assert.equal(body.terms.done_when, "One test covers it.");
  assert.equal(body.terms.points_effective, 5);
  assert.equal(body.terms.points_source, "owner");

  const stored = handle.raw.prepare("SELECT points, done_when FROM open_issues WHERE repo_id = ? AND number = 1").get(REPO) as {
    points: number;
    done_when: string;
  };
  assert.equal(Number(stored.points), 5);
  assert.equal(stored.done_when, "One test covers it.");

  // Clearing the owner's number: the label map applies again.
  const cleared = await bodyOf(await terms(handle, ACME, { repo: "acme/rocket", issue: 1, points: null, done_when: null }));
  assert.equal(cleared.changed, true);
  assert.equal(cleared.terms.points, null);
  assert.equal(cleared.terms.done_when, null);
  handle.close();
});

test("F2-T2: a live claim freezes the terms, in any pod; once the claim has ended they can change", async () => {
  const handle = fresh();
  addMember(handle, ACME);
  trackRepo(handle);
  task(handle, { number: 1, points: 2 });

  // A live claim in this pod.
  claim(handle, { id: "cl-a", userId: A.id, issue: 1 });
  const frozen = await terms(handle, ACME, { repo: "acme/rocket", issue: 1, points: 7 });
  assert.equal(frozen.status, 409);
  assert.equal((await bodyOf(frozen)).error, "terms_frozen");
  const unchanged = handle.raw.prepare("SELECT points FROM open_issues WHERE repo_id = ? AND number = 1").get(REPO) as { points: number };
  assert.equal(Number(unchanged.points), 2, "a frozen task's terms were changed");

  // The same issue in another pod is the same task: a claim there freezes the terms too.
  claim(handle, { id: "cl-other", spaceId: OTHER_POD, userId: B.id, issue: 1 });
  assert.equal((await terms(handle, ACME, { repo: "acme/rocket", issue: 1, points: 9 })).status, 409);

  // Once every live claim has ended, the terms can change.
  handle.raw.prepare("UPDATE claims SET state = 'dropped' WHERE repo_id = ? AND issue_number = 1").run(REPO);
  const allowed = await terms(handle, ACME, { repo: "acme/rocket", issue: 1, points: 7 });
  assert.equal(allowed.status, 200, await allowed.clone().text());
  assert.equal((await bodyOf(allowed)).changed, true);
  handle.close();
});

test("F2-T3: every change is recorded, and a change that sets the same values records nothing", async () => {
  const handle = fresh();
  addMember(handle, ACME);
  trackRepo(handle);
  task(handle, { number: 1 });

  await terms(handle, ACME, { repo: "acme/rocket", issue: 1, points: 4, done_when: "first" });
  await terms(handle, ACME, { repo: "acme/rocket", issue: 1, points: 6, done_when: "second" });

  const recorded = changes(handle);
  assert.equal(recorded.length, 2, "a change was not recorded");
  assert.deepEqual(
    recorded.map((row) => [row["points_before"], row["points_after"], row["done_when_before"], row["done_when_after"]]),
    [
      [null, 4, null, "first"],
      [4, 6, "first", "second"],
    ],
  );
  assert.equal(recorded[0]?.["user_id"], ACME.id);
  assert.equal(recorded[0]?.["repo_id"], REPO);
  assert.equal(Number(recorded[0]?.["issue_number"]), 1);

  // The same values again: a successful write that records nothing.
  const same = await bodyOf(await terms(handle, ACME, { repo: "acme/rocket", issue: 1, points: 6, done_when: "second" }));
  assert.equal(same.changed, false);
  assert.equal(changes(handle).length, 2, "a no-op was recorded as a change");
  handle.close();
});

test("F2-T4, F2-T5: every task shows its terms and where they came from, and a live claim shows the frozen ones", async () => {
  const handle = fresh();
  addMember(handle, ACME);
  trackRepo(handle);
  task(handle, { number: 1, points: 5, doneWhen: "One test covers it." });
  task(handle, { number: 2, labels: ["good first issue"] });
  task(handle, { number: 3 });

  const listed = await bodyOf(await call(handle, "GET", `/api/v1/spaces/${POD}/tasks`, A));
  const byNumber = new Map((listed.tasks as Record<string, any>[]).map((entry) => [entry.issue_number, entry]));
  assert.equal(byNumber.get(1)!.points, 5);
  assert.equal(byNumber.get(1)!.points_source, "owner");
  assert.equal(byNumber.get(1)!.done_when, "One test covers it.");
  assert.equal(byNumber.get(2)!.points, 2);
  assert.equal(byNumber.get(2)!.points_source, "label");
  assert.equal(byNumber.get(3)!.points, null);
  assert.equal(byNumber.get(3)!.points_source, "none");
  assert.equal(byNumber.get(3)!.points_display, "No points");

  // A claim freezes the terms it was made on (F2-T5): later changes to the task cannot reach it.
  const claimed = await call(handle, "POST", `/api/v1/spaces/${POD}/tasks/claim`, A, { repo: "acme/rocket", issue: 1 });
  assert.equal(claimed.status, 201, await claimed.clone().text());
  const frozen = handle.raw
    .prepare("SELECT ct.points AS points, ct.done_when AS done_when FROM claim_terms ct JOIN claims c ON c.id = ct.claim_id WHERE c.repo_id = ? AND c.issue_number = 1")
    .get(REPO) as { points: number; done_when: string };
  assert.equal(Number(frozen.points), 5);
  assert.equal(frozen.done_when, "One test covers it.");

  handle.raw.prepare("UPDATE open_issues SET points = 9 WHERE repo_id = ? AND number = 1").run(REPO);
  const during = await bodyOf(await call(handle, "GET", `/api/v1/spaces/${POD}/tasks`, B));
  const claimedTask = (during.tasks as Record<string, any>[]).find((entry) => entry.issue_number === 1);
  assert.equal(claimedTask!.points, 5, "a claimed task showed terms other than the frozen ones");
  assert.equal(claimedTask!.points_source, "claim");

  // Once the claim has ended the task shows the owner's current terms again.
  handle.raw.prepare("UPDATE claims SET state = 'dropped' WHERE repo_id = ? AND issue_number = 1").run(REPO);
  const after = await bodyOf(await call(handle, "GET", `/api/v1/spaces/${POD}/tasks`, B));
  const free = (after.tasks as Record<string, any>[]).find((entry) => entry.issue_number === 1);
  assert.equal(free!.points, 9);
  assert.equal(free!.points_source, "owner");
  handle.close();
});

test("F2-T6: credits use the terms in force at claim time, and a claim with no recorded terms falls back", async () => {
  const handle = fresh();
  trackRepo(handle);
  const prTask = ownPr(handle, A.id, 1, { state: "merged", title: "Fixes the thing" });
  handle.raw.prepare("UPDATE pull_requests SET merged_commit = 'deadbeef', body_excerpt = 'Fixes #1', merged_at = '2026-12-08T10:00:00Z' WHERE id = ?").run(prTask);
  handle.raw
    .prepare("INSERT INTO pr_events (github_event_id, pr_id, type, actor_login, at) VALUES ('ev-1', ?, 'merged', 'maintainer-ana', '2026-12-08T10:00:00Z')")
    .run(prTask);
  task(handle, { number: 1, points: 2 }); // the task's CURRENT terms
  const claimId = claim(handle, { id: "cl-1", userId: A.id, issue: 1, prId: prTask });
  handle.raw
    .prepare("INSERT INTO claim_terms (claim_id, points, done_when, taken_at) VALUES (?, 8, 'the tests pass', '2026-12-05T00:00:00Z')")
    .run(claimId);

  // The second pull request has a claim made before claim_terms existed: no row, so the task's
  // stored terms apply, as before this lane.
  const prOld = ownPr(handle, B.id, 2, { state: "merged", title: "Also fixes it" });
  handle.raw.prepare("UPDATE pull_requests SET merged_commit = 'cafebabe', body_excerpt = 'Fixes #1', merged_at = '2026-12-09T10:00:00Z' WHERE id = ?").run(prOld);
  handle.raw
    .prepare("INSERT INTO pr_events (github_event_id, pr_id, type, actor_login, at) VALUES ('ev-2', ?, 'merged', 'maintainer-ana', '2026-12-09T10:00:00Z')")
    .run(prOld);
  claim(handle, { id: "cl-old", userId: B.id, issue: 1, prId: prOld, state: "merged" });

  const decisions = await decideCredits(handle.db, { spaceId: POD, now: "2026-12-12T00:00:00Z" });
  const byPr = new Map(decisions.map((decision) => [decision.pr_id, decision]));
  assert.equal(byPr.get(prTask)?.points, 8, "the credit used the task's later terms, not the frozen ones");
  assert.equal(byPr.get(prTask)?.earned, 8);
  assert.equal(byPr.get(prOld)?.points, 2, "a claim with no recorded terms did not fall back to the stored terms");
  handle.close();
});

test("F2-T6: a re-claimed pull request uses the claim that carried the work, not a stale claim's terms", async () => {
  const handle = fresh();
  trackRepo(handle);
  const pr = ownPr(handle, A.id, 1, { state: "merged", title: "Fixes the thing" });
  handle.raw.prepare("UPDATE pull_requests SET merged_commit = 'deadbeef', body_excerpt = 'Fixes #1', merged_at = '2026-12-08T10:00:00Z' WHERE id = ?").run(pr);
  handle.raw
    .prepare("INSERT INTO pr_events (github_event_id, pr_id, type, actor_login, at) VALUES ('ev-1', ?, 'merged', 'maintainer-ana', '2026-12-08T10:00:00Z')")
    .run(pr);
  task(handle, { number: 1, points: 2 });

  // The task was claimed, dropped, and claimed again; both claims ended linked to the merged
  // pull request. Only the second produced the merge, and its terms are the ones in force.
  handle.raw
    .prepare("INSERT INTO claims (id, space_id, repo_id, issue_number, user_id, state, pr_id, claimed_at, updated_at) VALUES ('cl-stale', ?, ?, 1, ?, 'dropped', ?, '2026-12-02T00:00:00Z', '2026-12-03T00:00:00Z')")
    .run(POD, REPO, A.id, pr);
  handle.raw
    .prepare("INSERT INTO claim_terms (claim_id, points, done_when, taken_at) VALUES ('cl-stale', 10, 'stale', '2026-12-02T00:00:00Z')")
    .run();
  handle.raw
    .prepare("INSERT INTO claims (id, space_id, repo_id, issue_number, user_id, state, pr_id, claimed_at, updated_at) VALUES ('cl-work', ?, ?, 1, ?, 'merged', ?, '2026-12-04T00:00:00Z', '2026-12-08T10:00:00Z')")
    .run(POD, REPO, A.id, pr);
  handle.raw
    .prepare("INSERT INTO claim_terms (claim_id, points, done_when, taken_at) VALUES ('cl-work', 3, 'the tests pass', '2026-12-04T00:00:00Z')")
    .run();

  const decisions = await decideCredits(handle.db, { spaceId: POD, now: "2026-12-12T00:00:00Z" });
  const forPr = decisions.filter((decision) => decision.pr_id === pr);
  assert.equal(forPr.length, 1, "a re-claimed pull request produced more than one credit decision");
  assert.equal(forPr[0]?.points, 3, "a stale claim's terms repriced the work");
  assert.equal(forPr[0]?.earned, 3);
  handle.close();
});
