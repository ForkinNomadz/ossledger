import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url).toString());
import worker from "../../src/index.ts";
import { FakeGitHub } from "./fake-github.ts";
import { sqliteDb, seedMember, tableCounts, type SqliteDb } from "./sqlite-d1.ts";
import { m3Env, sessionCookie, storeToken } from "./m3-helpers.ts";
import { syncView } from "../../src/dashboard.ts";
import { MEMBER_TABLE_DECISIONS } from "../../src/account.ts";
import { scopedTableNames } from "../../src/deletion.ts";
import { syncProgress } from "../../src/sync.ts";
import { applyTo } from "../../fixtures/metrics-fixture.ts";

/**
 * A14, A9 and A15: what happens when GitHub stops answering, and what deleting an account
 * actually removes.
 *
 * A14 - a 401 mid-chunk marks that member's token invalid, stops their sync cleanly, raises
 * one alert and a banner, and leaves every other member alone.
 * A9  - a 429/403 stops the chunk, keeps the cursor, loses nothing, and only after three
 * consecutive ticks does it tell the member.
 * A15 - delete removes every row holding the member's id, in every table.
 */

const A = { id: "u-a", githubId: "1001", login: "alpha" };
const B = { id: "u-b", githubId: "2002", login: "beta" };

function fixture(): SqliteDb {
  const handle = sqliteDb();
  seedMember(handle, A);
  seedMember(handle, B);
  return handle;
}

async function post(
  handle: SqliteDb,
  gh: FakeGitHub,
  userId: string,
  path = "/api/v1/sync",
): Promise<{ status: number; body: Record<string, unknown> }> {
  const cookie = await sessionCookie(handle, userId);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = gh.fetch as unknown as typeof fetch;
  try {
    const response = await worker.fetch(
      new Request(`https://ossledger.test${path}`, {
        method: "POST",
        headers: { cookie, origin: "https://ossledger.test", "content-type": "application/json" },
        body: path === "/api/v1/sync" ? undefined : "{}",
      }),
      m3Env(handle),
    );
    const text = await response.text();
    return { status: response.status, body: text === "" ? {} : (JSON.parse(text) as Record<string, unknown>) };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("A14: a 401 marks the member's token invalid, alerts once, and leaves other members alone", async () => {
  const handle = fixture();
  await storeToken(handle, m3Env(handle), A.id, "gho_a_dies");
  await storeToken(handle, m3Env(handle), B.id, "gho_b_works");

  // A's token is dead: the rate-limit probe itself answers 401, which is the first call a
  // chunk makes.
  const dead = new FakeGitHub();
  dead.failures = [{ status: 401, times: 10, message: "Bad credentials" }];

  // The 401 arrives on the first call a chunk makes (the scope probe). That is the same fact
  // as a 401 in the middle of one, so it takes the same path: token invalid, one alert, the
  // page's banner, and no data call ever made with it.
  const first = await post(handle, dead, A.id);
  assert.equal(first.status, 409, JSON.stringify(first.body));
  assert.equal(first.body["error"], "github_token_invalid");

  const status = handle.raw.prepare("SELECT status FROM tokens WHERE user_id = ?").get(A.id) as {
    status: string;
  };
  assert.equal(status.status, "invalid", "the token was not marked invalid");

  const alerts = handle.raw
    .prepare("SELECT type, dedup_key FROM alerts WHERE user_id = ?")
    .all(A.id) as { type: string; dedup_key: string }[];
  assert.equal(alerts.length, 1, "the member was not alerted exactly once");
  assert.equal(alerts[0]?.type, "reconnect_github");

  // The banner, from the page's own read model.
  const view = syncView(await syncProgress(handle.db, A));
  assert.equal(view.notices[0]?.kind, "reconnect", JSON.stringify(view.notices));
  assert.match(view.notices[0]?.text ?? "", /Sign in again/);

  // A second press does not call GitHub again and does not raise a second alert.
  const deadAgain = new FakeGitHub();
  const second = await post(handle, deadAgain, A.id);
  assert.equal(second.status, 409);
  assert.equal(second.body["error"], "github_token_invalid");
  assert.equal(deadAgain.calls.length, 0, "an invalid token was used again");
  const stillOne = handle.raw.prepare("SELECT COUNT(*) AS n FROM alerts WHERE user_id = ?").get(A.id) as {
    n: number;
  };
  assert.equal(Number(stillOne.n), 1, "a second alert was raised for the same dead token");

  // B is untouched: same token status, and their sync runs.
  const working = new FakeGitHub();
  applyTo(working);
  const bRun = await post(handle, working, B.id);
  assert.equal(bRun.status, 200, JSON.stringify(bRun.body));
  assert.ok(
    bRun.body["status"] === "ok" || bRun.body["status"] === "budget_exhausted",
    `B's sync answered ${String(bRun.body["status"])}`,
  );
  assert.ok(working.calls.length > 0, "B's sync made no calls");
  const bToken = handle.raw.prepare("SELECT status FROM tokens WHERE user_id = ?").get(B.id) as {
    status: string;
  };
  assert.equal(bToken.status, "valid", "A's dead token marked B's invalid");

  // A's alert is theirs alone.
  //
  // M5 changed what this can mean: a sync chunk now raises the timeline's own alerts (a
  // review, a maintainer comment, a close) for the member whose pull requests they are, so B
  // legitimately has alert rows of their own after a working sync. The claim this test is
  // making is narrower and unchanged - A's dead token must not raise anything for B - so the
  // count is of that type, not of every alert.
  const bAlerts = handle.raw
    .prepare("SELECT COUNT(*) AS n FROM alerts WHERE user_id = ? AND type = 'reconnect_github'")
    .get(B.id) as {
    n: number;
  };
  assert.equal(Number(bAlerts.n), 0, "B was alerted about A's token");
  handle.close();
});

test("A9: a rate limit stops the chunk, keeps the cursor, and only tells the member after three ticks", async () => {
  const handle = fixture();
  await storeToken(handle, m3Env(handle), A.id, "gho_a_limited");

  // One PR imported first, so "no data lost" has something to lose.
  const good = new FakeGitHub();
  applyTo(good);
  await post(handle, good, A.id);
  const rowsBefore = Number((handle.raw.prepare("SELECT COUNT(*) AS n FROM pull_requests").get() as { n: number }).n);
  const cursorBefore = handle.raw
    .prepare("SELECT cursor FROM sync_cursors WHERE user_id = ? AND phase = 'detail'")
    .get(A.id) as { cursor: string | null } | undefined;

  const limited = new FakeGitHub();
  limited.failures = [{ status: 429, times: 10, message: "API rate limit exceeded" }];

  for (let tick = 1; tick <= 3; tick += 1) {
    const result = await post(handle, limited, A.id);
    assert.equal(result.status, 200, `tick ${tick} answered ${result.status}`);
    assert.equal(result.body["status"], "rate_limited", `tick ${tick} said ${String(result.body["status"])}`);

    const progress = await syncProgress(handle.db, A);
    const cursorAfter = handle.raw
      .prepare("SELECT cursor FROM sync_cursors WHERE user_id = ? AND phase = 'detail'")
      .get(A.id) as { cursor: string | null } | undefined;
    assert.equal(cursorAfter?.cursor ?? null, cursorBefore?.cursor ?? null, `tick ${tick} moved the cursor`);

    const view = syncView(progress);
    if (tick < 3) {
      assert.equal(
        view.notices.some((notice) => notice.kind === "rate_limited"),
        false,
        `the member was told after only ${tick} tick(s)`,
      );
    } else {
      assert.equal(
        view.notices.some((notice) => notice.kind === "rate_limited"),
        true,
        "three failed ticks did not raise the banner",
      );
    }
  }

  const rowsAfter = Number((handle.raw.prepare("SELECT COUNT(*) AS n FROM pull_requests").get() as { n: number }).n);
  assert.equal(rowsAfter, rowsBefore, "a rate limit lost rows");
  // The run table's vocabulary is ('running','ok','failed'), so a rate-limited tick is stored
  // as failed with GitHub's message - which is what makes it countable as a rate limit.
  const runs = handle.raw.prepare("SELECT status, error FROM sync_runs WHERE user_id = ?").all(A.id) as {
    status: string;
    error: string | null;
  }[];
  const limitedTicks = runs.filter((run) => (run.error ?? "").startsWith("github rate limit")).length;
  assert.ok(limitedTicks >= 3, `only ${limitedTicks} run(s) recorded a rate limit: ${JSON.stringify(runs.slice(0, 4))}`);
  handle.close();
});

test("A15: deleting the account leaves zero rows with that id in every table", async () => {
  const handle = fixture();

  // A's world, one row in every table that can hold their id.
  handle.raw.prepare("INSERT INTO repos (id, owner, name) VALUES ('5001', 'acme', 'rocket')").run();
  handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, opened_at, pr_url) VALUES ('pr-a', ?, '5001', 11, 'x', 'open', '2026-12-01T00:00:00Z', 'https://github.com/acme/rocket/pull/11')",
    )
    .run(A.id);
  handle.raw
    .prepare("INSERT INTO pr_events (github_event_id, pr_id, type, at) VALUES ('ev-a', 'pr-a', 'commented', '2026-12-02T00:00:00Z')")
    .run();
  handle.raw.prepare("INSERT INTO review_rounds (pr_id, round_no, requested_at) VALUES ('pr-a', 1, '2026-12-02T00:00:00Z')").run();
  handle.raw
    .prepare("INSERT INTO member_pr_state (user_id, pr_id, mode, hidden_at, seen_event_at) VALUES (?, 'pr-a', 'handled', '2026-12-02T00:00:00Z', '')")
    .run(A.id);
  handle.raw
    .prepare("INSERT INTO issues_authored (id, user_id, repo_id, number, state, url) VALUES ('iss-a', ?, '5001', 3, 'open', 'https://github.com/acme/rocket/issues/3')")
    .run(A.id);
  handle.raw
    .prepare("INSERT INTO alerts (id, user_id, type, dedup_key, message, created_at, delivery_status) VALUES ('al-a', ?, 'stale', 'k-a', 'x', '2026-12-02T00:00:00Z', 'not_requested')")
    .run(A.id);
  handle.raw
    .prepare("INSERT INTO alert_prefs (user_id, discord_opt_in, webhook_ciphertext, webhook_iv, key_id) VALUES (?, 1, 'c', 'i', '1')")
    .run(A.id);
  handle.raw
    .prepare("INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('sp-a', 'Alpha pod', ?, 'code-a', '2026-12-01T00:00:00Z')")
    .run(A.id);
  handle.raw
    .prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('sp-a', ?, 'owner', '2026-12-01T00:00:00Z')")
    .run(A.id);
  handle.raw
    .prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, 'sp-a', 1)")
    .run(A.id);
  handle.raw
    .prepare("INSERT INTO leaderboard_snapshots (space_id, week, member_id, score, computed_at, frozen) VALUES ('sp-a', '2026-W49', ?, 3, '2026-12-07T00:00:00Z', 1)")
    .run(A.id);
  handle.raw
    .prepare("INSERT INTO claims (id, space_id, repo_id, issue_number, user_id, state, claimed_at, updated_at) VALUES ('cl-a', 'sp-a', '5001', 3, ?, 'claimed', '2026-12-02T00:00:00Z', '2026-12-02T00:00:00Z')")
    .run(A.id);
  handle.raw
    .prepare("INSERT INTO lessons (id, user_id, repo_ref_anonymised, lesson_text, created_at, opt_in, target) VALUES ('le-a', ?, 'a/repo', 'x', '2026-12-02T00:00:00Z', 0, 'bundle')")
    .run(A.id);
  handle.raw
    .prepare("INSERT INTO sync_cursors (user_id, phase, cursor, updated_at) VALUES (?, 'discover', '{}', '2026-12-02T00:00:00Z')")
    .run(A.id);
  handle.raw
    .prepare("INSERT INTO sync_runs (id, user_id, started_at, status) VALUES ('run-a', ?, '2026-12-02T00:00:00Z', 'ok')")
    .run(A.id);
  handle.raw
    .prepare("INSERT INTO member_settings (user_id, variant, mode, updated_at) VALUES (?, 'ember', 'dark', '2026-12-02T00:00:00Z')")
    .run(A.id);
  await storeToken(handle, m3Env(handle), A.id, "gho_a_token");
  handle.raw
    .prepare("INSERT INTO api_tokens (id, user_id, token_hash, name, permission, created_at) VALUES ('tok-a', ?, 'h', 'panel', 'read', '2026-12-02T00:00:00Z')")
    .run(A.id);
  const cookie = await sessionCookie(handle, A.id);

  // B keeps a row of their own so the test can see that only A went.
  handle.raw
    .prepare("INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, opened_at, pr_url) VALUES ('pr-b', ?, '5001', 12, 'y', 'open', '2026-12-01T00:00:00Z', 'https://github.com/acme/rocket/pull/12')")
    .run(B.id);

  const before = tableCounts(handle);
  assert.ok(before["pull_requests"] === 2 && before["alerts"] === 1);

  const response = await worker.fetch(
    new Request("https://ossledger.test/api/v1/me", {
      method: "DELETE",
      headers: { cookie, origin: "https://ossledger.test" },
    }),
    m3Env(handle),
  );
  assert.equal(response.status, 204);
  assert.match(response.headers.get("set-cookie") ?? "", /Max-Age=0/, "the session cookie was not cleared");

  // Every table that can hold A's id: zero rows.
  const checks: [string, string][] = [
    ["users", "SELECT COUNT(*) AS n FROM users WHERE id = 'u-a'"],
    ["sessions", "SELECT COUNT(*) AS n FROM sessions WHERE user_id = 'u-a'"],
    ["api_tokens", "SELECT COUNT(*) AS n FROM api_tokens WHERE user_id = 'u-a'"],
    ["tokens", "SELECT COUNT(*) AS n FROM tokens WHERE user_id = 'u-a'"],
    ["pull_requests", "SELECT COUNT(*) AS n FROM pull_requests WHERE user_id = 'u-a'"],
    ["pr_events", "SELECT COUNT(*) AS n FROM pr_events WHERE pr_id = 'pr-a'"],
    ["review_rounds", "SELECT COUNT(*) AS n FROM review_rounds WHERE pr_id = 'pr-a'"],
    ["member_pr_state", "SELECT COUNT(*) AS n FROM member_pr_state WHERE user_id = 'u-a'"],
    ["issues_authored", "SELECT COUNT(*) AS n FROM issues_authored WHERE user_id = 'u-a'"],
    ["alerts", "SELECT COUNT(*) AS n FROM alerts WHERE user_id = 'u-a'"],
    ["alert_prefs", "SELECT COUNT(*) AS n FROM alert_prefs WHERE user_id = 'u-a'"],
    ["spaces", "SELECT COUNT(*) AS n FROM spaces WHERE owner_id = 'u-a'"],
    ["space_members", "SELECT COUNT(*) AS n FROM space_members WHERE user_id = 'u-a'"],
    ["sharing_prefs", "SELECT COUNT(*) AS n FROM sharing_prefs WHERE user_id = 'u-a'"],
    ["leaderboard_snapshots", "SELECT COUNT(*) AS n FROM leaderboard_snapshots WHERE member_id = 'u-a'"],
    ["claims", "SELECT COUNT(*) AS n FROM claims WHERE user_id = 'u-a'"],
    ["lessons", "SELECT COUNT(*) AS n FROM lessons WHERE user_id = 'u-a'"],
    ["sync_cursors", "SELECT COUNT(*) AS n FROM sync_cursors WHERE user_id = 'u-a'"],
    ["sync_runs", "SELECT COUNT(*) AS n FROM sync_runs WHERE user_id = 'u-a'"],
    ["member_settings", "SELECT COUNT(*) AS n FROM member_settings WHERE user_id = 'u-a'"],
  ];
  for (const [table, sql] of checks) {
    const row = handle.raw.prepare(sql).get() as { n: number };
    assert.equal(Number(row.n), 0, `${table} still holds a row for the deleted member`);
  }

  // B survives, and so does the shared repo row.
  assert.equal(
    Number((handle.raw.prepare("SELECT COUNT(*) AS n FROM pull_requests WHERE user_id = 'u-b'").get() as { n: number }).n),
    1,
    "B's pull request went too",
  );
  assert.equal(
    Number((handle.raw.prepare("SELECT COUNT(*) AS n FROM repos WHERE id = '5001'").get() as { n: number }).n),
    1,
    "a shared repo row was deleted",
  );
  handle.close();
});


test("A15 reads the schema: every table that references a member has a decided fate", async () => {
  // The old test listed its tables by hand, which is how join_attempts slipped past it and
  // broke delete-account (review finding b). This reads the schema itself.
  const schema = readFileSync(join(ROOT, "schema.sql"), "utf8");
  const blocks = [...schema.matchAll(/CREATE TABLE IF NOT EXISTS (\w+) \(([\s\S]*?)\n\);/g)];

  /** @type {string[]} */
  const referencing = [];
  for (const block of blocks) {
    const table = block[1] ?? "";
    const body = block[2] ?? "";
    // A table refers to a member if it has a foreign key to users, or a column named like one.
    const hasUserFk = /REFERENCES\s+users\s*\(\s*id\s*\)/i.test(body);
    const hasUserColumn = /^\s*(user_id|member_id|owner_id)\s/m.test(body);
    if (hasUserFk || hasUserColumn) referencing.push(table);
  }

  assert.ok(referencing.length >= 15, `the schema scan found only ${referencing.length} tables; the regex is wrong`);
  const undecided = referencing.filter((table) => MEMBER_TABLE_DECISIONS[table] === undefined);
  assert.deepEqual(undecided, [], `tables that reference a member with no delete-account decision: ${undecided.join(", ")}`);

  // And every table decided "delete" is in the plan the handler runs - which is read from the
  // schema rather than listed by hand (AUD-02/AUD-03/AUD-21), so a table added later is emptied
  // without a second edit and this assertion stays true for the right reason.
  const handle = sqliteDb();
  const planned = await scopedTableNames(handle.db, "users");
  handle.close();
  const decidedDelete = Object.entries(MEMBER_TABLE_DECISIONS)
    .filter(([, fate]) => fate === "delete")
    .map(([table]) => table);
  // `users` is the root of the plan: the handler deletes it last, by hand, after the successor
  // handover and the attribution move that must run while the row still exists.
  assert.deepEqual(
    decidedDelete.filter((table) => table !== "users" && !planned.includes(table)),
    [],
    "a table is decided 'delete' but the handler does not delete it",
  );
});

test("A15: a member who has only ever typed an invite code can still delete their account", async () => {
  // The review's finding (a), reproduced: a row in join_attempts used to make the whole delete
  // fail on a foreign key, after everything else had already gone.
  const handle = fixture();
  const cookie = await sessionCookie(handle, A.id);
  handle.raw.prepare("INSERT INTO join_attempts (id, user_id, attempted_at) VALUES ('ja-a', ?, '2026-12-11T10:00:00Z')").run(A.id);
  await storeToken(handle, m3Env(handle), A.id, "gho_a_token");
  handle.raw.prepare("INSERT INTO repos (id, owner, name) VALUES ('5001', 'acme', 'rocket')").run();
  handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, opened_at, pr_url) VALUES ('pr-a', ?, '5001', 11, 'x', 'open', '2026-12-01T00:00:00Z', 'https://github.com/acme/rocket/pull/11')",
    )
    .run(A.id);

  const response = await worker.fetch(
    new Request("https://ossledger.test/api/v1/me", { method: "DELETE", headers: { cookie, origin: "https://ossledger.test" } }),
    m3Env(handle),
  );
  assert.equal(response.status, 204, await response.clone().text());

  for (const [table, sql] of [
    ["users", "SELECT COUNT(*) AS n FROM users WHERE id = 'u-a'"],
    ["join_attempts", "SELECT COUNT(*) AS n FROM join_attempts WHERE user_id = 'u-a'"],
    ["tokens", "SELECT COUNT(*) AS n FROM tokens WHERE user_id = 'u-a'"],
    ["pull_requests", "SELECT COUNT(*) AS n FROM pull_requests WHERE user_id = 'u-a'"],
  ] as [string, string][]) {
    const row = handle.raw.prepare(sql).get() as { n: number };
    assert.equal(Number(row.n), 0, `${table} still holds a row`);
  }
  handle.close();
});

test("A15: a deletion that fails part-way changes nothing at all", async () => {
  // All or nothing. The failure is now injected where nothing can absorb it - a trigger that
  // refuses the final `users` delete, by which point every child table has been emptied inside
  // the batch - so a rollback that puts all of them back is the only thing that can pass. (The
  // old version of this test planted an unknown table with a foreign key to users; since
  // AUD-02/AUD-21 the deletion plan reads the schema, so that table is now deleted like any
  // other and the batch succeeds, which is why it no longer injects a failure.)
  const handle = fixture();
  const cookie = await sessionCookie(handle, A.id);
  handle.raw.prepare("INSERT INTO repos (id, owner, name) VALUES ('5001', 'acme', 'rocket')").run();
  handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, opened_at, pr_url) VALUES ('pr-a', ?, '5001', 11, 'x', 'open', '2026-12-01T00:00:00Z', 'https://github.com/acme/rocket/pull/11')",
    )
    .run(A.id);
  await storeToken(handle, m3Env(handle), A.id, "gho_a_token");

  handle.raw.exec(
    "CREATE TRIGGER block_user BEFORE DELETE ON users WHEN old.id = 'u-a' BEGIN SELECT RAISE(ABORT, 'blocked'); END;",
  );

  const response = await worker.fetch(
    new Request("https://ossledger.test/api/v1/me", { method: "DELETE", headers: { cookie, origin: "https://ossledger.test" } }),
    m3Env(handle),
  );
  assert.equal(response.status, 500, "a failed deletion reported success");
  const body = (await response.json()) as { error: string; detail: string };
  assert.equal(body.error, "delete_failed");
  assert.match(body.detail, /Nothing was deleted/);

  // Nothing of the member's went: the account, the token, the pull request and the session.
  for (const [table, sql] of [
    ["users", "SELECT COUNT(*) AS n FROM users WHERE id = 'u-a'"],
    ["tokens", "SELECT COUNT(*) AS n FROM tokens WHERE user_id = 'u-a'"],
    ["pull_requests", "SELECT COUNT(*) AS n FROM pull_requests WHERE user_id = 'u-a'"],
    ["sessions", "SELECT COUNT(*) AS n FROM sessions WHERE user_id = 'u-a'"],
  ] as [string, string][]) {
    const row = handle.raw.prepare(sql).get() as { n: number };
    assert.equal(Number(row.n), 1, `${table} lost its row during a failed deletion`);
  }

  // And the session still works, because nothing happened.
  const still = await worker.fetch(
    new Request("https://ossledger.test/api/v1/me", { headers: { cookie } }),
    m3Env(handle),
  );
  assert.equal(still.status, 200, "the session was destroyed by a failed deletion");
  handle.raw.exec("DROP TRIGGER block_user;");
  handle.close();
});

test("A15: a deleted member's session cookie is worthless afterwards", async () => {
  const handle = fixture();
  const cookie = await sessionCookie(handle, A.id);

  await worker.fetch(
    new Request("https://ossledger.test/api/v1/me", {
      method: "DELETE",
      headers: { cookie, origin: "https://ossledger.test" },
    }),
    m3Env(handle),
  );

  const after = await worker.fetch(
    new Request("https://ossledger.test/api/v1/me", { headers: { cookie } }),
    m3Env(handle),
  );
  assert.equal(after.status, 401);
  handle.close();
});

test("A23: /health answers without a login, an id or any per-member field", async () => {
  const handle = fixture();
  await sessionCookie(handle, A.id);

  const plain = await worker.fetch(new Request("https://ossledger.test/health"), m3Env(handle));
  assert.equal(plain.status, 200);
  const body = (await plain.json()) as Record<string, unknown>;
  const keys = Object.keys(body).sort();
  assert.deepEqual(keys, ["database", "last_successful_sync_at", "service", "status", "version"]);

  const serialised = JSON.stringify(body);
  for (const forbidden of ["login", "github", "user_id", "userId", "member", "session", "token"]) {
    assert.equal(serialised.toLowerCase().includes(forbidden.toLowerCase()), false, `/health mentions ${forbidden}`);
  }

  // A session changes nothing about the answer.
  const withCookie = await worker.fetch(
    new Request("https://ossledger.test/health", { headers: { cookie: await sessionCookie(handle, A.id) } }),
    m3Env(handle),
  );
  assert.deepEqual(await withCookie.json(), body);
  handle.close();
});
