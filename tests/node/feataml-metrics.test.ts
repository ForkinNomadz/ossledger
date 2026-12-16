import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { m3Env } from "./m3-helpers.ts";
import { counted } from "./count-queries.ts";
import { spacesMetrics } from "../../src/spaces.ts";
import type { Env } from "../../src/env.ts";
import type { RouteContext } from "../../src/routes.ts";

/**
 * FEAT-AML, rows AML-6 to AML-9 and AML-17 (the Metrics half):
 *
 *  - the pod line answers each window (30 days, 90 days, all time) from the same rows;
 *  - every M3 figure - merged, the twelve weekly counts, the merge rate as x of y, the median,
 *    first-try merges, the open breakdown and the projects - comes from seeded rows;
 *  - the word is "opened", never "sent";
 *  - at twenty sharing members the read is still the four queries.
 */

const DAY = 86_400_000;
const ORIGIN = "https://ossledger.test";
const OWNER = { id: "u-owner", githubId: "1001", login: "owner" };
const ALPHA = { id: "u-alpha", githubId: "2002", login: "alpha" };
const BETA = { id: "u-beta", githubId: "3003", login: "beta" };
const POD = "sp-m";

const ago = (days: number, hours = 0): string => new Date(Date.now() - days * DAY - hours * 3_600_000).toISOString();

function fresh(memberCount = 3): SqliteDb {
  const handle = sqliteDb();
  const members: { id: string; githubId: string; login: string }[] = [OWNER, ALPHA, BETA];
  for (let index = members.length; index < memberCount; index += 1) {
    members.push({ id: `u-m${index}`, githubId: `90${index}`, login: `member${index}` });
  }
  for (const member of members) seedMember(handle, member);
  handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES ('r-1', 'acme', 'rocket', 0)").run();
  handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES ('r-2', 'acme', 'other', 0)").run();
  handle.raw
    .prepare("INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES (?, 'Metrics Pod', ?, 'M-CODE', ?)")
    .run(POD, OWNER.id, ago(80));
  for (const member of members) {
    handle.raw
      .prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)")
      .run(POD, member.id, member.id === OWNER.id ? "owner" : "member", ago(70));
    handle.raw.prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, ?, 1)").run(member.id, POD);
  }
  handle.raw
    .prepare("INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES (?, 'r-1', ?, ?)")
    .run(POD, OWNER.id, ago(70));
  handle.raw
    .prepare("INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES (?, 'r-2', ?, ?)")
    .run(POD, OWNER.id, ago(70));
  return handle;
}

function pr(
  handle: SqliteDb,
  input: {
    id: string;
    userId: string;
    repo?: string;
    number: number;
    state?: "open" | "closed" | "merged";
    openedAt: string;
    mergedAt?: string | null;
    closedAt?: string | null;
    reachedReview?: number;
    rounds?: number;
    moveState?: string | null;
    moveReason?: string | null;
  },
): void {
  handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, opened_at, merged_at, closed_at, pr_url, reached_review, move_state, move_reason) " +
        "VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, 'x', ?, ?, ?)",
    )
    .run(
      input.id,
      input.userId,
      input.repo ?? "r-1",
      input.number,
      `Work ${input.number}`,
      input.state ?? "open",
      input.openedAt,
      input.mergedAt ?? null,
      input.closedAt ?? null,
      input.reachedReview ?? 0,
      input.moveState ?? null,
      input.moveReason ?? null,
    );
  for (let round = 0; round < (input.rounds ?? 0); round += 1) {
    handle.raw
      .prepare("INSERT INTO review_rounds (pr_id, round_no, requested_at) VALUES (?, ?, ?)")
      .run(input.id, round + 1, input.openedAt);
  }
}

function ctxFor(handle: SqliteDb, as = ALPHA, env?: Env): RouteContext {
  return {
    request: new Request(`${ORIGIN}/api/v1/spaces/${POD}/metrics`),
    env: env ?? m3Env(handle),
    url: new URL(`${ORIGIN}/api/v1/spaces/${POD}/metrics`),
    member: as,
    caller: { kind: "session" },
    params: { id: POD },
    now: new Date().toISOString(),
  } as unknown as RouteContext;
}

async function read(handle: SqliteDb): Promise<any> {
  const response = await spacesMetrics(ctxFor(handle));
  assert.equal(response.status, 200);
  return response.json();
}

test("AML-6: each window's pod line answers from the same rows", async () => {
  const handle = fresh();
  // Two merged inside 30 days, one merged between 30 and 90 days, one opened 100 days ago (open).
  pr(handle, { id: "m-1", userId: ALPHA.id, number: 1, state: "merged", openedAt: ago(10), mergedAt: ago(8) });
  pr(handle, { id: "m-2", userId: ALPHA.id, number: 2, state: "merged", openedAt: ago(5), mergedAt: ago(2) });
  pr(handle, { id: "m-3", userId: BETA.id, number: 3, state: "merged", openedAt: ago(60), mergedAt: ago(50) });
  pr(handle, { id: "o-1", userId: ALPHA.id, number: 4, openedAt: ago(100) });
  pr(handle, { id: "o-2", userId: BETA.id, number: 5, openedAt: ago(20) });

  const body = await read(handle);
  assert.equal(body.members_sharing, 3, "members who share is not 3");
  const w30 = body.windows["30"];
  const w90 = body.windows["90"];
  const all = body.windows.all;
  assert.deepEqual([w30.pod.merged, w30.pod.opened], [2, 3], "the 30-day pod line is wrong");
  assert.deepEqual([w90.pod.merged, w90.pod.opened], [3, 4], "the 90-day pod line is wrong");
  assert.deepEqual([all.pod.merged, all.pod.opened], [3, 5], "the all-time pod line is wrong");
  assert.equal(w30.pod.open_now, 2, "open now is not the two open pull requests");
  assert.equal(all.pod.open_now, 2, "open now changed with the window");
  assert.equal(w30.pod.members_sharing, 3);
  assert.equal(w30.label, "Last 30 days");
  assert.equal(all.label, "All time");
  handle.close();
});

test("AML-8: M3 figures from seeded rows", async () => {
  const handle = fresh();
  // alpha: two merges in the last 30 days (2 days and 3 days to merge -> median 2.5 days),
  // one closed (merge rate 2 of 3 = 67%), one first try, one opened in another repo.
  pr(handle, { id: "a1", userId: ALPHA.id, number: 1, state: "merged", openedAt: ago(10), mergedAt: ago(8), reachedReview: 1 });
  pr(handle, { id: "a2", userId: ALPHA.id, number: 2, state: "merged", openedAt: ago(5), mergedAt: ago(2), reachedReview: 1, rounds: 1 });
  pr(handle, { id: "a3", userId: ALPHA.id, number: 3, state: "closed", openedAt: ago(6), closedAt: ago(4) });
  pr(handle, { id: "a4", userId: ALPHA.id, repo: "r-2", number: 4, openedAt: ago(3), moveState: "their_move", moveReason: "awaiting_verdict" });
  pr(handle, { id: "a5", userId: ALPHA.id, number: 5, openedAt: ago(1), moveState: "their_move", moveReason: "awaiting_first_response" });
  // beta: an own-repo merge in the window (not a first try), and an open pull request on their move.
  handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES ('r-beta', 'beta', 'tools', 0)").run();
  pr(handle, { id: "b1", userId: BETA.id, repo: "r-beta", number: 6, state: "merged", openedAt: ago(4), mergedAt: ago(1), reachedReview: 1 });
  pr(handle, { id: "b2", userId: BETA.id, number: 7, openedAt: ago(2), moveState: "your_move", moveReason: "failing_checks" });

  const body = await read(handle);
  const alpha = body.windows["30"].members.find((member: any) => member.login === "alpha");
  assert.equal(alpha.merged, 2);
  assert.equal(alpha.opened, 5, "opened in the last 30 days is not 5");
  assert.equal(alpha.closed, 1);
  assert.equal(alpha.rate_numerator, 2);
  assert.equal(alpha.rate_denominator, 3);
  assert.equal(alpha.rate, 0.667, "the merge rate is not 2 of 3");
  assert.equal(alpha.rate_display, "67%");
  assert.equal(alpha.median_days, 2.5, "the median time to merge is not 2.5 days");
  assert.equal(alpha.median_display, "2.5d");
  assert.equal(alpha.first_try, 1, "a first-try merge was not counted once");
  assert.equal(alpha.open_now, 2);
  assert.deepEqual(alpha.open_breakdown, { waiting: 1, review: 1, your_move: 0 });
  assert.deepEqual(alpha.projects.map((entry: any) => entry.repo), ["acme/other", "acme/rocket"]);
  assert.equal(alpha.you, true, "the viewer's own card is not marked you");
  assert.equal(alpha.projects.find((entry: any) => entry.repo === "acme/other").slot, 1, "the pod's repos are not coloured in repo order");
  assert.equal(alpha.projects.find((entry: any) => entry.repo === "acme/rocket").slot, 2);

  const beta = body.windows["30"].members.find((member: any) => member.login === "beta");
  assert.equal(beta.merged, 1, "an own-repo merge is not shown in merged");
  assert.equal(beta.first_try, 0, "an own-repo merge counted as a first try");
  assert.deepEqual(beta.open_breakdown, { waiting: 0, review: 0, your_move: 1 });

  // The cards are sorted by merged, then by name.
  assert.deepEqual(body.windows["30"].members.map((member: any) => member.login), ["alpha", "beta", "owner"]);
  // The caller's own card is marked.
  const asOwner = await spacesMetrics(ctxFor(handle, OWNER));
  const ownerCard = ((await asOwner.json()) as any).windows["30"].members.find((member: any) => member.login === "owner");
  assert.equal(ownerCard.you, true, "the viewer's own card is not marked you");
  handle.close();
});

test("AML-8: the twelve weekly counts are the merges in each ISO week, oldest first", async () => {
  const handle = fresh();
  pr(handle, { id: "w-now", userId: ALPHA.id, number: 1, state: "merged", openedAt: ago(2), mergedAt: ago(0.5) });
  pr(handle, { id: "w-last", userId: ALPHA.id, number: 2, state: "merged", openedAt: ago(9), mergedAt: ago(7.5) });
  pr(handle, { id: "w-old", userId: BETA.id, number: 3, state: "merged", openedAt: ago(40), mergedAt: ago(36) });

  const body = await read(handle);
  assert.equal(body.weekly.length, 12, "the sparkline is not 12 weeks");
  const totalAlpha = body.weekly.reduce((sum: number, week: any) => sum + week.by.alpha, 0);
  const totalBeta = body.weekly.reduce((sum: number, week: any) => sum + week.by.beta, 0);
  assert.equal(totalAlpha, 2, "alpha's weekly counts do not add up to their two merges");
  assert.equal(totalBeta, 1, "beta's weekly count is missing");
  assert.equal(body.weekly[11].label, "This wk");
  assert.equal(body.weekly[11].by.alpha, 1, "this week's count is not on the last column");
  assert.equal(body.weekly[10].by.alpha, 1, "last week's count is not on the second-to-last column");
  handle.close();
});

test("AML-9: no 'sent' in anything the screen draws", () => {
  const ROOT = fileURLToPath(new URL("../..", import.meta.url).toString());
  const client = readFileSync(join(ROOT, "public", "app", "pages", "pod-metrics.js"), "utf8");
  const shown = [...client.matchAll(/"(?:[^"\\]|\\.)*"/g)].map((match) => match[0]).join("\n");
  assert.doesNotMatch(shown, /\bsent\b/i, "the Metrics tab says 'sent'");
  assert.match(client, /Opened/, "the Metrics tab never says Opened");
});

test("AML-9: the query count at 20 sharing members is pinned at 4", async () => {
  const handle = fresh(20);
  for (let index = 0; index < 20; index += 1) {
    const member = index === 0 ? OWNER : index === 1 ? ALPHA : index === 2 ? BETA : { id: `u-m${index}`, login: `member${index}` };
    pr(handle, { id: `q-${index}`, userId: member.id, number: index + 1, state: "merged", openedAt: ago(10), mergedAt: ago(8) });
  }
  const counter = counted(handle);
  const env: Env = { ...m3Env(handle), DB: counter.db };
  const response = await spacesMetrics(ctxFor(handle, OWNER, env));
  assert.equal(response.status, 200);
  const body = (await response.json()) as { windows: { "30": { members: unknown[] } } };
  assert.equal(body.windows["30"].members.length, 20, "not every sharing member has a card");
  // podFor, the shared pull request read, the member rows and the project list: 4.
  assert.equal(counter.queries(), 4, "the metrics read is not four queries at twenty sharing members");
  handle.close();
});
