import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../../src/index.ts";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { seedPod, seedRocketRepo } from "./pod-seed.ts";
import { m3Env, sessionCookie, storeToken } from "./m3-helpers.ts";
import { creditAllPods, decideCredits, taskPoints, writeCredits, LABEL_POINTS } from "../../src/credits.ts";

/**
 * M8: credits (D24), and M9's balances route.
 *
 * Every rule here is one a member would notice: what earns, what does not, why, and that a balance
 * can be recomputed by somebody who does not trust the platform. A26's floor and A27's scoping are
 * the two that would quietly cheat a member, so they get the sharpest tests.
 */

const OWNER = { id: "u-owner", githubId: "1001", login: "owner" };
const A = { id: "u-a", githubId: "2002", login: "alpha" };
const B = { id: "u-b", githubId: "3003", login: "beta" };
const OUT = { id: "u-out", githubId: "4004", login: "outsider" };

function fresh(): SqliteDb {
  const handle = sqliteDb();
  for (const member of [OWNER, A, B, OUT]) seedMember(handle, member);
  return handle;
}

/**
 * A pod owned by OWNER with A and B in it, tracking `acme/rocket` (points set on issue 1), plus an
 * issue with only a mapped label, and a repo owned by A himself.
 */
function pod(handle: SqliteDb): void {
  seedPod(handle, [OWNER, A, B]);

  seedRocketRepo(handle);
  handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES ('r-alpha', ?, 'own-project', 0)").run(A.login);
  for (const repo of ["r-acme", "r-alpha"]) {
    handle.raw
      .prepare("INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES ('sp-1', ?, ?, '2026-12-01T00:00:00Z')")
      .run(repo, OWNER.id);
  }

  // Issue 1 carries the owner's points; issue 2 carries only a mapped label.
  handle.raw
    .prepare("INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at, points) VALUES ('r-acme', 1, 'A task', '[]', 'u1', '2026-12-01T00:00:00Z', 5)")
    .run();
  handle.raw
    .prepare("INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at) VALUES ('r-acme', 2, 'Another', '[\"good first issue\"]', 'u2', '2026-12-01T00:00:00Z')")
    .run();
}

/**
 * A merged pull request by a member, optionally linked to an issue by a #ref in its body.
 *
 * AUD-07: D24's self-merge rule is judged from the MERGE EVENT'S ACTOR, so the fixture records
 * the merge event the real sync records (the timeline's MergedEvent): a maintainer by default,
 * and the member themselves when `ownMerge` is set. Without it the row is a merge GitHub's record
 * does not attribute to anybody, which the ledger now reports as `merger_unknown`.
 */
function mergedPr(
  handle: SqliteDb,
  input: {
    id: string;
    userId: string;
    repoId: string;
    number: number;
    title: string;
    mergedAt?: string;
    body?: string;
    ownMerge?: boolean;
    state?: "merged" | "open";
    commit?: string;
    mergedBy?: string;
  },
): void {
  handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, self_merged_own_repo, " +
        "opened_at, merged_at, pr_url, body_excerpt, merged_commit) VALUES (?, ?, ?, ?, ?, ?, 1, ?, " +
        "'2026-12-01T00:00:00Z', ?, ?, ?, ?)",
    )
    .run(
      input.id,
      input.userId,
      input.repoId,
      input.number,
      input.title,
      input.state ?? "merged",
      input.ownMerge === true ? 1 : 0,
      (input.state ?? "merged") === "merged" ? (input.mergedAt ?? "2026-12-08T10:00:00Z") : null,
      `https://github.com/x/y/pull/${input.number}`,
      input.body ?? "",
      input.commit ?? null,
    );
  if ((input.state ?? "merged") !== "merged") return;
  const member = [OWNER, A, B, OUT].find((candidate) => candidate.id === input.userId);
  const actor = input.mergedBy ?? (input.ownMerge === true ? (member?.login ?? "unknown") : "maintainer-ana");
  handle.raw
    .prepare("INSERT INTO pr_events (github_event_id, pr_id, type, actor_login, at) VALUES (?, ?, 'merged', ?, ?)")
    .run(`ev-merge-${input.id}`, input.id, actor, input.mergedAt ?? "2026-12-08T10:00:00Z");
}

/** One review round on a pull request. */
function round(handle: SqliteDb, prId: string): void {
  handle.raw
    .prepare("INSERT INTO review_rounds (pr_id, round_no, requested_at) VALUES (?, 1, '2026-12-05T00:00:00Z')")
    .run(prId);
}

test("A24: a balance is the sum of its entries, and each entry carries the pull request, commit and rounds", async () => {
  const handle = fresh();
  pod(handle);
  mergedPr(handle, { id: "pr-1", userId: A.id, repoId: "r-acme", number: 10, title: "Task one", body: "Closes #1", commit: "abc123" });
  mergedPr(handle, { id: "pr-2", userId: A.id, repoId: "r-acme", number: 11, title: "Task two", body: "Fixes #2" });

  await writeCredits(handle.db, { spaceId: "sp-1", now: "2026-12-12T00:00:00Z" });

  const entries = handle.raw
    .prepare("SELECT pr_id, points, rounds, earned, reason, week, merge_commit FROM credit_entries WHERE user_id = ? ORDER BY pr_id")
    .all(A.id) as { pr_id: string; points: number; rounds: number; earned: number; reason: string; week: string; merge_commit: string | null }[];

  assert.equal(entries.length, 2);
  // Task one is the owner's 5 points; task two is "good first issue", mapped to 2.
  assert.deepEqual(entries.map((entry) => entry.points), [5, LABEL_POINTS["good first issue"] ?? 0]);
  assert.deepEqual(entries.map((entry) => entry.earned), [5, 2]);
  assert.equal(entries[0]?.merge_commit, "abc123");
  assert.equal(entries[0]?.week, "2026-W50");

  // The balance equals the sum of the entries, recomputed independently.
  const balance = handle.raw
    .prepare("SELECT SUM(earned) AS total FROM credit_entries WHERE space_id = 'sp-1' AND user_id = ?")
    .get(A.id) as { total: number };
  assert.equal(Number(balance.total), 7);

  // And it is recomputable from the record, not just from the rows: the decisions say the same.
  const decisions = await decideCredits(handle.db, { spaceId: "sp-1", now: "2026-12-12T00:00:00Z" });
  assert.equal(decisions.reduce((sum, decision) => sum + decision.earned, 0), 7);
  handle.close();
});

test("A25: own-repo work, a self-merge and a repeat earn nothing, and each says why", async () => {
  const handle = fresh();
  pod(handle);
  // Alpha's own repository.
  mergedPr(handle, { id: "pr-own", userId: A.id, repoId: "r-alpha", number: 20, title: "My own thing" });
  // Beta merged their own pull request in somebody else's repo.
  mergedPr(handle, { id: "pr-self", userId: B.id, repoId: "r-acme", number: 21, title: "Self merged", ownMerge: true, body: "Closes #1" });
  // Two near-identical changes: the second is a repeat.
  mergedPr(handle, { id: "pr-rep-1", userId: B.id, repoId: "r-acme", number: 22, title: "Bump lodash 1.0 to 1.1", body: "Closes #1" });
  mergedPr(handle, { id: "pr-rep-2", userId: B.id, repoId: "r-acme", number: 23, title: "Bump lodash 1.1 to 1.2", body: "Closes #1" });

  const decisions = await decideCredits(handle.db, { spaceId: "sp-1", now: "2026-12-12T00:00:00Z" });
  const byId = new Map(decisions.map((decision) => [decision.pr_id, decision]));

  assert.equal(byId.get("pr-own")?.reason, "own_repo");
  assert.equal(byId.get("pr-own")?.earned, 0);
  assert.equal(byId.get("pr-self")?.reason, "self_merged");
  assert.equal(byId.get("pr-self")?.earned, 0);
  assert.equal(byId.get("pr-rep-1")?.earned, 5, "the first of a run should earn");
  assert.equal(byId.get("pr-rep-2")?.reason, "repeat");
  assert.equal(byId.get("pr-rep-2")?.earned, 0);

  // They are entries with a reason, not rows that never happened: a member can see why.
  await writeCredits(handle.db, { spaceId: "sp-1", now: "2026-12-12T00:00:00Z" });
  const written = handle.raw
    .prepare("SELECT reason, earned FROM credit_entries WHERE space_id = 'sp-1' ORDER BY pr_id")
    .all() as { reason: string; earned: number }[];
  assert.deepEqual(written.map((row) => row.reason).sort(), ["own_repo", "repeat", "self_merged"].concat(["earned"]).sort());
  handle.close();
});

test("A26: review rounds are subtracted, and a credit never goes below zero", async () => {
  const handle = fresh();
  pod(handle);
  // Worth 5, one round: earns 4.
  mergedPr(handle, { id: "pr-1", userId: A.id, repoId: "r-acme", number: 30, title: "Five points one round", body: "Closes #1" });
  round(handle, "pr-1");

  // Worth 2 (label only), three rounds: floored at zero, never -1.
  mergedPr(handle, { id: "pr-2", userId: A.id, repoId: "r-acme", number: 31, title: "Two points three rounds", body: "Fixes #2" });
  round(handle, "pr-2");
  handle.raw.prepare("INSERT INTO review_rounds (pr_id, round_no, requested_at) VALUES ('pr-2', 2, '2026-12-06T00:00:00Z')").run();
  handle.raw.prepare("INSERT INTO review_rounds (pr_id, round_no, requested_at) VALUES ('pr-2', 3, '2026-12-07T00:00:00Z')").run();

  const decisions = await decideCredits(handle.db, { spaceId: "sp-1", now: "2026-12-12T00:00:00Z" });
  const byId = new Map(decisions.map((decision) => [decision.pr_id, decision]));
  assert.equal(byId.get("pr-1")?.earned, 4, "5 points less one round");
  assert.equal(byId.get("pr-2")?.rounds, 3);
  assert.equal(byId.get("pr-2")?.earned, 0, "a credit went below zero");

  await writeCredits(handle.db, { spaceId: "sp-1", now: "2026-12-12T00:00:00Z" });
  const negatives = handle.raw.prepare("SELECT COUNT(*) AS n FROM credit_entries WHERE earned < 0").get() as { n: number };
  assert.equal(Number(negatives.n), 0);
  handle.close();
});

test("A27: a member sees their own entries and the pod's totals, and never another member's entries", async () => {
  const handle = fresh();
  pod(handle);
  // D22/AUD-01: the pod's totals carry members who share and who are still in the pod, so both
  // members share here; the test is about what B is shown, not about opting out.
  handle.raw
    .prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, 'sp-1', 1)")
    .run(A.id);
  handle.raw
    .prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, 'sp-1', 1)")
    .run(B.id);
  mergedPr(handle, { id: "pr-a", userId: A.id, repoId: "r-acme", number: 40, title: "Alpha's work", body: "Closes #1" });
  mergedPr(handle, { id: "pr-b", userId: B.id, repoId: "r-acme", number: 41, title: "Beta's work", body: "Closes #1" });
  await writeCredits(handle.db, { spaceId: "sp-1", now: "2026-12-12T00:00:00Z" });

  const bCookie = await sessionCookie(handle, B.id);
  const response = await worker.fetch(
    new Request("https://ossledger.test/api/v1/spaces/sp-1/credits", { headers: { cookie: bCookie } }),
    m3Env(handle),
  );
  const body = (await response.json()) as {
    balance: number;
    entries: { title: string }[];
    totals: { login: string; balance: number }[];
  };
  assert.equal(response.status, 200);
  assert.deepEqual(body.entries.map((entry) => entry.title), ["Beta's work"], "B was shown A's entries");
  assert.equal(body.balance, 5);
  // The totals name every member's balance, and that is all they say.
  assert.deepEqual(body.totals.map((row) => [row.login, row.balance]).sort(), [["alpha", 5], ["beta", 5]]);
  assert.equal(JSON.stringify(body).includes("Alpha's work"), false, "A's entry title leaked into B's answer");
  handle.close();
});

test("A27: the audit view is the pod owner's, and a member asking for it is refused", async () => {
  const handle = fresh();
  pod(handle);
  // D22/AUD-01: the audit view names only members who share.
  handle.raw
    .prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, 'sp-1', 1)")
    .run(A.id);
  mergedPr(handle, { id: "pr-a", userId: A.id, repoId: "r-acme", number: 50, title: "Audited", body: "Closes #1", commit: "deadbeef" });
  await writeCredits(handle.db, { spaceId: "sp-1", now: "2026-12-12T00:00:00Z" });

  const memberCookie = await sessionCookie(handle, A.id);
  const refused = await worker.fetch(
    new Request("https://ossledger.test/api/v1/spaces/sp-1/credits/audit", { headers: { cookie: memberCookie } }),
    m3Env(handle),
  );
  assert.equal(refused.status, 403);

  const ownerCookie = await sessionCookie(handle, OWNER.id);
  const allowed = await worker.fetch(
    new Request("https://ossledger.test/api/v1/spaces/sp-1/credits/audit", { headers: { cookie: ownerCookie } }),
    m3Env(handle),
  );
  const body = (await allowed.json()) as { rows: { login: string; points: number; rounds: number; merge_commit: string }[] };
  assert.equal(allowed.status, 200);
  assert.equal(body.rows[0]?.login, A.login);
  assert.equal(body.rows[0]?.merge_commit, "deadbeef", "the audit view cannot be checked against GitHub without the commit");
  handle.close();
});

test("A28: the ledger is idempotent: one entry per pull request however often it runs", async () => {
  const handle = fresh();
  pod(handle);
  mergedPr(handle, { id: "pr-1", userId: A.id, repoId: "r-acme", number: 60, title: "Once", body: "Closes #1" });

  await creditAllPods(m3Env(handle), "2026-12-12T00:00:00Z");
  await creditAllPods(m3Env(handle), "2026-12-13T00:00:00Z");
  await writeCredits(handle.db, { spaceId: "sp-1", now: "2026-12-14T00:00:00Z" });

  const rows = handle.raw.prepare("SELECT COUNT(*) AS n, SUM(earned) AS total FROM credit_entries WHERE space_id = 'sp-1'").get() as {
    n: number;
    total: number;
  };
  assert.equal(Number(rows.n), 1, "a second run created a second entry");
  assert.equal(Number(rows.total), 5, "a second run changed the balance");
  handle.close();
});

test("taskPoints takes the owner's number first, then the mapped label, and nothing else", () => {
  assert.equal(taskPoints({ points: 7, labels: ["good first issue"] }), 7);
  assert.equal(taskPoints({ points: null, labels: ["good first issue"] }), LABEL_POINTS["good first issue"]);
  assert.equal(taskPoints({ points: null, labels: ["not-a-mapped-label"] }), 0);
  assert.equal(taskPoints({ points: 99, labels: [] }), 10, "a stored number above the cap is clamped");
  assert.equal(taskPoints({ points: -3, labels: [] }), 0, "a stored number below one is clamped");
});

test("M9: the balances route answers with balances only, and only to a member of that pod", async () => {
  const handle = fresh();
  pod(handle);
  // D22/AUD-01: a balance is published only for a member who shares.
  handle.raw
    .prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, 'sp-1', 1)")
    .run(A.id);
  mergedPr(handle, { id: "pr-a", userId: A.id, repoId: "r-acme", number: 70, title: "Alpha's work", body: "Closes #1", commit: "cafe" });
  await writeCredits(handle.db, { spaceId: "sp-1", now: "2026-12-12T00:00:00Z" });
  await storeToken(handle, m3Env(handle), A.id, "gho_alpha_token");

  const created = await worker.fetch(
    new Request("https://ossledger.test/api/v1/settings/tokens", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: await sessionCookie(handle, A.id), origin: "https://ossledger.test" },
      body: JSON.stringify({ name: "addon", permission: "read" }),
    }),
    m3Env(handle),
  );
  const tokenBody = (await created.json()) as { token: string; id: string };

  const response = await worker.fetch(
    new Request("https://ossledger.test/api/v1/spaces/sp-1/balances", {
      headers: { authorization: `Bearer ${tokenBody.token}` },
    }),
    m3Env(handle),
  );
  const body = (await response.json()) as { balances: { login: string; balance: number }[]; generated_at: string };
  assert.equal(response.status, 200);
  assert.deepEqual(body.balances, [{ login: A.login, balance: 5 }]);
  // Balances only: no entries, no pull requests, no titles.
  for (const forbidden of ["entries", "title", "pr_url", "merge_commit", "reason"]) {
    assert.equal(JSON.stringify(body).includes(forbidden), false, `the balances answer carries ${forbidden}`);
  }

  // An outsider's token gets 404, and a revoked one gets 401.
  await storeToken(handle, m3Env(handle), OUT.id, "gho_out_token");
  const outsider = await worker.fetch(
    new Request("https://ossledger.test/api/v1/spaces/sp-1/balances", { headers: { cookie: await sessionCookie(handle, OUT.id) } }),
    m3Env(handle),
  );
  assert.equal(outsider.status, 404, `an outsider read the balances: ${outsider.status}`);

  // AUD-17b: and a REVOKED bearer gets 401 here, not 404 and not 200. The comment above claimed
  // this case; the test stopped at the outsider, so nothing asserted it on this route.
  const revoke = await worker.fetch(
    new Request(`https://ossledger.test/api/v1/settings/tokens?id=${tokenBody.id}`, {
      method: "DELETE",
      headers: { cookie: await sessionCookie(handle, A.id), origin: "https://ossledger.test" },
    }),
    m3Env(handle),
  );
  assert.equal(revoke.status, 200, "the token could not be revoked");
  const revokedRead = await worker.fetch(
    new Request("https://ossledger.test/api/v1/spaces/sp-1/balances", {
      headers: { authorization: `Bearer ${tokenBody.token}` },
    }),
    m3Env(handle),
  );
  assert.equal(revokedRead.status, 401, `a revoked token still read the balances: ${revokedRead.status}`);
  assert.deepEqual(await revokedRead.json(), { error: "revoked_token" });
  handle.close();
});
