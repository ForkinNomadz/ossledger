import { createServer, type Server } from "node:http";
import worker from "../../src/index.ts";
import { sqliteDb, type SqliteDb } from "./sqlite-d1.ts";
import { m3Env, sessionCookie } from "./m3-helpers.ts";
import { sealForPod } from "../../src/crypto.ts";
import type { Env } from "../../src/env.ts";
import type { Db, DbStatement } from "../../src/d1.ts";

/**
 * Shared fixtures for the FEAT-PDC tests (D26, the pod's Discord channel): a pod with an owner,
 * a sharing member, a member who does not share, an outsider, a repository and one open,
 * confirmed pull request; a stand-in Discord served over a real socket; a counting database
 * that costs a batch as one query, the way D1 does.
 */

export const OWNER = { id: "u-owner", githubId: "1101", login: "alice" };
export const MEMBER = { id: "u-member", githubId: "1102", login: "bob" };
export const QUIET = { id: "u-quiet", githubId: "1103", login: "carol" };
export const OUTSIDER = { id: "u-outsider", githubId: "1104", login: "dave" };

export const ORIGIN = "https://ossledger.test";
export const NOW = "2026-12-15T02:00:00.000Z";

export interface PdcWorld {
  handle: SqliteDb;
  env: Env;
}

/** A pod (owner, a sharing member, a member who does not share, an outsider), a repo and one PR. */
export function pdcWorld(overrides: Partial<Env> = {}, options: { quietShares?: boolean } = {}): PdcWorld {
  const handle = sqliteDb();
  for (const member of [OWNER, MEMBER, QUIET, OUTSIDER]) {
    handle.raw
      .prepare("INSERT INTO users (id, github_id, login, created_at) VALUES (?, ?, ?, '2026-12-01T00:00:00.000Z')")
      .run(member.id, member.githubId, member.login);
  }
  handle.raw
    .prepare("INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('sp-1', 'Rocket Pod', ?, 'CODE1', '2026-12-01T00:00:00.000Z')")
    .run(OWNER.id);
  handle.raw
    .prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('sp-1', ?, 'owner', '2026-12-01T00:00:00.000Z')")
    .run(OWNER.id);
  handle.raw
    .prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('sp-1', ?, 'member', '2026-12-02T00:00:00.000Z')")
    .run(MEMBER.id);
  handle.raw
    .prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('sp-1', ?, 'member', '2026-12-03T00:00:00.000Z')")
    .run(QUIET.id);
  handle.raw.prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, 'sp-1', 1)").run(OWNER.id);
  handle.raw.prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, 'sp-1', 1)").run(MEMBER.id);
  handle.raw
    .prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, 'sp-1', ?)")
    .run(QUIET.id, options.quietShares === true ? 1 : 0);
  handle.raw.prepare("INSERT INTO repos (id, owner, name, primary_language) VALUES ('r-1', 'acme', 'rocket', 'Rust')").run();
  handle.raw
    .prepare("INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES ('sp-1', 'r-1', ?, '2026-12-01T00:00:00.000Z')")
    .run(OWNER.id);
  handle.raw
    .prepare("INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at) VALUES ('r-1', 5, 'An issue', '[]', 'https://github.com/acme/rocket/issues/5', '2026-12-01T00:00:00.000Z')")
    .run();
  handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, is_draft, confirmed, opened_at, pr_url) " +
        "VALUES ('pr-1', ?, 'r-1', 12, 'Fix the clock', 'open', 0, 1, '2026-12-01T00:00:00.000Z', 'https://github.com/acme/rocket/pull/12')",
    )
    .run(MEMBER.id);
  return { handle, env: m3Env(handle, overrides) };
}

/** Put a sealed channel row straight into the database, as the setup route would. */
export async function seedChannel(
  world: PdcWorld,
  url: string,
  options: {
    spaceId?: string;
    kinds?: Partial<{ rotation: boolean; review_asked: boolean; review_done: boolean; weekly: boolean }>;
    broken?: boolean;
  } = {},
): Promise<void> {
  const spaceId = options.spaceId ?? "sp-1";
  const sealed = await sealForPod(world.env, spaceId, url);
  const kinds = {
    rotation: options.kinds?.rotation ?? true,
    review_asked: options.kinds?.review_asked ?? true,
    review_done: options.kinds?.review_done ?? true,
    weekly: options.kinds?.weekly ?? true,
  };
  world.handle.raw
    .prepare(
      "INSERT INTO pod_channels (space_id, webhook_ciphertext, webhook_iv, key_id, post_rotation, post_review_asked, " +
        "post_review_done, post_weekly, broken, broken_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      spaceId,
      sealed.ciphertext,
      sealed.iv,
      sealed.key_id,
      kinds.rotation ? 1 : 0,
      kinds.review_asked ? 1 : 0,
      kinds.review_done ? 1 : 0,
      kinds.weekly ? 1 : 0,
      options.broken === true ? 1 : 0,
      options.broken === true ? NOW : null,
      NOW,
    );
}

/** Call a route as one member with a real session cookie. */
export async function call(
  world: PdcWorld,
  path: string,
  options: { method?: string; userId?: string; body?: unknown; env?: Env } = {},
): Promise<{ status: number; body: any; text: string; headers: Headers }> {
  const cookie = await sessionCookie(world.handle, options.userId ?? OWNER.id);
  const response = await worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method: options.method ?? "GET",
      headers: { cookie, origin: ORIGIN, "content-type": "application/json" },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    }),
    options.env ?? world.env,
  );
  const text = await response.text();
  return { status: response.status, body: text === "" ? null : JSON.parse(text), text, headers: response.headers };
}

/* --------------------------------------------------------------------------- */
/* A stand-in Discord over a real socket                                       */
/* --------------------------------------------------------------------------- */

export interface FakeDiscord {
  /** What it is and where. */
  base: string;
  /** The webhook base a channel row must start with for checkWebhook to accept it. */
  webhookBase: string;
  /** Every request it received, in order. */
  requests: { url: string; method: string; body: string; headers: Headers }[];
  /** Set the answer for the next posts. */
  setReply: (reply: (url: string) => { status: number; headers?: Record<string, string>; body?: string }) => void;
  close: () => Promise<void>;
}

async function listen(server: Server): Promise<{ base: string; close: () => Promise<void> }> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return {
    base: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** A real HTTP server that answers like a Discord webhook, recording every request. */
export async function fakeDiscord(): Promise<FakeDiscord> {
  const requests: FakeDiscord["requests"] = [];
  let reply: (url: string) => { status: number; headers?: Record<string, string>; body?: string } = () => ({ status: 204 });

  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += String(chunk);
    });
    request.on("end", () => {
      requests.push({ url: request.url ?? "", method: request.method ?? "POST", body, headers: new Headers(request.headers as Record<string, string>) });
      const answer = reply(request.url ?? "");
      response.writeHead(answer.status, { "content-type": "application/json", ...(answer.headers ?? {}) });
      response.end(answer.status === 204 ? "" : (answer.body ?? "{}"));
    });
  });

  const running = await listen(server);
  return {
    base: running.base,
    webhookBase: `${running.base}/api/webhooks`,
    requests,
    setReply: (next) => {
      reply = next;
    },
    close: running.close,
  };
}

/** The webhook URL a seeded channel uses with a stand-in Discord. */
export function webhookUrl(discord: FakeDiscord, id = "9876", token = "secret-token-value"): string {
  return `${discord.webhookBase}/${id}/${token}`;
}

/* --------------------------------------------------------------------------- */
/* A counting database: one query per statement, one per batch                 */
/* --------------------------------------------------------------------------- */

export function countedDb(handle: SqliteDb): { db: Db; queries: () => number; reset: () => void } {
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
