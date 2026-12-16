import { GITHUB_USER_AGENT, githubApiBase, githubWebBase } from "./hosts.ts";
import type { Env } from "./env.ts";
import type { Db } from "./d1.ts";
import { sealForMember } from "./crypto.ts";
import { checkState, clearedCookie, cookie, createSession, ensureUser, issueState, SESSION_COOKIE, STATE_COOKIE } from "./session.ts";

/**
 * GitHub sign-in, asking for no permissions (D14, tech-spec "Identity").
 *
 * Two requests, both in the browser:
 *   GET /oauth/github/start     sets a state nonce in a cookie, redirects to GitHub with
 *                               `scope=` EMPTY and `state=<nonce>`
 *   GET /oauth/github/callback  checks the nonce, exchanges the code, refuses a token that
 *                               came back with any scope, stores it sealed, opens a session
 *
 * Nothing here can write to GitHub: the token the API asks for has no scopes, so it can do
 * what an anonymous visitor can do and nothing more. If GitHub ever returns a token with a
 * scope on it, that token is discarded and never stored (A3).
 *
 * A failure redirects back to the signed-out page with a code, and the page prints the
 * sentence for that code. The API never puts the code, the token or any GitHub message in a
 * location header it does not control.
 */

const SCOPES_REFUSED = "scopes_present";
/** The permissions the sign-in asks GitHub for: none. The OAuth URL carries this explicitly. */
export const REQUESTED_SCOPES = "";

/**
 * Where the OAuth endpoints live.
 *
 * `GITHUB_OAUTH_BASE` is honoured in development only, like `GITHUB_API_BASE` in the sync
 * client. Both carry credentials - the client secret on the exchange, the member's token on
 * the profile read - so a mis-set variable on a deployed instance would post them to another
 * host. A deployed instance talks to GitHub and nowhere else, whatever the vars say.
 */
function oauthBase(env: Env): string {
  return githubWebBase(env);
}

/** The API host for the profile read, held to the same rule. */
function apiBase(env: Env): string {
  return githubApiBase(env);
}

function redirectUri(env: Env, url: URL): string {
  const configured = (env.INSTANCE_URL ?? "").trim();
  const origin = configured === "" ? url.origin : configured.replace(/\/+$/, "");
  return `${origin}/oauth/github/callback`;
}

/**
 * GET /oauth/github/start
 * @param {{ request: Request, env: Env, url: URL, now: string }} ctx
 * @returns {Promise<Response>}
 */
export async function oauthStart(ctx: { request: Request; env: Env; url: URL; now: string }): Promise<Response> {
  const clientId = (ctx.env.OAUTH_CLIENT_ID ?? "").trim();
  // A browser arriving here is a person pressing "Sign in with GitHub". A bare 503 would be a
  // dead button with no explanation, so an unconfigured instance sends them back to the
  // signed-out page with a sentence it can read. (FR9 found this on a clean clone.)
  if (clientId === "") return failure(ctx.env, ctx.url, "not_configured");

  const { nonce } = issueState();
  const target = new URL(`${oauthBase(ctx.env)}/login/oauth/authorize`);
  target.searchParams.set("client_id", clientId);
  // The empty scope is the point, not an omission: it is written explicitly so a reader can
  // see that no permission is requested (A3 checks this string).
  target.searchParams.set("scope", REQUESTED_SCOPES);
  target.searchParams.set("state", nonce);
  target.searchParams.set("redirect_uri", redirectUri(ctx.env, ctx.url));
  target.searchParams.set("allow_signup", "true");

  return new Response(null, {
    status: 302,
    headers: {
      location: target.toString(),
      "set-cookie": cookie(STATE_COOKIE, nonce, { maxAgeSeconds: 600 }),
      "cache-control": "no-store",
    },
  });
}

/** Where a sign-in failure sends the browser; the page prints the sentence. */
function failure(env: Env, url: URL, code: string): Response {
  const configured = (env.INSTANCE_URL ?? "").trim();
  const back = new URL(configured !== "" ? configured : url.origin);
  back.pathname = "/";
  back.search = `?signin_error=${encodeURIComponent(code)}`;
  return new Response(null, {
    status: 302,
    headers: { location: back.toString(), "set-cookie": clearedCookie(STATE_COOKIE), "cache-control": "no-store" },
  });
}

interface TokenResponse {
  access_token?: unknown;
  scope?: unknown;
  error?: unknown;
}

/**
 * GET /oauth/github/callback
 * @param {{ request: Request, env: Env, url: URL, now: string }} ctx
 * @returns {Promise<Response>}
 */
export async function oauthCallback(ctx: {
  request: Request;
  env: Env;
  url: URL;
  now: string;
}): Promise<Response> {
  const { request, env, url, now } = ctx;
  const clientId = (env.OAUTH_CLIENT_ID ?? "").trim();
  const clientSecret = (env.OAUTH_CLIENT_SECRET ?? "").trim();
  if (clientId === "" || clientSecret === "") return failure(env, url, "not_configured");

  const state = url.searchParams.get("state") ?? "";
  if (!checkState(request, state)) return failure(env, url, "state_mismatch");

  const code = url.searchParams.get("code") ?? "";
  if (code === "") return failure(env, url, "code_missing");

  let accessToken = "";
  let scopes = "";
  try {
    const exchange = await fetch(`${oauthBase(env)}/login/oauth/access_token`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json", "user-agent": GITHUB_USER_AGENT },
      body: JSON.stringify({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: redirectUri(env, url),
      }),
    });
    scopes = (exchange.headers.get("x-oauth-scopes") ?? "").trim();
    const body = (await exchange.json()) as TokenResponse;
    if (typeof body.access_token !== "string" || body.access_token === "") {
      return failure(env, url, "exchange_failed");
    }
    accessToken = body.access_token;
    if (scopes === "" && typeof body.scope === "string") scopes = body.scope.trim();
  } catch {
    return failure(env, url, "exchange_failed");
  }

  // A token with any scope on it is refused and never stored. There is no partial use for a
  // permission we did not ask for.
  if (scopes !== "" && scopes.toLowerCase() !== "none") return failure(env, url, SCOPES_REFUSED);

  const profile = await githubUser(env, accessToken);
  if (profile === null) return failure(env, url, "profile_failed");

  const member = await ensureUser(env.DB, profile.id, profile.login, now);
  const sealed = await sealForMember(env, member.id, accessToken);
  await env.DB.prepare(
    "INSERT INTO tokens (user_id, ciphertext, iv, key_id, status, last_verified_at, created_at) " +
      "VALUES (?, ?, ?, ?, 'valid', ?, ?) " +
      "ON CONFLICT(user_id) DO UPDATE SET ciphertext = excluded.ciphertext, iv = excluded.iv, " +
      "key_id = excluded.key_id, status = 'valid', last_verified_at = excluded.last_verified_at",
  )
    .bind(member.id, sealed.ciphertext, sealed.iv, sealed.key_id, now, now)
    .run();

  const session = await createSession(env.DB, member.id, now);
  const configured = (env.INSTANCE_URL ?? "").trim();
  const back = new URL(configured !== "" ? configured : url.origin);
  back.pathname = "/";
  back.search = "";

  // Two cookies, two headers. A single comma-joined `set-cookie` value is parsed as one
  // malformed cookie by browsers, and the session is then dropped - which is exactly what a
  // browser run showed before this was split.
  const headers = new Headers({ location: back.toString(), "cache-control": "no-store" });
  headers.append("set-cookie", cookie(SESSION_COOKIE, session.id, { maxAgeSeconds: 30 * 86_400 }));
  headers.append("set-cookie", clearedCookie(STATE_COOKIE));
  return new Response(null, { status: 302, headers });
}

/**
 * GET /user on the API origin with the member's token. That call is also where a token that
 * has died would show it, but a fresh one cannot have.
 * @param {Env} env
 * @param {string} token
 * @returns {Promise<{ id: string, login: string } | null>}
 */
async function githubUser(env: Env, token: string): Promise<{ id: string; login: string } | null> {
  const base = apiBase(env);
  try {
    const response = await fetch(`${base}/user`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": GITHUB_USER_AGENT },
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { id?: unknown; login?: unknown };
    if (typeof body.id !== "number" || typeof body.login !== "string" || body.login === "") return null;
    return { id: String(body.id), login: body.login };
  } catch {
    return null;
  }
}

/**
 * The member's stored token, opened for their own row only. Null when there is none.
 * @param {Env} env
 * @param {Db} db
 * @param {string} userId
 * @returns {Promise<{ token: string, status: string, createdAt: string } | null>}
 */
export async function readMemberToken(
  env: Env,
  db: Db,
  userId: string,
): Promise<{ token: string; status: string; createdAt: string } | null> {
  const row = await db
    .prepare("SELECT ciphertext, iv, key_id, status, created_at FROM tokens WHERE user_id = ?")
    .bind(userId)
    .first<{ ciphertext: string; iv: string; key_id: string; status: string; created_at: string }>();
  if (row === null) return null;
  const { openForMember } = await import("./crypto.ts");
  try {
    const token = await openForMember(env, userId, row);
    return { token, status: row.status, createdAt: row.created_at };
  } catch {
    return { token: "", status: "invalid", createdAt: row.created_at };
  }
}
