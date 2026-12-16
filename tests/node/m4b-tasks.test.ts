import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../../src/index.ts";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { m3Env, sessionCookie } from "./m3-helpers.ts";
import { advanceClaims, claimTask, syncOpenIssues } from "../../src/tasks.ts";

/**
 * M4b: a pod's repos, its open issues, and claims.
 *
 * The rules under test are the ones a member could be hurt by: two people cannot hold the same
 * issue (A21); a claim moves by itself as the work happens rather than needing a tick-box; it
 * lapses at fourteen days; and only public repositories can ever be tracked.
 */

const A = { id: "u-a", githubId: "1001", login: "alpha" };
const B = { id: "u-b", githubId: "2002", login: "beta" };
const C = { id: "u-c", githubId: "3003", login: "gamma" };

function fresh(): SqliteDb {
  const handle = sqliteDb();
  seedMember(handle, A);
  seedMember(handle, B);
  seedMember(handle, C);
  return handle;
}

async function call(
  handle: SqliteDb,
  userId: string,
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; body: any }> {
  const cookie = await sessionCookie(handle, userId);
  const response = await worker.fetch(
    new Request(`https://ossledger.test${path}`, {
      ...init,
      headers: { "content-type": "application/json", cookie, origin: "https://ossledger.test", ...(init.headers ?? {}) },
    }),
    m3Env(handle),
  );
  const text = await response.text();
  return { status: response.status, body: text === "" ? null : JSON.parse(text) };
}

/** A pod owned by A, with A sharing, and one repo with three open issues. */
async function podWithRepo(handle: SqliteDb): Promise<{ id: string; code: string; repoId: string }> {
  const created = await call(handle, A.id, "/api/v1/spaces", { method: "POST", body: JSON.stringify({ name: "Pod" }) });
  const id = created.body.id as string;
  await call(handle, A.id, `/api/v1/spaces/${id}/sharing`, { method: "PUT", body: JSON.stringify({ share: true }) });

  const added = await call(handle, A.id, `/api/v1/spaces/${id}/repos`, {
    method: "POST",
    body: JSON.stringify({ repo: "acme/rocket" }),
  });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  const repoId = added.body.id as string;

  for (const [number, title] of [
    [1, "Fix the parser"],
    [2, "Add a cache"],
    [3, "Update the docs"],
  ] as [number, string][]) {
    handle.raw
      .prepare("INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at) VALUES (?, ?, ?, '[]', ?, '2026-12-11T00:00:00Z')")
      .run(repoId, number, title, `https://github.com/acme/rocket/issues/${number}`);
  }

  return { id, code: created.body.invite_code as string, repoId };
}

test("A21: two members claim the same issue, the first wins and the second gets 409", async () => {
  const handle = fresh();
  const pod = await podWithRepo(handle);
  await call(handle, B.id, "/api/v1/spaces/join", { method: "POST", body: JSON.stringify({ code: pod.code }) });
  await call(handle, C.id, "/api/v1/spaces/join", { method: "POST", body: JSON.stringify({ code: pod.code }) });

  const first = await call(handle, B.id, `/api/v1/spaces/${pod.id}/tasks/claim`, {
    method: "POST",
    body: JSON.stringify({ repo: "acme/rocket", issue: 1 }),
  });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(first.body.state, "claimed");

  const second = await call(handle, C.id, `/api/v1/spaces/${pod.id}/tasks/claim`, {
    method: "POST",
    body: JSON.stringify({ repo: "acme/rocket", issue: 1 }),
  });
  assert.equal(second.status, 409, `the second claimant got ${second.status}`);
  assert.equal(second.body.error, "already_claimed");

  // One live claim, and the tasks page names who holds it.
  const tasks = await call(handle, A.id, `/api/v1/spaces/${pod.id}/tasks`);
  const task = tasks.body.tasks.find((row: { issue_number: number }) => row.issue_number === 1);
  assert.equal(task.claimed_by, B.login);
  assert.match(task.claim_display, /beta · day 0 of 14/);
  handle.close();
});

test("A21 is enforced by the database, not by a check: two claims at the same instant", async () => {
  // The claim insert is the arbiter, so firing both without waiting for either cannot produce
  // two live claims.
  const handle = fresh();
  const pod = await podWithRepo(handle);

  const results = await Promise.all([
    claimTask(handle.db, { spaceId: pod.id, userId: B.id, repoId: pod.repoId, issue: 2, now: "2026-12-11T10:00:00Z" }),
    claimTask(handle.db, { spaceId: pod.id, userId: C.id, repoId: pod.repoId, issue: 2, now: "2026-12-11T10:00:00Z" }),
  ]);
  const wins = results.filter((result) => result.ok);
  assert.equal(wins.length, 1, "both claims were accepted");
  assert.equal(
    results.filter((result) => !result.ok && result.reason === "taken").length,
    1,
    "the loser was not told the issue is taken",
  );
  const live = handle.raw
    .prepare("SELECT COUNT(*) AS n FROM claims WHERE space_id = ? AND repo_id = ? AND issue_number = 2 AND state NOT IN ('merged','dropped')")
    .get(pod.id, pod.repoId) as { n: number };
  assert.equal(Number(live.n), 1);
  handle.close();
});

test("a claim moves claimed -> pr_opened -> merged with no manual step", async () => {
  const handle = fresh();
  const pod = await podWithRepo(handle);
  const claim = await claimTask(handle.db, {
    spaceId: pod.id,
    userId: B.id,
    repoId: pod.repoId,
    issue: 1,
    now: "2026-12-01T00:00:00Z",
  });
  assert.equal(claim.ok, true);

  const state = () =>
    (handle.raw.prepare("SELECT state, pr_id FROM claims WHERE space_id = ? AND issue_number = 1").get(pod.id) as {
      state: string;
      pr_id: string | null;
    });

  // The sync finds B's pull request, whose body names the issue.
  handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, opened_at, pr_url, body_excerpt) " +
        "VALUES ('pr-b1', ?, ?, 10, 'Fix the parser', 'open', 1, '2026-12-02T00:00:00Z', 'https://github.com/acme/rocket/pull/10', 'Closes #1. Rebased on main.')",
    )
    .run(B.id, pod.repoId);

  let step = await advanceClaims(handle.db, "2026-12-02T01:00:00Z");
  assert.equal(step.moved, 1);
  assert.equal(state().state, "pr_opened");
  assert.equal(state().pr_id, "pr-b1");

  // A change is requested on the pull request: the claim follows it.
  handle.db.prepare;
  handle.raw.prepare("UPDATE pull_requests SET review_decision = 'changes_requested' WHERE id = 'pr-b1'").run();
  step = await advanceClaims(handle.db, "2026-12-03T01:00:00Z");
  assert.equal(step.moved, 1);
  assert.equal(state().state, "changes_requested");

  // Merged: the claim completes.
  handle.raw.prepare("UPDATE pull_requests SET state = 'merged', merged_at = '2026-12-04T00:00:00Z' WHERE id = 'pr-b1'").run();
  step = await advanceClaims(handle.db, "2026-12-04T01:00:00Z");
  assert.equal(step.moved, 1);
  assert.equal(state().state, "merged");

  // And a completed claim is no longer on the tasks page as held.
  const tasks = await call(handle, A.id, `/api/v1/spaces/${pod.id}/tasks`);
  const task = tasks.body.tasks.find((row: { issue_number: number }) => row.issue_number === 1);
  assert.equal(task.claimed_by, null);
  handle.close();
});

test("a pull request that only mentions a longer number does not claim the issue", async () => {
  const handle = fresh();
  const pod = await podWithRepo(handle);
  await claimTask(handle.db, { spaceId: pod.id, userId: B.id, repoId: pod.repoId, issue: 1, now: "2026-12-01T00:00:00Z" });
  handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, opened_at, pr_url, body_excerpt) " +
        "VALUES ('pr-b9', ?, ?, 19, 'Something else', 'open', 1, '2026-12-02T00:00:00Z', 'https://github.com/acme/rocket/pull/19', 'Closes #123, unrelated.')",
    )
    .run(B.id, pod.repoId);

  const step = await advanceClaims(handle.db, "2026-12-02T01:00:00Z");
  assert.equal(step.moved, 0, "a claim was linked to an unrelated pull request");
  const state = handle.raw.prepare("SELECT state FROM claims WHERE space_id = ? AND issue_number = 1").get(pod.id) as {
    state: string;
  };
  assert.equal(state.state, "claimed");
  handle.close();
});

test("a claim lapses at fourteen days with no pull request, and a lapsed claim frees the issue", async () => {
  const handle = fresh();
  const pod = await podWithRepo(handle);
  await call(handle, C.id, "/api/v1/spaces/join", { method: "POST", body: JSON.stringify({ code: pod.code }) });
  await claimTask(handle.db, { spaceId: pod.id, userId: B.id, repoId: pod.repoId, issue: 1, now: "2026-12-01T00:00:00Z" });

  // Day 13: still held, and nothing has changed.
  let step = await advanceClaims(handle.db, "2026-12-14T00:00:00Z");
  assert.equal(step.dropped, 0);
  const held = handle.raw.prepare("SELECT state FROM claims WHERE space_id = ? AND issue_number = 1").get(pod.id) as {
    state: string;
  };
  assert.equal(held.state, "claimed");

  // Day 14: it lapses by itself.
  step = await advanceClaims(handle.db, "2026-12-15T00:00:00Z");
  assert.equal(step.dropped, 1);
  const lapsed = handle.raw.prepare("SELECT state FROM claims WHERE space_id = ? AND issue_number = 1").get(pod.id) as {
    state: string;
  };
  assert.equal(lapsed.state, "dropped");

  // And the issue can be claimed again by somebody else.
  const again = await call(handle, C.id, `/api/v1/spaces/${pod.id}/tasks/claim`, {
    method: "POST",
    body: JSON.stringify({ repo: "acme/rocket", issue: 1 }),
  });
  assert.equal(again.status, 201, JSON.stringify(again.body));
  handle.close();
});

test("release: your own claim, or the pod owner's; anybody else's is not found", async () => {
  const handle = fresh();
  const pod = await podWithRepo(handle);
  await call(handle, B.id, "/api/v1/spaces/join", { method: "POST", body: JSON.stringify({ code: pod.code }) });
  await call(handle, C.id, "/api/v1/spaces/join", { method: "POST", body: JSON.stringify({ code: pod.code }) });

  const claimed = await call(handle, B.id, `/api/v1/spaces/${pod.id}/tasks/claim`, {
    method: "POST",
    body: JSON.stringify({ repo: "acme/rocket", issue: 1 }),
  });
  const claimId = claimed.body.claim_id as string;

  const byOther = await call(handle, C.id, `/api/v1/spaces/${pod.id}/tasks/release`, {
    method: "POST",
    body: JSON.stringify({ claim: claimId }),
  });
  assert.equal(byOther.status, 404, "a member released someone else's claim");

  const byOwner = await call(handle, A.id, `/api/v1/spaces/${pod.id}/tasks/release`, {
    method: "POST",
    body: JSON.stringify({ claim: claimId }),
  });
  assert.equal(byOwner.status, 200, "the pod owner could not release a claim");
  assert.equal(byOwner.body.state, "dropped");

  // The issue is free again.
  const tasks = await call(handle, A.id, `/api/v1/spaces/${pod.id}/tasks`);
  assert.equal(tasks.body.tasks.find((row: { issue_number: number }) => row.issue_number === 1).claimed_by, null);
  handle.close();
});

test("only public repositories can be tracked, and only the owner adds them", async () => {
  const handle = fresh();
  const pod = await podWithRepo(handle);
  await call(handle, B.id, "/api/v1/spaces/join", { method: "POST", body: JSON.stringify({ code: pod.code }) });

  const byMember = await call(handle, B.id, `/api/v1/spaces/${pod.id}/repos`, {
    method: "POST",
    body: JSON.stringify({ repo: "acme/other" }),
  });
  assert.equal(byMember.status, 403, "a member added a repo to the pod");

  // A repo the instance already knows to be private is refused.
  handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES ('priv', 'acme', 'secret', 1)").run();
  const privateRepo = await call(handle, A.id, `/api/v1/spaces/${pod.id}/repos`, {
    method: "POST",
    body: JSON.stringify({ repo: "acme/secret" }),
  });
  assert.equal(privateRepo.status, 409, `a private repo was tracked: ${JSON.stringify(privateRepo.body)}`);
  assert.equal(privateRepo.body.error, "private_repo");

  const listed = await call(handle, B.id, `/api/v1/spaces/${pod.id}/repos`);
  assert.deepEqual(listed.body.repos.map((row: { full_name: string }) => row.full_name), ["acme/rocket"]);
  assert.equal(listed.body.can_manage, false);
  handle.close();
});

test("the issue sync refreshes a repo at most once a day, and replaces its open set", async () => {
  const handle = fresh();
  const pod = await podWithRepo(handle);

  let calls = 0;
  const fetchIssues = async () => {
    calls += 1;
    return [
      { number: 1, title: "Fix the parser", labels: ["good first issue"], url: "https://github.com/acme/rocket/issues/1" },
      { number: 4, title: "New one", labels: [], url: "https://github.com/acme/rocket/issues/4" },
    ];
  };

  // The pod's repo was seeded with three issues dated the day before: the sync runs.
  const first = await syncOpenIssues(m3Env(handle), "2026-12-12T02:00:00Z", fetchIssues);
  assert.equal(first.repos, 1);
  assert.equal(calls, 1, "the sync made more than one call for one repo");
  const afterFirst = handle.raw.prepare("SELECT COUNT(*) AS n FROM open_issues WHERE repo_id = ?").get(pod.repoId) as {
    n: number;
  };
  assert.equal(Number(afterFirst.n), 2, "the open set was not replaced");

  // A second run in the same day does not call GitHub again.
  const second = await syncOpenIssues(m3Env(handle), "2026-12-12T14:00:00Z", fetchIssues);
  assert.equal(second.repos, 0);
  assert.equal(calls, 1, "a repo was refreshed twice in a day");

  // The next day it does.
  const third = await syncOpenIssues(m3Env(handle), "2026-12-13T02:00:00Z", fetchIssues);
  assert.equal(third.repos, 1);
  assert.equal(calls, 2);
  handle.close();
});

test("private repositories are never synced, even if a row exists", async () => {
  const handle = fresh();
  const pod = await podWithRepo(handle);
  handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES ('priv', 'acme', 'secret', 1)").run();
  handle.raw
    .prepare("INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES (?, 'priv', ?, '2026-12-11T00:00:00Z')")
    .run(pod.id, A.id);

  let called = 0;
  await syncOpenIssues(m3Env(handle), "2026-12-12T02:00:00Z", async () => {
    called += 1;
    return [];
  });
  assert.equal(called, 1, "only the public repo should have been fetched");
  handle.close();
});
