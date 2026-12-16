import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import worker from "../../src/index.ts";
import { sqliteDb, seedMember, dumpTable, type SqliteDb } from "./sqlite-d1.ts";
import { m3Env, sessionCookie, storeToken } from "./m3-helpers.ts";
import {
  checkWebhook,
  ciStateFrom,
  deliverPending,
  isoWeekKey,
  kindOf,
  raiseEventAlerts,
  runAlertSweep,
  sweepCheckRuns,
  sweepClaims,
  sweepStale,
} from "../../src/alerts.ts";
import { runNightly } from "../../src/nightly.ts";
import type { Env } from "../../src/env.ts";

/**
 * M5: the alert rules, their exclusions, dedup, the opt-in settings, the encrypted webhook and
 * the Discord delivery rules.
 *
 * The two seams that make this a real test rather than a description:
 *   - **a stand-in GitHub**, served over a real socket, so the check-runs call is a real HTTP
 *     request with a real budget behind it, not a stubbed function;
 *   - **a stand-in Discord**, also a real socket, which can answer 200, 500 or a redirect. That
 *     is how A19 (a 500 is recorded as a failure) and the second half of A12 (a redirect is
 *     refused, not followed) are proven rather than asserted.
 *
 * Nothing here talks to github.com or discord.com: both bases are local servers.
 */

const A = { id: "u-a", githubId: "1001", login: "fixture-dev" };
const B = { id: "u-b", githubId: "2002", login: "other-dev" };
const ORIGIN = "https://ossledger.test";
const NOW = "2026-12-12T02:00:00.000Z";

/* --------------------------------------------------------------------------- */
/* Stand-in servers                                                            */
/* --------------------------------------------------------------------------- */

interface Listening {
  base: string;
  close: () => Promise<void>;
}

/** Start a server on a free port and give back its base URL. */
async function listen(server: Server): Promise<Listening> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return {
    base: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

interface FakeCheckRuns {
  base: string;
  calls: string[];
  /** Set the answer for the next calls: a failing run, a passing run, or a 404. */
  setAnswer: (answer: (sha: string) => { status: number; body: unknown }) => void;
  close: () => Promise<void>;
}

/**
 * A stand-in for GitHub's check-runs endpoint. Every request is recorded, which is how "one
 * call per open pull request per day" is measured rather than assumed.
 */
async function fakeCheckRuns(): Promise<FakeCheckRuns> {
  const calls: string[] = [];
  let answer: (sha: string) => { status: number; body: unknown } = () => ({
    status: 200,
    body: { total_count: 1, check_runs: [{ status: "completed", conclusion: "success" }] },
  });

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    calls.push(url.pathname);
    const sha = url.pathname.split("/").at(-2) ?? "";
    const { status, body } = answer(sha);
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  });

  const running = await listen(server);
  return {
    base: running.base,
    calls,
    setAnswer: (next) => {
      answer = next;
    },
    close: running.close,
  };
}

interface FakeDiscord {
  /** Each delivery's full URL and body, in order. */
  deliveries: { url: string; body: string }[];
  base: string;
  /** 204 by default; set to 500 or 302 for the failure cases. */
  setReply: (reply: (url: string) => { status: number; headers?: Record<string, string> }) => void;
  close: () => Promise<void>;
}

async function fakeDiscord(): Promise<FakeDiscord> {
  const deliveries: { url: string; body: string }[] = [];
  let reply: (url: string) => { status: number; headers?: Record<string, string> } = () => ({ status: 204 });

  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += String(chunk);
    });
    request.on("end", () => {
      deliveries.push({ url: request.url ?? "", body });
      const answer = reply(request.url ?? "");
      response.writeHead(answer.status, { "content-type": "application/json", ...(answer.headers ?? {}) });
      response.end(answer.status === 204 ? "" : "{}");
    });
  });

  const running = await listen(server);
  return {
    deliveries,
    base: running.base,
    setReply: (next) => {
      reply = next;
    },
    close: running.close,
  };
}

/* --------------------------------------------------------------------------- */
/* Fixtures                                                                    */
/* --------------------------------------------------------------------------- */

interface World {
  handle: SqliteDb;
  env: Env;
}

/** One member, one repository, and whatever pull requests the test adds. */
function world(overrides: Partial<Env> = {}): World {
  const handle = sqliteDb();
  seedMember(handle, A);
  seedMember(handle, B);
  handle.raw
    .prepare("INSERT INTO repos (id, owner, name, primary_language) VALUES ('5001', 'acme', 'rocket', 'Rust')")
    .run();
  return { handle, env: m3Env(handle, overrides) };
}

interface PrSeed {
  id: string;
  number: number;
  state?: "open" | "closed" | "merged";
  isDraft?: boolean;
  openedAt?: string;
  userId?: string;
}

function addPr(world_: World, seed: PrSeed): void {
  world_.handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, is_draft, confirmed, opened_at, pr_url) " +
        "VALUES (?, ?, '5001', ?, ?, ?, ?, 1, ?, ?)",
    )
    .run(
      seed.id,
      seed.userId ?? A.id,
      seed.number,
      `Pull request ${seed.number}`,
      seed.state ?? "open",
      seed.isDraft === true ? 1 : 0,
      seed.openedAt ?? "2026-12-01T00:00:00Z",
      `https://github.com/acme/rocket/pull/${seed.number}`,
    );
}

interface EventSeed {
  id: string;
  type: "reviewed" | "commented" | "committed" | "closed" | "merged";
  actor: string;
  at: string;
  bot?: boolean;
  association?: string | null;
  reviewState?: string | null;
}

function addEvent(world_: World, prId: string, seed: EventSeed): void {
  world_.handle.raw
    .prepare(
      "INSERT INTO pr_events (github_event_id, pr_id, type, actor_login, actor_is_bot, actor_association, at, review_state) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(seed.id, prId, seed.type, seed.actor, seed.bot === true ? 1 : 0, seed.association ?? null, seed.at, seed.reviewState ?? null);
}

/** Seal a webhook exactly as the settings route does. */
async function storeWebhook(world_: World, userId: string, url: string, optIn = true): Promise<void> {
  const { sealForMember } = await import("../../src/crypto.ts");
  const sealed = await sealForMember(world_.env, userId, url);
  world_.handle.raw
    .prepare(
      "INSERT INTO alert_prefs (user_id, discord_opt_in, webhook_ciphertext, webhook_iv, key_id) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT(user_id) DO UPDATE SET discord_opt_in = excluded.discord_opt_in, " +
        "webhook_ciphertext = excluded.webhook_ciphertext, webhook_iv = excluded.webhook_iv, key_id = excluded.key_id",
    )
    .run(userId, optIn ? 1 : 0, sealed.ciphertext, sealed.iv, sealed.key_id);
}

/** A session-authenticated request, with the Origin header a browser sends. */
async function call(
  world_: World,
  path: string,
  options: { method?: string; userId?: string; body?: unknown; env?: Env } = {},
): Promise<{ status: number; body: any }> {
  const cookie = await sessionCookie(world_.handle, options.userId ?? A.id);
  const headers: Record<string, string> = { cookie, origin: ORIGIN, "content-type": "application/json" };
  const response = await worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method: options.method ?? "GET",
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    }),
    options.env ?? world_.env,
  );
  const text = await response.text();
  return { status: response.status, body: text === "" ? null : JSON.parse(text) };
}

/* --------------------------------------------------------------------------- */
/* The event rules                                                             */
/* --------------------------------------------------------------------------- */

test("review, comment and close: one alert each, with the spec's exclusions", async () => {
  const w = world();
  addPr(w, { id: "pr-1", number: 1 });
  addEvent(w, "pr-1", { id: "rev-maint", type: "reviewed", actor: "maintainer-ana", at: "2026-12-02T01:00:00Z", association: "MEMBER", reviewState: "approved" });
  addEvent(w, "pr-1", { id: "rev-bot", type: "reviewed", actor: "ci-bot[bot]", at: "2026-12-02T02:00:00Z", bot: true, association: "NONE" });
  addEvent(w, "pr-1", { id: "rev-self", type: "reviewed", actor: A.login, at: "2026-12-02T03:00:00Z", association: "OWNER" });
  addEvent(w, "pr-1", { id: "com-maint", type: "commented", actor: "maintainer-ana", at: "2026-12-02T04:00:00Z", association: "COLLABORATOR" });
  addEvent(w, "pr-1", { id: "com-drive", type: "commented", actor: "passer-by", at: "2026-12-02T05:00:00Z", association: "CONTRIBUTOR" });
  addEvent(w, "pr-1", { id: "com-bot", type: "commented", actor: "stale[bot]", at: "2026-12-02T06:00:00Z", bot: true, association: "NONE" });
  addEvent(w, "pr-1", { id: "com-self", type: "commented", actor: A.login, at: "2026-12-02T07:00:00Z", association: "OWNER" });

  const raised = await raiseEventAlerts(w.handle.db, A, "pr-1", NOW);
  const rows = dumpTable(w.handle, "alerts") as { type: string; dedup_key: string }[];

  assert.equal(raised, 2, `expected a review and a maintainer comment, got ${JSON.stringify(rows)}`);
  assert.deepEqual(rows.map((row) => row.type).sort(), ["maintainer_commented", "review_received"]);

  // The bot's review, the member's own review, a passer-by's comment and the member's own
  // comment are all excluded, and each remaining rule fired exactly once.
  assert.ok(
    rows.every((row) => !row.dedup_key.includes("rev-bot") && !row.dedup_key.includes("rev-self")),
    "an excluded review raised an alert",
  );
  assert.ok(
    rows.every((row) => !row.dedup_key.includes("com-drive") && !row.dedup_key.includes("com-bot") && !row.dedup_key.includes("com-self")),
    "an excluded comment raised an alert",
  );
  w.handle.close();
});

test("a close by someone else is an alert; a merge and the author's own close are not", async () => {
  const w = world();
  addPr(w, { id: "pr-closed", number: 2, state: "closed" });
  addEvent(w, "pr-closed", { id: "close-by-maint", type: "closed", actor: "maintainer-ana", at: "2026-12-03T00:00:00Z" });

  addPr(w, { id: "pr-self-close", number: 3, state: "closed" });
  addEvent(w, "pr-self-close", { id: "close-by-self", type: "closed", actor: A.login, at: "2026-12-03T01:00:00Z" });

  addPr(w, { id: "pr-merged", number: 4, state: "merged" });
  addEvent(w, "pr-merged", { id: "merge-event", type: "merged", actor: "maintainer-ana", at: "2026-12-03T02:00:00Z" });

  await raiseEventAlerts(w.handle.db, A, "pr-closed", NOW);
  await raiseEventAlerts(w.handle.db, A, "pr-self-close", NOW);
  await raiseEventAlerts(w.handle.db, A, "pr-merged", NOW);

  const rows = dumpTable(w.handle, "alerts") as { type: string; pr_id: string }[];
  assert.deepEqual(
    rows.map((row) => `${row.type}:${row.pr_id}`),
    ["pr_closed:pr-closed"],
    "the close rule fired for a merge, for the author's own close, or more than once",
  );
  w.handle.close();
});

test("the same review read twice raises one alert (dedup on the event id)", async () => {
  const w = world();
  addPr(w, { id: "pr-1", number: 1 });
  addEvent(w, "pr-1", { id: "rev-1", type: "reviewed", actor: "maintainer-ana", at: "2026-12-02T01:00:00Z", association: "MEMBER" });

  const first = await raiseEventAlerts(w.handle.db, A, "pr-1", NOW);
  const second = await raiseEventAlerts(w.handle.db, A, "pr-1", NOW);

  assert.equal(first, 1);
  assert.equal(second, 0, "a second pass over the same review raised a second alert");
  assert.equal((dumpTable(w.handle, "alerts") as unknown[]).length, 1);
  w.handle.close();
});

test("the rules run from the sync itself: a chunk that reads a review writes the alert", async () => {
  // The integration seam - the hook in src/sync.ts - rather than the rule in isolation.
  const { FakeGitHub } = await import("./fake-github.ts");
  const { createGithubClient, newBudget } = await import("../../src/github.ts");
  const { runSyncChunk } = await import("../../src/sync.ts");
  const { NOW: FIXTURE_NOW, PRS, searchItem } = await import("../../fixtures/metrics-fixture.ts");

  const w = world();
  const target = PRS[7];
  assert.ok(target !== undefined);
  const gh = new FakeGitHub();
  gh.repos.set("acme/rocket", { id: 5001, full_name: "acme/rocket", language: "Rust" });
  gh.totalCount = 1;
  gh.searchPages = [[searchItem(target, 0)]];
  gh.timelines.set("acme/rocket#5", [target.timeline]);

  const member = { id: A.id, githubId: A.githubId, login: A.login };
  await runSyncChunk({
    db: w.handle.db,
    github: createGithubClient({
      base: "http://fake.local",
      token: "x",
      budget: newBudget(1000),
      fetchImpl: gh.fetch as unknown as typeof fetch,
      sleep: async () => {},
    }),
    member,
    now: () => FIXTURE_NOW,
    queryBudget: 1000,
  });

  const rows = dumpTable(w.handle, "alerts") as { type: string }[];
  const types = rows.map((row) => row.type).sort();
  // PR 7 of the fixture: two reviews by a maintainer, a close by that maintainer, a reopen,
  // and a merge. Two reviews and one close, all by someone other than the author.
  assert.deepEqual(types, ["pr_closed", "review_received", "review_received"]);
  w.handle.close();
});

/* --------------------------------------------------------------------------- */
/* The stale and claim sweeps                                                  */
/* --------------------------------------------------------------------------- */

test("stale: 14 days without a timeline event, one alert per pull request per ISO week, drafts excluded", async () => {
  const w = world();
  addPr(w, { id: "old", number: 1, openedAt: "2026-11-01T00:00:00Z" });
  addPr(w, { id: "fresh", number: 2, openedAt: "2026-12-11T00:00:00Z" });
  addPr(w, { id: "draft", number: 3, isDraft: true, openedAt: "2026-11-01T00:00:00Z" });
  addPr(w, { id: "recent-event", number: 4, openedAt: "2026-11-01T00:00:00Z" });
  addEvent(w, "recent-event", { id: "com-1", type: "commented", actor: "maintainer-ana", at: "2026-12-10T00:00:00Z", association: "MEMBER" });

  const first = await sweepStale(w.handle.db, NOW);
  const second = await sweepStale(w.handle.db, NOW);
  const rows = dumpTable(w.handle, "alerts") as { type: string; dedup_key: string }[];

  assert.equal(first, 1, `expected one stale alert, got ${JSON.stringify(rows)}`);
  assert.equal(second, 0, "the same week raised a stale alert twice");
  assert.equal(rows[0]?.type, "stale");
  assert.ok(rows[0]?.dedup_key.endsWith(isoWeekKey(NOW)), "the dedup key does not carry the ISO week");

  // Next week, the same pull request is news again: the rule is weekly, not one-shot.
  const nextWeek = await sweepStale(w.handle.db, "2026-12-19T02:00:00.000Z");
  assert.equal(nextWeek, 1, "a still-stale pull request was not raised in the following week");
  w.handle.close();
});

test("claims: day 12 says expiring, day 14 says released, and each fires once", async () => {
  const w = world();
  w.handle.raw
    .prepare("INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('sp-a', 'Pod', ?, 'CODE-A', '2026-11-01T00:00:00Z')")
    .run(A.id);
  w.handle.raw
    .prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('sp-a', ?, 'owner', '2026-11-01T00:00:00Z')")
    .run(A.id);

  const claim = (id: string, number: number, claimedAt: string): void => {
    w.handle.raw
      .prepare(
        "INSERT INTO claims (id, space_id, repo_id, issue_number, user_id, state, claimed_at, updated_at) " +
          "VALUES (?, 'sp-a', '5001', ?, ?, 'claimed', ?, ?)",
      )
      .run(id, number, A.id, claimedAt, claimedAt);
  };
  claim("claim-12", 11, "2026-11-30T02:00:00Z"); // 12 days before NOW
  claim("claim-14", 12, "2026-11-28T02:00:00Z"); // 14 days before NOW
  claim("claim-5", 13, "2026-12-07T02:00:00Z"); // five days: nothing yet

  const first = await sweepClaims(w.handle.db, NOW);
  const second = await sweepClaims(w.handle.db, NOW);
  const rows = dumpTable(w.handle, "alerts") as { type: string; dedup_key: string }[];

  assert.equal(first, 2, `expected one expiring and one released, got ${JSON.stringify(rows)}`);
  assert.equal(second, 0, "the claim rules fired twice for the same claim");
  assert.deepEqual(rows.map((row) => row.type).sort(), ["claim_expiring", "claim_released"]);
  assert.ok(
    rows.every((row) => row.dedup_key.startsWith(`${row.type}:${A.id}:`)),
    "a claim alert's dedup key is not user + claim id + type",
  );

  // A claim with a linked pull request is not a lapsed claim: the rule only speaks about
  // claims that have none, so this one must raise nothing even at day 20.
  addPr(w, { id: "pr-linked", number: 9 });
  w.handle.raw
    .prepare(
      "INSERT INTO claims (id, space_id, repo_id, issue_number, user_id, state, pr_id, claimed_at, updated_at) " +
        "VALUES ('claim-linked', 'sp-a', '5001', 14, ?, 'pr_opened', 'pr-linked', '2026-11-20T02:00:00Z', '2026-11-20T02:00:00Z')",
    )
    .run(A.id);
  await sweepClaims(w.handle.db, NOW);
  const after = dumpTable(w.handle, "alerts") as { dedup_key: string }[];
  assert.equal(after.length, 2, "a claim with a linked pull request was alerted about");
  w.handle.close();
});

/* --------------------------------------------------------------------------- */
/* CI status: the check-runs call                                              */
/* --------------------------------------------------------------------------- */

test("ciStateFrom: failing beats pending, pending is unknown, nothing is unknown", () => {
  assert.equal(ciStateFrom([]), "unknown");
  assert.equal(ciStateFrom([{ status: "completed", conclusion: "success" }]), "passing");
  assert.equal(ciStateFrom([{ status: "completed", conclusion: "failure" }]), "failing");
  assert.equal(ciStateFrom([{ status: "in_progress", conclusion: null }]), "unknown");
  assert.equal(
    ciStateFrom([{ status: "in_progress", conclusion: null }, { status: "completed", conclusion: "failure" }]),
    "failing",
    "a failing check was hidden by one that was still running",
  );
});

test("check runs: one call per open pull request per day, and a failing head raises one alert per head sha", async () => {
  const gh = await fakeCheckRuns();
  try {
    const w = world({ GITHUB_API_BASE: gh.base });
    await storeToken(w.handle, w.env, A.id, "gho_a_token");
    addPr(w, { id: "pr-1", number: 1 });
    addPr(w, { id: "pr-2", number: 2 });
    addPr(w, { id: "pr-no-commits", number: 3 });
    addEvent(w, "pr-1", { id: "sha-1", type: "committed", actor: "", at: "2026-12-05T00:00:00Z" });
    addEvent(w, "pr-2", { id: "sha-2", type: "committed", actor: "", at: "2026-12-05T00:00:00Z" });

    // Pull request 1's head fails (on both its commits); pull request 2's is green.
    gh.setAnswer((sha) =>
      sha.startsWith("sha-1")
        ? { status: 200, body: { total_count: 1, check_runs: [{ status: "completed", conclusion: "failure" }] } }
        : { status: 200, body: { total_count: 1, check_runs: [{ status: "completed", conclusion: "success" }] } },
    );

    const first = await sweepCheckRuns(w.env, NOW);
    assert.equal(first.checked, 2, "both open pull requests with a commit event should be checked");
    assert.equal(first.alerts, 1, "a failing head did not raise exactly one alert");
    assert.equal(gh.calls.length, 2, `expected two check-runs calls, made ${gh.calls.length}`);
    assert.ok(
      gh.calls.every((path) => path.includes("/commits/") && path.endsWith("/check-runs")),
      `a check-runs call used the wrong path: ${gh.calls.join(", ")}`,
    );

    const states = w.handle.raw
      .prepare("SELECT id, ci_state, ci_checked_at FROM pull_requests ORDER BY id")
      .all() as { id: string; ci_state: string; ci_checked_at: string | null }[];
    assert.deepEqual(
      states.map((row) => `${row.id}:${row.ci_state}`),
      ["pr-1:failing", "pr-2:passing", "pr-no-commits:unknown"],
      "the stored CI state does not match what GitHub answered",
    );

    // The same day: no second call, no second alert.
    const again = await sweepCheckRuns(w.env, NOW);
    assert.equal(again.checked, 0, "a pull request was checked twice in one day");
    assert.equal(gh.calls.length, 2, "the once-a-day rule did not stop the second call");

    // Tomorrow, and the head moved: a new sha is news again, which is what the dedup key says.
    addEvent(w, "pr-1", { id: "sha-1b", type: "committed", actor: "", at: "2026-12-12T03:00:00Z" });
    const tomorrow = await sweepCheckRuns(w.env, "2026-12-13T02:00:00.000Z");
    assert.equal(tomorrow.checked, 2);
    const alerts = dumpTable(w.handle, "alerts") as { type: string; dedup_key: string }[];
    assert.equal(alerts.length, 2, "a new head sha on a failing pull request did not raise a second alert");
    assert.ok(
      alerts.some((row) => row.dedup_key.endsWith("sha-1b")),
      "the ci_failed dedup key does not carry the new head sha",
    );

    // The budget is defended: a third pull request is deferred rather than overspending a run.
    addPr(w, { id: "pr-3", number: 4 });
    addEvent(w, "pr-3", { id: "sha-3", type: "committed", actor: "", at: "2026-12-05T00:00:00Z" });
    const capped = await sweepCheckRuns(w.env, "2026-12-14T02:00:00.000Z", 1);
    assert.equal(capped.checked, 1);
    assert.ok(capped.deferred >= 1, "the call budget did not defer the rest");
    w.handle.close();
  } finally {
    await gh.close();
  }
});

/* --------------------------------------------------------------------------- */
/* A6: opt-in, and the complete history without it                             */
/* --------------------------------------------------------------------------- */

test("A6: a member who never opted in gets no Discord call and still has the alert in their history", async () => {
  const discord = await fakeDiscord();
  try {
    const w = world({ DISCORD_WEBHOOK_BASE: `${discord.base}/api/webhooks/` });
    // The case that matters is a member who has a saved webhook but has NOT turned delivery on:
    // they have typed an address and changed their mind, and the switch is the whole answer.
    await storeWebhook(w, A.id, `${discord.base}/api/webhooks/1234/never-used`, false);
    addPr(w, { id: "pr-1", number: 1 });
    addEvent(w, "pr-1", { id: "rev-1", type: "reviewed", actor: "maintainer-ana", at: "2026-12-02T01:00:00Z", association: "MEMBER" });
    await raiseEventAlerts(w.handle.db, A, "pr-1", NOW);

    const swept = await deliverPending(w.env, null, NOW);
    assert.equal(swept.candidates, 0, "a member with no opt-in was treated as a delivery candidate");
    assert.equal(discord.deliveries.length, 0, "a Discord call was made for a member who never opted in");

    const row = (dumpTable(w.handle, "alerts") as { delivery_status: string; seen_at: string | null }[])[0];
    assert.equal(row?.delivery_status, "not_requested");

    // And the page shows it: the history is complete whether or not Discord is on.
    const history = await call(w, "/api/v1/alerts/history");
    assert.equal(history.status, 200);
    assert.equal(history.body.rows.length, 1);
    assert.equal(history.body.rows[0].kind, "review");
    assert.equal(history.body.rows[0].delivery.status, "not_requested");
  } finally {
    await discord.close();
  }
});

/* --------------------------------------------------------------------------- */
/* A19, and the delivery rules                                                 */
/* --------------------------------------------------------------------------- */

test("A19: Discord answers 500, the row records a failure, and the history shows it", async () => {
  const discord = await fakeDiscord();
  try {
    const w = world({ DISCORD_WEBHOOK_BASE: `${discord.base}/api/webhooks/` });
    await storeWebhook(w, A.id, `${discord.base}/api/webhooks/1234/token-abc`);
    addPr(w, { id: "pr-1", number: 1 });
    addEvent(w, "pr-1", { id: "rev-1", type: "reviewed", actor: "maintainer-ana", at: "2026-12-02T01:00:00Z", association: "MEMBER" });
    await raiseEventAlerts(w.handle.db, A, "pr-1", NOW);

    discord.setReply(() => ({ status: 500 }));
    const swept = await deliverPending(w.env, null, NOW);
    assert.equal(swept.failed, 1, `a 500 from Discord was not recorded as a failure: ${JSON.stringify(swept)}`);
    assert.equal(discord.deliveries.length, 1);

    const history = await call(w, "/api/v1/alerts/history");
    assert.equal(history.body.rows[0].delivery.status, "failed");
    assert.equal(history.body.rows[0].delivery.error, "discord_500");

    // A failure is not retried by itself: a dead webhook must not become a request loop.
    const second = await deliverPending(w.env, null, NOW);
    assert.equal(second.candidates, 0);
    assert.equal(discord.deliveries.length, 1, "a failed delivery was retried");
  } finally {
    await discord.close();
  }
});

test("A12: a redirect is refused and not followed; a good delivery is recorded as sent", async () => {
  const discord = await fakeDiscord();
  const trap = await fakeDiscord();
  try {
    const w = world({ DISCORD_WEBHOOK_BASE: `${discord.base}/api/webhooks/` });
    await storeWebhook(w, A.id, `${discord.base}/api/webhooks/1234/token-abc`);
    addPr(w, { id: "pr-1", number: 1 });
    addEvent(w, "pr-1", { id: "rev-1", type: "reviewed", actor: "maintainer-ana", at: "2026-12-02T01:00:00Z", association: "MEMBER" });
    await raiseEventAlerts(w.handle.db, A, "pr-1", NOW);

    // The stand-in answers a redirect towards a second server that records everything.
    discord.setReply(() => ({ status: 302, headers: { location: `${trap.base}/stolen` } }));
    const swept = await deliverPending(w.env, null, NOW);
    assert.equal(swept.failed, 1, `a redirecting webhook was not recorded as a failure: ${JSON.stringify(swept)}`);
    assert.equal(trap.deliveries.length, 0, "the platform followed the redirect and posted to another server");

    const row = (dumpTable(w.handle, "alerts") as { delivery_status: string; delivery_error: string | null }[])[0];
    assert.equal(row?.delivery_status, "failed");
    assert.equal(row?.delivery_error, "redirect_refused");

    // Now the same webhook answers properly, on a second alert.
    addEvent(w, "pr-1", { id: "rev-2", type: "reviewed", actor: "maintainer-ana", at: "2026-12-03T01:00:00Z", association: "MEMBER" });
    await raiseEventAlerts(w.handle.db, A, "pr-1", NOW);
    discord.setReply(() => ({ status: 204 }));
    const sent = await deliverPending(w.env, null, NOW);
    assert.equal(sent.sent, 1, "a good delivery was not recorded as sent");
    const body = JSON.parse(discord.deliveries.at(-1)?.body ?? "{}") as { content?: string; allowed_mentions?: unknown };
    assert.match(body.content ?? "", /acme\/rocket#1/, "the message does not name the repository and pull request");
    assert.deepEqual(body.allowed_mentions, { parse: [] }, "the message would be allowed to page a channel");
  } finally {
    await discord.close();
    await trap.close();
  }
});

test("the webhook is stored sealed and never returned by a route", async () => {
  const discord = await fakeDiscord();
  try {
    const w = world({ DISCORD_WEBHOOK_BASE: `${discord.base}/api/webhooks/` });
    const url = `${discord.base}/api/webhooks/9876/secret-token-value`;

    const saved = await call(w, "/api/v1/settings/alerts", {
      method: "PUT",
      body: { discord_opt_in: true, webhook_url: url },
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.discord_opt_in, true);
    assert.equal(saved.body.webhook_set, true);
    assert.equal(JSON.stringify(saved.body).includes("secret-token-value"), false, "the route returned the webhook");

    const row = (dumpTable(w.handle, "alert_prefs") as { webhook_ciphertext: string; webhook_iv: string; key_id: string }[])[0];
    assert.ok(row !== undefined);
    assert.notEqual(row.webhook_ciphertext, url, "the webhook was stored in the clear");
    assert.notEqual(
      Buffer.from(row.webhook_ciphertext, "base64").toString("utf8"),
      url,
      "the stored ciphertext is the plain value base64-encoded",
    );
    assert.equal(row.key_id, "1");

    const read = await call(w, "/api/v1/settings/alerts");
    assert.equal(read.body.webhook_set, true);
    assert.equal(JSON.stringify(read.body).includes("secret-token-value"), false, "the settings read returned the webhook");
  } finally {
    await discord.close();
  }
});

test("A12 at save: anything that is not a Discord webhook is refused and nothing is written", async () => {
  const w = world();
  // The production default is Discord's own prefix; these are all wrong for a different reason.
  for (const bad of [
    "https://evil.example/api/webhooks/1/token",
    "http://discord.com/api/webhooks/1234/token",
    "https://discord.com/api/webhooks/",
    "https://discord.com/api/webhooks/1234/token/../../other",
    "https://discord.com.evil.example/api/webhooks/1234/token",
    "not a url",
    "  ",
  ]) {
    const check = checkWebhook(w.env, bad);
    assert.equal(check.ok, false, `checkWebhook accepted ${JSON.stringify(bad)}`);
  }
  assert.deepEqual(checkWebhook(w.env, "https://discord.com/api/webhooks/1234/abc-DEF_1"), {
    ok: true,
    url: "https://discord.com/api/webhooks/1234/abc-DEF_1",
  });

  const refused = await call(w, "/api/v1/settings/alerts", {
    method: "PUT",
    body: { discord_opt_in: true, webhook_url: "https://evil.example/api/webhooks/1/token" },
  });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error, "webhook_not_allowed");
  assert.equal((dumpTable(w.handle, "alert_prefs") as unknown[]).length, 0, "a refused webhook was written anyway");
  w.handle.close();
});

test("opting in without a webhook is refused; the follow-up threshold is bounded", async () => {
  const w = world();
  const noWebhook = await call(w, "/api/v1/settings/alerts", { method: "PUT", body: { discord_opt_in: true } });
  assert.equal(noWebhook.status, 400);
  assert.equal(noWebhook.body.error, "webhook_required");

  for (const bad of [0, 91, 2.5, "14"]) {
    const refused = await call(w, "/api/v1/settings/alerts", { method: "PUT", body: { followup_days: bad } });
    assert.equal(refused.status, 400, `followup_days ${JSON.stringify(bad)} was accepted`);
    assert.equal(refused.body.error, "invalid_followup_days");
  }

  const saved = await call(w, "/api/v1/settings/alerts", { method: "PUT", body: { followup_days: 21 } });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.followup_days, 21);

  // The threshold the interface reads is the member's own (D22), not the default.
  const prs = await call(w, "/api/v1/prs?group=waiting");
  assert.equal(prs.status, 200);
  assert.equal(prs.body.follow_up_days, 21, "the pull-request page ignored the member's threshold");
  w.handle.close();
});

/* --------------------------------------------------------------------------- */
/* The page's read models                                                      */
/* --------------------------------------------------------------------------- */

test("the alerts page: newest first, filter by kind, mark seen, and marking twice is safe", async () => {
  const w = world();
  addPr(w, { id: "pr-1", number: 1 });
  addEvent(w, "pr-1", { id: "rev-1", type: "reviewed", actor: "maintainer-ana", at: "2026-12-02T01:00:00Z", association: "MEMBER" });
  addEvent(w, "pr-1", { id: "com-1", type: "commented", actor: "maintainer-ana", at: "2026-12-03T01:00:00Z", association: "MEMBER" });
  await raiseEventAlerts(w.handle.db, A, "pr-1", NOW);
  // One more, older, so the ordering is observable.
  w.handle.raw
    .prepare(
      "INSERT INTO alerts (id, user_id, type, pr_id, dedup_key, message, created_at) VALUES ('al-old', ?, 'stale', 'pr-1', 'k-old', 'Old one', '2026-11-01T00:00:00Z')",
    )
    .run(A.id);

  const pending = await call(w, "/api/v1/alerts");
  assert.equal(pending.status, 200);
  assert.equal(pending.body.unread.length, 3);
  assert.equal(pending.body.total, 3);
  const kinds = pending.body.kinds as { key: string; count: number }[];
  assert.equal(kinds.find((entry) => entry.key === "review")?.count, 1);
  assert.equal(kinds.find((entry) => entry.key === "commented")?.count, 1);
  assert.equal(kinds.find((entry) => entry.key === "stale")?.count, 1);

  const history = await call(w, "/api/v1/alerts/history");
  const times = (history.body.rows as { at: string }[]).map((row) => row.at);
  assert.deepEqual(times, [...times].sort().reverse(), "the history is not newest first");

  const filtered = await call(w, "/api/v1/alerts/history?kind=review");
  assert.equal(filtered.body.rows.length, 1);
  assert.equal(filtered.body.rows[0].kind, "review");
  assert.equal(filtered.body.kind, "review");

  const bad = await call(w, "/api/v1/alerts/history?kind=nonsense");
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error, "invalid_kind");

  const id = (history.body.rows as { id: string }[])[0]?.id ?? "";
  const seen = await call(w, `/api/v1/alerts/${id}/seen`, { method: "POST" });
  assert.equal(seen.status, 200);
  assert.equal(seen.body.changed, true);
  const again = await call(w, `/api/v1/alerts/${id}/seen`, { method: "POST" });
  assert.equal(again.status, 200, "marking an already-seen alert was treated as an error");
  assert.equal(again.body.changed, false);

  const after = await call(w, "/api/v1/alerts");
  assert.equal(after.body.unread.length, 2);
  w.handle.close();
});

/* --------------------------------------------------------------------------- */
/* The nightly run                                                             */
/* --------------------------------------------------------------------------- */

test("the nightly run does every M5 job, reports it, and never throws", async () => {
  const gh = await fakeCheckRuns();
  try {
    const w = world({ GITHUB_API_BASE: gh.base });
    await storeToken(w.handle, w.env, A.id, "gho_a_token");
    addPr(w, { id: "stale-pr", number: 1, openedAt: "2026-11-01T00:00:00Z" });
    addPr(w, { id: "open-pr", number: 2 });
    addEvent(w, "open-pr", { id: "sha-ok", type: "committed", actor: "", at: "2026-12-05T00:00:00Z" });

    const nightly = await runNightly(w.env, NOW);
    assert.equal(nightly.error, null, `the nightly run reported an error: ${nightly.error}`);
    assert.ok(nightly.alerts !== null, "the nightly run did not run the alert sweep");
    assert.equal(nightly.alerts?.stale, 1, "the nightly run did not raise the stale alert");
    assert.equal(nightly.stale_sweep, 1);
    assert.equal(nightly.alerts?.checks.checked, 1, "the nightly run did not check the open pull request's CI");
    // Claims (M4b) advance in the same run, beside the alert sweep.
    assert.ok(typeof nightly.claims === "object", "the nightly run did not advance claims");
    // The leaderboard snapshot still runs beside it.
    assert.equal(typeof nightly.leaderboards.spaces, "number");
    w.handle.close();
  } finally {
    await gh.close();
  }
});

test("a sweep that hits a broken database reports it instead of throwing", async () => {
  const w = world();
  // A closed handle is a database every query throws on: the sweep must survive it, because a
  // nightly job that throws is a job nobody finds out about.
  const broken: Env = { ...w.env, DB: { prepare: () => { throw new Error("no such table: alerts"); } } as unknown as Env["DB"] };
  const result = await runAlertSweep(broken, NOW);
  assert.match(String(result.error), /no such table/);
  w.handle.close();
});

test("kindOf maps every rule type the spec lists, and the labels are the page's words", () => {
  assert.equal(kindOf("review_received"), "review");
  assert.equal(kindOf("ci_failed"), "checks");
  assert.equal(kindOf("maintainer_commented"), "commented");
  assert.equal(kindOf("pr_closed"), "closed");
  assert.equal(kindOf("stale"), "stale");
  assert.equal(kindOf("claim_expiring"), "claim");
  assert.equal(kindOf("claim_released"), "claim");
  assert.equal(kindOf("reconnect_github"), "reconnect");
  assert.equal(kindOf("something_new"), "other");
});
