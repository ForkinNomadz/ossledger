import { json, jsonError } from "./http.ts";
import { githubApiBase } from "./hosts.ts";
import type { Env } from "./env.ts";
import type { Member, SyncChunkResult } from "./sync.ts";
import { GithubUnauthorizedError, newBudget, createGithubClient, readTokenScopes } from "./github.ts";
import { runSyncChunk, syncProgress } from "./sync.ts";
import { computeMetrics, type GroupBy, type Window } from "./metrics.ts";
import { isPrListState, listPrs } from "./prlist.ts";
import {
  loadPrs,
  overview,
  prDetail,
  prsResponse,
  stats,
  syncView,
  type Group,
  type SortKey,
} from "./dashboard.ts";
import { clearHide, setHide, type HideMode } from "./hide.ts";
import { readMemberToken } from "./oauth.ts";
// lane B / M5: the member's own follow-up threshold, the shared "reconnect GitHub" rule, and
// delivery of anything the chunk raised.
import { deliverPending, followUpDays, raiseReconnectAlert } from "./alerts.ts";

/**
 * The M2 API handlers. Every handler receives an already-resolved member: identity
 * resolution (and its dev-only refusal) happens once, in src/index.ts, before a
 * handler runs. That keeps the scope seam in one place for M3 to replace.
 */

export interface HandlerContext {
  request: Request;
  env: Env;
  url: URL;
  member: Member;
  now: string;
}

/** The tech-spec per-run GitHub call budget (docs/tech-spec.md, "Sync budget"). */
export const SYNC_CALL_BUDGET = 10;

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 500;

function parseLimit(url: URL): number {
  const raw = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
  if (!Number.isFinite(raw) || raw < 1) return DEFAULT_LIMIT;
  return Math.min(raw, MAX_LIMIT);
}

function parseOffset(url: URL): number {
  const raw = Number.parseInt(url.searchParams.get("offset") ?? "", 10);
  if (!Number.isFinite(raw) || raw < 0) return 0;
  return raw;
}

/**
 * The token's scopes are read once per isolate, before the token is used for
 * anything (docs/tech-spec.md: a token whose X-OAuth-Scopes is non-empty is
 * refused). The check itself is an outbound call and is counted in the run budget.
 */
interface ScopeResult {
  ok: boolean;
  scopes: string[];
  headerPresent: boolean;
}

let scopeCache: (ScopeResult & { auth: string }) | null = null;

async function tokenIsUnscoped(
  auth: string,
  base: string,
  budget: ReturnType<typeof newBudget>,
): Promise<ScopeResult> {
  if (scopeCache !== null && scopeCache.auth === auth) {
    const { ok, scopes, headerPresent } = scopeCache;
    return { ok, scopes, headerPresent };
  }
  const client = createGithubClient({ base, token: auth, budget });
  const check = await readTokenScopes(client);
  scopeCache = { auth, ...check };
  return check;
}

/**
 * The scope rule, as one decision over three facts.
 *
 * OAuth tokens always send `X-OAuth-Scopes`: present-and-empty is the only acceptable
 * production answer, and any listed scope is refused. A fine-grained personal access
 * token sends no header at all, so its scopes cannot be read; production must not read
 * that absence as "no scopes", while the development harness (which is where the owner's
 * live-test token lives) may.
 */
export function scopeRefusal(
  scopes: { ok: boolean; scopes: string[]; headerPresent: boolean },
  environment: string,
): { error: string; scopes?: string[]; detail?: string } | null {
  if (!scopes.ok) return { error: "token_has_scopes", scopes: scopes.scopes };
  if (!scopes.headerPresent && environment !== "development") {
    return {
      error: "token_scopes_unknown",
      detail:
        "this token sends no X-OAuth-Scopes header, so its scopes cannot be read; " +
        "production expects an OAuth token whose header is present and empty",
    };
  }
  return null;
}

export async function syncPost(ctx: HandlerContext): Promise<Response> {
  const base = githubApiBase(ctx.env);

  // M3: the member's own stored token is what a sync runs on. The M2 bridge (a token in the
  // environment) is honoured only in development and only when the member has none, so the
  // local fixtures keep working while a deployed instance has no fallback at all.
  const stored = await readMemberToken(ctx.env, ctx.env.DB, ctx.member.id);
  let auth = "";
  if (stored !== null) {
    if (stored.status !== "valid") {
      return json(
        409,
        { error: "github_token_invalid", detail: "The stored GitHub token is marked invalid. Reconnect GitHub." },
        { "cache-control": "no-store" },
      );
    }
    auth = stored.token;
  } else if (ctx.env.ENVIRONMENT === "development") {
    auth = (ctx.env.OSSLEDGER_TEST_GITHUB_TOKEN ?? "").trim();
  }

  if (auth === "") {
    return json(
      409,
      {
        error: "github_token_missing",
        detail: "This member has no GitHub token. Sign in with GitHub to connect one.",
      },
      { "cache-control": "no-store" },
    );
  }

  const budget = newBudget(SYNC_CALL_BUDGET);

  let scopes: ScopeResult;
  try {
    scopes = await tokenIsUnscoped(auth, base, budget);
  } catch (error) {
    // A 401 on the probe is the same fact as a 401 in the middle of a chunk: this member's
    // token is dead. It takes the same path - marked invalid, one alert, the page's banner -
    // rather than being reported as "GitHub is unreachable", which would be wrong and would
    // leave the member pressing a button that cannot work (A14).
    if (error instanceof GithubUnauthorizedError) {
      await markTokenInvalid(ctx.env, ctx.member.id, ctx.now);
      await raiseReconnectAlert(ctx.env, ctx.member, ctx.now);
      return json(
        409,
        { error: "github_token_invalid", detail: "GitHub no longer accepts this member's token. Sign in again." },
        { "cache-control": "no-store" },
      );
    }
    return json(
      502,
      { error: "github_unreachable", detail: error instanceof Error ? error.message : String(error) },
      { "cache-control": "no-store" },
    );
  }

  const refusal = scopeRefusal(scopes, ctx.env.ENVIRONMENT);
  if (refusal !== null) {
    // Refused outright: the token is never used for a data call, never logged and never
    // written to the database.
    return json(403, refusal, { "cache-control": "no-store" });
  }

  const client = createGithubClient({ base, token: auth, budget });
  const result: SyncChunkResult = await runSyncChunk({
    db: ctx.env.DB,
    github: client,
    member: ctx.member,
    now: () => ctx.now,
  });

  if (result.status === "token_invalid") {
    // A14: GitHub answered 401 mid-chunk. The token is marked invalid once, the member's
    // sync stops (the cursor is where it was), one "reconnect GitHub" alert is raised, and
    // the dashboard shows the banner - because the token's status is what the banner reads.
    // Other members are untouched: the token row is theirs alone.
    await markTokenInvalid(ctx.env, ctx.member.id, ctx.now);
    await raiseReconnectAlert(ctx.env, ctx.member, ctx.now);
  }

  // ---- lane B / M5: deliver anything this chunk raised -----------------------
  // A chunk can discover a review, a maintainer comment or a close, and each writes an alert
  // row. Delivery is opt-in; a member who never opted in gets one query that finds nothing,
  // and their history stays complete either way (A6). This is the member's own press, so it
  // never touches anyone else's rows.
  await deliverPending(ctx.env, ctx.member.id, ctx.now).catch(() => undefined);
  // ---- end lane B / M5 -------------------------------------------------------

  return json(200, result, { "cache-control": "no-store" });
}

/**
 * Mark the member's stored token invalid. Does nothing when there is no stored token (the
 * development bridge, which has none by design).
 */
async function markTokenInvalid(env: Env, userId: string, now: string): Promise<void> {
  await env.DB.prepare(
    "UPDATE tokens SET status = 'invalid', last_verified_at = ? WHERE user_id = ? AND status = 'valid'",
  )
    .bind(now, userId)
    .run();
}

/**
 * One "reconnect GitHub" alert, deduplicated on the token's creation time (tech-spec, the
 * alerts table), so a member whose token stays dead gets one alert, not one per tick.
 *
 * M5 moved the implementation to src/alerts.ts so the nightly check-runs sweep can raise the
 * same alert without a second copy of the rule; this call site is unchanged.
 */

/**
 * The sync status the dashboard reads: the same progress the M2 route returned, plus
 * the state the banner and the Sync button need (never / importing / ok / failed) and
 * the label for the progress bar. Derived on the server so the button cannot invent a
 * percentage of its own.
 */
export async function syncGet(ctx: HandlerContext): Promise<Response> {
  const progress = await syncProgress(ctx.env.DB, ctx.member);
  return json(200, syncView(progress), { "cache-control": "no-store" });
}

export async function metricsGet(ctx: HandlerContext): Promise<Response> {
  const groupParam = ctx.url.searchParams.get("group") ?? "repo";
  const windowParam = ctx.url.searchParams.get("window") ?? "30d";

  if (groupParam !== "repo" && groupParam !== "language") {
    return jsonError(400, "invalid_group");
  }
  if (windowParam !== "30d" && windowParam !== "90d" && windowParam !== "all") {
    return jsonError(400, "invalid_window");
  }

  const result = await computeMetrics(
    ctx.env.DB,
    ctx.member,
    groupParam as GroupBy,
    windowParam as Window,
    new Date(ctx.now),
  );
  return json(200, result, { "cache-control": "no-store" });
}

export async function prlistGet(ctx: HandlerContext): Promise<Response> {
  const state = ctx.url.searchParams.get("state") ?? "open";
  if (!isPrListState(state)) return jsonError(400, "invalid_state");

  const rows = await listPrs(ctx.env.DB, ctx.member, state, parseLimit(ctx.url), parseOffset(ctx.url));
  return json(200, { state, prs: rows }, { "cache-control": "no-store" });
}

interface ContributionBody {
  repo?: unknown;
  number?: unknown;
  title?: unknown;
  url?: unknown;
  opened_at?: unknown;
}

function badRequest(code: string): Response {
  return jsonError(400, code);
}

/**
 * POST /contributions - record a PR at raise time.
 *
 * The row is always created unconfirmed (docs/tech-spec.md: a posted PR authored by
 * someone else stays confirmed=0 and counts toward nothing). The sync confirms it
 * only when GitHub reports the member's numeric id as the author.
 *
 * The repo must already be known from a sync: this route never calls GitHub, so it
 * cannot spend the sync budget or be used to make the Worker fetch arbitrary URLs.
 */
export async function contributionsPost(ctx: HandlerContext): Promise<Response> {
  let body: ContributionBody;
  try {
    body = (await ctx.request.json()) as ContributionBody;
  } catch {
    return badRequest("invalid_json");
  }

  const repo = typeof body.repo === "string" ? body.repo.trim() : "";
  const number = typeof body.number === "number" ? Math.trunc(body.number) : Number.NaN;
  const title = typeof body.title === "string" ? body.title : "";
  const url = typeof body.url === "string" ? body.url : "";
  const openedAt = typeof body.opened_at === "string" ? body.opened_at : ctx.now;

  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return badRequest("invalid_repo");
  if (!Number.isFinite(number) || number < 1) return badRequest("invalid_number");
  if (title === "" || title.length > 512) return badRequest("invalid_title");
  if (!/^https:\/\/[^\s]+$/.test(url) || url.length > 2048) return badRequest("invalid_url");
  if (Number.isNaN(Date.parse(openedAt))) return badRequest("invalid_opened_at");

  const [owner = "", name = ""] = repo.split("/");
  const repoRow = await ctx.env.DB
    .prepare("SELECT id FROM repos WHERE owner = ? AND name = ?")
    .bind(owner, name)
    .first<{ id: string }>();
  if (repoRow === null) {
    return json(
      409,
      { error: "repo_not_tracked", detail: "Sync first: repos are keyed on GitHub's numeric id." },
      { "cache-control": "no-store" },
    );
  }

  const existing = await ctx.env.DB
    .prepare(
      "SELECT id, number, title, state, confirmed, pr_url, opened_at FROM pull_requests " +
        "WHERE repo_id = ? AND number = ?",
    )
    .bind(repoRow.id, number)
    .first<{
      id: string;
      number: number;
      title: string;
      state: string;
      confirmed: number;
      pr_url: string;
      opened_at: string;
    }>();

  if (existing !== null) {
    return json(200, { pr: existing, created: false }, { "cache-control": "no-store" });
  }

  const id = crypto.randomUUID();
  await ctx.env.DB.prepare(
    "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, is_draft, confirmed, " +
      "self_merged_own_repo, reached_review, opened_at, closed_at, merged_at, base_branch, pr_url, final_synced_at) " +
      "VALUES (?, ?, ?, ?, ?, 'open', 0, 0, 0, 0, ?, NULL, NULL, NULL, ?, NULL)",
  )
    .bind(id, ctx.member.id, repoRow.id, number, title, openedAt, url)
    .run();

  return json(
    201,
    {
      pr: {
        id,
        number,
        title,
        state: "open",
        confirmed: 0,
        pr_url: url,
        opened_at: openedAt,
      },
      created: true,
    },
    { "cache-control": "no-store" },
  );
}

export const CONTRIBUTIONS_SQL =
  "SELECT p.id, p.number, p.title, p.state, p.confirmed, p.reached_review, p.opened_at, p.merged_at, " +
  "p.pr_url, r.owner || '/' || r.name AS repo FROM pull_requests p JOIN repos r ON r.id = p.repo_id " +
  "WHERE p.user_id = ? ORDER BY p.opened_at DESC, p.id DESC LIMIT ? OFFSET ?";

export async function contributionsGet(ctx: HandlerContext): Promise<Response> {
  const rows = (
    await ctx.env.DB.prepare(CONTRIBUTIONS_SQL)
      .bind(ctx.member.id, parseLimit(ctx.url), parseOffset(ctx.url))
      .all<Record<string, unknown>>()
  ).results;

  return json(200, { contributions: rows }, { "cache-control": "no-store" });
}

/* ---------------------------------------------------------------------------- */
/* M2u: the dashboard read models and the two per-member hide actions (D22)      */
/* ---------------------------------------------------------------------------- */

const PAGE_SIZE = 25;
// One request can carry up to eight "Show 25 more" presses. A member has at most 1,000
// pull requests (GitHub's search cap), so a list group can never exceed this.
const MAX_PAGE_SIZE = 500;

const PR_GROUPS: readonly Group[] = ["needs", "waiting", "own", "finished", "hidden"];
const PR_SORTS: readonly SortKey[] = ["blocking", "wait", "recent", "repo", "newest"];

function isGroup(value: string): value is Group {
  return (PR_GROUPS as readonly string[]).includes(value);
}

function isSort(value: string): value is SortKey {
  return (PR_SORTS as readonly string[]).includes(value);
}

function parsePageLimit(url: URL): number {
  const raw = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
  if (!Number.isFinite(raw) || raw < 1) return PAGE_SIZE;
  return Math.min(raw, MAX_PAGE_SIZE);
}

/** GET /api/v1/overview - every figure on the Overview page. */
export async function overviewGet(ctx: HandlerContext): Promise<Response> {
  return json(200, await overview(ctx.env.DB, ctx.member, ctx.now), { "cache-control": "no-store" });
}

/** GET /api/v1/stats - every figure and series on the Stats page. */
export async function statsGet(ctx: HandlerContext): Promise<Response> {
  return json(200, await stats(ctx.env.DB, ctx.member, ctx.now), { "cache-control": "no-store" });
}

/**
 * GET /api/v1/prs - one group of the Pull requests page.
 *
 * Grouping, the group counts, filtering, sorting and paging all happen on the server,
 * so "Showing 25 of 41" and the row order are the same answer the API would give to
 * anyone asking. Unknown parameters are refused rather than ignored: a typo in `group`
 * would otherwise silently show a different list.
 */
export async function prsGet(ctx: HandlerContext): Promise<Response> {
  const params = ctx.url.searchParams;
  const groupParam = params.get("group") ?? "needs";
  if (!isGroup(groupParam)) return jsonError(400, "invalid_group");

  const sortParam = params.get("sort");
  if (sortParam !== null && !isSort(sortParam)) return jsonError(400, "invalid_sort");

  const outcomeParam = params.get("outcome") ?? "";
  if (outcomeParam !== "" && outcomeParam !== "merged" && outcomeParam !== "closed") {
    return jsonError(400, "invalid_outcome");
  }

  const q = (params.get("q") ?? "").slice(0, 200);
  const onlyLong = params.get("long") === "1";

  const loaded = await loadPrs(ctx.env.DB, ctx.member, ctx.now);
  // lane B / M5: the threshold is the member's own setting (D22), not the default; the value
  // itself is read by one function so the list and the drawer cannot disagree.
  const response = prsResponse(
    loaded,
    {
      group: groupParam,
      sort: sortParam === null ? null : (sortParam as SortKey),
      q,
      outcome: outcomeParam,
      onlyLong,
      limit: parsePageLimit(ctx.url),
      offset: parseOffset(ctx.url),
    },
    { now: ctx.now, followUpDays: await followUpDays(ctx.env.DB, ctx.member.id) },
  );

  return json(200, response, { "cache-control": "no-store" });
}

/** GET /api/v1/prs/detail?id= - the drawer: the row, why it is waiting, its events. */
export async function prDetailGet(ctx: HandlerContext): Promise<Response> {
  const id = (ctx.url.searchParams.get("id") ?? "").trim();
  if (id === "") return jsonError(400, "missing_id");

  const detail = await prDetail(ctx.env.DB, ctx.member, id, {
    now: ctx.now,
    followUpDays: await followUpDays(ctx.env.DB, ctx.member.id),
  });
  if (detail === null) return jsonError(404, "not_found");
  return json(200, detail, { "cache-control": "no-store" });
}

interface HideBody {
  id?: unknown;
}

async function readHideBody(request: Request): Promise<string | null> {
  let body: HideBody;
  try {
    body = (await request.json()) as HideBody;
  } catch {
    return null;
  }
  const id = typeof body.id === "string" ? body.id.trim() : "";
  return id === "" ? null : id;
}

/**
 * The three hide actions. They share one shape: the caller's own pull request only,
 * and a pull request that is not theirs is answered "not found" rather than
 * "forbidden", because whether someone else's pull request exists is not their
 * business (the same rule the M2 routes follow).
 */
async function applyHide(ctx: HandlerContext, mode: HideMode | "restore"): Promise<Response> {
  const id = await readHideBody(ctx.request);
  if (id === null) return jsonError(400, "invalid_body");

  if (mode === "restore") {
    const cleared = await clearHide(ctx.env.DB, ctx.member, id);
    if (!cleared) return jsonError(404, "not_found");
    return json(200, { id, hidden: null }, { "cache-control": "no-store" });
  }

  const result = await setHide(ctx.env.DB, ctx.member, id, mode, ctx.now);
  if (!result.ok) return jsonError(404, "not_found");
  return json(
    200,
    { id, hidden: { mode: result.hide.mode, until: result.hide.until, hidden_at: result.hide.hidden_at } },
    { "cache-control": "no-store" },
  );
}

/** POST /api/v1/prs/snooze - hide one of the caller's pull requests for 3 days. */
export async function snoozePost(ctx: HandlerContext): Promise<Response> {
  return applyHide(ctx, "snoozed");
}

/** POST /api/v1/prs/handle - mark one of the caller's pull requests as handled. */
export async function handlePost(ctx: HandlerContext): Promise<Response> {
  return applyHide(ctx, "handled");
}

/** POST /api/v1/prs/restore - bring one back. */
export async function restorePost(ctx: HandlerContext): Promise<Response> {
  return applyHide(ctx, "restore");
}
