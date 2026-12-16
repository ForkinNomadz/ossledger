import { json, jsonError } from "./http.ts";
import { affectedRows } from "./d1.ts";
import type { Db } from "./d1.ts";
import type { RouteContext } from "./routes.ts";
import { podFor, projectsFor } from "./spaces.ts";
import { agoLabel, countWithUnit, n } from "./format.ts";
import { REQUEST_LAPSE_DAYS } from "./reviews-lifecycle.ts";
import { raiseAlert } from "./alerts.ts";
import { completeReviewTurn } from "./rotation.ts";
import { REVIEW_POINTS } from "./credits.ts";
// FEAT-PDC (D26): a pod review asked for or finished queues one short post for the pod's channel.
import { appLink, enqueuePostSql, reviewAskedBody, reviewDoneBody } from "./pod-channel.ts";

/**
 * Pod review requests (D22): a member who shares with a pod asks that pod to review one of their
 * own pull requests before it goes upstream.
 *
 * The rules that matter, and why each one exists:
 *
 *  - **Nothing is posted to GitHub.** A request, a take and a finished review are facts this
 *    platform keeps for its members. No route in this file calls GitHub, so none can spend a
 *    member's call budget and none can write anywhere on anybody's behalf (D14, D22).
 *  - **Only the member's own open, confirmed pull request can be asked for.** An unconfirmed row
 *    is one the sync has not yet seen as theirs (A18): shown to a pod, it could be somebody
 *    else's work.
 *  - **One live request per pull request per pod** is enforced by a partial unique index, not by a
 *    check made first and lost in a race: two asks at the same moment cannot both be waiting.
 *  - **Sharing is all or nothing.** A member who does not share with the pod can neither ask nor
 *    take: a request shows the pull request of the member who asked and names the member who
 *    takes it (D22, AUD-01).
 *  - **The seven-day lapse is a comparison, not a job** (`lapse_at`, set when the request is made).
 *    Every read works the state out from it and every write refuses a request past it, so the
 *    nightly run and the ten-minute tick gain no query.
 *  - **Nothing of one member's history is another member's to read.** A member sees their own
 *    requests and the live requests of members who share; a finished request is history for the
 *    member who asked and for the member who reviewed it, and for nobody else.
 *
 * What happens to a member's requests when they leave, stop sharing or are deleted is in
 * `src/reviews-lifecycle.ts`. The credit a finished review earns is read in `src/credits.ts`.
 */

export type ReviewState = "open" | "taken" | "done" | "withdrawn" | "lapsed";

/** How many rows each list of the Reviews tab carries at most. */
const ASKED_OF_YOU_LIMIT = 50;
const YOU_ASKED_LIMIT = 30;

/** The longest note a requester may write, and the longest outcome a reviewer may write. */
export const NOTE_MAX = 500;
export const OUTCOME_MAX = 300;

const DAY_MS = 86_400_000;

/**
 * The state a request is in, as far as everybody reading it is concerned.
 *
 * An untaken request past its lapse time is `lapsed`, whatever its stored state says: the stored
 * state is only settled when something next writes to that pull request's requests in the pod.
 * @param {{ state: ReviewState, lapse_at: string }} request
 * @param {string} now
 * @returns {ReviewState}
 */
function effectiveState(request: { state: ReviewState; lapse_at: string }, now: string): ReviewState {
  if (request.state === "open" && Date.parse(request.lapse_at) <= Date.parse(now)) return "lapsed";
  return request.state;
}

/** Is a constraint failure (the partial unique index refusing a second live request)? */
function isConstraintError(error: unknown): boolean {
  return error instanceof Error && /UNIQUE|constraint/i.test(error.message);
}

/** Does the member share with this pod? Membership is checked before this, by `podFor`. */
async function sharesWith(db: Db, spaceId: string, userId: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT share_activity FROM sharing_prefs WHERE user_id = ? AND space_id = ?")
    .bind(userId, spaceId)
    .first<{ share_activity: number }>();
  return Number(row?.share_activity ?? 0) === 1;
}

/**
 * Settle the requests for one pull request in one pod that have lapsed untouched.
 *
 * A request stays `open` in the table after its seven days until something writes here; this is
 * that something. It runs first in the batch that adds a new request, so the new one is not
 * refused for the sake of a request that is already over.
 */
function settleLapsedSql(): string {
  return (
    "UPDATE pod_review_requests SET state = 'lapsed', closed_at = ? " +
    "WHERE space_id = ? AND pr_id = ? AND state = 'open' AND julianday(lapse_at) <= julianday(?)"
  );
}

/* --------------------------------------------------------------------------- */
/* The rows, as the two lists show them                                         */
/* --------------------------------------------------------------------------- */

interface RequestRow {
  id: string;
  space_id: string;
  pr_id: string;
  requester_id: string;
  note: string;
  state: ReviewState;
  reviewer_id: string | null;
  requested_at: string;
  lapse_at: string;
  taken_at: string | null;
  done_at: string | null;
  outcome: string | null;
  review_url: string | null;
  number: number;
  title: string;
  url: string;
  repo: string;
  repo_id: string;
  requester_login: string;
  reviewer_login: string | null;
  requester_in_pod: number;
  requester_sharing: number;
}

const REQUEST_COLUMNS =
  "r.id AS id, r.space_id AS space_id, r.pr_id AS pr_id, r.requester_id AS requester_id, r.note AS note, " +
  "r.state AS state, r.reviewer_id AS reviewer_id, r.requested_at AS requested_at, r.lapse_at AS lapse_at, " +
  "r.taken_at AS taken_at, r.done_at AS done_at, r.outcome AS outcome, r.review_url AS review_url, " +
  "p.repo_id AS repo_id, p.number AS number, p.title AS title, p.pr_url AS url, (ro.owner || '/' || ro.name) AS repo, " +
  "ru.login AS requester_login, vu.login AS reviewer_login, " +
  "(SELECT COUNT(*) FROM space_members m WHERE m.space_id = r.space_id AND m.user_id = r.requester_id) AS requester_in_pod, " +
  "COALESCE((SELECT s.share_activity FROM sharing_prefs s WHERE s.space_id = r.space_id AND s.user_id = r.requester_id), 0) AS requester_sharing";

const REQUEST_FROM =
  "FROM pod_review_requests r JOIN pull_requests p ON p.id = r.pr_id JOIN repos ro ON ro.id = p.repo_id " +
  "JOIN users ru ON ru.id = r.requester_id LEFT JOIN users vu ON vu.id = r.reviewer_id";

/**
 * How long a request has before it lapses, in the words a member reads.
 * @param {string} lapseAt
 * @param {string} now
 * @returns {{ days_left: number, display: string }}
 */
function timeLeft(lapseAt: string, now: string): { days_left: number; display: string } {
  const ms = Date.parse(lapseAt) - Date.parse(now);
  if (ms <= 0) return { days_left: 0, display: "Lapses today" };
  const days = Math.ceil(ms / DAY_MS);
  if (days <= 0) return { days_left: 0, display: "Less than a day left" };
  return { days_left: days, display: `${countWithUnit(days, "day")} left` };
}

/** The pull request, as a link. The id is included only for the member who owns it. */
function prView(row: RequestRow, withId: boolean): Record<string, unknown> {
  return {
    ...(withId ? { id: row.pr_id } : {}),
    number: Number(row.number),
    title: row.title,
    repo: row.repo,
    url: row.url,
  };
}

/**
 * A request somebody else asked for, as the member reading it sees it in "Asked of you".
 * @param {RequestRow} row
 * @param {{ id: string }} viewer
 * @param {string} now
 * @param {boolean} viewerShares
 */
function askedOfYouView(row: RequestRow, viewer: { id: string }, now: string, viewerShares: boolean): Record<string, unknown> {
  const state = effectiveState(row, now);
  const mine = row.reviewer_id === viewer.id;
  return {
    id: row.id,
    state,
    note: row.note,
    note_display: row.note === "" ? "" : row.note,
    pr: prView(row, false),
    requester: row.requester_login,
    requested_at: row.requested_at,
    when_display: agoLabel(row.requested_at, now),
    lapse_at: row.lapse_at,
    time_left: timeLeft(row.lapse_at, now).display,
    // FR-R4: the bar drains from the ask, so a review already in somebody's hands still shows the
    // seven days running out. The figure is in hours, so the bar does not jump a whole day at a time.
    hours_left: Math.max(0, Math.round((Date.parse(row.lapse_at) - Date.parse(now)) / 3_600_000)),
    taken_by: row.reviewer_login,
    taken_by_you: mine,
    when_taken_display: row.taken_at === null ? "" : agoLabel(row.taken_at, now),
    // Only a live, untaken request inside its seven days can be taken, and only by a member who
    // shares with the pod. The decisions are made here so the page cannot offer a dead button.
    can_take: viewerShares && state === "open" && row.requester_id !== viewer.id,
    can_finish: mine && state === "taken",
  };
}

/** The status line of the member's own request, the reference's "Waiting for a reviewer" column. */
function askedByYouStatus(row: RequestRow, now: string): string {
  const state = effectiveState(row, now);
  switch (state) {
    case "open":
      return "Waiting for a reviewer";
    case "taken":
      return row.reviewer_login === null ? "Being reviewed" : `Being reviewed by ${row.reviewer_login}`;
    case "done":
      return row.outcome === null || row.outcome === "" ? "Done" : `Done: ${row.outcome}`;
    case "withdrawn":
      return "Withdrawn";
    case "lapsed":
      return `Lapsed after ${REQUEST_LAPSE_DAYS} days without a reviewer`;
  }
}

function askedByYouView(row: RequestRow, now: string): Record<string, unknown> {
  const state = effectiveState(row, now);
  return {
    id: row.id,
    state,
    note: row.note,
    pr: prView(row, true),
    requested_at: row.requested_at,
    when_display: agoLabel(row.requested_at, now),
    status_display: askedByYouStatus(row, now),
    lapse_at: row.lapse_at,
    time_left: timeLeft(row.lapse_at, now).display,
    hours_left: Math.max(0, Math.round((Date.parse(row.lapse_at) - Date.parse(now)) / 3_600_000)),
    reviewer: state === "done" || state === "taken" ? row.reviewer_login : null,
    outcome: state === "done" ? row.outcome : null,
    review_url: state === "done" ? row.review_url : null,
    done_when_display: state === "done" && row.done_at !== null ? agoLabel(row.done_at, now) : "",
    // An untaken request inside its seven days is the only one the requester can take back.
    can_withdraw: state === "open",
  };
}

/** One request by id, in one pod. Null when the pod has no such request. */
async function loadRequest(db: Db, spaceId: string, requestId: string): Promise<RequestRow | null> {
  return db
    .prepare(`SELECT ${REQUEST_COLUMNS} ${REQUEST_FROM} WHERE r.space_id = ? AND r.id = ?`)
    .bind(spaceId, requestId)
    .first<RequestRow>();
}

/* --------------------------------------------------------------------------- */
/* The figures the screen draws (FEAT-R, item 7)                                */
/* --------------------------------------------------------------------------- */

/** How far back the counts, the chart and the wait look. Seven weeks is 49 days; 70 is the round number above it. */
const FIGURE_WINDOW_DAYS = 100;

/** How many rows one read may consider when it works out the screen's figures. */
const FIGURE_ROW_LIMIT = 500;

/** The longest a finished review stays in the "typical wait" sample. */
const WAIT_WINDOW_DAYS = 90;

/** The month names the weekly chart's labels use, fixed so a label cannot move with the machine's locale. */
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * The Monday that starts the week a time falls in, in UTC, as `YYYY-MM-DD`.
 * @param {Date} date
 * @returns {string}
 */
function weekStart(date: Date): string {
  const day = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  // getUTCDay(): 0 is Sunday, so a Monday start is 1 and Sunday belongs to the week before.
  const back = (day.getUTCDay() + 6) % 7;
  day.setUTCDate(day.getUTCDate() - back);
  return day.toISOString().slice(0, 10);
}

/** `2 Dec`, from a `YYYY-MM-DD` week start. */
function weekLabel(start: string): string {
  const date = new Date(`${start}T00:00:00Z`);
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()] ?? ""}`;
}

/** The seven week starts this chart draws, oldest first, the last one being the current week. */
function weekStarts(now: string): string[] {
  const starts: string[] = [];
  const today = new Date(now);
  for (let back = 6; back >= 0; back -= 1) {
    const date = new Date(today.getTime() - back * 7 * DAY_MS);
    starts.push(weekStart(date));
  }
  return starts;
}

/**
 * The median of a list of numbers, or null when the list is empty. The median of an even count is
 * the mean of the two in the middle, which is what "typical" means here.
 * @param {number[]} values
 * @returns {number | null}
 */
function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle] ?? null;
  const lower = sorted[middle - 1] ?? 0;
  const upper = sorted[middle] ?? 0;
  return (lower + upper) / 2;
}

/** One row of the figure read: only what the counts, the chart and the wait need. */
interface FigureRow {
  state: ReviewState;
  lapse_at: string;
  requested_at: string;
  taken_at: string | null;
  done_at: string | null;
  requester_id: string;
  reviewer_id: string | null;
}

/**
 * The figures for the screen, over the rows this member may see and no others (F2-R12, AUD-01).
 *
 * A member's own requests are always theirs to count; another member's row counts only while they
 * are in the pod and sharing with it. That is the same rule the two lists apply, expressed once, so
 * a count cannot disagree with the list it sits above.
 *
 * Three figures come out of one read: the counts by state, the seven weeks, and the typical wait.
 * One read rather than three keeps the whole screen to a fixed number of D1 queries (FR-R12).
 * @param {Db} db
 * @param {string} spaceId
 * @param {{ id: string }} viewer
 * @param {string} now
 * @returns {Promise<{ counts: { waiting: number, in_review: number, reviewed: number, closed: number }, weekly: { start: string, label: string, pod: number, you: number }[], typical_wait_hours: number | null }>}
 */
async function figuresFor(db: Db, spaceId: string, viewer: { id: string }, now: string): Promise<{
  counts: { waiting: number; in_review: number; reviewed: number; closed: number };
  weekly: { start: string; label: string; pod: number; you: number }[];
  typical_wait_hours: number | null;
}> {
  const windowStart = new Date(Date.parse(now) - FIGURE_WINDOW_DAYS * DAY_MS).toISOString();
  const rows = (
    await db
      .prepare(
        "SELECT r.state AS state, r.lapse_at AS lapse_at, r.requested_at AS requested_at, r.taken_at AS taken_at, " +
          "r.done_at AS done_at, r.requester_id AS requester_id, r.reviewer_id AS reviewer_id " +
          "FROM pod_review_requests r " +
          "LEFT JOIN space_members m ON m.space_id = r.space_id AND m.user_id = r.requester_id " +
          "LEFT JOIN sharing_prefs sp ON sp.space_id = r.space_id AND sp.user_id = r.requester_id " +
          "WHERE r.space_id = ? " +
          "AND ((m.user_id IS NOT NULL AND COALESCE(sp.share_activity, 0) = 1) OR r.requester_id = ? OR r.reviewer_id = ?) " +
          "AND (r.state IN ('open', 'taken') OR COALESCE(r.done_at, r.closed_at, r.requested_at) >= ?) " +
          "ORDER BY r.requested_at DESC LIMIT ?",
      )
      .bind(spaceId, viewer.id, viewer.id, windowStart, FIGURE_ROW_LIMIT)
      .all<FigureRow>()
  ).results;

  // The counts are the pod's whole story, not the window above it: a review finished two years ago
  // is still a review this pod finished, and a count that quietly dropped it would be a lie about a
  // number the screen states plainly. So they come from one aggregate over every row the member may
  // see, and only the chart's weeks and the wait take the window.
  const counted = await db
    .prepare(
      "SELECT " +
        "SUM(CASE WHEN r.state = 'open' THEN 1 ELSE 0 END) AS open_now, " +
        "SUM(CASE WHEN r.state = 'taken' THEN 1 ELSE 0 END) AS taken_now, " +
        "SUM(CASE WHEN r.state = 'done' THEN 1 ELSE 0 END) AS done_total, " +
        "SUM(CASE WHEN r.state IN ('lapsed', 'withdrawn') THEN 1 ELSE 0 END) AS closed_total " +
        "FROM pod_review_requests r " +
        "LEFT JOIN space_members m ON m.space_id = r.space_id AND m.user_id = r.requester_id " +
        "LEFT JOIN sharing_prefs sp ON sp.space_id = r.space_id AND sp.user_id = r.requester_id " +
        "WHERE r.space_id = ? " +
        "AND ((m.user_id IS NOT NULL AND COALESCE(sp.share_activity, 0) = 1) OR r.requester_id = ? OR r.reviewer_id = ?)",
    )
    .bind(spaceId, viewer.id, viewer.id)
    .first<{ open_now: number | null; taken_now: number | null; done_total: number | null; closed_total: number | null }>();

  const counts = { waiting: 0, in_review: 0, reviewed: 0, closed: 0 };
  const weeks = weekStarts(now);
  const chart = weeks.map((start) => ({ start, label: weekLabel(start), pod: 0, you: 0 }));
  const waitSample: number[] = [];
  const waitSince = Date.parse(now) - WAIT_WINDOW_DAYS * DAY_MS;
  const firstWeek = `${weeks[0] ?? ""}T00:00:00Z`;

  // An untaken request past its lapse is closed, whatever its stored state says: it is counted as
  // closed here and taken off the waiting count, which is the same rule the lists apply.
  let lapsedOpen = 0;
  for (const row of rows) {
    if (row.state === "open" && effectiveState(row, now) === "lapsed") lapsedOpen += 1;
  }
  counts.closed = Number(counted?.closed_total ?? 0) + lapsedOpen;
  counts.reviewed = Number(counted?.done_total ?? 0);
  counts.in_review = Number(counted?.taken_now ?? 0);
  counts.waiting = Math.max(0, Number(counted?.open_now ?? 0) - lapsedOpen);

  for (const row of rows) {
    const state = effectiveState(row, now);
    if (state === "done" && row.done_at !== null) {
      const start = weekStart(new Date(row.done_at));
      const bucket = chart.find((entry) => entry.start === start);
      if (bucket !== undefined && row.done_at >= firstWeek) {
        bucket.pod += 1;
        if (row.reviewer_id === viewer.id) bucket.you += 1;
      }
    }

    // The wait a member actually experiences: from the ask to the moment somebody took it. Only
    // takes inside the last 90 days are in the sample, so an old habit does not describe today.
    if (row.taken_at !== null && Date.parse(row.taken_at) >= waitSince) {
      const hours = (Date.parse(row.taken_at) - Date.parse(row.requested_at)) / 3_600_000;
      if (Number.isFinite(hours) && hours >= 0) waitSample.push(hours);
    }
  }

  const typical = median(waitSample);
  return {
    counts,
    weekly: chart,
    typical_wait_hours: typical === null ? null : Math.round(typical * 10) / 10,
  };
}

/**
 * The viewer's finished reviews as the reviewer, newest first, twenty at most, with the pull
 * request they were asked about.
 * @param {Db} db
 * @param {string} spaceId
 * @param {{ id: string }} viewer
 * @param {string} now
 * @returns {Promise<{ total: number, credits: number, rows: Record<string, unknown>[] }>}
 */
async function finishedByViewer(db: Db, spaceId: string, viewer: { id: string }, now: string): Promise<{ total: number; credits: number; rows: Record<string, unknown>[] }> {
  // F2-R10: a review earns once per request, so the credits figure counts the pull requests the
  // viewer finished rather than the rows - a second review of the same pull request earns nothing.
  const totals = await db
    .prepare(
      "SELECT COUNT(*) AS done_total, COUNT(DISTINCT pr_id) AS distinct_prs FROM pod_review_requests " +
        "WHERE space_id = ? AND reviewer_id = ? AND state = 'done'",
    )
    .bind(spaceId, viewer.id)
    .first<{ done_total: number; distinct_prs: number }>();
  const rows = (
    await db
      .prepare(
        `SELECT ${REQUEST_COLUMNS} ${REQUEST_FROM} WHERE r.space_id = ? AND r.reviewer_id = ? AND r.state = 'done' ` +
          "ORDER BY r.done_at DESC, r.rowid DESC LIMIT 20",
      )
      .bind(spaceId, viewer.id)
      .all<RequestRow>()
  ).results;
  return {
    total: Number(totals?.done_total ?? 0),
    credits: Number(totals?.distinct_prs ?? 0) * REVIEW_POINTS,
    rows: rows.map((row) => ({
      id: row.id,
      pr: prView(row, false),
      requester: row.requester_login,
      done_when_display: row.done_at === null ? "" : agoLabel(row.done_at, now),
      outcome: row.outcome,
      review_url: row.review_url,
    })),
  };
}

/**
 * The viewer's own open, confirmed pull requests that the Ask form can offer, each marked with the
 * live request it already has in this pod, if any (F2-R2). A row with a live request is offered too,
 * with the reason: a form that silently leaves it out is a form a member cannot understand.
 * @param {Db} db
 * @param {string} spaceId
 * @param {{ id: string }} viewer
 * @returns {Promise<{ id: string, number: number, title: string, repo: string, url: string, live_state: string | null }[]>}
 */
async function askableFor(db: Db, spaceId: string, viewer: { id: string }): Promise<{ id: string; number: number; title: string; repo: string; url: string; live_state: string | null }[]> {
  return (
    await db
      .prepare(
        "SELECT p.id AS id, p.number AS number, p.title AS title, p.pr_url AS url, (ro.owner || '/' || ro.name) AS repo, " +
          "(SELECT rq.state FROM pod_review_requests rq WHERE rq.space_id = ? AND rq.pr_id = p.id AND rq.state IN ('open', 'taken') LIMIT 1) AS live_state " +
          "FROM pull_requests p JOIN repos ro ON ro.id = p.repo_id " +
          "WHERE p.user_id = ? AND p.state = 'open' AND p.confirmed = 1 ORDER BY p.opened_at DESC, p.number DESC LIMIT 100",
      )
      .bind(spaceId, viewer.id)
      .all<{ id: string; number: number; title: string; repo: string; url: string; live_state: string | null }>()
  ).results;
}

/** The pod's repositories in the pod's own order live in src/spaces.ts (`projectsFor`), shared by
 * the Reviews tab and the Activity, Metrics and Leaderboard tabs (FEAT-AML). */

/* --------------------------------------------------------------------------- */
/* GET /api/v1/spaces/:id/reviews - the Reviews tab                             */
/* --------------------------------------------------------------------------- */

/**
 * Members only. The caller's own requests, and the live requests of members who share with the
 * pod. No other member's finished request is in the answer.
 * @param {RouteContext} ctx
 * @returns {Promise<Response>}
 */
export async function reviewsGet(ctx: RouteContext): Promise<Response> {
  const found = await podFor(ctx.env.DB, ctx.params["id"] ?? "", ctx.member.id);
  if (found === null) return jsonError(404, "not_found");
  const spaceId = found.pod.id;
  const db = ctx.env.DB;
  const now = ctx.now;

  const sharing = await sharesWith(db, spaceId, ctx.member.id);

  // Live requests from other members. Whether the member who asked still shares with the pod is
  // part of the row (AUD-01): a member who has turned sharing off, or left, is in no list by name,
  // so their requests are not offered even in the moment before their departure has settled them.
  const liveRows = (
    await db
      .prepare(
        `SELECT ${REQUEST_COLUMNS} ${REQUEST_FROM} WHERE r.space_id = ? AND r.requester_id <> ? AND r.state IN ('open', 'taken') ` +
          "ORDER BY r.requested_at ASC, r.rowid ASC LIMIT ?",
      )
      .bind(spaceId, ctx.member.id, ASKED_OF_YOU_LIMIT)
      .all<RequestRow>()
  ).results;
  const live = liveRows.filter(
    (row) =>
      // Untaken and past its seven days is not on offer...
      effectiveState(row, now) !== "lapsed" &&
      // ...and neither is a request from a member who has stopped sharing with the pod, or left
      // it: their pull request is not the pod's to show (D22, AUD-01).
      Number(row.requester_in_pod) === 1 &&
      Number(row.requester_sharing) === 1,
  );

  const ownRows = (
    await db
      .prepare(`SELECT ${REQUEST_COLUMNS} ${REQUEST_FROM} WHERE r.space_id = ? AND r.requester_id = ? ORDER BY r.requested_at DESC, r.rowid DESC LIMIT ?`)
      .bind(spaceId, ctx.member.id, YOU_ASKED_LIMIT + 1)
      .all<RequestRow>()
  ).results;

  // The pull requests behind "Asked of you" are other members', so the reader cannot open them
  // here in the drawer (that is the reader's own list, and answers 404 for anybody else's): the
  // page links to GitHub for those, and to the drawer for the reader's own.
  //
  // FEAT-R (item 7): the screen is one read. The counts, the chart, the typical wait, the
  // viewer's finished reviews and the pull requests they can ask about all come from here, in
  // the same scope rules as the two lists above.
  const [figures, finished, askable, projects] = await Promise.all([
    figuresFor(db, spaceId, ctx.member, now),
    finishedByViewer(db, spaceId, ctx.member, now),
    askableFor(db, spaceId, ctx.member),
    projectsFor(db, spaceId),
  ]);

  return json(
    200,
    {
      id: spaceId,
      name: found.pod.name,
      you: ctx.member.login,
      sharing,
      lapse_days: REQUEST_LAPSE_DAYS,
      review_points: REVIEW_POINTS,
      counts: figures.counts,
      weekly: figures.weekly,
      typical_wait_hours: figures.typical_wait_hours,
      projects,
      your_finished: {
        total: finished.total,
        total_display: n(finished.total),
        credits: finished.credits,
        rows: finished.rows,
      },
      askable: { rows: askable },
      // A member who does not share is not offered reviews, because taking one would name them
      // on a shared page (D22). The page says so rather than showing an empty list.
      not_sharing_note: sharing
        ? null
        : "Reviews are offered to members who share with this pod. Members has the switch.",
      asked_of_you: {
        total: live.length,
        total_display: n(live.length),
        rows: live.map((row) => askedOfYouView(row, ctx.member, now, sharing)),
      },
      you_asked: {
        total_display: ownRows.length > YOU_ASKED_LIMIT ? `${n(YOU_ASKED_LIMIT)} shown, newest first` : n(ownRows.length),
        rows: ownRows.slice(0, YOU_ASKED_LIMIT).map((row) => askedByYouView(row, now)),
      },
      // The method a reviewer follows is the Standard's own, and the page names it and links to
      // the page that describes the Standard (design/reference/structure.js, "How pod reviews work").
      method: {
        name: "oss-evidence-review",
        href: "#/lessons",
        label: "About the Standard",
      },
    },
    { "cache-control": "no-store" },
  );
}

/* --------------------------------------------------------------------------- */
/* POST /api/v1/spaces/:id/reviews - ask the pod to review a pull request        */
/* --------------------------------------------------------------------------- */

/**
 * Body: `{ pr: <the caller's pull request id>, note?: string }`.
 * @param {RouteContext} ctx
 * @returns {Promise<Response>}
 */
export async function reviewsAsk(ctx: RouteContext): Promise<Response> {
  const found = await podFor(ctx.env.DB, ctx.params["id"] ?? "", ctx.member.id);
  if (found === null) return jsonError(404, "not_found");
  const spaceId = found.pod.id;

  let body: { pr?: unknown; note?: unknown };
  try {
    body = (await ctx.request.json()) as { pr?: unknown; note?: unknown };
  } catch {
    return jsonError(400, "invalid_body");
  }

  const prId = typeof body.pr === "string" ? body.pr.trim() : "";
  if (prId === "") return jsonError(400, "pr_required");

  // A note is optional. It is kept as the member wrote it and shown as text; only its length is
  // bounded, so one note cannot become a page of its own.
  const note = typeof body.note === "string" ? body.note.trim() : "";
  if (note.length > NOTE_MAX) {
    return jsonError(400, "note_too_long");
  }

  // Sharing is all or nothing (D22): a member who has not opted in does not show the pod their
  // pull requests, and asking is exactly that.
  if (!(await sharesWith(ctx.env.DB, spaceId, ctx.member.id))) return jsonError(403, "sharing_off");

  // The caller's own row only: a pull request that is somebody else's is "not found", so an id
  // cannot be probed (A1). Then it must be open, and confirmed as theirs by the sync. The
  // repository and title ride on this same read for the channel's post (FEAT-PDC).
  const pr = await ctx.env.DB
    .prepare(
      "SELECT p.state AS state, p.confirmed AS confirmed, p.number AS number, p.title AS title, " +
        "ro.owner AS owner, ro.name AS name FROM pull_requests p JOIN repos ro ON ro.id = p.repo_id " +
        "WHERE p.id = ? AND p.user_id = ?",
    )
    .bind(prId, ctx.member.id)
    .first<{ state: string; confirmed: number; number: number; title: string; owner: string; name: string }>();
  if (pr === null) return jsonError(404, "not_found");
  if (pr.state !== "open") {
    return json(
      409,
      { error: "pull_request_not_open", detail: "A review can be asked for an open pull request only." },
      { "cache-control": "no-store" },
    );
  }
  if (Number(pr.confirmed) !== 1) {
    return json(
      409,
      { error: "not_confirmed", detail: "Wait for the sync to confirm this pull request is yours, then ask again." },
      { "cache-control": "no-store" },
    );
  }

  const id = crypto.randomUUID();
  const lapseAt = new Date(Date.parse(ctx.now) + REQUEST_LAPSE_DAYS * DAY_MS).toISOString();
  try {
    // One batch: any request for this pull request that lapsed untouched is settled first, then
    // the new one is added. If a live request is already waiting, the index refuses the insert and
    // the whole batch (the settle included) is rolled back - to be done again by the next write.
    // FEAT-PDC (D26): the pod's Discord channel row is queued in the same batch, so a failed
    // batch writes neither the request nor its post.
    const queued = enqueuePostSql({
      spaceId,
      kind: "review_asked",
      dedupKey: `review_asked:${id}`,
      body: reviewAskedBody({
        asker: ctx.member.login,
        repo: `${pr.owner}/${pr.name}`,
        number: pr.number,
        title: pr.title,
        owner: pr.owner,
        name: pr.name,
        link: appLink(ctx.env, spaceId, "reviews"),
      }),
      createdAt: ctx.now,
      requireSharing: [ctx.member.id],
    });
    await ctx.env.DB.batch([
      ctx.env.DB.prepare(settleLapsedSql()).bind(ctx.now, spaceId, prId, ctx.now),
      ctx.env.DB
        .prepare(
          "INSERT INTO pod_review_requests (id, space_id, pr_id, requester_id, note, state, requested_at, lapse_at) " +
            "VALUES (?, ?, ?, ?, ?, 'open', ?, ?)",
        )
        .bind(id, spaceId, prId, ctx.member.id, note, ctx.now, lapseAt),
      ctx.env.DB.prepare(queued.sql).bind(...queued.values),
    ]);
  } catch (error) {
    if (isConstraintError(error)) {
      return json(
        409,
        { error: "already_requested", detail: "This pod has already been asked to review this pull request." },
        { "cache-control": "no-store" },
      );
    }
    throw error;
  }

  const row = await loadRequest(ctx.env.DB, spaceId, id);
  return json(201, { request: row === null ? { id } : askedByYouView(row, ctx.now) }, { "cache-control": "no-store" });
}

/* --------------------------------------------------------------------------- */
/* POST /api/v1/spaces/:id/reviews/withdraw - the requester takes it back        */
/* --------------------------------------------------------------------------- */

/**
 * Body: `{ request: <id> }`. The requester only, and only while the request is untaken and
 * inside its seven days: once somebody holds it, the review is theirs to finish or let go.
 * @param {RouteContext} ctx
 * @returns {Promise<Response>}
 */
export async function reviewsWithdraw(ctx: RouteContext): Promise<Response> {
  const found = await podFor(ctx.env.DB, ctx.params["id"] ?? "", ctx.member.id);
  if (found === null) return jsonError(404, "not_found");
  const spaceId = found.pod.id;

  let body: { request?: unknown };
  try {
    body = (await ctx.request.json()) as { request?: unknown };
  } catch {
    return jsonError(400, "invalid_body");
  }
  const requestId = typeof body.request === "string" ? body.request.trim() : "";
  if (requestId === "") return jsonError(400, "request_required");

  // The condition carries everything the rule needs: the caller asked for it, it is still
  // untaken, and its seven days have not passed. A write that changes nothing is the refusal.
  const changed = affectedRows(
    await ctx.env.DB
      .prepare(
        "UPDATE pod_review_requests SET state = 'withdrawn', closed_at = ? " +
          "WHERE id = ? AND space_id = ? AND requester_id = ? AND state = 'open' AND julianday(lapse_at) > julianday(?)",
      )
      .bind(ctx.now, requestId, spaceId, ctx.member.id, ctx.now)
      .run(),
  );
  if (changed === 1) {
    const row = await loadRequest(ctx.env.DB, spaceId, requestId);
    return json(200, { request: row === null ? { id: requestId } : askedByYouView(row, ctx.now) }, { "cache-control": "no-store" });
  }

  // Not withdrawn. Somebody else's request, or a request that is not there, is "not found";
  // the requester's own request in a state that cannot be withdrawn says which state that is.
  const existing = await ctx.env.DB
    .prepare("SELECT state, requester_id FROM pod_review_requests WHERE id = ? AND space_id = ?")
    .bind(requestId, spaceId)
    .first<{ state: ReviewState; requester_id: string }>();
  if (existing === null || existing.requester_id !== ctx.member.id) return jsonError(404, "not_found");

  if (existing.state === "open") {
    // Untaken and past its seven days: it has lapsed, and the stored state is settled here.
    await ctx.env.DB
      .prepare("UPDATE pod_review_requests SET state = 'lapsed', closed_at = ? WHERE id = ? AND state = 'open'")
      .bind(ctx.now, requestId)
      .run();
    return json(
      409,
      { error: "request_lapsed", detail: `Nobody took this request within ${REQUEST_LAPSE_DAYS} days, so it has lapsed. You can ask again.` },
      { "cache-control": "no-store" },
    );
  }
  return json(
    409,
    {
      error: "request_not_open",
      detail:
        existing.state === "taken"
          ? "Somebody is already reviewing it. It is theirs to finish or let go."
          : "This request has already ended.",
    },
    { "cache-control": "no-store" },
  );
}

/* --------------------------------------------------------------------------- */
/* POST /api/v1/spaces/:id/reviews/take - a member takes a request              */
/* --------------------------------------------------------------------------- */

/** The state wording a refused take reads, when the request is in a state that cannot be taken. */
function takeRefusal(state: ReviewState): { error: string; detail: string } {
  if (state === "taken") {
    return { error: "request_taken", detail: "Somebody is already reviewing it." };
  }
  return { error: "request_not_open", detail: "This request has already ended." };
}

/**
 * Body: `{ request: <id> }`. A member of the pod who shares with it, and never the requester.
 *
 * The take is one conditional write (F2-R4): of two members taking at the same moment exactly one
 * changes the row, and the other's write changes nothing. Nobody took it before the write, either:
 * a request past its seven days is refused as lapsed, and the refusal settles the stored state.
 * @param {RouteContext} ctx
 * @returns {Promise<Response>}
 */
export async function reviewsTake(ctx: RouteContext): Promise<Response> {
  const found = await podFor(ctx.env.DB, ctx.params["id"] ?? "", ctx.member.id);
  if (found === null) return jsonError(404, "not_found");
  const spaceId = found.pod.id;
  const db = ctx.env.DB;

  let body: { request?: unknown };
  try {
    body = (await ctx.request.json()) as { request?: unknown };
  } catch {
    return jsonError(400, "invalid_body");
  }
  const requestId = typeof body.request === "string" ? body.request.trim() : "";
  if (requestId === "") return jsonError(400, "request_required");

  // Taking a request puts the taker's name on a shared page, so a member who does not share is
  // refused exactly as they are refused the ask (D22, AUD-01).
  if (!(await sharesWith(db, spaceId, ctx.member.id))) return jsonError(403, "sharing_off");

  const changed = affectedRows(
    await db
      .prepare(
        "UPDATE pod_review_requests SET state = 'taken', reviewer_id = ?, taken_at = ? " +
          "WHERE id = ? AND space_id = ? AND state = 'open' AND requester_id <> ? " +
          "AND julianday(lapse_at) > julianday(?)",
      )
      .bind(ctx.member.id, ctx.now, requestId, spaceId, ctx.member.id, ctx.now)
      .run(),
  );

  const row = await loadRequest(db, spaceId, requestId);
  if (changed === 1) {
    if (row !== null) {
      // The requester is the only member told anything (F2-R11). A taker learns nothing extra:
      // they are the one doing it, and an alert about their own action would be noise.
      await raiseAlert(db, {
        userId: row.requester_id,
        type: "review_taken",
        prId: row.pr_id,
        dedupKey: `review_taken:${row.requester_id}:${requestId}`,
        message: `${ctx.member.login} took your review request for ${row.repo}#${row.number}.`,
        now: ctx.now,
      });
    }
    return json(
      200,
      { request: row === null ? { id: requestId } : askedOfYouView(row, ctx.member, ctx.now, true) },
      { "cache-control": "no-store" },
    );
  }

  // Not taken. Somebody else's request, or a request that is not there, is "not found" (A1);
  // the requester's own request, an already-taken one and a lapsed one each say which they are.
  if (row === null) return jsonError(404, "not_found");
  if (row.requester_id === ctx.member.id) {
    return json(
      409,
      { error: "own_request", detail: "You cannot take your own review request." },
      { "cache-control": "no-store" },
    );
  }
  const state = effectiveState(row, ctx.now);
  if (state === "lapsed" && row.state === "open") {
    // The read worked the lapse out; the refusal is the write that settles it.
    await db
      .prepare("UPDATE pod_review_requests SET state = 'lapsed', closed_at = ? WHERE id = ? AND state = 'open'")
      .bind(ctx.now, requestId)
      .run();
    return json(
      409,
      { error: "request_lapsed", detail: `Nobody took this request within ${REQUEST_LAPSE_DAYS} days, so it has lapsed. The requester can ask again.` },
      { "cache-control": "no-store" },
    );
  }
  return json(409, takeRefusal(state), { "cache-control": "no-store" });
}

/* --------------------------------------------------------------------------- */
/* POST /api/v1/spaces/:id/reviews/done - the taker finishes the review         */
/* --------------------------------------------------------------------------- */

/**
 * Body: `{ request: <id>, outcome: string, url?: string }`.
 *
 * The taker only, and only while they hold it. The requester's own request answers "not found"
 * here as it does everywhere else: finishing a review is not theirs to do (F2-R5).
 * @param {RouteContext} ctx
 * @returns {Promise<Response>}
 */
export async function reviewsDone(ctx: RouteContext): Promise<Response> {
  const found = await podFor(ctx.env.DB, ctx.params["id"] ?? "", ctx.member.id);
  if (found === null) return jsonError(404, "not_found");
  const spaceId = found.pod.id;
  const db = ctx.env.DB;

  let body: { request?: unknown; outcome?: unknown; url?: unknown };
  try {
    body = (await ctx.request.json()) as { request?: unknown; outcome?: unknown; url?: unknown };
  } catch {
    return jsonError(400, "invalid_body");
  }
  const requestId = typeof body.request === "string" ? body.request.trim() : "";
  if (requestId === "") return jsonError(400, "request_required");

  const outcome = typeof body.outcome === "string" ? body.outcome.trim() : "";
  if (outcome === "") return jsonError(400, "outcome_required");
  if (outcome.length > OUTCOME_MAX) return jsonError(400, "outcome_too_long");

  // The link is optional. It must be an http(s) address: a review that points at `javascript:`
  // or a bare word is not a link the page can offer.
  let reviewUrl: string | null = null;
  if (typeof body.url === "string" && body.url.trim() !== "") {
    const candidate = body.url.trim();
    let parsed: URL;
    try {
      parsed = new URL(candidate);
    } catch {
      return jsonError(400, "invalid_url");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return jsonError(400, "invalid_url");
    reviewUrl = candidate;
  } else if (body.url !== undefined && body.url !== null && typeof body.url !== "string") {
    return jsonError(400, "invalid_url");
  }

  // FEAT-PDC (D26): the state change and the channel post are one batch. The post's SELECT
  // checks the request is now 'done' by this reviewer at this exact time, so a refused update
  // queues nothing, and a failed batch rolls the update back too.
  const before = await loadRequest(db, spaceId, requestId);
  const queued = enqueuePostSql({
    spaceId,
    kind: "review_done",
    dedupKey: `review_done:${requestId}`,
    body: reviewDoneBody({
      reviewer: ctx.member.login,
      requester: before?.requester_login ?? "a member",
      repo: before?.repo ?? "repository",
      number: before?.number ?? 0,
      outcome,
      link: appLink(ctx.env, spaceId, "reviews"),
    }),
    createdAt: ctx.now,
    requireSharing: before === null ? [] : [before.requester_id, ctx.member.id],
    guard: {
      sql: "EXISTS (SELECT 1 FROM pod_review_requests q WHERE q.id = ? AND q.state = 'done' AND q.reviewer_id = ? AND q.done_at = ?)",
      values: [requestId, ctx.member.id, ctx.now],
    },
  });
  const batch = (await db.batch([
    db
      .prepare(
        "UPDATE pod_review_requests SET state = 'done', done_at = ?, outcome = ?, review_url = ?, closed_at = ? " +
          "WHERE id = ? AND space_id = ? AND reviewer_id = ? AND state = 'taken'",
      )
      .bind(ctx.now, outcome, reviewUrl, ctx.now, requestId, spaceId, ctx.member.id),
    db.prepare(queued.sql).bind(...queued.values),
  ])) as unknown[];
  const changed = affectedRows(batch[0]);

  const row = await loadRequest(db, spaceId, requestId);
  if (changed === 1) {
    if (row !== null) {
      // D23 (F2-R14): a completed pod review is the reviewer's turn for that repository, offered
      // or accepted, and only ever their own.
      await completeReviewTurn(db, { spaceId, userId: ctx.member.id, repoId: row.repo_id });
      await raiseAlert(db, {
        userId: row.requester_id,
        type: "review_done",
        prId: row.pr_id,
        dedupKey: `review_done:${row.requester_id}:${requestId}`,
        message: `${ctx.member.login} finished reviewing ${row.repo}#${row.number}: ${outcome}`,
        now: ctx.now,
      });
    }
    return json(
      200,
      { request: row === null ? { id: requestId } : askedOfYouView(row, ctx.member, ctx.now, true) },
      { "cache-control": "no-store" },
    );
  }

  // Not finished. Anybody but the taker gets "not found", the requester included.
  if (row === null || row.reviewer_id !== ctx.member.id) return jsonError(404, "not_found");
  const state = effectiveState(row, ctx.now);
  return json(
    409,
    {
      error: "request_not_taken",
      detail: state === "done" ? "This review is already finished." : "You are not holding this request any more.",
    },
    { "cache-control": "no-store" },
  );
}

/* --------------------------------------------------------------------------- */
/* POST /api/v1/spaces/:id/reviews/release - the taker lets go                  */
/* --------------------------------------------------------------------------- */

/**
 * Body: `{ request: <id> }`. The member holding the request only. Inside its seven days it goes
 * back to the pool; past them it lapses, because the request's own clock never restarts (F2-R6).
 * @param {RouteContext} ctx
 * @returns {Promise<Response>}
 */
export async function reviewsRelease(ctx: RouteContext): Promise<Response> {
  const found = await podFor(ctx.env.DB, ctx.params["id"] ?? "", ctx.member.id);
  if (found === null) return jsonError(404, "not_found");
  const spaceId = found.pod.id;
  const db = ctx.env.DB;

  let body: { request?: unknown };
  try {
    body = (await ctx.request.json()) as { request?: unknown };
  } catch {
    return jsonError(400, "invalid_body");
  }
  const requestId = typeof body.request === "string" ? body.request.trim() : "";
  if (requestId === "") return jsonError(400, "request_required");

  // Back to the pool. The lapse condition is part of the write: a request past its seven days
  // cannot be put back for somebody else to pick up.
  const changed = affectedRows(
    await db
      .prepare(
        "UPDATE pod_review_requests SET state = 'open', reviewer_id = NULL, taken_at = NULL " +
          "WHERE id = ? AND space_id = ? AND reviewer_id = ? AND state = 'taken' " +
          "AND julianday(lapse_at) > julianday(?)",
      )
      .bind(requestId, spaceId, ctx.member.id, ctx.now)
      .run(),
  );

  const row = await loadRequest(db, spaceId, requestId);
  if (changed === 1) {
    const sharing = await sharesWith(db, spaceId, ctx.member.id);
    return json(
      200,
      { request: row === null ? { id: requestId } : askedOfYouView(row, ctx.member, ctx.now, sharing) },
      { "cache-control": "no-store" },
    );
  }

  // Not released. Anybody but the taker gets "not found"; the taker's own request past its seven
  // days lapses instead of returning to the pool.
  if (row === null || row.reviewer_id !== ctx.member.id) return jsonError(404, "not_found");
  if (row.state === "taken" && Date.parse(row.lapse_at) <= Date.parse(ctx.now)) {
    await db
      .prepare("UPDATE pod_review_requests SET state = 'lapsed', closed_at = ? WHERE id = ? AND state = 'taken'")
      .bind(ctx.now, requestId)
      .run();
    return json(
      409,
      { error: "request_lapsed", detail: `This request's seven days ran out while you held it, so it has lapsed.` },
      { "cache-control": "no-store" },
    );
  }
  const state = effectiveState(row, ctx.now);
  return json(
    409,
    {
      error: "request_not_taken",
      detail: state === "done" ? "You have already finished this review." : "You are not holding this request any more.",
    },
    { "cache-control": "no-store" },
  );
}
