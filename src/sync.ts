import { text as asString } from "./d1.ts";
import { affectedRows, type Db, type DbStatement } from "./d1.ts";
import {
  BudgetExhaustedError,
  GithubOpaqueRedirectError,
  GithubRateLimitedError,
  GithubRequestError,
  GithubUnauthorizedError,
  fullNameFromRepoUrl,
  splitFullName,
  type GithubClient,
} from "./github.ts";
import { fetchTimelinePage } from "./graphql-timeline.ts";
import { deriveMove } from "./whose-move.ts";
import type { PrEventRow } from "./timeline.ts";
// lane B / M5: the alert rules that fire off the timeline (review, maintainer comment, close).
import { raiseEventAlerts } from "./alerts.ts";

/**
 * The chunked, resumable sync (docs/tech-spec.md, "Sync").
 *
 * One chunk is one run. It spends at most the per-run GitHub call budget (10) and
 * the per-run D1 query budget (40, `DEFAULT_QUERY_BUDGET` below), then stops at a unit
 * boundary with its cursor saved, so the next run resumes exactly where this one stopped
 * (A16). The two figures are the ones this code enforces; D9's free-tier ceiling is 50 D1
 * queries per invocation, which 40 leaves headroom under, counted bookkeeping included.
 *
 * Both budgets are counted, because they bind at different times: discovery is
 * limited by GitHub calls, and the detail phase - two D1 queries per PR - is limited
 * by queries before it runs out of calls; both are counted.
 *
 * GitHub is the source of truth. Discovery runs at the start of every chunk, so a
 * PR that was merged, or merged and then reopened, is seen within one tick; the
 * detail phase re-derives review rounds and reached-review from the stored events.
 */

export interface Member {
  id: string;
  githubId: string;
  login: string;
}

export type SyncStatus = "ok" | "budget_exhausted" | "rate_limited" | "token_invalid" | "error";

export interface SyncChunkResult {
  status: SyncStatus;
  phase: "discover" | "detail";
  runId: string;
  githubCalls: number;
  /** GitHub's own rateLimit.cost for the GraphQL calls this run made. */
  graphqlCost: number;
  queries: number;
  inserted: { prs: number; events: number; repos: number };
  updated: { prs: number };
  /** True when this chunk finished a whole detail pass over the member's PRs. */
  passComplete: boolean;
  discoveryComplete: boolean;
  progress: { imported: number; total: number | null };
  error: string | null;
}

export interface SyncOptions {
  db: Db;
  github: GithubClient;
  member: Member;
  now: () => string;
  /**
   * D1 queries allowed in this run, bookkeeping included. The default is
   * `DEFAULT_QUERY_BUDGET` (40), under D9's free-tier ceiling of 50 per invocation.
   */
  queryBudget?: number;
}

interface DiscoverCursor {
  page: number;
  offset: number;
  complete: boolean;
  total: number | null;
  /** True when the member has more PRs than GitHub's search will return. */
  capped?: boolean;
}

interface DetailCursor {
  pr_id: string | null;
  page: number;
  /**
   * The moment the last completed pass ended. Open pull requests read at or before it are
   * due again, which is how a change on GitHub reaches the ledger - without a column that
   * says "never read" and a column that says "read this pass".
   */
  completed_at?: string;
  /** GraphQL `endCursor` for the PR being paged through. */
  cursor: string | null;
  after_id: string;
}

const DISCOVER_PAGE_SIZE = 100;
/** Items per discovery sub-chunk: one cursor write, one repo lookup, one batch. */
const DISCOVER_CHUNK = 25;
/**
 * Numbers per existing-row lookup. D1 refuses a statement with more than 100 bound
 * parameters; 90 numbers plus the user id leaves room to spare.
 */
const MAX_NUMBERS_PER_LOOKUP = 90;
/**
 * Re-scan work allowed in one run once the first pass is complete. One sub-chunk keeps the
 * change-detector cheap enough that the detail phase still runs every tick.
 */
const RESCAN_CHUNKS_PER_RUN = 1;
/**
 * GitHub's search API returns at most 1,000 results for a query (10 pages of 100),
 * whatever `total_count` says. A member past that is imported up to the cap and told
 * so on their sync status - never silently truncated.
 */
export const SEARCH_RESULT_CAP = 1000;
const DEFAULT_QUERY_BUDGET = 40;
/** Queries held back for the run's own bookkeeping (the closing UPDATE and the count). */
const BOOKKEEPING_QUERIES = 2;

/**
 * How much of a pull request's own description is kept (AUD-14).
 *
 * It is kept so a claim can be linked to the issue the description names ("fixes #12") without
 * a second GitHub call per claim, and so the credits fallback can read the same reference. A
 * reference is often at the end of a template rather than the first line, so a long body keeps
 * its head AND its tail; the middle of a very long description is what gets dropped.
 */
export const BODY_EXCERPT_CHARS = 2000;

/**
 * The excerpt of a description this ledger keeps, or null for an empty one.
 * @param {unknown} body
 * @returns {string | null}
 */
export function bodyExcerpt(body: unknown): string | null {
  if (typeof body !== "string") return null;
  const trimmed = body.trim();
  if (trimmed === "") return null;
  if (trimmed.length <= BODY_EXCERPT_CHARS) return trimmed;
  const head = Math.ceil((BODY_EXCERPT_CHARS - 1) * 0.6);
  const tail = BODY_EXCERPT_CHARS - 1 - head;
  // A single character stands in for the dropped middle and cannot be read as a reference.
  return `${trimmed.slice(0, head)} ${trimmed.slice(-tail)}`;
}

function parseDiscoverCursor(raw: string): DiscoverCursor {
  if (raw === "") return { page: 1, offset: 0, complete: false, total: null };
  try {
    const parsed = JSON.parse(raw) as Partial<DiscoverCursor>;
    return {
      page: typeof parsed.page === "number" && parsed.page > 0 ? parsed.page : 1,
      offset: typeof parsed.offset === "number" && parsed.offset > 0 ? parsed.offset : 0,
      complete: parsed.complete === true,
      total: typeof parsed.total === "number" ? parsed.total : null,
      capped: parsed.capped === true,
    };
  } catch {
    return { page: 1, offset: 0, complete: false, total: null };
  }
}

function parseDetailCursor(raw: string): DetailCursor {
  if (raw === "") return { pr_id: null, page: 1, cursor: null, after_id: "", completed_at: "" };
  try {
    const parsed = JSON.parse(raw) as Partial<DetailCursor>;
    return {
      pr_id: typeof parsed.pr_id === "string" && parsed.pr_id !== "" ? parsed.pr_id : null,
      page: typeof parsed.page === "number" && parsed.page > 0 ? parsed.page : 1,
      cursor: typeof parsed.cursor === "string" && parsed.cursor !== "" ? parsed.cursor : null,
      after_id: typeof parsed.after_id === "string" ? parsed.after_id : "",
      completed_at: typeof parsed.completed_at === "string" ? parsed.completed_at : "",
    };
  } catch {
    return { pr_id: null, page: 1, cursor: null, after_id: "", completed_at: "" };
  }
}

/** Thrown when a unit of work would take the run past its D1 query budget. */
export class QueryBudgetExhaustedError extends Error {
  constructor(limit: number) {
    super(`d1 query budget exhausted after ${limit} queries`);
    this.name = "QueryBudgetExhaustedError";
  }
}

export interface CountingDb {
  db: Db;
  used(): number;
  reserve(): number;
}

/**
 * Wrap a Db so D1 queries are counted the way the platform counts them: one query
 * per statement executed on its own, and one per `batch()` call however many
 * statements it carries (docs/tech-spec.md: "Writes go through db.batch(), which
 * counts as one query"). The engine checks at a unit boundary instead of stopping
 * mid-write, so the budget is never the reason a row is half-written.
 */
export function countingDb(inner: Db, limit: number): CountingDb {
  let used = 0;
  const spent = new WeakSet<object>();
  // `batch()` is handed the platform's own prepared statements, not our wrappers:
  // D1 validates the objects it is given, and a wrapper is not one of its own.
  const native = new WeakMap<object, DbStatement>();

  function spend(): void {
    // Checked before the increment, so a refused query is never counted as spent and
    // `used()` can never read above the limit. The (limit + 1)th attempt is what throws.
    if (used >= limit) throw new QueryBudgetExhaustedError(limit);
    used += 1;
  }

  const wrap = (statement: DbStatement): DbStatement => {
    const wrapped: DbStatement = {
      bind(...values: unknown[]) {
        return wrap(statement.bind(...values));
      },
      first<T>() {
        if (!spent.has(wrapped)) {
          spent.add(wrapped);
          spend();
        }
        return statement.first<T>();
      },
      all<T>() {
        if (!spent.has(wrapped)) {
          spent.add(wrapped);
          spend();
        }
        return statement.all<T>();
      },
      run() {
        if (!spent.has(wrapped)) {
          spent.add(wrapped);
          spend();
        }
        return statement.run();
      },
    };
    native.set(wrapped, statement);
    return wrapped;
  };

  const db: Db = {
    prepare(sql: string) {
      if (used >= limit) throw new QueryBudgetExhaustedError(limit);
      return wrap(inner.prepare(sql));
    },
    batch(statements: DbStatement[]) {
      if (statements.length === 0) return Promise.resolve([]);
      spend();
      for (const statement of statements) spent.add(statement);
      return inner.batch(statements.map((statement) => native.get(statement) ?? statement));
    },
  };

  return {
    db,
    used: () => used,
    reserve: () => Math.max(0, limit - BOOKKEEPING_QUERIES - used),
  };
}

interface RepoRow {
  id: string;
  owner: string;
  name: string;
}

interface SearchItem {
  id?: unknown;
  number?: unknown;
  title?: unknown;
  /** The description, when the search call returned it (AUD-14). */
  body?: unknown;
  state?: unknown;
  html_url?: unknown;
  created_at?: unknown;
  draft?: unknown;
  repository_url?: unknown;
  user?: { id?: unknown; login?: unknown } | null;
  pull_request?: { merged_at?: unknown; merge_commit_sha?: unknown; base?: { ref?: unknown } | null } | null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Author identity by GitHub's numeric id, which never changes on rename. */
export function isAuthored(item: SearchItem, member: Member): boolean {
  const authorId = item.user?.id;
  if (typeof authorId === "number") return String(authorId) === member.githubId;
  if (typeof authorId === "string") return authorId === member.githubId;
  return false;
}

function prStateFromSearch(item: SearchItem): "open" | "closed" | "merged" {
  const mergedAt = asString(item.pull_request?.merged_at);
  if (mergedAt !== "") return "merged";
  return asString(item.state) === "closed" ? "closed" : "open";
}

export interface SyncDeps {
  db: Db;
  github: GithubClient;
  member: Member;
  now: () => string;
}

async function readCursor(db: Db, member: Member, phase: "discover" | "detail" | "issues"): Promise<string> {
  const row = await db
    .prepare("SELECT cursor FROM sync_cursors WHERE user_id = ? AND phase = ?")
    .bind(member.id, phase)
    .first<{ cursor: string | null }>();
  return row?.cursor ?? "";
}

async function writeCursor(
  db: Db,
  member: Member,
  phase: "discover" | "detail" | "issues",
  cursor: string,
  now: string,
): Promise<void> {
  await db
    .prepare(
      "INSERT INTO sync_cursors (user_id, phase, cursor, updated_at) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(user_id, phase) DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at",
    )
    .bind(member.id, phase, cursor, now)
    .run();
}

/**
 * Resolve a repo full name to its numeric-id row, spending one call when the repo
 * is new to us. A repo GitHub now reports under a name we already know by id is a
 * rename or transfer: the existing row is updated in place, so its PRs follow it.
 */
async function resolveRepo(
  deps: SyncDeps,
  fullName: string,
  cache: Map<string, RepoRow>,
  created: Set<string>,
): Promise<RepoRow> {
  const cached = cache.get(fullName);
  if (cached !== undefined) return cached;

  const parsed = splitFullName(fullName);
  if (parsed === null) throw new GithubRequestError(400, `not a repo full name: ${fullName}`);

  const known = await deps.db
    .prepare("SELECT id, owner, name FROM repos WHERE owner = ? AND name = ?")
    .bind(parsed.owner, parsed.name)
    .first<RepoRow>();
  if (known !== null) {
    cache.set(fullName, known);
    return known;
  }

  const response = await deps.github.get(`/repos/${fullName}`);
  const body = response.body as {
    id?: unknown;
    name?: unknown;
    full_name?: unknown;
    language?: unknown;
  } | null;
  const id = asNumber(body?.id);
  if (body === null || id === null) {
    throw new GithubRequestError(0, `repo lookup returned no numeric id for ${fullName}`);
  }
  const repoId = String(id);
  const canonical = splitFullName(asString(body?.full_name)) ?? parsed;
  const updatedAt = deps.now();

  const existing = await deps.db
    .prepare("SELECT id, owner, name FROM repos WHERE id = ?")
    .bind(repoId)
    .first<RepoRow>();

  if (existing === null) {
    await deps.db
      .prepare("INSERT INTO repos (id, owner, name, primary_language, updated_at) VALUES (?, ?, ?, ?, ?)")
      .bind(repoId, canonical.owner, canonical.name, asString(body?.language) || null, updatedAt)
      .run();
    created.add(repoId);
  } else {
    await deps.db
      .prepare("UPDATE repos SET owner = ?, name = ?, primary_language = ?, updated_at = ? WHERE id = ?")
      .bind(canonical.owner, canonical.name, asString(body?.language) || null, updatedAt, repoId)
      .run();
  }

  const row: RepoRow = { id: repoId, owner: canonical.owner, name: canonical.name };
  cache.set(fullName, row);
  cache.set(`${canonical.owner}/${canonical.name}`, row);
  return row;
}

interface ExistingPr {
  id: string;
  repo_id: string;
  number: number;
  state: string;
  title: string;
  is_draft: number;
  confirmed: number;
  base_branch: string | null;
  pr_url: string;
  opened_at: string;
  closed_at: string | null;
  merged_at: string | null;
  final_synced_at: string | null;
}

interface DiscoverProgress {
  inserted: number;
  updated: number;
  created: Set<string>;
  /** PR ids first inserted by this chunk: they cannot have stored events yet. */
  insertedIds: Set<string>;
  /** The member's total PR count as search reported it, for "importing N of M". */
  total: number | null;
}

/**
 * Discover: `author:<login> type:pr`, one call per page, 100 per page.
 *
 * A page is read in one SELECT and written in one batch, so a 100-item page costs
 * one search call, one repo call per unseen repo, one query and one batch - inside
 * the query budget rather than 100 upserts.
 *
 * A completed pass restarts at page 1 on the next chunk: discovery is how a change
 * on GitHub (a merge, a reopen) reaches the ledger, so it cannot run only once.
 */
async function runDiscover(
  deps: SyncDeps,
  cursor: DiscoverCursor,
  progress: DiscoverProgress,
  now: string,
  remaining: () => number,
  /**
   * Sub-chunks this run may process. Unlimited while the first pass is incomplete (the
   * import is the job); one per run once it is complete, because a re-scan that eats the
   * whole run leaves nothing for the detail phase - which is what a 271-PR account did.
   */
  maxChunks = Number.POSITIVE_INFINITY,
): Promise<DiscoverCursor> {
  const rescan = cursor.complete;
  let chunksThisRun = 0;
  const query = encodeURIComponent(`author:${deps.member.login} type:pr`);
  let page = cursor.complete ? 1 : cursor.page;
  let offset = cursor.complete ? 0 : cursor.offset;
  let total = cursor.total;

  for (;;) {
    if (remaining() < 2) throw new QueryBudgetExhaustedError(0);

    const response = await deps.github.get(
      `/search/issues?q=${query}&per_page=${DISCOVER_PAGE_SIZE}&page=${page}`,
    );
    const body = response.body as { total_count?: unknown; items?: unknown } | null;
    const items = Array.isArray(body?.items) ? (body.items as SearchItem[]) : [];
    const count = asNumber(body?.total_count);
    if (count !== null) {
      total = count;
      progress.total = count;
    }

    const complete = items.length < DISCOVER_PAGE_SIZE;
    const capped = total !== null && total > SEARCH_RESULT_CAP;

    if (offset >= items.length) {
      if (complete) {
        const next: DiscoverCursor = { page: 1, offset: 0, complete: true, total, capped };
        await writeCursor(deps.db, deps.member, "discover", JSON.stringify(next), now);
        return next;
      }
      page += 1;
      offset = 0;
      await writeCursor(
        deps.db,
        deps.member,
        "discover",
        JSON.stringify({ page, offset: 0, complete: false, total, capped }),
        now,
      );
      continue;
    }

    // One page is processed in chunks, and the cursor is written after each chunk. Two
    // things forced this shape, both found on a real account: an unseen repo costs one
    // GitHub call, so a page-wide sweep could spend a whole run's calls and import
    // nothing; and a page-wide `number IN (...)` binds more parameters than D1 accepts.
    for (;;) {
      if (remaining() < 2) throw new QueryBudgetExhaustedError(0);
      if (chunksThisRun >= maxChunks) {
        const yielded: DiscoverCursor = { page, offset, complete: rescan, total, capped };
        await writeCursor(deps.db, deps.member, "discover", JSON.stringify(yielded), now);
        return yielded;
      }

      const callsLeft = Math.max(0, deps.github.budget.limit - deps.github.calls());
      if (callsLeft === 0) throw new BudgetExhaustedError(deps.github.budget.limit);
      const chunkLength = Math.max(1, Math.min(DISCOVER_CHUNK, callsLeft));
      const chunk = items.slice(offset, offset + chunkLength);
      if (chunk.length === 0) break;

      // Resolve the chunk's repos in ONE query, not one query per repo: a page is
      // usually a handful of repos repeated across 100 PRs.
      const wanted = new Map<string, { owner: string; name: string }>();
      for (const item of chunk) {
        const fullName = fullNameFromRepoUrl(asString(item?.repository_url));
        if (fullName === null) continue;
        const parsed = splitFullName(fullName);
        if (parsed !== null) wanted.set(fullName, parsed);
      }

      const repoCache = new Map<string, RepoRow>();
      if (wanted.size > 0) {
        const pairs = [...wanted.values()];
        const lookup = await deps.db
          .prepare(
            `SELECT id, owner, name FROM repos WHERE (owner, name) IN (VALUES ${pairs
              .map(() => "(?, ?)")
              .join(", ")})`,
          )
          .bind(...pairs.flatMap((pair) => [pair.owner, pair.name]))
          .all<RepoRow>();
        for (const row of lookup.results) repoCache.set(`${row.owner}/${row.name}`, row);
      }

      // A budget stop here leaves `offset` exactly where it was, so nothing is lost and
      // nothing is half-written.
      const reposByItem: (RepoRow | null)[] = [];
      for (const item of chunk) {
        const fullName = fullNameFromRepoUrl(asString(item?.repository_url));
        if (fullName === null) {
          reposByItem.push(null);
          continue;
        }
        reposByItem.push(await resolveRepo(deps, fullName, repoCache, progress.created));
      }

      const numbers = chunk
        .map((item) => asNumber(item?.number))
        .filter((value): value is number => value !== null);

      const existingRows: ExistingPr[] = [];
      for (let i = 0; i < numbers.length; i += MAX_NUMBERS_PER_LOOKUP) {
        const part = numbers.slice(i, i + MAX_NUMBERS_PER_LOOKUP);
        const placeholders = part.map(() => "?").join(", ");
        const rows = await deps.db
          .prepare(
            `SELECT id, repo_id, number, state, title, is_draft, confirmed, base_branch, pr_url, ` +
              `opened_at, closed_at, merged_at, final_synced_at FROM pull_requests ` +
              `WHERE user_id = ? AND number IN (${placeholders})`,
          )
          .bind(deps.member.id, ...part)
          .all<ExistingPr>();
        existingRows.push(...rows.results);
      }

      const existing = new Map<string, ExistingPr>();
      for (const row of existingRows) existing.set(`${row.repo_id}:${row.number}`, row);

      // One upsert per PR, all of them in one batch. `DO UPDATE ... WHERE <row differs>`
      // both keeps the write off untouched rows and makes the batch's own change count
      // the exact number of rows written.
      const statements: DbStatement[] = [];
      const wrote: ("insert" | "update")[] = [];
      for (let i = 0; i < chunk.length; i += 1) {
        const item = chunk[i];
        const repo = reposByItem[i];
        if (item === undefined || repo === null || repo === undefined) continue;

        const number = asNumber(item.number);
        if (number === null) continue;

        const state = prStateFromSearch(item);
        const known = existing.get(`${repo.id}:${number}`);
        const confirmed = isAuthored(item, deps.member) ? 1 : 0;
        const title = asString(item.title);
        const prUrl = asString(item.html_url);
        const openedAt = asString(item.created_at);
        const mergedAtFromSearch = asString(item.pull_request?.merged_at);
        // AUD-14: the description and the merge sha, from the payload this call already
        // returned. Neither costs a GitHub call. The sha here comes from the search payload
        // (present on some responses only); the detail phase replaces it with the
        // authoritative `mergeCommit.oid` from the timeline call, which is also free.
        const excerpt = bodyExcerpt(item.body);
        const mergeShaFromSearch = asString(item.pull_request?.merge_commit_sha) || null;
        const baseBranch = asString(item.pull_request?.base?.ref) || null;
        const isDraft = item.draft === true ? 1 : 0;
        const githubPrId = asNumber(item.id);
        const id = githubPrId === null ? `${repo.id}:${number}` : String(githubPrId);

        statements.push(
          deps.db
            .prepare(
              "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, is_draft, confirmed, " +
                "self_merged_own_repo, reached_review, opened_at, closed_at, merged_at, base_branch, pr_url, final_synced_at, " +
                "body_excerpt, merged_commit) " +
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, NULL, ?, ?) " +
                "ON CONFLICT(repo_id, number) DO UPDATE SET " +
                "title = excluded.title, state = excluded.state, is_draft = excluded.is_draft, " +
                "confirmed = excluded.confirmed, base_branch = excluded.base_branch, pr_url = excluded.pr_url, " +
                // AUD-14: the description follows the record; a merge sha already learned from
                // the timeline is authoritative and is never replaced by the search payload's.
                // A description that was CLEARED on GitHub replaces the stored one (otherwise a claim
                // could keep matching a reference the pull request no longer makes); a payload that
                // simply did not carry one leaves it alone.
                "body_excerpt = CASE WHEN ? = 1 THEN excluded.body_excerpt ELSE pull_requests.body_excerpt END, " +
                // A merge sha only belongs to a merged row: a reopened pull request loses it here and
                // the detail phase re-derives it if it merges again.
                "merged_commit = CASE WHEN excluded.state = 'merged' " +
                "THEN COALESCE(pull_requests.merged_commit, excluded.merged_commit) ELSE NULL END, " +
                "closed_at = CASE WHEN excluded.state = 'open' THEN NULL " +
                "ELSE COALESCE(pull_requests.closed_at, excluded.closed_at) END, " +
                "merged_at = CASE WHEN excluded.state = 'merged' " +
                "THEN COALESCE(pull_requests.merged_at, excluded.merged_at) ELSE NULL END, " +
                "final_synced_at = CASE WHEN pull_requests.state = excluded.state " +
                "THEN pull_requests.final_synced_at ELSE NULL END " +
                "WHERE pull_requests.title IS NOT excluded.title " +
                "OR pull_requests.state IS NOT excluded.state " +
                "OR pull_requests.is_draft IS NOT excluded.is_draft " +
                "OR pull_requests.confirmed IS NOT excluded.confirmed " +
                "OR pull_requests.base_branch IS NOT excluded.base_branch " +
                "OR pull_requests.pr_url IS NOT excluded.pr_url " +
                "OR (? = 1 AND pull_requests.body_excerpt IS NOT excluded.body_excerpt) " +
                "OR (excluded.merged_commit IS NOT NULL AND pull_requests.merged_commit IS NULL)",
            )
            .bind(
              id,
              deps.member.id,
              repo.id,
              number,
              title,
              state,
              isDraft,
              confirmed,
              openedAt,
              state === "merged" ? (mergedAtFromSearch || openedAt) : null,
              state === "merged" ? (mergedAtFromSearch || openedAt) : null,
              baseBranch,
              prUrl,
              excerpt,
              mergeShaFromSearch,
              // Two parameters, one fact: the SET's `CASE WHEN ? = 1` comes before the WHERE's, so
              // both are bound here - "did the search payload carry a description at all?".
              item.body === undefined || item.body === null ? 0 : 1,
              item.body === undefined || item.body === null ? 0 : 1,
            ),
        );
        wrote.push(known === undefined ? "insert" : "update");
      }

      if (statements.length > 0) {
        const results = (await deps.db.batch(statements)) as unknown[];
        for (let i = 0; i < wrote.length; i += 1) {
          if (changesOf(results[i]) === 0) continue;
          if (wrote[i] === "insert") progress.inserted += 1;
          else progress.updated += 1;
        }
      }

      // Progress is durable per chunk: a run that stops here resumes at this offset. The
      // `complete` flag is NOT written here - a half-read page is not a finished pass, and
      // writing it sent the next run back to page 1 (found on a 271-PR account).
      offset += chunk.length;
      chunksThisRun += 1;
      await writeCursor(
        deps.db,
        deps.member,
        "discover",
        JSON.stringify({ page, offset, complete: false, total, capped }),
        now,
      );
    }

    if (complete) {
      const next: DiscoverCursor = { page: 1, offset: 0, complete: true, total, capped };
      await writeCursor(deps.db, deps.member, "discover", JSON.stringify(next), now);
      return next;
    }

    page += 1;
    offset = 0;
    await writeCursor(
      deps.db,
      deps.member,
      "discover",
      JSON.stringify({ page, offset: 0, complete: false, total, capped }),
      now,
    );
  }
}

interface DetailTargetRow {
  pr_id: string;
  number: number;
  state: string;
  id: string;
  owner: string;
  name: string;
  opened_at: string;
  ci_state: string;
  move_state: string | null;
  move_reason: string | null;
  move_since: string | null;
}

interface DetailRow {
  pr_id: string;
  number: number;
  state: string;
  repo_id: string;
  owner: string;
  name: string;
  opened_at: string;
  ci_state: string;
  move_state: string | null;
  move_reason: string | null;
  move_since: string | null;
  event_type: string | null;
  event_actor_login: string | null;
  event_actor_is_bot: number | null;
  event_at: string | null;
  event_review_state: string | null;
  event_actor_association: string | null;
}

/**
 * The next PR to detail AND its stored events, in one statement.
 *
 * These used to be two queries (select the PR, then select its events), which was one
 * query per PR of the detail phase - the largest single cost in a run. Splitting the
 * join back out would halve the throughput again, so the two reads are kept together.
 */
async function loadDetailTarget(
  deps: SyncDeps,
  selector: { prId: string } | { afterId: string },
  watermark: string,
): Promise<{ target: DetailTargetRow; events: StoredEvent[] } | null> {
  const byId = "prId" in selector;
  const sql =
    "SELECT p.id AS pr_id, p.number AS number, p.state AS state, r.id AS repo_id, r.owner AS owner, " +
    "r.name AS name, p.opened_at AS opened_at, p.ci_state AS ci_state, p.move_state AS move_state, " +
    "p.move_reason AS move_reason, p.move_since AS move_since, " +
    "e.type AS event_type, e.actor_login AS event_actor_login, " +
    "e.actor_is_bot AS event_actor_is_bot, e.actor_association AS event_actor_association, " +
    "e.at AS event_at, e.review_state AS event_review_state " +
    "FROM pull_requests p JOIN repos r ON r.id = p.repo_id " +
    "LEFT JOIN pr_events e ON e.pr_id = p.id " +
    (byId
      ? "WHERE p.id = ? "
      : // The queue: a pull request that has never been read, or an OPEN one last read at
        // or before the last completed pass. Closed and merged pull requests are read
        // once; an open one is read again every pass, which is how a new comment or
        // approval reaches the ledger. Before this, an open pull request was never marked
        // read at all, so the queue could not empty: a 271-pull-request account re-read
        // the same rows for ever and its dashboard showed "0 in your own repos".
        "WHERE p.user_id = ? AND (p.final_synced_at IS NULL OR " +
        "(p.state = 'open' AND p.final_synced_at <= ?)) AND p.id = (" +
        "SELECT id FROM pull_requests WHERE user_id = ? AND (final_synced_at IS NULL OR " +
        "(state = 'open' AND final_synced_at <= ?)) AND id > ? " +
        "ORDER BY id LIMIT 1) ") +
    "ORDER BY e.at ASC, e.github_event_id ASC";

  const statement = deps.db.prepare(sql);
  const rows = (
    byId
      ? await statement.bind((selector as { prId: string }).prId).all<DetailRow>()
      : await statement
          .bind(
            deps.member.id,
            watermark,
            deps.member.id,
            watermark,
            (selector as { afterId: string }).afterId,
          )
          .all<DetailRow>()
  ).results;

  if (rows.length === 0) return null;
  const first = rows[0];
  if (first === undefined) return null;

  return {
    target: {
      pr_id: first.pr_id,
      number: first.number,
      state: first.state,
      id: first.repo_id,
      owner: first.owner,
      name: first.name,
      opened_at: first.opened_at,
      ci_state: first.ci_state,
      move_state: first.move_state,
      move_reason: first.move_reason,
      move_since: first.move_since,
    },
    events: rows
      .filter((row) => row.event_type !== null)
      .map((row) => ({
        type: row.event_type ?? "",
        actor_login: row.event_actor_login ?? "",
        actor_is_bot: Number(row.event_actor_is_bot ?? 0),
        actor_association: row.event_actor_association,
        at: row.event_at ?? "",
        review_state: row.event_review_state,
      })),
  };
}

export interface StoredEvent {
  type: string;
  actor_login: string;
  actor_is_bot: number;
  actor_association: string | null;
  at: string;
  review_state: string | null;
}

export interface DerivedPr {
  reached_review: number;
  self_merged_own_repo: number;
  rounds: string[];
  /** When GitHub's timeline says the PR was merged / closed; null if no such event. */
  merged_at: string | null;
  closed_at: string | null;
}

/**
 * Recompute the metric inputs the timeline decides: reached review, review rounds
 * and "merged their own PR in their own repo".
 *
 * Review round rule (spec: several "changes requested" reviews with no author
 * commit between them are one round; a new one after an author commit starts the
 * next). `committed` events on a PR timeline are pushes to the PR head branch, so a
 * commit between two change requests counts as the author's push. A maintainer with
 * "allow edits from maintainers" could push instead; the tech-spec does not settle
 * that case and the timeline carries a display name rather than a login; the spec does
 * not settle it.
 */
function derivePrMetrics(
  events: StoredEvent[],
  authorLogin: string,
  repoOwner: string,
): DerivedPr {
  const author = authorLogin.toLowerCase();
  const owner = repoOwner.toLowerCase();
  let reachedReview = 0;
  let selfMergedOwnRepo = 0;
  const rounds: string[] = [];
  let openRound = false;
  let mergedAt: string | null = null;
  let closedAt: string | null = null;

  for (const event of events) {
    const actor = (event.actor_login ?? "").toLowerCase();
    const isAuthor = actor !== "" && actor === author;

    if (event.type === "reviewed" && event.actor_is_bot !== 1 && !isAuthor) {
      reachedReview = 1;
      if (event.review_state === "changes_requested" && !openRound) {
        rounds.push(event.at);
        openRound = true;
      }
    }

    if (event.type === "merged") {
      mergedAt = event.at;
      if (!isAuthor) reachedReview = 1;
      if (isAuthor && owner === author) selfMergedOwnRepo = 1;
    }

    if (event.type === "closed") closedAt = event.at;

    if (event.type === "committed") openRound = false;
  }

  return {
    reached_review: reachedReview,
    self_merged_own_repo: selfMergedOwnRepo,
    rounds,
    merged_at: mergedAt,
    closed_at: mergedAt ?? closedAt,
  };
}

const changesOf = affectedRows;

function sortEvents(events: StoredEvent[]): StoredEvent[] {
  return [...events].sort((a, b) => (a.at === b.at ? 0 : a.at < b.at ? -1 : 1));
}

/** Insert mapped events, tolerating the same event arriving twice (A10). */
function eventStatements(db: Db, prId: string, rows: PrEventRow[]): DbStatement[] {
  return rows.map((row) =>
    db
      .prepare(
        "INSERT OR IGNORE INTO pr_events (github_event_id, pr_id, type, actor_login, actor_is_bot, " +
          "actor_association, at, review_state) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(
        row.github_event_id,
        prId,
        row.type,
        row.actor_login,
        row.actor_is_bot,
        row.actor_association,
        row.at,
        row.review_state,
      ),
  );
}

export interface DetailProgress {
  eventsInserted: number;
  prsDetailed: number;
  passComplete: boolean;
  /** Sum of GitHub's own `rateLimit.cost` for the GraphQL calls this run made. */
  graphqlCost: number;
}

/**
 * The detail phase writes through a shared progress object rather than returning
 * counts: a chunk stopped by the query budget throws, and a thrown return value would
 * lose the events it had already written. The run record must not under-report work
 * that landed.
 */
async function runDetail(
  deps: SyncDeps,
  cursor: DetailCursor,
  now: string,
  remaining: () => number,
  queryLimit: number,
  progress: DetailProgress,
): Promise<DetailCursor> {
  let current = cursor;
  const watermark = cursor.completed_at ?? "";
  const visited = new Set<string>();

  for (;;) {
    if (remaining() < 2) {
      await writeCursor(deps.db, deps.member, "detail", JSON.stringify(current), now);
      // A budget stop is a normal stopping point, but it is still a stop: the run
      // record says so, and the cursor above is where the next run resumes.
      throw new QueryBudgetExhaustedError(queryLimit);
    }

    const loaded =
      current.pr_id !== null
        ? await loadDetailTarget(deps, { prId: current.pr_id }, watermark)
        : await loadDetailTarget(deps, { afterId: current.after_id }, watermark);

    let target: DetailTargetRow | null = loaded?.target ?? null;
    let stored: StoredEvent[] = loaded?.events ?? [];
    if (target === null && current.pr_id === null && current.after_id !== "") {
      // The pass reached the end of the queue: wrap to the start once.
      current = { pr_id: null, page: 1, cursor: null, after_id: "", completed_at: watermark };
      const wrapped = await loadDetailTarget(deps, { afterId: "" }, watermark);
      target = wrapped?.target ?? null;
      stored = wrapped?.events ?? [];
    }

    if (target === null) {
      // The queue is empty: the pass is complete, and the watermark moves to now, so the
      // open pull requests just read are due again on the next pass and no other row is.
      const finishedCursor: DetailCursor = { pr_id: null, page: 1, cursor: null, after_id: "", completed_at: now };
      await writeCursor(deps.db, deps.member, "detail", JSON.stringify(finishedCursor), now);
      progress.passComplete = true;
      return finishedCursor;
    }

    // An open PR never gets final_synced_at, so a pass that has wrapped around to a
    // PR it already read in this chunk is a finished pass.
    if (current.pr_id === null && visited.has(target.pr_id)) {
      const finishedCursor: DetailCursor = { pr_id: null, page: 1, cursor: null, after_id: "", completed_at: now };
      await writeCursor(deps.db, deps.member, "detail", JSON.stringify(finishedCursor), now);
      progress.passComplete = true;
      return finishedCursor;
    }
    visited.add(target.pr_id);

    let owner = target.owner;
    let name = target.name;

    const pull = async () => {
      const result = await fetchTimelinePage(deps.github, {
        owner,
        name,
        number: target.number,
        cursor: current.cursor,
      });
      if (result.cost !== null) progress.graphqlCost += result.cost;
      return result;
    };

    let page;
    try {
      page = await pull();
    } catch (error) {
      if (!(error instanceof GithubOpaqueRedirectError)) throw error;
      // The repo moved and this runtime will not show where the redirect goes, so the
      // client refused to follow it blind. Resolve the current name by numeric id -
      // one call - update the row in place, and retry once.
      const canonical = await deps.github.get(`/repositories/${target.id}`);
      const body = canonical.body as { full_name?: unknown; language?: unknown } | null;
      const parsed = splitFullName(asString(body?.full_name));
      if (parsed === null) throw new GithubRequestError(0, `repo ${target.id} did not resolve to a full name`);
      await deps.db
        .prepare("UPDATE repos SET owner = ?, name = ?, primary_language = ?, updated_at = ? WHERE id = ?")
        .bind(parsed.owner, parsed.name, asString(body?.language) || null, now, target.id)
        .run();
      owner = parsed.owner;
      name = parsed.name;
      page = await pull();
    }

    // The PR-level facts come from the same call, so the whose-move state costs nothing
    // extra: draft, mergeable state and the review decision are on the same node.
    const facts = page.page.pullRequest;

    // GraphQL resolves a renamed or transferred repository to its current name rather
    // than redirecting, so `nameWithOwner` is how a move shows up. The row is keyed on
    // GitHub's numeric id, so the name is updated in place.
    const currentFullName = splitFullName(asString(facts?.nameWithOwner));
    if (currentFullName !== null && (currentFullName.owner !== owner || currentFullName.name !== name)) {
      await deps.db
        .prepare("UPDATE repos SET owner = ?, name = ?, updated_at = ? WHERE id = ?")
        .bind(currentFullName.owner, currentFullName.name, now, target.id)
        .run();
      owner = currentFullName.owner;
      name = currentFullName.name;
    }

    const rows = page.rows;

    if (page.page.hasNextPage) {
      // More pages for this PR: store what this page carried and come back. The cursor is
      // written now because a different PR cannot be started instead, and it survives the
      // run boundary so a PR longer than one page resumes where it stopped.
      const statements = eventStatements(deps.db, target.pr_id, rows);
      if (statements.length > 0) {
        const results = (await deps.db.batch(statements)) as unknown[];
        for (const result of results) progress.eventsInserted += changesOf(result);
      }
      current = {
        pr_id: target.pr_id,
        page: current.page + 1,
        cursor: page.page.endCursor,
        after_id: current.after_id,
        completed_at: watermark,
      };
      await writeCursor(deps.db, deps.member, "detail", JSON.stringify(current), now);
      continue;
    }

    // Last page: the events already stored for this PR (read with the target above) plus
    // this page's rows are the whole lifecycle.
    const merged = sortEvents([
      ...stored,
      ...rows.map((row) => ({
        type: row.type,
        actor_login: row.actor_login,
        actor_is_bot: row.actor_is_bot,
        actor_association: row.actor_association,
        at: row.at,
        review_state: row.review_state,
      })),
    ]);
    const derived = derivePrMetrics(merged, deps.member.login, owner);
    const finished = target.state !== "open";
    const mergeableState =
      facts?.mergeable === "CONFLICTING" ? "dirty" : facts?.mergeable === "MERGEABLE" ? "clean" : "unknown";
    const reviewDecision =
      facts?.reviewDecision === "APPROVED"
        ? "approved"
        : facts?.reviewDecision === "CHANGES_REQUESTED"
          ? "changes_requested"
          : "none";
    // "Whose move" is defined for OPEN PRs only: a finished row with a move state would sit
    // in the dashboard's queue after it was closed or merged.
    const move = finished
      ? { state: null, reason: null, since: null }
      : deriveMove({
          repoOwner: owner,
          memberLogin: deps.member.login,
          facts: { mergeableState, ciState: target.ci_state ?? "unknown", reviewDecision },
          events: merged,
          openedAt: target.opened_at,
          previous: {
            state: target.move_state,
            reason: target.move_reason,
            since: target.move_since,
          },
          now,
        });

    const statements: DbStatement[] = eventStatements(deps.db, target.pr_id, rows);
    const eventCount = statements.length;
    statements.push(deps.db.prepare("DELETE FROM review_rounds WHERE pr_id = ?").bind(target.pr_id));
    for (let i = 0; i < derived.rounds.length; i += 1) {
      statements.push(
        deps.db
          .prepare("INSERT INTO review_rounds (pr_id, round_no, requested_at) VALUES (?, ?, ?)")
          .bind(target.pr_id, i + 1, derived.rounds[i] ?? ""),
      );
    }
    statements.push(
      deps.db
        .prepare(
          "UPDATE pull_requests SET reached_review = ?, self_merged_own_repo = ?, " +
            "merged_at = CASE WHEN ? = 'merged' THEN COALESCE(?, merged_at) ELSE NULL END, " +
            // AUD-14: the commit GitHub merged it as, from `mergeCommit.oid` on the call that
            // already fetched this pull request's timeline.
            "merged_commit = CASE WHEN ? = 'merged' THEN COALESCE(?, merged_commit) ELSE NULL END, " +
            "closed_at = CASE WHEN ? = 'open' THEN NULL ELSE COALESCE(?, closed_at) END, " +
            "is_draft = ?, mergeable_state = ?, review_decision = ?, move_state = ?, move_reason = ?, " +
            "move_since = ?, final_synced_at = ? WHERE id = ?",
        )
        .bind(
          derived.reached_review,
          derived.self_merged_own_repo,
          target.state,
          derived.merged_at,
          target.state,
          facts?.mergedCommit ?? null,
          target.state,
          derived.closed_at,
          facts?.isDraft === true ? 1 : 0,
          mergeableState,
          reviewDecision,
          move.state,
          move.reason,
          move.since,
          // Read is read, open or finished: leaving an open row NULL kept it in the queue
          // for ever (the stall). Whether it is due again is the watermark's business.
          now,
          target.pr_id,
        ),
    );
    const results = (await deps.db.batch(statements)) as unknown[];
    for (let i = 0; i < eventCount; i += 1) progress.eventsInserted += changesOf(results[i]);
    progress.prsDetailed += 1;

    // ---- lane B / M5: alerts from this pull request's timeline -----------------
    // The rows are written by the same pass that stored the events, so a review is news in the
    // same chunk that learned about it. `raiseEventAlerts` reads the stored events back and
    // dedups on each event's own id, so a repeated pass raises nothing new. It is
    // database-only: delivery to Discord is opt-in and happens where an `Env` is in hand (the
    // sync route, the tick and the nightly run), never inside the sync engine.
    await raiseEventAlerts(deps.db, deps.member, target.pr_id, now);
    // ---- end lane B / M5 -------------------------------------------------------

    current = { pr_id: null, page: 1, cursor: null, after_id: target.pr_id, completed_at: watermark };
  }
}

async function countPrs(db: Db, member: Member): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM pull_requests WHERE user_id = ?")
    .bind(member.id)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/**
 * The authored-issue discovery (follow-up job 2; owner decision on AUD-13: authored public
 * issues count toward contribution).
 *
 * ONE search per member per sync pass: `author:<login> type:issue is:public`, the newest 100,
 * one page, one GitHub call. A repository the ledger has not seen costs the one call
 * `resolveRepo` always costs (the same rule the pull-request discovery lives under), and nothing
 * else is spent. A "pass" is one completed detail pass: the search runs when the detail cursor's
 * `completed_at` differs from the one the last search recorded, so a quiet tick costs one D1
 * read and no GitHub call. It runs before the detail phase in a tick, and yields when room is short (see `runSyncChunk`).
 *
 * The marker moves only after the rows are written, so a spent budget, a rate limit or a dead
 * token leaves it where it was and the next tick tries again.
 *
 * A member with more than 100 authored public issues has the newest 100 counted; the cursor
 * says so (`capped`) rather than pretending the table is complete.
 */
const AUTHORED_ISSUES_PER_PASS = 100;

async function discoverAuthoredIssues(
  deps: SyncDeps,
  now: string,
  remaining: () => number,
): Promise<void> {
  // Both cursors in ONE read: the detail cursor says which pass this is, the issues cursor says
  // which pass the last search belonged to.
  // Room: the pull-request work keeps at least one GitHub call and a few queries.
  if (remaining() < 6 || deps.github.budget.limit - deps.github.calls() < 2) return;
  const cursors = (
    await deps.db
      .prepare("SELECT phase, cursor FROM sync_cursors WHERE user_id = ? AND phase IN ('detail', 'issues')")
      .bind(deps.member.id)
      .all<{ phase: string; cursor: string }>()
  ).results;
  const detailRaw = cursors.find((row) => row.phase === "detail")?.cursor ?? "";
  const issuesRaw = cursors.find((row) => row.phase === "issues")?.cursor ?? "";
  const pass = parseDetailCursor(detailRaw).completed_at ?? "";
  let last: { pass?: unknown } | null = null;
  try {
    last = issuesRaw === "" ? null : (JSON.parse(issuesRaw) as { pass?: unknown });
  } catch {
    last = null;
  }
  if (last !== null && last.pass === pass) return;

  const query = encodeURIComponent(`author:${deps.member.login} type:issue is:public`);
  const response = await deps.github.get(
    `/search/issues?q=${query}&sort=created&order=desc&per_page=${AUTHORED_ISSUES_PER_PASS}&page=1`,
  );
  const body = response.body as { total_count?: unknown; items?: unknown } | null;
  const items = Array.isArray(body?.items) ? (body.items as SearchItem[]) : [];
  const total = asNumber(body?.total_count);

  const repoCache = new Map<string, RepoRow>();
  const created = new Set<string>();
  const statements: DbStatement[] = [];

  // The repositories the ledger already knows, in ONE read per 40 names rather than one per
  // issue: 100 issues across 30 repositories must not cost 30 queries of a 40-query tick.
  const wanted = new Map<string, { owner: string; name: string }>();
  for (const item of items) {
    const fullName = fullNameFromRepoUrl(asString(item.repository_url));
    const parsed = fullName === null ? null : splitFullName(fullName);
    if (fullName !== null && parsed !== null) wanted.set(fullName, parsed);
  }
  const pairs = [...wanted.values()];
  for (let i = 0; i < pairs.length; i += 40) {
    const part = pairs.slice(i, i + 40);
    const lookup = await deps.db
      .prepare(`SELECT id, owner, name FROM repos WHERE (owner, name) IN (VALUES ${part.map(() => "(?, ?)").join(", ")})`)
      .bind(...part.flatMap((pair) => [pair.owner, pair.name]))
      .all<RepoRow>();
    for (const row of lookup.results) repoCache.set(`${row.owner}/${row.name}`, row);
  }

  for (const item of items) {
    // An issue search returns issues only, but a pull request in the answer is dropped rather
    // than trusted, and so is anything the member did not author.
    if (item.pull_request !== undefined && item.pull_request !== null) continue;
    if (!isAuthored(item, deps.member)) continue;
    const number = asNumber(item.number);
    const fullName = fullNameFromRepoUrl(asString(item.repository_url));
    const url = asString(item.html_url);
    if (number === null || fullName === null || url === "") continue;
    // A repository GitHub no longer finds (deleted, or made private since the search) cannot be
    // stored and must not fail every tick for ever: that one issue is skipped. Any other failure
    // (a dead token, a rate limit, a spent budget, GitHub being down) still stops the step.
    let repo: RepoRow;
    try {
      repo = await resolveRepo(deps, fullName, repoCache, created);
    } catch (caught) {
      if (caught instanceof GithubRequestError && caught.status === 404) continue;
      throw caught;
    }
    const createdAt = asString(item.created_at);
    statements.push(
      deps.db
        .prepare(
          "INSERT INTO issues_authored (id, user_id, repo_id, number, state, url, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) " +
            "ON CONFLICT(repo_id, number) DO UPDATE SET state = excluded.state, url = excluded.url, " +
            "created_at = COALESCE(excluded.created_at, issues_authored.created_at)",
        )
        .bind(
          `ia-${repo.id}-${number}`,
          deps.member.id,
          repo.id,
          number,
          asString(item.state) === "closed" ? "closed" : "open",
          url,
          createdAt === "" ? null : createdAt,
        ),
    );
  }
  if (statements.length > 0) await deps.db.batch(statements);

  const capped = total !== null && total > AUTHORED_ISSUES_PER_PASS;
  await writeCursor(deps.db, deps.member, "issues", JSON.stringify({ pass, total, capped }), now);
}

/**
 * Run one sync chunk. Never throws for an expected condition: a spent budget, a rate
 * limit or a dead token are reported in the result, because each is a normal
 * stopping point with a saved cursor.
 */
export async function runSyncChunk(options: SyncOptions): Promise<SyncChunkResult> {
  const { github, member } = options;
  const now = options.now();
  const runId = crypto.randomUUID();
  const limit = options.queryBudget ?? DEFAULT_QUERY_BUDGET;
  const counted = countingDb(options.db, limit);
  const db = counted.db;

  const progress: DiscoverProgress = {
    inserted: 0,
    updated: 0,
    created: new Set<string>(),
    insertedIds: new Set<string>(),
    total: null,
  };
  const detailProgress: DetailProgress = { eventsInserted: 0, prsDetailed: 0, passComplete: false, graphqlCost: 0 };
  let status: SyncStatus = "ok";
  let error: string | null = null;
  let phase: SyncChunkResult["phase"] = "discover";
  let discoveryComplete = false;
  let total: number | null = null;

  try {
    await db
      .prepare(
        "INSERT INTO sync_runs (id, user_id, started_at, status, github_calls, graphql_cost) VALUES (?, ?, ?, 'running', 0, 0)",
      )
      .bind(runId, member.id, now)
      .run();

    const discoverCursor = parseDiscoverCursor(await readCursor(db, member, "discover"));
    total = discoverCursor.total;

    const discover = await runDiscover(
      { ...options, db },
      discoverCursor,
      progress,
      now,
      counted.reserve,
      discoverCursor.complete ? RESCAN_CHUNKS_PER_RUN : Number.POSITIVE_INFINITY,
    );
    discoveryComplete = discover.complete;
    total = discover.total;

    // Follow-up job 2: the member's authored public issues, once per completed pass, once
    // discovery has seen the whole account. It runs BEFORE the detail phase because that phase
    // spends every query it is left, so a member with a long list of open pull requests would
    // starve a search placed after it for ever (measured). It yields the moment room is short -
    // two GitHub calls and a handful of queries must remain - so it can delay for a tick but can
    // never take the pull-request work's last call. If it fails, the detail phase still gets its
    // turn and the failure is raised after it.
    let issuesFailure: unknown = null;
    if (discoveryComplete) {
      try {
        await discoverAuthoredIssues({ ...options, db }, now, counted.reserve);
      } catch (caught) {
        issuesFailure = caught;
      }
    }

    phase = "detail";
    const detailCursor = parseDetailCursor(await readCursor(db, member, "detail"));
    await runDetail(
      { ...options, db },
      detailCursor,
      now,
      counted.reserve,
      limit,
      detailProgress,
    );

    // A failed issue search is a failure of this tick - never silent - but it is raised only
    // after the pull-request detail has had its turn.
    if (issuesFailure !== null) throw issuesFailure;
  } catch (caught) {
    if (caught instanceof BudgetExhaustedError || caught instanceof QueryBudgetExhaustedError) {
      // Spending the run's budget is how a chunk ends most of the time, by design: the
      // cursor says where to resume and the next tick carries on. It is not an error, so
      // the run record says 'ok' and carries no error text - otherwise the dashboard told
      // a member their sync had failed every ten minutes for ever (a 271-PR account did).
      status = "budget_exhausted";
      // The one exception is a query budget too small to finish a single discovery page:
      // that cannot make progress, so it would re-read the same page for ever. That is a
      // misconfiguration and is reported as one.
      const madeNoProgress = progress.inserted === 0 && progress.updated === 0;
      error =
        caught instanceof QueryBudgetExhaustedError && madeNoProgress && !discoveryComplete
          ? `query budget too small to complete one discovery page: ${caught.message}`
          : null;
    } else if (caught instanceof GithubRateLimitedError) {
      status = "rate_limited";
      error = caught.message;
    } else if (caught instanceof GithubUnauthorizedError) {
      status = "token_invalid";
      error = caught.message;
    } else {
      status = "error";
      error = caught instanceof Error ? caught.message : String(caught);
    }
  }

  const githubCalls = github.calls();
  const imported = await countPrs(options.db, member);
  if (progress.total !== null) total = progress.total;

  await options.db
    .prepare(
      "UPDATE sync_runs SET finished_at = ?, status = ?, github_calls = ?, graphql_cost = ?, error = ? WHERE id = ?",
    )
    // 'ok' means the run did its work without an error. A budget stop is reported to the
    // caller as `budget_exhausted` (the client stops its loop on it) and stored as 'ok',
    // because the store's question is "did this run fail", and it did not.
    .bind(
      options.now(),
      status === "ok" || status === "budget_exhausted" ? "ok" : "failed",
      githubCalls,
      detailProgress.graphqlCost,
      error,
      runId,
    )
    .run();

  return {
    status,
    phase,
    runId,
    githubCalls,
    graphqlCost: detailProgress.graphqlCost,
    queries: counted.used(),
    inserted: { prs: progress.inserted, events: detailProgress.eventsInserted, repos: progress.created.size },
    updated: { prs: progress.updated },
    passComplete: detailProgress.passComplete,
    discoveryComplete,
    progress: { imported, total },
    error,
  };
}

export interface SyncProgress {
  discovery_complete: boolean;
  imported: number;
  total: number | null;
  /** True when GitHub's search cap stopped the import short of the member's real total. */
  capped: boolean;
  cap: number;
  awaiting_detail: number;
  /** The member's stored GitHub token: none, valid, or invalid (A14's banner reads this). */
  token_status?: "none" | "valid" | "invalid";
  /** How many of the most recent runs in a row stopped on GitHub's rate limit (A9). */
  rate_limited_ticks?: number;
  last_run: {
    started_at: string;
    finished_at: string | null;
    status: string;
    github_calls: number;
    error: string | null;
  } | null;
}

/** What the dashboard's "importing N of M" reads. */
export async function syncProgress(db: Db, member: Member): Promise<SyncProgress> {
  const discover = parseDiscoverCursor(await readCursor(db, member, "discover"));
  const imported = await countPrs(db, member);
  const pending = await db
    .prepare("SELECT COUNT(*) AS n FROM pull_requests WHERE user_id = ? AND final_synced_at IS NULL")
    .bind(member.id)
    .first<{ n: number }>();
  const lastRun = await db
    .prepare(
      "SELECT started_at, finished_at, status, github_calls, error FROM sync_runs " +
        "WHERE user_id = ? ORDER BY started_at DESC LIMIT 1",
    )
    .bind(member.id)
    .first<{
      started_at: string;
      finished_at: string | null;
      status: string;
      github_calls: number;
      error: string | null;
    }>();

  const token = await db
    .prepare("SELECT status FROM tokens WHERE user_id = ?")
    .bind(member.id)
    .first<{ status: string }>();

  // Three failed ticks is the spec's threshold for telling the member about a rate limit
  // (tech-spec "Token failure"/A9). The run table's status vocabulary is ('running','ok',
  // 'failed'), so a rate limit is stored as 'failed' with GitHub's own message in `error`:
  // that message is what makes it a rate limit rather than a mystery, and it is what is
  // counted here. The count stops at the first run that was not one.
  const recentRuns = (
    await db
      .prepare("SELECT status, error FROM sync_runs WHERE user_id = ? ORDER BY started_at DESC LIMIT 3")
      .bind(member.id)
      .all<{ status: string; error: string | null }>()
  ).results;
  let rateLimitedTicks = 0;
  for (const run of recentRuns) {
    if ((run.error ?? "").startsWith("github rate limit") === false) break;
    rateLimitedTicks += 1;
  }

  return {
    discovery_complete: discover.complete,
    imported,
    total: discover.total,
    capped: discover.capped === true,
    cap: SEARCH_RESULT_CAP,
    awaiting_detail: pending?.n ?? 0,
    token_status: token === null ? "none" : token.status === "valid" ? "valid" : "invalid",
    rate_limited_ticks: rateLimitedTicks,
    last_run: lastRun ?? null,
  };
}

export { GithubUnauthorizedError, GithubRateLimitedError, BudgetExhaustedError, GithubRequestError };
