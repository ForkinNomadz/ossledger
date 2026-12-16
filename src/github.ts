import { GITHUB_USER_AGENT } from "./hosts.ts";
/**
 * The only module that talks to GitHub over HTTP, and the only place the per-run
 * call budget is spent (docs/tech-spec.md, "Sync budget": at most 10 GitHub calls
 * per run, timeline, search and check-run calls all inside the same 10).
 *
 * Every outbound call counts, including retries and pagination: the budget is
 * decremented before the request is made, not after a successful one, so a run of
 * failures cannot quietly spend more than a run of successes.
 */

export class BudgetExhaustedError extends Error {
  constructor(limit: number) {
    super(`github call budget exhausted after ${limit} calls`);
    this.name = "BudgetExhaustedError";
  }
}

/** 401: the member's token is dead. The caller marks it invalid and stops the member's sync. */
export class GithubUnauthorizedError extends Error {
  constructor() {
    super("github answered 401");
    this.name = "GithubUnauthorizedError";
  }
}

/** 429, or a 403 that carries the rate-limit shape. The caller stops the chunk and keeps the cursor. */
export class GithubRateLimitedError extends Error {
  readonly resetAt: string | null;

  constructor(resetAt: string | null) {
    super("github rate limit reached");
    this.name = "GithubRateLimitedError";
    this.resetAt = resetAt;
  }
}

/**
 * A URL that is not on the configured API origin. The token is never sent to it: the
 * check happens before any request is made. This is the guard that keeps a member's
 * credential inside GitHub once M3 puts real tokens through this client.
 */
export class GithubCrossOriginError extends Error {
  readonly target: string;

  constructor(target: string, origin: string) {
    super(`refusing a request to ${target}: not on the GitHub API origin ${origin}`);
    this.name = "GithubCrossOriginError";
    this.target = target;
  }
}

/**
 * A redirect whose destination cannot be read. Workers answers `redirect: "manual"`
 * with an opaque response (status 0, no headers), so a same-origin hop cannot always
 * be followed in the runtime. The caller re-resolves the resource by id instead of
 * guessing, and the token is never sent anywhere it cannot be checked.
 */
export class GithubOpaqueRedirectError extends Error {
  readonly from: string;

  constructor(from: string) {
    super(`github redirected ${from} and the destination cannot be inspected`);
    this.name = "GithubOpaqueRedirectError";
    this.from = from;
  }
}

/** Any other non-2xx, or a network failure after the retry. */
export class GithubRequestError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "GithubRequestError";
    this.status = status;
  }
}

export interface CallBudget {
  readonly limit: number;
  used: number;
}

export function newBudget(limit = 10): CallBudget {
  return { limit, used: 0 };
}

export interface GithubResponse {
  status: number;
  body: unknown;
  /** The URL GitHub ended on: a rename or transfer shows up as a redirect (302 -> new path). */
  finalUrl: string;
  /** The `Link` header's rel="next" target, or null on the last page. */
  nextUrl: string | null;
  scopes: string | null;
}

export interface GithubClient {
  readonly budget: CallBudget;
  get(path: string): Promise<GithubResponse>;
  /** GraphQL and any other JSON POST. Same origin, redirect and budget rules as `get`. */
  post(path: string, payload: unknown): Promise<GithubResponse>;
  /** Create-or-update calls such as the contents API, which GitHub only accepts as PUT. */
  put(path: string, payload: unknown): Promise<GithubResponse>;
  calls(): number;
}

export interface ClientOptions {
  base: string;
  token: string;
  budget: CallBudget;
  fetchImpl?: typeof fetch;
  /** Retries after the first attempt. Each attempt costs a call. */
  retries?: number;
  /** Injected so tests can prove the client does not sleep for real. */
  sleep?: (ms: number) => Promise<void>;
}

const RETRY_DELAY_MS = 250;

function parseNextLink(linkHeader: string | null): string | null {
  if (linkHeader === null || linkHeader === "") return null;
  for (const part of linkHeader.split(",")) {
    const match = /<([^>]+)>\s*;\s*rel="?next"?/.exec(part);
    if (match !== null && match[1] !== undefined) return match[1];
  }
  return null;
}

function isRateLimited(status: number, body: unknown): boolean {
  if (status === 429) return true;
  if (status !== 403) return false;
  const message = typeof body === "object" && body !== null ? (body as { message?: unknown }).message : "";
  return typeof message === "string" && /rate limit/i.test(message);
}

export function createGithubClient(options: ClientOptions): GithubClient {
  const fetcher = options.fetchImpl ?? fetch;
  const retries = options.retries ?? 1;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const base = options.base.replace(/\/+$/, "");
  const apiOrigin = new URL(base).origin;
  /** Redirects a single call may follow. Each hop costs a call. */
  const maxRedirects = 3;
  const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

  function sameOrigin(url: string): boolean {
    try {
      return new URL(url).origin === apiOrigin;
    } catch {
      return false;
    }
  }

  async function attempt(
    url: string,
    method: "GET" | "POST" | "PUT",
    headers: Record<string, string>,
    body: string | null,
  ): Promise<Response> {
    if (options.budget.used >= options.budget.limit) {
      throw new BudgetExhaustedError(options.budget.limit);
    }
    // Counted before the request: a call that fails still spent a call, and a GraphQL
    // call counts exactly like a REST one.
    options.budget.used += 1;
    // `manual`: the platform must not follow a redirect on our behalf, because it
    // would send the Authorization header to wherever the Location points.
    return fetcher(url, {
      method,
      headers,
      ...(body === null ? {} : { body }),
      redirect: "manual",
    });
  }

  /**
   * One request, with the same rules for every transport: same origin only, redirects
   * followed by hand and only within the origin, each hop counted as a call.
   */
  async function request(
    method: "GET" | "POST" | "PUT",
    path: string,
    payload: unknown,
  ): Promise<GithubResponse> {
    const first = path.startsWith("http") ? path : `${base}${path}`;
    // The token only ever goes to the configured API origin: checked on the URL we were
    // handed, before any request, and again on every redirect.
    if (!sameOrigin(first)) throw new GithubCrossOriginError(first, apiOrigin);

    const headers: Record<string, string> = {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": GITHUB_USER_AGENT,
    };
    if (options.token !== "") headers["authorization"] = `Bearer ${options.token}`;
    const body = payload === undefined ? null : JSON.stringify(payload);
    if (body !== null) headers["content-type"] = "application/json";

    let url = first;
    let hops = 0;
    let lastError = "";
    for (let tries = 0; tries <= retries; tries += 1) {
      let response: Response;
      try {
        response = await attempt(url, method, headers, body);
      } catch (error) {
        if (error instanceof BudgetExhaustedError) throw error;
        lastError = error instanceof Error ? error.message : String(error);
        if (tries < retries) {
          await sleep(RETRY_DELAY_MS);
          continue;
        }
        throw new GithubRequestError(0, `network error: ${lastError}`);
      }

      // A redirect we cannot read (Workers: opaque, status 0 and no headers) is not
      // followed blind. The caller re-resolves by id; the token stays put.
      const opaqueType = (response as { type?: string }).type === "opaqueredirect";
      if (opaqueType || response.status === 0) throw new GithubOpaqueRedirectError(url);

      if (REDIRECT_STATUSES.has(response.status)) {
        const location = response.headers.get("location");
        if (location === null || location === "") throw new GithubOpaqueRedirectError(url);
        const next = new URL(location, url).toString();
        if (!sameOrigin(next)) throw new GithubCrossOriginError(next, apiOrigin);
        if (hops >= maxRedirects) {
          throw new GithubRequestError(response.status, `too many redirects from ${first}`);
        }
        // The hop costs a call, like any other request, and does not consume a retry.
        hops += 1;
        tries -= 1;
        url = next;
        continue;
      }

      if (response.status === 401) throw new GithubUnauthorizedError();
      if (response.status >= 500 && tries < retries) {
        await sleep(RETRY_DELAY_MS);
        continue;
      }

      const text = await response.text();
      let parsed: unknown = null;
      if (text !== "") {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = text;
        }
      }

      if (isRateLimited(response.status, parsed)) {
        throw new GithubRateLimitedError(response.headers.get("x-ratelimit-reset"));
      }
      if (!response.ok) {
        throw new GithubRequestError(response.status, `github answered ${response.status} for ${url}`);
      }

      // GraphQL answers 200 with an `errors` array; a partial answer is not an answer.
      const graphqlErrors = (parsed as { errors?: unknown } | null)?.errors;
      if (Array.isArray(graphqlErrors) && graphqlErrors.length > 0) {
        const firstMessage = (graphqlErrors[0] as { message?: unknown }).message;
        throw new GithubRequestError(
          200,
          `graphql error: ${typeof firstMessage === "string" ? firstMessage : "unknown"}`,
        );
      }

      return {
        status: response.status,
        body: parsed,
        finalUrl: url,
        nextUrl: parseNextLink(response.headers.get("link")),
        scopes: response.headers.get("x-oauth-scopes"),
      };
    }

    throw new GithubRequestError(0, `network error: ${lastError}`);
  }

  return {
    budget: options.budget,
    calls() {
      return options.budget.used;
    },
    get(path: string): Promise<GithubResponse> {
      return request("GET", path, undefined);
    },
    post(path: string, payload: unknown): Promise<GithubResponse> {
      return request("POST", path, payload);
    },
    put(path: string, payload: unknown): Promise<GithubResponse> {
      return request("PUT", path, payload);
    },
  };
}

export interface ScopeCheck {
  ok: boolean;
  scopes: string[];
  /**
   * False when GitHub sent no X-OAuth-Scopes header at all. OAuth tokens always send
   * one (empty means no scopes); fine-grained personal access tokens send none, so a
   * missing header is a different fact and the caller has to treat it as one.
   */
  headerPresent: boolean;
}

/**
 * Read the token's scopes before it is used for anything (docs/tech-spec.md,
 * "Identity, sessions and roles": a token whose X-OAuth-Scopes is non-empty is
 * refused). `/rate_limit` is the cheapest endpoint that echoes the header.
 */
export async function readTokenScopes(client: GithubClient): Promise<ScopeCheck> {
  const response = await client.get("/rate_limit");
  const headerPresent = response.scopes !== null;
  const raw = response.scopes ?? "";
  const scopes = raw
    .split(",")
    .map((scope) => scope.trim())
    .filter((scope) => scope !== "");
  return { ok: scopes.length === 0, scopes, headerPresent };
}

/** Split a GitHub repo full name into owner and name; null when it is not one. */
export function splitFullName(fullName: string): { owner: string; name: string } | null {
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(fullName);
  if (match === null) return null;
  const owner = match[1];
  const name = match[2];
  if (owner === undefined || name === undefined) return null;
  return { owner, name };
}

/** "https://api.github.com/repos/owner/name" -> "owner/name". */
export function fullNameFromRepoUrl(repoUrl: string): string | null {
  const match = /\/repos\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/.exec(repoUrl);
  return match === null ? null : (match[1] ?? null);
}
