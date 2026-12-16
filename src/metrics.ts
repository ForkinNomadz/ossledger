import { median } from "./format.ts";
import type { Db } from "./d1.ts";
import type { Member } from "./sync.ts";

/**
 * Metric definitions (docs/tech-spec.md, "Metric definitions").
 *
 * A window selects PRs by WHEN THEY FINISHED (`merged_at`, else `closed_at`), because
 * every rate here is defined over finished PRs: "of the PRs that finished in the last
 * 30 days, how many were first-time passes". The one exception is the contribution
 * count, which counts by `opened_at` - what the member raised in the window. Open PRs
 * are in no rate at all, but they do appear in the open/closed/merged split, which is
 * therefore not windowed: an open PR raised before the window is still open today, and
 * hiding it would make the split disagree with the PR list beside it.
 *
 *   reached review  - a review by someone who is not the author and not a bot, or a
 *                     merge by someone other than the author   -> pull_requests.reached_review
 *   review round    - a "changes requested" pass                 -> review_rounds rows
 *   finished        - merged or closed; open PRs are in no rate
 *   first-time pass - finished, reached review, merged, zero rounds
 *   rate            - first-time passes / finished PRs that reached review * 100
 *   time to merge   - merged_at - opened_at in hours, median over PRs merged in the window
 */

export type GroupBy = "repo" | "language";
export type Window = "30d" | "90d" | "all";

export interface MetricBucket {
  key: string;
  /** PRs the member opened inside the window (the exception to the finish-date rule). */
  contribution_count: number;
  /** The open/closed/merged split of the member's confirmed PRs, not windowed. */
  open: number;
  closed: number;
  merged: number;
  finished: number;
  reached_review: number;
  first_time_passes: number;
  first_time_pass_rate: number | null;
  median_time_to_merge_hours: number | null;
  review_rounds: number;
}

export interface MetricsResult {
  group: GroupBy;
  window: Window;
  buckets: MetricBucket[];
  totals: MetricBucket;
}

interface WindowRow {
  group_key: string;
  state: string;
  opened_at: string;
  merged_at: string | null;
  closed_at: string | null;
  reached_review: number;
  rounds: number;
}

interface SplitRow {
  group_key: string;
  open: number;
  closed: number;
  merged: number;
  contribution_count: number;
}

interface AuthoredIssueRow {
  group_key: string;
  authored_issues: number;
}

export function windowStart(window: Window, now: Date): string | null {
  if (window === "all") return null;
  const days = window === "30d" ? 30 : 90;
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
}

/** The grouping expression, chosen with the group parameter, never from user text. */
function keyExpression(group: GroupBy): string {
  return group === "repo" ? "r.owner || '/' || r.name" : "COALESCE(r.primary_language, 'Unknown')";
}

/**
 * PRs that finished inside the window. `COALESCE(merged_at, closed_at)` is the finish
 * time, and idx_pull_requests_user_finished indexes exactly that expression, so the
 * filter is a range search rather than a scan (Q2 proves it with EXPLAIN QUERY PLAN).
 */
export function windowSql(group: GroupBy, windowed = true): string {
  // The windowed and unwindowed forms are separate statements on purpose: an
  // `(? IS NULL OR expr >= ?)` predicate stops SQLite using the finish-time index as a
  // range, which would quietly turn Q2's index claim into a full scan of the member's
  // rows. `windowed: false` is only used for window=all.
  return (
    `SELECT ${keyExpression(group)} AS group_key, p.state AS state, p.opened_at AS opened_at, ` +
    "p.merged_at AS merged_at, p.closed_at AS closed_at, p.reached_review AS reached_review, " +
    "COALESCE(rr.rounds, 0) AS rounds " +
    "FROM pull_requests p JOIN repos r ON r.id = p.repo_id " +
    "LEFT JOIN (SELECT pr_id, COUNT(*) AS rounds FROM review_rounds GROUP BY pr_id) rr ON rr.pr_id = p.id " +
    "WHERE p.user_id = ? AND p.confirmed = 1 AND p.state <> 'open'" +
    (windowed ? " AND COALESCE(p.merged_at, p.closed_at) >= ?" : "")
  );
}

/** The split (state counts, not windowed) and the contribution count (by opened_at). */
export function splitSql(group: GroupBy): string {
  return (
    `SELECT ${keyExpression(group)} AS group_key, ` +
    "SUM(CASE WHEN p.state = 'open' THEN 1 ELSE 0 END) AS open, " +
    "SUM(CASE WHEN p.state = 'closed' THEN 1 ELSE 0 END) AS closed, " +
    "SUM(CASE WHEN p.state = 'merged' THEN 1 ELSE 0 END) AS merged, " +
    "SUM(CASE WHEN ? IS NULL OR p.opened_at >= ? THEN 1 ELSE 0 END) AS contribution_count " +
    "FROM pull_requests p JOIN repos r ON r.id = p.repo_id " +
    "WHERE p.user_id = ? AND p.confirmed = 1 GROUP BY group_key"
  );
}

/**
 * The authored-issue half of `contribution` (AUD-13).
 *
 * The tech-spec defines contribution as "a PR **or issue** authored by the member on a public
 * GitHub repo", and the owner confirmed that reading for this round. The authored issues the
 * ledger knows about are in `issues_authored`; nothing read them into the metric, so a member
 * with authored public issues showed 0.
 *
 * Two limits, both stated rather than hidden:
 *  - only PUBLIC repositories count (the same D14 rule every other surface obeys);
 *  - an issue is placed in a window by its created date, which the sync's authored-issue
 *    discovery now records (follow-up job 2). A row with no date counts in every window.
 * @param {GroupBy} group
 * @returns {string}
 */
function authoredIssueSql(group: GroupBy, windowed = false): string {
  return (
    `SELECT ${keyExpression(group)} AS group_key, COUNT(*) AS authored_issues ` +
    "FROM issues_authored a JOIN repos r ON r.id = a.repo_id " +
    // An issue is placed in a window by when it was opened, like a pull request. A row with no
    // date (written before the discovery step recorded one) counts in every window.
    "WHERE a.user_id = ? AND r.is_private = 0" +
    (windowed ? " AND (a.created_at IS NULL OR a.created_at >= ?)" : "") +
    " GROUP BY group_key"
  );
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function hoursBetween(from: string, to: string): number | null {
  const start = Date.parse(from);
  const end = Date.parse(to);
  if (Number.isNaN(start) || Number.isNaN(end) || end < start) return null;
  return (end - start) / 3_600_000;
}

interface Accumulator {
  key: string;
  contribution_count: number;
  open: number;
  closed: number;
  merged: number;
  finished: number;
  reachedReviewFinished: number;
  firstTimePasses: number;
  reviewRounds: number;
  mergeHours: number[];
}

function emptyAccumulator(key: string): Accumulator {
  return {
    key,
    contribution_count: 0,
    open: 0,
    closed: 0,
    merged: 0,
    finished: 0,
    reachedReviewFinished: 0,
    firstTimePasses: 0,
    reviewRounds: 0,
    mergeHours: [],
  };
}

function addWindowRow(target: Accumulator, row: WindowRow): void {
  target.finished += 1;
  target.reviewRounds += Number(row.rounds ?? 0);
  const reviewed = row.reached_review === 1;
  if (reviewed) target.reachedReviewFinished += 1;
  if (reviewed && row.state === "merged" && Number(row.rounds ?? 0) === 0) target.firstTimePasses += 1;
  if (row.state === "merged" && row.merged_at !== null) {
    const hours = hoursBetween(row.opened_at, row.merged_at);
    if (hours !== null) target.mergeHours.push(hours);
  }
}

function addSplitRow(target: Accumulator, row: SplitRow): void {
  target.open += Number(row.open ?? 0);
  target.closed += Number(row.closed ?? 0);
  target.merged += Number(row.merged ?? 0);
  target.contribution_count += Number(row.contribution_count ?? 0);
}

function finalise(accumulator: Accumulator): MetricBucket {
  const rate =
    accumulator.reachedReviewFinished === 0
      ? null
      : round2((accumulator.firstTimePasses / accumulator.reachedReviewFinished) * 100);
  return {
    key: accumulator.key,
    contribution_count: accumulator.contribution_count,
    open: accumulator.open,
    closed: accumulator.closed,
    merged: accumulator.merged,
    finished: accumulator.finished,
    reached_review: accumulator.reachedReviewFinished,
    first_time_passes: accumulator.firstTimePasses,
    first_time_pass_rate: rate,
    median_time_to_merge_hours: median(accumulator.mergeHours),
    review_rounds: accumulator.reviewRounds,
  };
}

export async function computeMetrics(
  db: Db,
  member: Member,
  group: GroupBy,
  window: Window,
  now: Date,
): Promise<MetricsResult> {
  const start = windowStart(window, now);

  // Two queries: the rates over finished-in-window PRs, and the split plus the
  // contribution count. Confirmed rows only - an unconfirmed row counts toward
  // nothing (A18).
  const windowQuery = db.prepare(windowSql(group, start !== null));
  const windowRows = (
    start === null
      ? await windowQuery.bind(member.id).all<WindowRow>()
      : await windowQuery.bind(member.id, start).all<WindowRow>()
  ).results;
  const splitRows = (
    await db
      .prepare(splitSql(group))
      .bind(start, start, member.id)
      .all<SplitRow>()
  ).results;
  // AUD-13: authored public issues are contributions too (tech-spec: a PR *or issue* authored by
  // the member on a public repo). Read separately because they live in their own table; a member
  // with authored issues and no pull requests still gets a row.
  const issueQuery = db.prepare(authoredIssueSql(group, start !== null));
  const issueRows = (
    start === null ? await issueQuery.bind(member.id).all<AuthoredIssueRow>() : await issueQuery.bind(member.id, start).all<AuthoredIssueRow>()
  ).results;

  const buckets = new Map<string, Accumulator>();
  const totals = emptyAccumulator("all");

  const bucketFor = (key: string): Accumulator => {
    const existing = buckets.get(key);
    if (existing !== undefined) return existing;
    const created = emptyAccumulator(key);
    buckets.set(key, created);
    return created;
  };

  // The split is the spine: a group with PRs but none finished in the window still
  // gets a row (with a null rate) rather than vanishing from the dashboard.
  for (const row of splitRows) {
    addSplitRow(bucketFor(row.group_key), row);
    addSplitRow(totals, row);
  }
  for (const row of windowRows) {
    addWindowRow(bucketFor(row.group_key), row);
    addWindowRow(totals, row);
  }
  // Authoring an issue is a contribution (AUD-13). It does not enter any rate: the rates are
  // defined over pull requests that FINISHED, and an issue has no merge, no review rounds and no
  // time-to-merge to contribute to.
  for (const row of issueRows) {
    const count = Number(row.authored_issues ?? 0);
    bucketFor(row.group_key).contribution_count += count;
    totals.contribution_count += count;
  }

  const ordered = [...buckets.values()]
    .map(finalise)
    .sort((a, b) => (a.key === b.key ? 0 : a.key < b.key ? -1 : 1));

  return { group, window, buckets: ordered, totals: finalise(totals) };
}
