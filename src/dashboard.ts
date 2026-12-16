import type { Db } from "./d1.ts";
import type { Member, SyncProgress } from "./sync.ts";
import { syncProgress } from "./sync.ts";
import { computeMetrics } from "./metrics.ts";
import {
  agoLabel,
  countWithUnit,
  dateTimeUtc,
  daysBetween,
  durationLabel,
  median,
  monthLabel,
  n,
  pct,
  repoShortName,
  timeUtc,
  waitedLabel,
} from "./format.ts";
import { hideView, loadHides, loadLastEventTimes, type HideRow } from "./hide.ts";
import { memberBalance } from "./credits.ts";

/**
 * The dashboard read models.
 *
 * Everything the interface displays is worked out here, on the server, from the ledger:
 * the five groups, the wording for why a pull request is waiting, every tile, every
 * chart series, every count, and the string each figure is shown as. The browser
 * receives finished text and lays it out.
 *
 * Two reasons, both from the brief:
 *
 *  - "Every figure on screen comes from the API." Anything computed in the browser can
 *    disagree with the API and nobody would notice; anything computed here is a single
 *    answer that a Node test can compare, field for field, with what the page shows.
 *  - "Where the reference computed something in the browser, use the server's answer."
 *    The reference derived whose-move, merge rate, time to merge and the weekly and
 *    monthly series in the browser. Here the grouping comes from the stored move state
 *    (src/whose-move.ts), the rates from metrics.ts, and the series from the ledger.
 *
 * A pull request the member has hidden (D22) is grouped under Hidden while the hide is
 * in force. Whose move it is comes from the row, never recomputed: a dashboard that
 * re-derived it could disagree with the API that stored it.
 */

/** The follow-up threshold from D22 until per-member settings exist (M3). */
export const FOLLOW_UP_DAYS = 14;

export type Group = "needs" | "waiting" | "own" | "finished" | "hidden";

export type SortKey = "blocking" | "wait" | "recent" | "repo" | "newest";

export interface DbPrRow {
  id: string;
  number: number;
  title: string;
  state: string;
  is_draft: number;
  reached_review: number;
  opened_at: string;
  merged_at: string | null;
  closed_at: string | null;
  move_state: string | null;
  move_reason: string | null;
  move_since: string | null;
  final_synced_at: string | null;
  pr_url: string;
  repo: string;
  repo_owner: string;
  language: string | null;
}

/**
 * Wording for each stored reason. `reason` is the platform's own vocabulary
 * (src/whose-move.ts); this is how the reference says the same thing to a person.
 */
const REASON_WORDING: Record<string, { badge: string; why: string; next: string }> = {
  conflicts_with_base: {
    badge: "Needs you",
    why: "It conflicts with the base branch",
    next: "Rebase onto the base branch and push.",
  },
  failing_checks: {
    badge: "Needs you",
    why: "Automated checks are failing",
    next: "Open the failing checks, fix and push.",
  },
  changes_requested_unaddressed: {
    badge: "Needs you",
    why: "A maintainer asked for changes",
    next: "Read the review, make the changes and push.",
  },
  maintainer_commented: {
    badge: "Needs you",
    why: "A maintainer commented after your last push",
    next: "Read the comment and reply or push.",
  },
  awaiting_review_after_push: {
    badge: "Waiting on maintainer",
    why: "You pushed changes after their review",
    next: "Nothing to do yet.",
  },
  awaiting_merge: {
    badge: "Waiting on maintainer",
    why: "Approved, waiting to be merged",
    next: "Nothing to do yet.",
  },
  awaiting_verdict: {
    badge: "Waiting on maintainer",
    why: "Reviewed, no verdict yet",
    next: "Nothing to do yet.",
  },
  awaiting_first_response: {
    badge: "Waiting on maintainer",
    why: "Not reviewed yet",
    next: "Nothing to do yet.",
  },
  own_repository: {
    badge: "In your own repos",
    why: "Open in a repository you own",
    next: "Merge it or close it.",
  },
  /** Open, but the detail phase has not reached it yet: not a reason, an absence. */
  pending_sync: {
    badge: "Waiting on maintainer",
    why: "Waiting for its first sync",
    next: "Run a sync. Nothing to do on GitHub.",
  },
};

/** How early each "needs you" reason blocks, lowest first (the reference's ORDER map). */
const BLOCKING_ORDER: Record<string, number> = {
  conflicts_with_base: 0,
  changes_requested_unaddressed: 1,
  failing_checks: 2,
  maintainer_commented: 3,
  pending_sync: 4,
};

function reasonFor(row: DbPrRow): string {
  if (row.state !== "open") return "";
  if (row.move_reason !== null && row.move_reason in REASON_WORDING) return row.move_reason;
  return "pending_sync";
}

/* ---------------------------------------------------------------------------- */
/* Loading                                                                        */
/* ---------------------------------------------------------------------------- */

const ROW_SQL =
  "SELECT p.id, p.number, p.title, p.state, p.is_draft, p.reached_review, p.opened_at, p.merged_at, " +
  "p.closed_at, p.move_state, p.move_reason, p.move_since, p.final_synced_at, p.pr_url, " +
  "r.owner || '/' || r.name AS repo, r.owner AS repo_owner, r.primary_language AS language " +
  "FROM pull_requests p JOIN repos r ON r.id = p.repo_id WHERE p.user_id = ? " +
  "ORDER BY p.opened_at DESC, p.id DESC LIMIT 1000";

export interface LoadedPr {
  row: DbPrRow;
  last_event_at: string;
  hide: HideRow | null;
  hide_active: boolean;
}

export interface Loaded {
  login: string;
  prs: LoadedPr[];
  byId: Map<string, LoadedPr>;
}

/**
 * The member's pull requests, with the two facts that decide the Hidden group: the
 * newest event on each, and their own hide row. Three queries at any list size.
 */
export async function loadPrs(db: Db, member: Member, now: string): Promise<Loaded> {
  const rows = (await db.prepare(ROW_SQL).bind(member.id).all<DbPrRow>()).results;
  const lastEvents = await loadLastEventTimes(db, member);
  const hides = await loadHides(db, member);

  const prs: LoadedPr[] = rows.map((row) => {
    const lastEventAt = lastEvents.get(row.id) ?? "";
    const hide = hides.get(row.id) ?? null;
    const active =
      hide === null
        ? false
        : hideView(
            { mode: hide.mode, hidden_at: hide.hidden_at, until: hide.snooze_until, seen_event_at: hide.seen_event_at },
            lastEventAt,
            now,
          ).active;
    return { row, last_event_at: lastEventAt, hide, hide_active: active };
  });

  return { login: member.login, prs, byId: new Map(prs.map((pr) => [pr.row.id, pr])) };
}

/* ---------------------------------------------------------------------------- */
/* One row, as the interface shows it                                             */
/* ---------------------------------------------------------------------------- */

export interface PrItem {
  id: string;
  number: number;
  title: string;
  repo: string;
  repo_short: string;
  url: string;
  state: string;
  is_draft: boolean;
  group: Group;
  /** The reference's badge text: "Needs you", "Waiting on maintainer", "In your own repos". */
  badge: string;
  reason_code: string;
  reason: string | null;
  next_step: string | null;
  waited_days: number;
  waited: string;
  opened_ago: string;
  activity_ago: string;
  /** When it finished (merged or closed), for the Finished ordering. Null while open. */
  finished_at: string | null;
  /** The member's own snooze/handled row, when they have one (D22). */
  hide: { mode: string; active: boolean; until: string | null } | null;
  outcome: string | null;
  draft: { eligible: boolean; text: string } | null;
}

function followUpText(waitedDays: number): string {
  return (
    "Hi, a gentle follow-up on this one. It has been open for " +
    `${waitedLabel(waitedDays)} since the last activity. ` +
    "Is there anything I can change to make it easier to review, or would it help to split it up? " +
    "Happy to rebase or adjust whenever suits. Thanks for your time."
  );
}

export interface ItemOptions {
  now: string;
  followUpDays: number;
}

function itemFor(pr: LoadedPr, options: ItemOptions): PrItem {
  const { row } = pr;
  const code = reasonFor(row);
  const wording = REASON_WORDING[code] ?? REASON_WORDING["pending_sync"] ?? {
    badge: "Waiting on maintainer",
    why: "Not reviewed yet",
    next: "Nothing to do yet.",
  };
  const since = row.move_since !== null && row.move_since !== "" ? row.move_since : row.opened_at;
  const waitedDays = row.state === "open" ? daysBetween(since, options.now) : 0;
  const activeHide = pr.hide_active && pr.hide !== null ? pr.hide : null;

  const group: Group =
    activeHide !== null
      ? "hidden"
      : row.state === "merged" || row.state === "closed"
        ? "finished"
        : row.move_state === "own_repo"
          ? "own"
          : row.move_state === "your_move"
            ? "needs"
            : "waiting";

  const wantsFollowUp = group === "waiting" && waitedDays >= options.followUpDays;

  let outcome: string | null = null;
  if (row.state === "merged") outcome = `Merged ${agoLabel(row.merged_at ?? row.opened_at, options.now)}`;
  else if (row.state === "closed") outcome = "Closed, not merged";

  return {
    id: row.id,
    number: row.number,
    title: row.title,
    repo: row.repo,
    repo_short: repoShortName(row.repo),
    url: row.pr_url,
    state: row.state,
    is_draft: row.is_draft === 1,
    group,
    badge: wording.badge,
    reason_code: code,
    reason: row.state === "open" ? wording.why : null,
    next_step: row.state === "open" ? wording.next : null,
    waited_days: waitedDays,
    waited: waitedLabel(waitedDays),
    opened_ago: agoLabel(row.opened_at, options.now),
    activity_ago: agoLabel(pr.last_event_at !== "" ? pr.last_event_at : row.opened_at, options.now),
    finished_at: row.state === "merged" ? row.merged_at : row.state === "closed" ? (row.closed_at ?? row.opened_at) : null,
    hide:
      pr.hide === null
        ? null
        : { mode: pr.hide.mode, active: pr.hide_active, until: pr.hide.snooze_until },
    outcome,
    draft: wantsFollowUp ? { eligible: true, text: followUpText(waitedDays) } : null,
  };
}

/* ---------------------------------------------------------------------------- */
/* Pull requests page                                                              */
/* ---------------------------------------------------------------------------- */

export interface SortOption {
  value: SortKey;
  label: string;
  selected: boolean;
}

export interface PrsResponse {
  login: string;
  group: Group;
  sort: SortKey;
  sort_options: SortOption[];
  q: string;
  outcome: "" | "merged" | "closed";
  only_long: boolean;
  follow_up_days: number;
  note: string;
  counts: Record<Group, number>;
  counts_display: Record<string, string>;
  total: number;
  shown: number;
  has_more: boolean;
  more_label: string | null;
  shown_note: string | null;
  long_total: number;
  outcome_counts: { merged: number; closed: number };
  rows: PrItem[];
  empty: string | null;
}

const GROUP_NOTES: Record<Group, string> = {
  needs: "These cannot move until you act. Most blocking problem first.",
  waiting:
    'With maintainers. Nothing for you to do, except that any waiting longer than your reminder setting gets a "Draft a follow-up" button.',
  own: "Open in repositories you own. They are yours to merge or close, so they are not counted as waiting on anyone.",
  finished: "Merged, or closed without merging.",
  hidden:
    "Pull requests you snoozed or marked as handled. A snooze ends by itself after 3 days; a handled one comes back if something new happens.",
};

function sortOptionsFor(group: Group): { value: SortKey; label: string }[] {
  const primary: SortKey = group === "needs" ? "blocking" : group === "finished" ? "newest" : "wait";
  const primaryLabel =
    group === "needs" ? "Most blocking" : group === "finished" ? "Newest" : "Longest wait";
  return [
    { value: primary, label: primaryLabel },
    { value: "recent", label: "Most recent activity" },
    { value: "repo", label: "Repository" },
  ];
}

function defaultSort(group: Group): SortKey {
  return sortOptionsFor(group)[0]?.value ?? "wait";
}

/** The reference's ORDER map: the most blocking problem first, then the longest wait. */
function byBlocking(a: PrItem, b: PrItem): number {
  const ra = BLOCKING_ORDER[a.reason_code] ?? 9;
  const rb = BLOCKING_ORDER[b.reason_code] ?? 9;
  if (ra !== rb) return ra - rb;
  return b.waited_days - a.waited_days;
}

function sortRows(rows: PrItem[], sort: SortKey, loaded: Map<string, LoadedPr>): PrItem[] {
  const out = [...rows];
  const activity = (item: PrItem): string => loaded.get(item.id)?.last_event_at ?? "";
  if (sort === "blocking") {
    out.sort(byBlocking);
  } else if (sort === "recent") {
    out.sort((a, b) => (activity(a) === activity(b) ? 0 : activity(a) < activity(b) ? 1 : -1));
  } else if (sort === "repo") {
    out.sort((a, b) => (a.repo === b.repo ? b.number - a.number : a.repo < b.repo ? -1 : 1));
  } else if (sort === "newest") {
    out.sort((a, b) => {
      const fa = a.finished_at ?? "";
      const fb = b.finished_at ?? "";
      return fa === fb ? 0 : fa < fb ? 1 : -1;
    });
  } else {
    out.sort((a, b) => b.waited_days - a.waited_days);
  }
  return out;
}

export interface PrsQuery {
  group: Group;
  sort: SortKey | null;
  q: string;
  outcome: "" | "merged" | "closed";
  onlyLong: boolean;
  limit: number;
  offset: number;
}

export function prsResponse(loaded: Loaded, query: PrsQuery, options: ItemOptions): PrsResponse {
  const items = loaded.prs.map((pr) => itemFor(pr, options));

  const counts: Record<Group, number> = { needs: 0, waiting: 0, own: 0, finished: 0, hidden: 0 };
  for (const item of items) counts[item.group] += 1;

  const group = query.group;
  const sort = query.sort ?? defaultSort(group);
  const all = items.filter((item) => item.group === group);
  const outcomeCounts = {
    merged: all.filter((item) => item.state === "merged").length,
    closed: all.filter((item) => item.state === "closed").length,
  };

  let rows = all;
  if (group === "finished" && query.outcome !== "") {
    rows = rows.filter((item) => item.state === query.outcome);
  }

  const q = query.q.trim().toLowerCase();
  if (q !== "") {
    rows = rows.filter((item) =>
      `${item.title} ${item.repo} ${item.number}`.toLowerCase().includes(q),
    );
  }

  const longTotal = group === "waiting" ? rows.filter((item) => item.waited_days >= options.followUpDays).length : 0;
  if (group === "waiting" && query.onlyLong) {
    rows = rows.filter((item) => item.waited_days >= options.followUpDays);
  }

  rows = sortRows(rows, sort, loaded.byId);

  const total = rows.length;
  const page = rows.slice(query.offset, query.offset + query.limit);
  const shownSoFar = Math.min(total, query.offset + page.length);
  const hiddenNothing = group === "hidden" ? "Nothing is hidden." : "Nothing here.";

  return {
    login: loaded.login,
    group,
    sort,
    sort_options: sortOptionsFor(group).map((option) => ({
      ...option,
      selected: option.value === sort,
    })),
    q: query.q,
    outcome: query.outcome,
    only_long: query.onlyLong,
    follow_up_days: options.followUpDays,
    note: GROUP_NOTES[group],
    counts,
    counts_display: {
      needs: n(counts.needs),
      waiting: n(counts.waiting),
      own: n(counts.own),
      finished: n(counts.finished),
      hidden: n(counts.hidden),
    },
    total,
    shown: page.length,
    has_more: total > shownSoFar,
    // The reference shows the button and the counter only once a list is long enough
    // to page at all (its PAGE constant, 25 rows).
    more_label: total > shownSoFar ? "Show 25 more" : null,
    shown_note: total > query.limit ? `Showing ${n(shownSoFar)} of ${n(total)}` : null,
    long_total: longTotal,
    outcome_counts: outcomeCounts,
    rows: page,
    empty: page.length === 0 ? (q !== "" || query.onlyLong ? "Nothing matches." : hiddenNothing) : null,
  };
}

/* ---------------------------------------------------------------------------- */
/* Detail drawer                                                                   */
/* ---------------------------------------------------------------------------- */

export interface PrEventItem {
  at: string;
  ago: string;
  text: string;
}

export interface PrDetailResponse {
  pr: PrItem;
  size_of_change: null;
  events: PrEventItem[];
  can_handle: boolean;
  can_snooze: boolean;
  can_restore: boolean;
  follow_up_days: number;
}

interface DbEventRow {
  at: string;
  type: string;
  review_state: string | null;
  actor_is_bot: number;
  actor_login: string;
}

function eventText(event: DbEventRow, memberLogin: string): string {
  const mine = event.actor_login !== "" && event.actor_login.toLowerCase() === memberLogin.toLowerCase();
  switch (event.type) {
    case "committed":
      return "Your last push";
    case "reviewed":
      if (event.review_state === "changes_requested") return "A maintainer asked for changes";
      if (event.review_state === "approved") return "A maintainer approved it";
      return event.actor_is_bot === 1 ? "A bot reviewed it" : "A reviewer commented";
    case "commented":
      return mine ? "You commented" : event.actor_is_bot === 1 ? "A bot commented" : "A maintainer commented";
    case "merged":
      return "Merged";
    case "closed":
      return "Closed without merging";
    case "reopened":
      return "Reopened";
    case "labeled":
      return "A label was added";
    default:
      return event.type.replace(/_/g, " ");
  }
}

export async function prDetail(
  db: Db,
  member: Member,
  prId: string,
  options: ItemOptions,
): Promise<PrDetailResponse | null> {
  const loaded = await loadPrs(db, member, options.now);
  const pr = loaded.byId.get(prId);
  if (pr === undefined) return null;

  const events = (
    await db
      .prepare("SELECT at, type, review_state, actor_is_bot, actor_login FROM pr_events WHERE pr_id = ? ORDER BY at ASC")
      .bind(prId)
      .all<DbEventRow>()
  ).results;

  const items: PrEventItem[] = [
    { at: pr.row.opened_at, ago: agoLabel(pr.row.opened_at, options.now), text: "You opened it" },
    ...events.map((event) => ({
      at: event.at,
      ago: agoLabel(event.at, options.now),
      text: eventText(event, member.login),
    })),
  ].sort((a, b) => (a.at === b.at ? 0 : a.at < b.at ? 1 : -1));

  const item = itemFor(pr, options);
  return {
    pr: item,
    // M2's sync does not store additions/deletions/files, so the drawer leaves the row
    // out rather than inventing a size.
    size_of_change: null,
    events: items,
    can_handle: item.group === "needs",
    can_snooze: item.state === "open" && item.group !== "hidden",
    can_restore: item.group === "hidden",
    follow_up_days: options.followUpDays,
  };
}

/* ---------------------------------------------------------------------------- */
/* Sync view: the banner, the button and the import progress                       */
/* ---------------------------------------------------------------------------- */

/**
 * A banner the page shows above its figures. `action` names the one thing the member can do
 * about it, and the client renders the button for that action from this field - never from
 * its own guess.
 */
export interface Notice {
  kind: "reconnect" | "rate_limited" | "failed" | "import" | "capped";
  text: string;
  action: "reconnect" | "retry" | null;
  at_utc: string | null;
}

export interface SyncView extends SyncProgress {
  /** never | importing | ok | failed. "running" exists only while a press is in flight. */
  state: "never" | "importing" | "ok" | "failed";
  importing: boolean;
  failed: boolean;
  failure: { at: string; at_utc: string; message: string } | null;
  /** Every banner that applies, most urgent first (M3 adds reconnect and rate limited). */
  notices: Notice[];
  banner:
    | { kind: "import"; text: string }
    | { kind: "failed"; text: string; at_utc: string }
    | null;
  progress: {
    imported: number;
    imported_display: string;
    total: number | null;
    total_display: string | null;
    percent: number | null;
    capped: boolean;
    awaiting_detail: number;
    phase: "discover" | "detail" | "done";
    label: string;
  };
}

const FAILED_STATUSES = new Set(["error", "token_invalid", "rate_limited", "github_unreachable"]);

export function syncView(progress: SyncProgress): SyncView {
  const last = progress.last_run;
  const failed = last !== null && (FAILED_STATUSES.has(last.status) || (last.error !== null && last.error !== ""));
  const state: SyncView["state"] =
    last === null ? "never" : failed ? "failed" : progress.discovery_complete ? "ok" : "importing";

  const imported = progress.imported;
  const total = progress.total;
  const percent =
    total === null || total <= 0 ? null : Math.min(100, Math.round((imported / total) * 100));
  const phase: SyncView["progress"]["phase"] =
    !progress.discovery_complete && progress.awaiting_detail === 0
      ? "discover"
      : progress.awaiting_detail > 0
        ? "detail"
        : "done";

  const label =
    phase === "discover"
      ? `${n(imported)} of ${total === null ? "an unknown number of" : n(total)} pull requests imported`
      : phase === "detail"
        ? `${n(progress.awaiting_detail)} pull requests still to fetch`
        : "Everything imported";

  const failure =
    last !== null && failed
      ? {
          at: last.finished_at ?? last.started_at,
          at_utc: timeUtc(last.finished_at ?? last.started_at),
          message: last.error ?? last.status,
        }
      : null;

  // Most urgent first: a dead token stops everything the member could do, a rate limit
  // pauses it, a failed run is next, and an import in progress is information rather than a
  // problem. The page shows them in this order.
  const notices: Notice[] = [];
  const tokenStatus = progress.token_status ?? "none";
  const rateLimitedTicks = progress.rate_limited_ticks ?? 0;
  if (tokenStatus === "invalid") {
    notices.push({
      kind: "reconnect",
      text: "GitHub stopped accepting your token, so your sync has paused. Sign in again to keep your data up to date. Nothing you saved has been lost.",
      action: "reconnect",
      at_utc: failure?.at_utc ?? null,
    });
  }
  if (rateLimitedTicks >= 3) {
    notices.push({
      kind: "rate_limited",
      text:
        `GitHub is rate-limiting this instance and the sync has paused for ${countWithUnit(rateLimitedTicks, "tick")} in a row. ` +
        "Your data is intact; it resumes by itself when GitHub allows it.",
      action: null,
      at_utc: failure?.at_utc ?? null,
    });
  }
  if (failure !== null && tokenStatus !== "invalid") {
    notices.push({
      kind: "failed",
      text: `The last sync failed. GitHub answered with an error at ${failure.at_utc} UTC. Your saved data is still here.`,
      action: "retry",
      at_utc: failure.at_utc,
    });
  }
  if (notices.length === 0 && (state === "importing" || state === "never")) {
    notices.push({
      kind: "import",
      text:
        `First import in progress: ${n(imported)}` +
        `${total === null ? "" : ` of ${n(total)}`} ${(total ?? imported) === 1 ? "pull request" : "pull requests"} so far. ` +
        'Numbers on this page are "so far" until it finishes.',
      action: null,
      at_utc: null,
    });
  }

  return {
    ...progress,
    state,
    importing: state === "importing",
    failed: state === "failed",
    failure,
    notices,
    // The M2u shape, derived from the notices so the two cannot disagree: the first notice
    // is the one the old field carries.
    banner:
      notices[0] === undefined || notices[0].kind === "reconnect" || notices[0].kind === "rate_limited"
        ? null
        : notices[0].kind === "failed"
          ? { kind: "failed", text: notices[0].text, at_utc: notices[0].at_utc ?? "" }
          : { kind: "import", text: notices[0].text },
    progress: {
      imported,
      imported_display: n(imported),
      total,
      total_display: total === null ? null : n(total),
      percent,
      capped: progress.capped,
      awaiting_detail: progress.awaiting_detail,
      phase,
      label,
    },
  };
}

/* ---------------------------------------------------------------------------- */
/* Overview                                                                        */
/* ---------------------------------------------------------------------------- */

export interface Tile {
  key: string;
  label: string;
  value: number;
  display: string;
  note: string;
  href: string;
}

export interface RecentEvent {
  at: string;
  ago: string;
  text: string;
  pr_id: string;
  title: string;
  repo: string;
  number: number;
}

export interface OverviewResponse {
  generated_at: string;
  generated_at_display: string;
  login: string;
  /** Whether the member is in a pod: the menu draws Pods only when this is true (M4). */
  has_pod: boolean;
  /**
   * FP-4 (B4): the pod the "Your pod" strip is about, with its real state - the caller's rotation
   * turn there and their balance in it. Null when the member is in no pod.
   */
  pod: {
    id: string;
    name: string;
    rotation: {
      state: "none" | "offered" | "taken";
      repo: string | null;
      days_left: number | null;
      display: string;
    };
    credits: { balance: number; display: string };
  } | null;
  sync: SyncView;
  /**
   * FEAT-2 (F2-R3): the live review requests other members have asked of the pods this member
   * shares, so Overview answers "what needs me now" for reviews as well as pull requests.
   */
  reviews: {
    total: number;
    rows: {
      id: string;
      pod_id: string;
      pod_name: string;
      repo: string;
      number: number;
      title: string;
      url: string;
      requester: string;
      note: string;
      requested_display: string;
      time_left: string;
      state: string;
      can_take: boolean;
    }[];
  };
  /**
   * AUD-15: the open pull requests, and how many are still waiting for their check-runs call
   * today. The sweep walks the set a few calls a tick, so a number above zero is normal early in
   * the day and after a first import; the page says so in a line, not a warning.
   */
  ci_checks: { open: number; waiting: number; waiting_display: string };
  tiles: Tile[];
  needs: { total: number; rows: PrItem[]; more: string | null };
  split: { key: string; label: string; count: number; display: string; colour: string }[];
  waiting_reasons: { reason: string; label: string; count: number }[];
  long_waiting: { count: number; days: number; display: string; note: string };
  recent: RecentEvent[];
  numbers: {
    sent: number;
    sent_display: string;
    merged: number;
    merged_display: string;
    rate: string;
    typical: string;
    spark: { label: string; values: number[]; display: string; aria: string };
  };
}

interface DbRecentRow {
  at: string;
  type: string;
  review_state: string | null;
  actor_is_bot: number;
  actor_login: string;
  pr_id: string;
  title: string;
  number: number;
  repo: string;
}

/**
 * FP-4 (B4): the rotation line on Overview's "Your pod" strip, in words the member reads: no
 * turn, a turn offered on a repository with its days left, or a turn already taken.
 * @param {{ state: string, deadline_at: string, repo: string } | null} turn
 * @param {string} now
 * @returns {{ state: "none" | "offered" | "taken", repo: string | null, days_left: number | null, display: string }}
 */
function rotationStrip(
  turn: { state: string; deadline_at: string; repo: string } | null,
  now: string,
): { state: "none" | "offered" | "taken"; repo: string | null; days_left: number | null; display: string } {
  if (turn === null) return { state: "none", repo: null, days_left: null, display: "No turn right now" };
  const days = Math.max(0, Math.ceil((Date.parse(turn.deadline_at) - Date.parse(now)) / 86_400_000));
  if (turn.state === "accepted") {
    return { state: "taken", repo: turn.repo, days_left: days, display: `Taken on ${turn.repo}` };
  }
  const left = days > 0 ? `${n(days)} ${days === 1 ? "day" : "days"} left` : "due today";
  return { state: "offered", repo: turn.repo, days_left: days, display: `Offered on ${turn.repo}, ${left}` };
}

/** Twelve weekly buckets of merges, oldest first (the reference's weekly()). */
function weeklyMerged(mergedAt: string[], nowIso: string, weeks = 12): number[] {
  const now = Date.parse(nowIso);
  const out = new Array<number>(weeks).fill(0);
  for (const iso of mergedAt) {
    const at = Date.parse(iso);
    if (Number.isNaN(at)) continue;
    const week = Math.floor((now - at) / (7 * 86_400_000));
    if (week >= 0 && week < weeks) out[weeks - 1 - week] = (out[weeks - 1 - week] ?? 0) + 1;
  }
  return out;
}

export async function overview(db: Db, member: Member, now: string): Promise<OverviewResponse> {
  const loaded = await loadPrs(db, member, now);
  const options: ItemOptions = { now, followUpDays: FOLLOW_UP_DAYS };
  const items = loaded.prs.map((pr) => itemFor(pr, options));

  // Sorted by the same rule the Pull requests page uses for this group: the Overview and
  // the list cannot disagree about which problem is the most blocking.
  const needs = items.filter((item) => item.group === "needs").sort(byBlocking);
  const waiting = items.filter((item) => item.group === "waiting");
  const own = items.filter((item) => item.group === "own");
  const hidden = items.filter((item) => item.group === "hidden");
  const mergedAll = items.filter((item) => item.state === "merged");
  const merged30 = loaded.prs.filter(
    (pr) => pr.row.state === "merged" && pr.row.merged_at !== null && daysBetween(pr.row.merged_at, now) < 30,
  );
  const longWaiting = waiting.filter((item) => item.waited_days >= FOLLOW_UP_DAYS);

  const byReason = new Map<string, number>();
  for (const item of waiting) byReason.set(item.reason_code, (byReason.get(item.reason_code) ?? 0) + 1);
  const waitingReasons = [...byReason.entries()]
    .map(([reason, count]) => ({
      reason,
      label: REASON_WORDING[reason]?.why ?? reason,
      count,
    }))
    .sort((a, b) => b.count - a.count);

  const recentRows = (
    await db
      .prepare(
        "SELECT e.at, e.type, e.review_state, e.actor_is_bot, e.actor_login, p.id AS pr_id, p.title, p.number, " +
          "r.owner || '/' || r.name AS repo FROM pr_events e JOIN pull_requests p ON p.id = e.pr_id " +
          "JOIN repos r ON r.id = p.repo_id WHERE p.user_id = ? ORDER BY e.at DESC LIMIT 5",
      )
      .bind(member.id)
      .all<DbRecentRow>()
  ).results;

  const mergedAt = loaded.prs
    .filter((pr) => pr.row.state === "merged" && pr.row.merged_at !== null)
    .map((pr) => pr.row.merged_at as string);
  const mergeHours = loaded.prs
    .filter((pr) => pr.row.state === "merged" && pr.row.merged_at !== null)
    .map((pr) => {
      const opened = Date.parse(pr.row.opened_at);
      const mergedTs = Date.parse(pr.row.merged_at as string);
      return Number.isNaN(opened) || Number.isNaN(mergedTs) ? null : (mergedTs - opened) / 3_600_000;
    })
    .filter((hours): hours is number => hours !== null && hours >= 0);

  const merged = mergedAll.length;
  const closed = items.filter((item) => item.state === "closed").length;
  const spark = weeklyMerged(mergedAt, now, 12);

  const tiles: Tile[] = [
    {
      key: "needs",
      label: "Needs you",
      value: needs.length,
      display: n(needs.length),
      note: "pull requests waiting on you",
      href: "#/prs/needs",
    },
    {
      key: "waiting",
      label: "Waiting on maintainers",
      value: waiting.length,
      display: n(waiting.length),
      note: `${n(longWaiting.length)} for over ${FOLLOW_UP_DAYS} days`,
      href: "#/prs/waiting",
    },
    {
      key: "own",
      label: "In your own repos",
      value: own.length,
      display: n(own.length),
      note: "yours to merge or close",
      href: "#/prs/own",
    },
    {
      key: "merged30",
      label: "Merged, last 30 days",
      value: merged30.length,
      display: n(merged30.length),
      note: `${n(merged)} merged all time`,
      href: "#/stats",
    },
  ];

  // FP-4 (B4): the pod the "Your pod" strip is about. It is the pod the Pods page opens - the
  // oldest one the member is in, as GET /api/v1/spaces lists them - so the strip's rotation line
  // and balance are that pod's real state, not a label describing where to look.
  const pod = await db
    .prepare(
      "SELECT s.id AS id, s.name AS name FROM spaces s JOIN space_members m ON m.space_id = s.id " +
        "WHERE m.user_id = ? ORDER BY s.created_at ASC LIMIT 1",
    )
    .bind(member.id)
    .first<{ id: string; name: string }>();

  // ---- FEAT-2 (F2-R3): the live review requests other members asked of the pods this member
  // shares. The same two conditions as the Reviews tab: the caller shares, and the member who
  // asked still shares and is still in - a request from somebody who has stopped sharing is not
  // the pod's to show (AUD-01). Five rows, oldest first, like "Needs you".
  const reviewRows = (
    await db
      .prepare(
        "SELECT r.id AS id, r.space_id AS space_id, s.name AS pod_name, p.number AS number, p.title AS title, " +
          "p.pr_url AS url, (ro.owner || '/' || ro.name) AS repo, u.login AS requester, r.note AS note, " +
          "r.requested_at AS requested_at, r.lapse_at AS lapse_at, r.state AS state " +
          "FROM pod_review_requests r JOIN spaces s ON s.id = r.space_id " +
          "JOIN pull_requests p ON p.id = r.pr_id JOIN repos ro ON ro.id = p.repo_id " +
          "JOIN users u ON u.id = r.requester_id " +
          "JOIN space_members m ON m.space_id = r.space_id AND m.user_id = ? " +
          "JOIN space_members rm ON rm.space_id = r.space_id AND rm.user_id = r.requester_id " +
          "JOIN sharing_prefs sp ON sp.space_id = r.space_id AND sp.user_id = ? AND sp.share_activity = 1 " +
          "JOIN sharing_prefs rp ON rp.space_id = r.space_id AND rp.user_id = r.requester_id AND rp.share_activity = 1 " +
          "WHERE r.state IN ('open', 'taken') AND r.requester_id <> ? " +
          "AND julianday(r.lapse_at) > julianday(?) ORDER BY r.requested_at ASC",
      )
      .bind(member.id, member.id, member.id, now)
      .all<{
        id: string;
        space_id: string;
        pod_name: string;
        number: number;
        title: string;
        url: string;
        repo: string;
        requester: string;
        note: string;
        requested_at: string;
        lapse_at: string;
        state: string;
      }>()
  ).results;
  const reviews = {
    total: reviewRows.length,
    rows: reviewRows.slice(0, 5).map((row) => {
      const ms = Date.parse(row.lapse_at) - Date.parse(now);
      const days = Math.ceil(ms / 86_400_000);
      return {
        id: row.id,
        pod_id: row.space_id,
        pod_name: row.pod_name,
        repo: row.repo,
        number: Number(row.number),
        title: row.title,
        url: row.url,
        requester: row.requester,
        note: row.note,
        requested_display: agoLabel(row.requested_at, now),
        time_left: days <= 0 ? "Lapses today" : `${n(days)} ${days === 1 ? "day" : "days"} left`,
        state: row.state,
        can_take: row.state === "open",
      };
    }),
  };

  // ---- AUD-15: pull requests still waiting for today's check-runs call ---------
  const dayAgo = new Date(Date.parse(now) - 86_400_000).toISOString();
  const ci = await db
    .prepare(
      "SELECT COUNT(*) AS open, " +
        "SUM(CASE WHEN ci_checked_at IS NULL OR ci_checked_at <= ? THEN 1 ELSE 0 END) AS waiting " +
        "FROM pull_requests WHERE user_id = ? AND state = 'open' AND confirmed = 1",
    )
    .bind(dayAgo, member.id)
    .first<{ open: number; waiting: number | null }>();
  const ciOpen = Number(ci?.open ?? 0);
  const ciWaiting = Number(ci?.waiting ?? 0);
  // ---- end AUD-15 -----------------------------------------------------------------

  // ---- FP-4 (B4): the pod strip's real state ---------------------------------------------------
  // The turn the member is holding in that pod, and their balance there. One query for the turn
  // and the Credits tab's own balance computation, so the two screens cannot disagree.
  let podStrip: OverviewResponse["pod"] = null;
  if (pod !== null) {
    const turn = await db
      .prepare(
        "SELECT t.state AS state, t.deadline_at AS deadline_at, (r.owner || '/' || r.name) AS repo " +
          "FROM rotation_turns t JOIN repos r ON r.id = t.repo_id " +
          "WHERE t.space_id = ? AND t.user_id = ? AND t.state IN ('offered', 'accepted') LIMIT 1",
      )
      .bind(pod.id, member.id)
      .first<{ state: string; deadline_at: string; repo: string }>();
    const balance = await memberBalance(db, { spaceId: pod.id, userId: member.id });
    podStrip = {
      id: pod.id,
      name: pod.name,
      rotation: rotationStrip(turn, now),
      credits: { balance, display: n(balance) },
    };
  }

  return {
    generated_at: now,
    generated_at_display: dateTimeUtc(now),
    login: member.login,
    has_pod: pod !== null,
    pod: podStrip,
    sync: syncView(await syncProgress(db, member)),
    reviews,
    ci_checks: { open: ciOpen, waiting: ciWaiting, waiting_display: n(ciWaiting) },
    tiles,
    needs: {
      total: needs.length,
      rows: needs.slice(0, 5),
      more: needs.length > 5 ? `${n(needs.length - 5)} more on the list.` : null,
    },
    split: [
      { key: "needs", label: "Need you", count: needs.length, display: n(needs.length), colour: "c-need" },
      {
        key: "waiting",
        label: "Waiting on maintainers",
        count: waiting.length,
        display: n(waiting.length),
        colour: "c-wait",
      },
      { key: "own", label: "In your own repos", count: own.length, display: n(own.length), colour: "c-own" },
      { key: "hidden", label: "Hidden", count: hidden.length, display: n(hidden.length), colour: "c-closed" },
    ],
    waiting_reasons: waitingReasons,
    long_waiting: {
      count: longWaiting.length,
      days: FOLLOW_UP_DAYS,
      display: n(longWaiting.length),
      note: `Of those, waiting over ${FOLLOW_UP_DAYS} days (a polite follow-up may help)`,
    },
    recent: recentRows.map((row) => ({
      at: row.at,
      ago: agoLabel(row.at, now),
      text: eventText(row, member.login),
      pr_id: row.pr_id,
      title: row.title,
      repo: row.repo,
      number: row.number,
    })),
    numbers: {
      sent: items.length,
      sent_display: n(items.length),
      merged,
      merged_display: n(merged),
      rate: pct(merged, merged + closed),
      typical: durationLabel(median(mergeHours)),
      spark: {
        label: "Merged per week, last 12 weeks",
        values: spark,
        display: spark.join(", "),
        aria: `Merged per week, last 12 weeks: ${spark.join(", ")}`,
      },
    },
  };
}

/* ---------------------------------------------------------------------------- */
/* Stats                                                                           */
/* ---------------------------------------------------------------------------- */

export interface StatsResponse {
  login: string;
  generated_at: string;
  tiles: Tile[];
  ended: { key: string; label: string; count: number; display: string; colour: string }[];
  merge_time: {
    buckets: { label: string; count: number; display: string }[];
    max: number;
    total: number;
    total_display: string;
  };
  months: {
    labels: string[];
    opened: number[];
    merged: number[];
    merged_note: string[];
    opened_aria: string;
  };
  heat: { weeks: number[][]; max: number; aria: string; note: string };
  by_repo: {
    repo: string;
    sent: number;
    merged: number;
    open: number;
    closed: number;
    rate: string;
    typical: string;
    bar_percent: number;
  }[];
  by_repo_note: string | null;
  quality: {
    first_time_pass_rate: string;
    reached_review: string;
    first_time_passes: string;
    review_rounds: string;
    window: string;
    by_language: { key: string; rate: string; finished: string; rounds: string }[];
    note: string;
  };
}

const MERGE_TIME_BUCKETS: [string, number, number][] = [
  ["Under a day", 0, 1],
  ["1 to 3 days", 1, 3],
  ["3 to 7 days", 3, 7],
  ["1 to 4 weeks", 7, 28],
  ["Over 4 weeks", 28, Number.POSITIVE_INFINITY],
];

export async function stats(db: Db, member: Member, now: string): Promise<StatsResponse> {
  const loaded = await loadPrs(db, member, now);
  const rows = loaded.prs.map((pr) => pr.row);

  const merged = rows.filter((row) => row.state === "merged");
  const closed = rows.filter((row) => row.state === "closed");
  const open = rows.filter((row) => row.state === "open");
  const mergeHours = merged
    .map((row) => {
      if (row.merged_at === null) return null;
      const opened = Date.parse(row.opened_at);
      const at = Date.parse(row.merged_at);
      return Number.isNaN(opened) || Number.isNaN(at) ? null : (at - opened) / 3_600_000;
    })
    .filter((hours): hours is number => hours !== null && hours >= 0);
  const mergeDays = mergeHours.map((hours) => hours / 24);

  const bucketCounts = MERGE_TIME_BUCKETS.map(([, lo, hi]) => mergeDays.filter((d) => d >= lo && d < hi).length);
  const maxBucket = Math.max(1, ...bucketCounts);

  // Last twelve months, by calendar month in UTC: what was opened, and what merged.
  const nowDate = new Date(now);
  const months: { stamp: string; label: string; opened: number; merged: number }[] = [];
  for (let index = 11; index >= 0; index -= 1) {
    const date = new Date(Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth() - index, 1));
    months.push({
      stamp: date.toISOString().slice(0, 7),
      label: monthLabel(date.getUTCMonth()),
      opened: 0,
      merged: 0,
    });
  }
  for (const row of rows) {
    const openedStamp = row.opened_at.slice(0, 7);
    const openedBucket = months.find((month) => month.stamp === openedStamp);
    if (openedBucket !== undefined) openedBucket.opened += 1;
    if (row.merged_at !== null) {
      const mergedStamp = row.merged_at.slice(0, 7);
      const mergedBucket = months.find((month) => month.stamp === mergedStamp);
      if (mergedBucket !== undefined) mergedBucket.merged += 1;
    }
  }

  // 26 weeks of days, oldest column on the left (the reference's heat()).
  const WEEKS = 26;
  const grid: number[][] = Array.from({ length: WEEKS }, () => new Array<number>(7).fill(0));
  for (const row of rows) {
    const daysAgo = daysBetween(row.opened_at, now);
    if (daysAgo >= 0 && daysAgo < WEEKS * 7) {
      const week = WEEKS - 1 - Math.floor(daysAgo / 7);
      const day = 6 - (daysAgo % 7);
      const column = grid[week];
      if (column !== undefined) column[day] = (column[day] ?? 0) + 1;
    }
  }
  const heatMax = Math.max(1, ...grid.flat());

  const byRepoMap = new Map<string, DbPrRow[]>();
  for (const row of rows) {
    const list = byRepoMap.get(row.repo) ?? [];
    list.push(row);
    byRepoMap.set(row.repo, list);
  }
  const byRepo = [...byRepoMap.entries()]
    .map(([repo, list]) => {
      const repoMerged = list.filter((row) => row.state === "merged");
      const repoClosed = list.filter((row) => row.state === "closed");
      const repoOpen = list.filter((row) => row.state === "open");
      const hours = repoMerged
        .map((row) => {
          if (row.merged_at === null) return null;
          const opened = Date.parse(row.opened_at);
          const at = Date.parse(row.merged_at);
          return Number.isNaN(opened) || Number.isNaN(at) ? null : (at - opened) / 3_600_000;
        })
        .filter((value): value is number => value !== null && value >= 0);
      return {
        repo,
        sent: list.length,
        merged: repoMerged.length,
        open: repoOpen.length,
        closed: repoClosed.length,
        rate: pct(repoMerged.length, repoMerged.length + repoClosed.length),
        typical: durationLabel(median(hours)),
        bar_percent: 0,
      };
    })
    .sort((a, b) => b.sent - a.sent || (a.repo < b.repo ? -1 : 1))
    .slice(0, 15);

  const maxSent = Math.max(1, ...byRepo.map((repo) => repo.sent));
  for (const repo of byRepo) repo.bar_percent = Math.max(1, Math.round((repo.sent / maxSent) * 100));

  // First-time pass rate and review rounds: the reference's draft left these out
  // because it had no review history. The sync stores it, so they are shown.
  const metricsAll = await computeMetrics(db, member, "language", "all", new Date(now));

  return {
    login: member.login,
    generated_at: now,
    tiles: [
      {
        key: "sent",
        label: "Sent",
        value: rows.length,
        display: n(rows.length),
        note: "pull requests in total",
        href: "#/prs/finished",
      },
      {
        key: "merged",
        label: "Merged",
        value: merged.length,
        display: n(merged.length),
        // "50% merge rate" beside "40 sent, 2 merged" reads like a contradiction. The
        // figure is a share of the pull requests that FINISHED, so the note says so.
        note:
          merged.length + closed.length === 0
            ? "nothing has finished yet"
            : `${pct(merged.length, merged.length + closed.length)} of ${n(merged.length + closed.length)} finished`,
        href: "#/prs/finished",
      },
      {
        key: "closed",
        label: "Closed, not merged",
        value: closed.length,
        display: n(closed.length),
        note: "see which ones",
        href: "#/prs/finished",
      },
      {
        key: "typical",
        label: "Typical time to merge",
        value: Math.round(median(mergeHours) ?? 0),
        display: durationLabel(median(mergeHours)),
        note: "median, opened to merged",
        href: "#/stats",
      },
    ],
    ended: [
      { key: "merged", label: "Merged", count: merged.length, display: n(merged.length), colour: "c-merged" },
      // Its own colour, not "waiting on maintainers": on this bar it sits between two other
      // fills and has to be told apart from both (reviewer finding: in Tide dark the two
      // greys were too close).
      { key: "open", label: "Still open", count: open.length, display: n(open.length), colour: "c-open" },
      {
        key: "closed",
        label: "Closed, not merged",
        count: closed.length,
        display: n(closed.length),
        colour: "c-closed",
      },
    ],
    merge_time: {
      buckets: MERGE_TIME_BUCKETS.map(([label], index) => ({
        label,
        count: bucketCounts[index] ?? 0,
        display: n(bucketCounts[index] ?? 0),
      })),
      max: maxBucket,
      total: mergeDays.length,
      total_display: n(mergeDays.length),
    },
    months: {
      labels: months.map((month) => month.label),
      opened: months.map((month) => month.opened),
      merged: months.map((month) => month.merged),
      merged_note: months.map((month) => `${n(month.merged)} merged`),
      opened_aria: months.map((month) => `${month.label} ${month.opened}`).join(", "),
    },
    heat: {
      weeks: grid,
      max: heatMax,
      aria: "Pull requests opened per day over the last 26 weeks",
      note: "Each square is a day, oldest on the left. Darker means more pull requests opened.",
    },
    by_repo: byRepo,
    by_repo_note:
      byRepoMap.size > 15
        ? `Showing the 15 repositories you have sent the most to, of ${n(byRepoMap.size)}.`
        : null,
    quality: {
      first_time_pass_rate:
        metricsAll.totals.first_time_pass_rate === null ? "n/a" : `${metricsAll.totals.first_time_pass_rate}%`,
      reached_review: n(metricsAll.totals.reached_review),
      first_time_passes: n(metricsAll.totals.first_time_passes),
      review_rounds: n(metricsAll.totals.review_rounds),
      window: "all time",
      by_language: metricsAll.buckets.map((bucket) => ({
        key: bucket.key,
        rate: bucket.first_time_pass_rate === null ? "n/a" : `${bucket.first_time_pass_rate}%`,
        finished: n(bucket.finished),
        rounds: n(bucket.review_rounds),
      })),
      note:
        "First-time pass rate is first-time passes over finished pull requests that reached review. " +
        "Review rounds count changes-requested passes.",
    },
  };
}
