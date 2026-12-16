import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../../src/index.ts";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { seedPod, seedRocketRepo } from "./pod-seed.ts";
import { m3Env, sessionCookie } from "./m3-helpers.ts";
import { writeCredits } from "../../src/credits.ts";
import type { RouteContext } from "../../src/routes.ts";
import { balancesGet, creditsAudit, creditsGet } from "../../src/credits.ts";

/**
 * AUD-01, this lane's part: D22 says a member who has not chosen to share appears in NO
 * activity/metrics/leaderboard/rotation/credits/balances output by any route or tool, and the
 * audit found the pod's per-member totals, the owner's audit view and the D25 balances route all
 * still publishing an opted-out member — and a DEPARTED member's balance as well.
 *
 * Probe modes from the audit: `extra consent` and `life leave`.
 */

const OWNER = { id: "u-owner", githubId: "1001", login: "owner" };
const A = { id: "u-a", githubId: "2002", login: "alpha" };
const B = { id: "u-b", githubId: "3003", login: "beta" };
const NOW = "2026-12-12T00:00:00Z";

let seq = 0;

function pod(): SqliteDb {
  const handle = sqliteDb();
  for (const member of [OWNER, A, B]) seedMember(handle, member);
  seedPod(handle, [OWNER, A, B]);
  seedRocketRepo(handle);
  handle.raw
    .prepare("INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES ('sp-1', 'r-acme', ?, '2026-12-01T00:00:00Z')")
    .run(OWNER.id);
  handle.raw
    .prepare("INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at, points) VALUES ('r-acme', 1, 'A task', '[]', 'u1', '2026-12-01T00:00:00Z', 5)")
    .run();
  return handle;
}

/** One merged pull request by `userId` in acme/rocket, with the merge event the sync records. */
function merged(handle: SqliteDb, userId: string, title: string): void {
  seq += 1;
  const id = `pr-${seq}`;
  handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, opened_at, merged_at, pr_url, body_excerpt) " +
        "VALUES (?, ?, 'r-acme', ?, ?, 'merged', 1, '2026-12-01T00:00:00Z', '2026-12-08T10:00:00Z', ?, 'Closes #1')",
    )
    .run(id, userId, 100 + seq, title, `https://github.com/acme/rocket/pull/${100 + seq}`);
  handle.raw
    .prepare("INSERT INTO pr_events (github_event_id, pr_id, type, actor_login, at) VALUES (?, ?, 'merged', 'maintainer-ana', '2026-12-08T10:00:00Z')")
    .run(`ev-${id}`, id);
}

/**
 * Alpha shares; beta is explicitly OFF; the owner shares. Both alpha and beta have earned work,
 * so a leak has something to leak.
 */
async function sharedPod(): Promise<SqliteDb> {
  const handle = pod();
  handle.raw.prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, 'sp-1', 1)").run(A.id);
  handle.raw.prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, 'sp-1', 1)").run(OWNER.id);
  handle.raw.prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, 'sp-1', 0)").run(B.id);
  merged(handle, A.id, "Alpha's work");
  merged(handle, B.id, "Beta's private work");
  await writeCredits(handle.db, { spaceId: "sp-1", now: NOW });
  return handle;
}

function ctxFor(handle: SqliteDb, member: { id: string; login: string }): RouteContext {
  return {
    url: new URL("https://ossledger.test/"),
    env: m3Env(handle),
    member: { id: member.id, githubId: "", login: member.login },
    params: { id: "sp-1" },
    now: NOW,
    request: new Request("https://ossledger.test/"),
  } as unknown as RouteContext;
}

const json = async (response: Response | Promise<Response>): Promise<string> => JSON.stringify(await (await response).json());

test("AUD-01: the pod's totals name only members who share", async () => {
  const handle = await sharedPod();
  const body = (await (await creditsGet(ctxFor(handle, A))).json()) as { totals: { login: string; balance: number }[] };
  assert.deepEqual(body.totals.map((row) => row.login), ["alpha"], "the totals published an opted-out member");
  assert.equal(JSON.stringify(body).includes(B.login), false);
  handle.close();
});

test("AUD-01: the owner's audit view carries no member who does not share", async () => {
  const handle = await sharedPod();
  const text = await json(creditsAudit(ctxFor(handle, OWNER)));
  assert.equal(text.includes(A.login), true, "the sharing member's entries are missing from the audit view");
  assert.equal(text.includes(B.login), false, "the audit view published an opted-out member's entries");
  assert.equal(text.includes("Beta's private work"), false);
  handle.close();
});

test("AUD-01: the D25 balances route carries no member who does not share", async () => {
  const handle = await sharedPod();
  const body = (await (await balancesGet(ctxFor(handle, A))).json()) as { balances: { login: string; balance: number }[] };
  assert.deepEqual(body.balances, [{ login: A.login, balance: 5 }], "the balances route published an opted-out member");
  handle.close();
});

test("AUD-01: a member who leaves the pod disappears from the totals, the audit view and the balances", async () => {
  const handle = await sharedPod();
  // Beta was opted out; now make beta share, then have them LEAVE. Both routes must drop them.
  handle.raw.prepare("UPDATE sharing_prefs SET share_activity = 1 WHERE user_id = ?").run(B.id);
  assert.equal((await json(balancesGet(ctxFor(handle, A)))).includes(B.login), true, "a sharing member is missing from the balances");

  const leave = await worker.fetch(
    new Request(`https://ossledger.test/api/v1/spaces/sp-1/members/${B.id}`, {
      method: "DELETE",
      headers: { cookie: await sessionCookie(handle, OWNER.id), origin: "https://ossledger.test" },
    }),
    m3Env(handle),
  );
  assert.equal(leave.status, 200, "the member could not leave the pod");

  assert.equal((await json(balancesGet(ctxFor(handle, A)))).includes(B.login), false, "a departed member's balance is still published");
  assert.equal((await json(creditsGet(ctxFor(handle, A)))).includes(B.login), false, "a departed member is still in the totals");
  assert.equal((await json(creditsAudit(ctxFor(handle, OWNER)))).includes(B.login), false, "a departed member is still in the audit view");

  // The ledger itself is untouched: this is a view rule, not a delete.
  const rows = handle.raw.prepare("SELECT COUNT(*) AS n FROM credit_entries WHERE user_id = ?").get(B.id) as { n: number };
  assert.equal(Number(rows.n), 1, "leaving the pod deleted ledger entries");
  handle.close();
});

test("AUD-01: a member who has not chosen either way is treated as not sharing", async () => {
  const handle = pod();
  // Nobody has a sharing_prefs row at all - the state a new member is in before they choose.
  handle.raw.prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, 'sp-1', 1)").run(A.id);
  merged(handle, A.id, "Alpha's work");
  merged(handle, OWNER.id, "Owner's work");
  await writeCredits(handle.db, { spaceId: "sp-1", now: NOW });

  const body = (await (await creditsGet(ctxFor(handle, A))).json()) as { totals: { login: string }[] };
  assert.deepEqual(body.totals.map((row) => row.login), ["alpha"], "a member with no sharing choice was published as if they had opted in");
  handle.close();
});
