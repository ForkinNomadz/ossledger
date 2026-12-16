import { test } from "node:test";
import assert from "node:assert/strict";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { m3Env } from "./m3-helpers.ts";
import { runNightly } from "../../src/nightly.ts";
import { creditAllPods } from "../../src/credits.ts";
import type { Db, DbStatement } from "../../src/d1.ts";

/**
 * Follow-up job 1: the WHOLE nightly run stays at or under 50 D1 queries at 20 sharing members
 * across 3 pods (tech-spec NFR3 / D9: the free plan allows 50 per invocation, a batch counts once).
 *
 * Lane A brought its own phases to 26; `creditAllPods` was measured at 42 beside them. This test
 * counts the whole run, and a budget counted in parts can hide the sum.
 */

const MEMBERS = 20;
const PODS = 3;
const BUDGET = 50;

function counted(handle: SqliteDb): { db: Db; queries: () => number; reset: () => void } {
  let count = 0;
  const inBatch = new Set<DbStatement>();
  const wrap = (statement: DbStatement): DbStatement => {
    const wrapper: DbStatement = {
      bind: (...values: unknown[]) => wrap(statement.bind(...values)),
      first: async <T>() => {
        if (!inBatch.has(wrapper)) count += 1;
        return statement.first<T>();
      },
      all: async <T>() => {
        if (!inBatch.has(wrapper)) count += 1;
        return statement.all<T>();
      },
      run: async () => {
        if (!inBatch.has(wrapper)) count += 1;
        return statement.run();
      },
    };
    return wrapper;
  };
  return {
    db: {
      prepare: (sql: string) => wrap(handle.db.prepare(sql)),
      batch: async (statements: DbStatement[]) => {
        count += 1;
        for (const statement of statements) inBatch.add(statement);
        return handle.db.batch(statements);
      },
    },
    queries: () => count,
    reset: () => {
      count = 0;
    },
  };
}

/**
 * 20 members, 3 pods, every member sharing. `everyoneInEveryPod` is the worst case (60
 * memberships); otherwise the members are spread over the pods, a few in more than one.
 */
function world(handle: SqliteDb, everyoneInEveryPod: boolean): void {
  const members = Array.from({ length: MEMBERS }, (_, index) => ({
    id: `u-${index}`,
    githubId: `90${index}`,
    login: `member${index}`,
  }));
  for (const member of members) seedMember(handle, member);
  for (let pod = 0; pod < PODS; pod += 1) {
    const owner = members[pod] as (typeof members)[number];
    handle.raw
      .prepare("INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES (?, ?, ?, ?, '2026-12-01T00:00:00Z')")
      .run(`sp-${pod}`, `Pod ${pod}`, owner.id, `CODE${pod}`);
    handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES (?, 'acme', ?, 0)").run(`r-${pod}`, `rocket${pod}`);
    handle.raw
      .prepare("INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES (?, ?, ?, '2026-12-01T00:00:00Z')")
      .run(`sp-${pod}`, `r-${pod}`, owner.id);
    handle.raw
      .prepare("INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at) VALUES (?, 1, 'An issue', '[]', 'u1', '2026-12-01T00:00:00Z')")
      .run(`r-${pod}`);
    members.forEach((member, index) => {
      const inPod = everyoneInEveryPod || index % PODS === pod || index % 7 === 0;
      if (!inPod) return;
      handle.raw
        .prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES (?, ?, ?, '2026-12-01T00:00:00Z')")
        .run(`sp-${pod}`, member.id, index === pod ? "owner" : "member");
      handle.raw.prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, ?, 1)").run(member.id, `sp-${pod}`);
      for (const number of [1, 2]) {
        handle.raw
          .prepare(
            "INSERT OR IGNORE INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, reached_review, opened_at, merged_at, pr_url) " +
              "VALUES (?, ?, ?, ?, ?, 'merged', 1, 1, '2026-12-07T00:00:00Z', '2026-12-08T10:00:00Z', 'x')",
          )
          .run(`pr-${index}-${pod}-${number}`, member.id, `r-${pod}`, index * 100 + pod * 10 + number, `Work ${index} ${pod} ${number}`);
      }
    });
  }
}

for (const worst of [false, true]) {
  test(`follow-up 1: the whole nightly run stays inside ${BUDGET} D1 queries at ${MEMBERS} members across ${PODS} pods${worst ? " (everyone in every pod)" : ""}`, async (t) => {
    const handle = sqliteDb();
    world(handle, worst);
    const counter = counted(handle);
    const env = { ...m3Env(handle), DB: counter.db };

    counter.reset();
    const result = await runNightly(env, "2026-12-12T02:00:00.000Z");
    const whole = counter.queries();
    // The measured number, printed on the way past: the budget is a ceiling, and a run that drifts
    // towards it should be visible in the output rather than only on the day it goes over.
    t.diagnostic(`the whole nightly run made ${whole} D1 queries (budget ${BUDGET})`);

    assert.equal(result.error, null, `the nightly run reported an error: ${result.error}`);
    assert.ok(result.credits !== "not_yet" && result.credits.entries > 0, "the credit pass did nothing, so the count proves nothing");
    assert.ok(whole <= BUDGET, `the whole nightly run made ${whole} D1 queries at ${MEMBERS} members across ${PODS} pods; the free tier allows ${BUDGET} per invocation`);
    handle.close();
  });
}

test("follow-up 1: the credit pass costs 20 queries or fewer at 3 pods", async () => {
  const handle = sqliteDb();
  world(handle, true);
  const counter = counted(handle);
  const env = { ...m3Env(handle), DB: counter.db };
  counter.reset();
  await creditAllPods(env, "2026-12-12T02:00:00.000Z");
  assert.ok(counter.queries() <= 20, `creditAllPods made ${counter.queries()} D1 queries`);
  handle.close();
});
