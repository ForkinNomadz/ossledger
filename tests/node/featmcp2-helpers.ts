import worker from "../../src/index.ts";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { m3Env } from "./m3-helpers.ts";
import { createToken } from "../../src/tokens.ts";
import type { Env } from "../../src/env.ts";

/**
 * FEAT-MCP2 test helpers: one seeded pod with a sharing owner (alpha), two sharing members
 * (beta, gamma), one member who does not share (delta) and an outsider (oscar), with personal
 * tokens for each, and the REST/MCP call helpers the lane's tests share.
 *
 * Nothing here shortcuts a rule: tokens are made by the real `createToken`, every call goes
 * through the Worker's real route table, and the fixture's rows are the tables the product uses.
 */

export interface Person {
  id: string;
  githubId: string;
  login: string;
}

export const A: Person = { id: "u-a", githubId: "1001", login: "alpha" };
export const B: Person = { id: "u-b", githubId: "2002", login: "beta" };
export const C: Person = { id: "u-c", githubId: "3003", login: "gamma" };
export const D: Person = { id: "u-d", githubId: "4004", login: "delta" };
export const OUT: Person = { id: "u-out", githubId: "9009", login: "oscar" };

export const POD = "sp-rocket";
export const POD_NAME = "Rocket Pod";
export const REPO = "r-rocket";

/** One valid argument object for every tool, for the permission, scope and schema matrices. */
export const VALID_ARGS: Record<string, Record<string, unknown>> = {
  list_open_tasks: { space: POD },
  list_claims: { space: POD },
  my_prs: {},
  my_alerts: {},
  claim_task: { space: POD, repo: "acme/rocket", issue: 3 },
  rotation_next: { space: POD },
  rotation_accept: { space: POD },
  rotation_skip: { space: POD },
  rotation_not_now: { space: POD },
  release_task: { space: POD, claim: "cl-b-1" },
  my_pods: {},
  pod_activity: { space: POD },
  pod_metrics: { space: POD },
  pod_leaderboard: { space: POD },
  my_credits: { space: POD },
  my_credit_statement: { space: POD },
  rotation_status: { space: POD },
  pod_reviews: { space: POD },
  rotation_extend: { space: POD },
  rotation_set_turn_length: { space: POD, repo: REPO, turn_days: 14 },
  pod_review_ask: { space: POD, pr: "pr-a-open" },
  pod_review_take: { space: POD, request: "req-b-open" },
  pod_review_finish: { space: POD, request: "req-b-open", outcome: "Looks good" },
  pod_review_release: { space: POD, request: "req-b-open" },
  pod_review_withdraw: { space: POD, request: "req-b-open" },
};

/** The tools that do not take a pod id: their answers are the caller's own rows only. */
export const NO_SPACE_TOOLS = ["my_pods", "my_prs", "my_alerts"];

export interface Tokens {
  read: { id: string; token: string };
  write: { id: string; token: string };
}

export interface World {
  handle: SqliteDb;
  env: Env;
  at: string;
  people: { A: Person; B: Person; C: Person; D: Person; OUT: Person };
  tokens: { A: Tokens; B: Tokens; C: Tokens; D: Tokens; OUT: Tokens };
  /** One member's tokens, created on demand. */
  tokenFor: (person: Person, permission: "read" | "write") => Promise<{ id: string; token: string }>;
}

/** A timestamp `days` from now (negative = in the past), ISO 8601 with Z. */
export function daysFromNow(days: number, base = Date.now()): string {
  return new Date(base + days * 86_400_000).toISOString();
}

/**
 * The seeded world. `base` is the moment the fixture is drawn around; the Worker resolves its
 * own `now` from the real clock, so the fixture is built relative to the real clock too.
 */
export async function buildWorld(): Promise<World> {
  const handle = sqliteDb();
  for (const person of [A, B, C, D, OUT]) seedMember(handle, person);

  const now = Date.now();
  const at = new Date(now).toISOString();
  const raw = handle.raw;

  raw.prepare("INSERT INTO repos (id, owner, name, primary_language, is_private) VALUES (?, 'acme', 'rocket', 'TypeScript', 0)").run(REPO);
  raw.prepare("INSERT INTO repos (id, owner, name, primary_language, is_private) VALUES ('r-alpha', 'alpha', 'own', 'TypeScript', 0)").run();
  raw
    .prepare("INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES (?, ?, ?, 'ROCKET', ?)")
    .run(POD, POD_NAME, A.id, at);
  raw.prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES (?, ?, 'owner', ?)").run(POD, A.id, at);
  for (const person of [B, C, D]) {
    raw.prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)").run(POD, person.id, at);
  }
  for (const person of [A, B, C]) {
    raw.prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, ?, 1)").run(person.id, POD);
  }
  raw.prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, ?, 0)").run(D.id, POD);
  raw.prepare("INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES (?, ?, ?, ?)").run(POD, REPO, A.id, at);
  for (const number of [1, 2, 3]) {
    raw
      .prepare("INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at) VALUES (?, ?, ?, '[]', ?, ?)")
      .run(REPO, number, `Issue ${number}`, `https://github.com/acme/rocket/issues/${number}`, at);
  }

  const pr = raw.prepare(
    "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, reached_review, opened_at, merged_at, pr_url) " +
      "VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)",
  );
  pr.run("pr-a-merged", A.id, REPO, 10, "Alpha merged work", "merged", 1, daysFromNow(-10, now), daysFromNow(-9, now), "https://github.com/acme/rocket/pull/10");
  pr.run("pr-a-open", A.id, REPO, 15, "Alpha open work", "open", 1, daysFromNow(-1, now), null, "https://github.com/acme/rocket/pull/15");
  pr.run("pr-a-own", A.id, "r-alpha", 20, "Alpha own-repo work", "merged", 0, daysFromNow(-8, now), daysFromNow(-7, now), "https://github.com/alpha/own/pull/20");
  pr.run("pr-b-open", B.id, REPO, 11, "Beta open work", "open", 1, daysFromNow(-2, now), null, "https://github.com/acme/rocket/pull/11");
  pr.run("pr-b-second", B.id, REPO, 14, "Beta second work", "open", 1, daysFromNow(-1, now), null, "https://github.com/acme/rocket/pull/14");
  pr.run("pr-c-open", C.id, REPO, 12, "Gamma open work", "open", 1, daysFromNow(-3, now), null, "https://github.com/acme/rocket/pull/12");
  pr.run("pr-d-open", D.id, REPO, 13, "Delta private work", "open", 1, daysFromNow(-1, now), null, "https://github.com/acme/rocket/pull/13");

  raw
    .prepare(
      "INSERT INTO credit_entries (id, space_id, user_id, pr_id, merge_commit, points, rounds, earned, reason, week, created_at) " +
        "VALUES ('ce-a-earned', ?, ?, 'pr-a-merged', 'abc123', 5, 1, 4, 'earned', '2026-W50', ?)",
    )
    .run(POD, A.id, daysFromNow(-9, now));
  raw
    .prepare(
      "INSERT INTO credit_entries (id, space_id, user_id, pr_id, merge_commit, points, rounds, earned, reason, week, created_at) " +
        "VALUES ('ce-a-zero', ?, ?, 'pr-a-own', 'def456', 5, 0, 0, 'own_repo', '2026-W49', ?)",
    )
    .run(POD, A.id, daysFromNow(-7, now));
  raw
    .prepare(
      "INSERT INTO credit_entries (id, space_id, user_id, pr_id, merge_commit, points, rounds, earned, reason, week, created_at) " +
        "VALUES ('ce-d-earned', ?, ?, 'pr-d-open', NULL, 5, 0, 0, 'no_points', '2026-W50', ?)",
    )
    .run(POD, D.id, daysFromNow(-1, now));

  raw
    .prepare(
      "INSERT INTO alerts (id, user_id, type, dedup_key, message, created_at, delivery_status) " +
        "VALUES ('al-a-1', ?, 'needs_you', 'k-a-1', 'Alpha, a pull request needs you', ?, 'not_requested')",
    )
    .run(A.id, daysFromNow(-2, now));
  raw
    .prepare(
      "INSERT INTO alerts (id, user_id, type, dedup_key, message, created_at, delivery_status) " +
        "VALUES ('al-d-secret', ?, 'needs_you', 'k-d-1', 'delta secret alert', ?, 'not_requested')",
    )
    .run(D.id, daysFromNow(-1, now));

  // One live claim by beta on issue 2, for the claims list and the claim/release tools.
  raw
    .prepare(
      "INSERT INTO claims (id, space_id, repo_id, issue_number, user_id, state, pr_id, claimed_at, updated_at) " +
        "VALUES ('cl-b-1', ?, ?, 2, ?, 'claimed', NULL, ?, ?)",
    )
    .run(POD, REPO, B.id, daysFromNow(-1, now), daysFromNow(-1, now));

  for (const person of [A, B, C]) {
    raw
      .prepare("INSERT INTO rotation_members (space_id, user_id, opted_in, paused, updated_at) VALUES (?, ?, 1, 0, ?)")
      .run(POD, person.id, at);
  }
  // One offered turn, for beta, on the pod's only repository: the turn the agent journey accepts.
  raw
    .prepare(
      "INSERT INTO rotation_turns (id, space_id, repo_id, user_id, state, claim_id, offered_at, deadline_at) " +
        "VALUES ('t-b-offered', ?, ?, ?, 'offered', NULL, ?, ?)",
    )
    .run(POD, REPO, B.id, daysFromNow(-1, now), daysFromNow(6, now));

  // A request beta asked for (gamma can take it), and a finished review by alpha (+3 credits).
  raw
    .prepare(
      "INSERT INTO pod_review_requests (id, space_id, pr_id, requester_id, note, state, requested_at, lapse_at) " +
        "VALUES ('req-b-open', ?, 'pr-b-open', ?, 'Please check the maths', 'open', ?, ?)",
    )
    .run(POD, B.id, daysFromNow(-1, now), daysFromNow(6, now));
  raw
    .prepare(
      "INSERT INTO pod_review_requests (id, space_id, pr_id, requester_id, note, state, requested_at, lapse_at, reviewer_id, taken_at, done_at, outcome, closed_at) " +
        "VALUES ('req-c-done', ?, 'pr-c-open', ?, '', 'done', ?, ?, ?, ?, ?, 'Looks right to me', ?)",
    )
    .run(POD, C.id, daysFromNow(-5, now), daysFromNow(2, now), A.id, daysFromNow(-4, now), daysFromNow(-3, now), daysFromNow(-3, now));

  const env = m3Env(handle);
  const created = new Map<string, Tokens>();
  const tokenFor = async (person: Person, permission: "read" | "write") => {
    const made = await createToken(handle.db, person, { name: `${person.login} ${permission}`, permission }, at);
    return { id: made.id, token: made.token };
  };
  for (const [key, person] of Object.entries({ A, B, C, D, OUT }) as [keyof typeof A, Person][]) {
    created.set(key, {
      read: await tokenFor(person, "read"),
      write: await tokenFor(person, "write"),
    });
  }
  const tokens = Object.fromEntries([...created.entries()]) as Record<"A" | "B" | "C" | "D" | "OUT", Tokens>;

  return { handle, env, at, people: { A, B, C, D, OUT }, tokens, tokenFor };
}

/** One JSON-RPC call over POST /mcp, returning status and parsed body (null for an empty one). */
export async function rpc(
  env: Env,
  token: string | null,
  message: unknown,
  rawBody?: string,
): Promise<{ status: number; body: any; text: string }> {
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
  if (token !== null) headers.authorization = `Bearer ${token}`;
  const response = await worker.fetch(
    new Request("https://ossledger.test/mcp", {
      method: "POST",
      headers,
      body: rawBody ?? JSON.stringify(message),
    }),
    env,
  );
  const text = await response.text();
  let body: any = null;
  try {
    body = text === "" ? null : JSON.parse(text);
  } catch {
    body = { raw: text };
  }
  return { status: response.status, body, text };
}

/** Call one tool by name; returns the JSON-RPC envelope's `result` or `error`. */
export async function callTool(
  env: Env,
  token: string,
  name: string,
  args: unknown = {},
): Promise<{ result?: any; error?: { code: number; message: string }; body: any }> {
  const response = await rpc(env, token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  const body = response.body;
  return { result: body?.result, error: body?.error, body };
}

/** The structured content of a successful tool call, or the parsed text of a refusal. */
export function toolJson(result: any): any {
  return result?.structuredContent ?? JSON.parse(result?.content?.[0]?.text ?? "null");
}

/** A REST call as a member, through the real route table, using the member's session cookie. */
export async function restAs(
  handle: SqliteDb,
  person: Person | null,
  method: string,
  path: string,
  body?: unknown,
  token?: string,
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  else if (person !== null) headers.cookie = await (
    await import("./m3-helpers.ts")
  ).sessionCookie(handle, person.id);
  if (body !== undefined) headers["content-type"] = "application/json";
  if (method !== "GET" && token === undefined) headers.origin = "https://ossledger.test";
  const response = await worker.fetch(
    new Request(`https://ossledger.test${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    m3Env(handle),
  );
  const text = await response.text();
  let parsed: any = null;
  try {
    parsed = text === "" ? null : JSON.parse(text);
  } catch {
    parsed = { raw: text };
  }
  return { status: response.status, body: parsed };
}

/** A REST call as a member with a personal token (the MCP tool's own route, for parity). */
export async function restWithToken(
  handle: SqliteDb,
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  return restAs(handle, null, method, path, body, token);
}

/** Count rows in one table matching a where clause (no clause = every row). */
export function countRows(handle: SqliteDb, table: string, where = "", ...binds: unknown[]): number {
  const sql = `SELECT COUNT(*) AS n FROM ${table}${where === "" ? "" : ` WHERE ${where}`}`;
  const row = where === "" ? handle.raw.prepare(sql).get() : handle.raw.prepare(sql).get(...(binds as never[]));
  return Number((row as { n: number }).n);
}

/** Snapshot the rows of the tables a write tool may touch, for before/after comparison. */
export function snapshotTables(handle: SqliteDb, tables: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const table of tables) {
    const order = table === "rotation_repo_settings" ? "space_id, repo_id" : "1";
    const rows = handle.raw.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all() as Record<string, unknown>[];
    out[table] = JSON.stringify(rows);
  }
  return out;
}
