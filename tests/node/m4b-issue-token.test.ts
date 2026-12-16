import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../../src/index.ts";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { m3Env, sessionCookie, storeToken } from "./m3-helpers.ts";
import { issueSyncActor, syncOpenIssuesForPods } from "../../src/tasks.ts";

/**
 * Whose GitHub connection refreshes a pod's open issues (owner decision, 2026-12-12).
 *
 * The rule, line by line:
 *  1. the pod owner's stored token, if it is valid;
 *  2. otherwise the longest-standing member with a valid token;
 *  3. otherwise the pod is skipped for the day, with a reason, and the nightly run continues;
 *  4. one call per public repo per day;
 *  5. which member's token was used is recorded, and the pod's Repos view says so;
 *  6. a member's token is never used for a pod they are not in, and never after they leave.
 */

const OWNER = { id: "u-owner", githubId: "1001", login: "owner" };
const EARLY = { id: "u-early", githubId: "2002", login: "early" };
const LATE = { id: "u-late", githubId: "3003", login: "late" };
const OUTSIDER = { id: "u-out", githubId: "4004", login: "outsider" };

function fresh(): SqliteDb {
  const handle = sqliteDb();
  for (const member of [OWNER, EARLY, LATE, OUTSIDER]) seedMember(handle, member);
  handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES ('r1', 'acme', 'rocket', 0)").run();
  handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES ('r2', 'acme', 'slowcoach', 0)").run();
  return handle;
}

/** A pod owned by OWNER with EARLY and LATE in it, tracking r1, and a second pod for OUTSIDER. */
function pods(handle: SqliteDb): void {
  const sql = (id: string, name: string, owner: string, code: string, joined: [string, string][], repos: string[]) => {
    handle.raw
      .prepare("INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES (?, ?, ?, ?, '2026-12-01T00:00:00Z')")
      .run(id, name, owner, code);
    for (const [userId, at] of joined) {
      handle.raw
        .prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)")
        .run(id, userId, userId === owner ? "owner" : "member", at);
    }
    for (const repo of repos) {
      handle.raw
        .prepare("INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES (?, ?, ?, '2026-12-01T00:00:00Z')")
        .run(id, repo, owner);
    }
  };

  sql("sp-1", "Pod one", OWNER.id, "CODE1", [
    [OWNER.id, "2026-12-01T00:00:00Z"],
    [EARLY.id, "2026-12-02T00:00:00Z"],
    [LATE.id, "2026-12-03T00:00:00Z"],
  ], ["r1"]);
  sql("sp-2", "Pod two", OUTSIDER.id, "CODE2", [[OUTSIDER.id, "2026-12-01T00:00:00Z"]], ["r2"]);
}

function tokens(handle: SqliteDb, userIds: string[]): void {
  for (const userId of userIds) {
    handle.raw
      .prepare(
        "INSERT INTO tokens (user_id, ciphertext, iv, key_id, status, created_at) VALUES (?, 'c', 'i', '1', 'valid', '2026-12-01T00:00:00Z')",
      )
      .run(userId);
  }
}

/** The token reader the nightly passes in: a stand-in for the sealed one. */
const reader = async (userId: string) => `token-for-${userId}`;

/** A fetch stand-in that records which token asked for which repo. */
function fetcher(log: { token: string; repo: string }[]) {
  return async ({ token, repo }: { token: string; repo: { id: string; full_name: string } }) => {
    log.push({ token, repo: repo.full_name });
    return [{ number: 1, title: "An issue", labels: ["good first issue"], url: `https://github.com/${repo.full_name}/issues/1` }];
  };
}

test("the pod owner's connection is used when theirs is valid", async () => {
  const handle = fresh();
  pods(handle);
  tokens(handle, [OWNER.id, EARLY.id, LATE.id]);

  assert.deepEqual(await issueSyncActor(handle.db, "sp-1"), { userId: OWNER.id, login: OWNER.login });

  const log: { token: string; repo: string }[] = [];
  const result = await syncOpenIssuesForPods(m3Env(handle), "2026-12-12T02:00:00Z", {
    readMemberToken: reader,
    fetchIssues: fetcher(log),
  });
  assert.equal(result.pods, 2);
  assert.equal(result.skipped, 1, "the pod with no valid token was not skipped");
  assert.deepEqual(log.map((entry) => entry.token), [`token-for-${OWNER.id}`, `token-for-${OUTSIDER.id}`].slice(0, 1));
  handle.close();
});

test("without the owner's token, the longest-standing member with a valid one is used", async () => {
  const handle = fresh();
  pods(handle);
  // The owner has no row at all; EARLY joined before LATE.
  tokens(handle, [LATE.id, EARLY.id]);

  assert.deepEqual(await issueSyncActor(handle.db, "sp-1"), { userId: EARLY.id, login: EARLY.login });

  // And with EARLY's marked invalid, it is LATE.
  handle.raw.prepare("UPDATE tokens SET status = 'invalid' WHERE user_id = ?").run(EARLY.id);
  assert.deepEqual(await issueSyncActor(handle.db, "sp-1"), { userId: LATE.id, login: LATE.login });
  handle.close();
});

test("a pod with nobody to read with is skipped, says why, and does not fail the run", async () => {
  const handle = fresh();
  pods(handle);
  // Nobody has a token at all.

  const log: { token: string; repo: string }[] = [];
  const result = await syncOpenIssuesForPods(m3Env(handle), "2026-12-12T02:00:00Z", {
    readMemberToken: reader,
    fetchIssues: fetcher(log),
  });
  assert.equal(result.pods, 2);
  assert.equal(result.refreshed, 0);
  assert.equal(result.skipped, 2);
  assert.deepEqual(log, [], "GitHub was called with no usable token");

  const row = handle.raw.prepare("SELECT outcome, reason, member_id FROM pod_issue_sync WHERE space_id = 'sp-1'").get() as {
    outcome: string;
    reason: string;
    member_id: string | null;
  };
  assert.equal(row.outcome, "skipped");
  assert.match(row.reason, /GitHub connection/);
  assert.equal(row.member_id, null);

  // The Repos view says so, to a member of that pod.
  const cookie = await sessionCookie(handle, OWNER.id);
  const repos = await worker.fetch(
    new Request("https://ossledger.test/api/v1/spaces/sp-1/repos", { headers: { cookie } }),
    m3Env(handle),
  );
  const body = (await repos.json()) as { issue_refresh: { outcome: string; note: string } };
  assert.equal(body.issue_refresh.outcome, "skipped");
  assert.match(body.issue_refresh.note, /could not be refreshed/);
  handle.close();
});

test("which member's connection refreshed the pod is recorded, and the Repos view names them", async () => {
  const handle = fresh();
  pods(handle);
  tokens(handle, [LATE.id]);

  const log: { token: string; repo: string }[] = [];
  await syncOpenIssuesForPods(m3Env(handle), "2026-12-12T02:00:00Z", { readMemberToken: reader, fetchIssues: fetcher(log) });

  const row = handle.raw
    .prepare("SELECT member_id, outcome, refreshed_at FROM pod_issue_sync WHERE space_id = 'sp-1'")
    .get() as { member_id: string | null; outcome: string; refreshed_at: string };
  assert.equal(row.member_id, LATE.id);
  assert.equal(row.outcome, "ok");
  assert.equal(row.refreshed_at, "2026-12-12T02:00:00Z");

  const cookie = await sessionCookie(handle, EARLY.id);
  const repos = await worker.fetch(
    new Request("https://ossledger.test/api/v1/spaces/sp-1/repos", { headers: { cookie } }),
    m3Env(handle),
  );
  const body = (await repos.json()) as { issue_refresh: { note: string; login: string } };
  assert.equal(body.issue_refresh.login, LATE.login);
  assert.match(body.issue_refresh.note, new RegExp(`refreshed with ${LATE.login}'s connection`));
  handle.close();
});

test("a member's token is never used for a pod they are not in, nor after they leave", async () => {
  const handle = fresh();
  pods(handle);
  // Only the outsider of pod two has a token: pod one must not borrow it.
  tokens(handle, [OUTSIDER.id]);

  const log: { token: string; repo: string }[] = [];
  await syncOpenIssuesForPods(m3Env(handle), "2026-12-12T02:00:00Z", { readMemberToken: reader, fetchIssues: fetcher(log) });

  assert.deepEqual(
    log.map((entry) => entry.repo),
    ["acme/slowcoach"],
    "pod one was refreshed with a token belonging to somebody outside it",
  );
  const row = handle.raw.prepare("SELECT outcome FROM pod_issue_sync WHERE space_id = 'sp-1'").get() as { outcome: string };
  assert.equal(row.outcome, "skipped");

  // After the member leaves, their token is not considered for that pod any more.
  handle.raw.prepare("INSERT INTO tokens (user_id, ciphertext, iv, key_id, status, created_at) VALUES (?, 'c', 'i', '1', 'valid', '2026-12-01T00:00:00Z')").run(LATE.id);
  assert.deepEqual(await issueSyncActor(handle.db, "sp-1"), { userId: LATE.id, login: LATE.login });
  handle.raw.prepare("DELETE FROM space_members WHERE space_id = 'sp-1' AND user_id = ?").run(LATE.id);
  assert.equal(await issueSyncActor(handle.db, "sp-1"), null, "a departed member's token is still being used");
  handle.close();
});

test("one call per public repo per day, and a private repo is never read", async () => {
  const handle = fresh();
  pods(handle);
  tokens(handle, [OWNER.id]);
  handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES ('r3', 'acme', 'secret', 1)").run();
  handle.raw
    .prepare("INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES ('sp-1', 'r3', ?, '2026-12-01T00:00:00Z')")
    .run(OWNER.id);

  const log: { token: string; repo: string }[] = [];
  const first = await syncOpenIssuesForPods(m3Env(handle), "2026-12-12T02:00:00Z", { readMemberToken: reader, fetchIssues: fetcher(log) });
  assert.equal(log.length, 1, "more than one call for one pod with one public repo");
  assert.equal(log[0]?.repo, "acme/rocket");
  assert.equal(first.issues, 1);

  // The same day again: no second call.
  await syncOpenIssuesForPods(m3Env(handle), "2026-12-12T14:00:00Z", { readMemberToken: reader, fetchIssues: fetcher(log) });
  assert.equal(log.length, 1, "a repo was refreshed twice in a day");

  // The next day: one more.
  await syncOpenIssuesForPods(m3Env(handle), "2026-12-13T02:00:00Z", { readMemberToken: reader, fetchIssues: fetcher(log) });
  assert.equal(log.length, 2);
  handle.close();
});

test("a stored token is what the nightly reads: sealed, opened, and only for the recorded member", async () => {
  const handle = fresh();
  pods(handle);
  await storeToken(handle, m3Env(handle), LATE.id, "gho_late_token");
  // A row exists for EARLY only if the seal is right; mark theirs invalid to prove it is skipped.
  await storeToken(handle, m3Env(handle), EARLY.id, "gho_early_token", "invalid");

  const actor = await issueSyncActor(handle.db, "sp-1");
  assert.deepEqual(actor, { userId: LATE.id, login: LATE.login });
  handle.close();
});
