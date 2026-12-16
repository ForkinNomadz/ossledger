import { json, jsonError } from "./http.ts";
import type { Db, DbStatement } from "./d1.ts";
import type { Env } from "./env.ts";
import type { RouteContext } from "./routes.ts";
import { podFor } from "./spaces.ts";
import { affectedRows } from "./d1.ts";
import { claimTask } from "./tasks.ts";
import { raiseAlert } from "./alerts.ts";
import { n } from "./format.ts";
// FEAT-PDC (D26): tonight's offers are queued for the pod's Discord channel in the same batch.
import { enqueuePostSql, podLink, rotationBody, type RotationOffer } from "./pod-channel.ts";

/**
 * Repo rotation: a pod's opted-in repos take turns (D23).
 *
 * The rules, in the order they decide anything:
 *
 *  - **Which repo is next:** the opted-in repo served longest ago, ties broken by repo id, so no
 *    repo can be starved by an alphabet or a timestamp.
 *  - **Who gets the turn:** among members who opted in, have not paused, have not skipped *that*
 *    repo, and are not already holding an open turn - the one with the fewest turns in the rolling
 *    window, ties going to whoever waited longest. Never the repo's own owner, because a rotation
 *    exists to spread work to somebody who is not already on it.
 *  - **Skip** is one-way: it takes the member out of that repo's rotation until they opt back in
 *    themselves, and it carries no penalty. The repo's owner sees a count of skips, never a name.
 *  - **Not now** passes one turn without leaving the rotation, and is capped per window.
 *  - **A turn is a claim** with its own deadline (seven days). If it lapses, the turn returns to the
 *    queue and counts as neither a skip nor a contribution, and the repo keeps its place.
 *  - **A member cannot credit their own turn:** the credit comes from the merged pull request, which
 *    M8 reads, not from anything the holder says.
 *
 * Two database indexes carry the two rules that must not be racy: one open turn per repo, and one
 * open turn per member. Everything else here is a decision, and decisions can be tested.
 */

export const TURN_DAYS = 7;
/** Turns per rolling window before a member goes to the back of the queue. */
export const WINDOW_DAYS = 28;
/** The window's cap on "not now". Past it, a member must take a turn or skip. */
export const NOT_NOW_CAP = 2;
/** Below this many members able to take a repo's turn, the pod owner is told. */
export const STARVATION_THRESHOLD = 2;

function daysFrom(now: string, days: number): string {
  return new Date(Date.parse(now) + days * 86_400_000).toISOString();
}

/** The pod's rotation standing, per member. */
interface Standing {
  user_id: string;
  login: string;
  opted_in: number;
  paused: number;
  not_now_count: number;
  window_start: string | null;
  turns_in_window: number;
  joined_at: string;
  /** Whether they share with this pod at all. A member who does not appears in nothing (D22). */
  sharing: number;
}

/**
 * Every member's standing, with a member who has no row yet treated as "not opted in" - the
 * default is out, because rotation is a choice.
 * @param {Db} db
 * @param {string} spaceId
 * @returns {Promise<Standing[]>}
 */
export async function rotationStanding(db: Db, spaceId: string): Promise<Standing[]> {
  return (
    await db
      .prepare(
        "SELECT m.user_id AS user_id, u.login AS login, m.joined_at AS joined_at, " +
          "COALESCE(r.opted_in, 0) AS opted_in, COALESCE(r.paused, 0) AS paused, " +
          "COALESCE(r.not_now_count, 0) AS not_now_count, r.window_start AS window_start, " +
          "COALESCE(r.turns_in_window, 0) AS turns_in_window, COALESCE(p.share_activity, 0) AS sharing " +
          "FROM space_members m JOIN users u ON u.id = m.user_id " +
          "LEFT JOIN rotation_members r ON r.space_id = m.space_id AND r.user_id = m.user_id " +
          "LEFT JOIN sharing_prefs p ON p.space_id = m.space_id AND p.user_id = m.user_id " +
          "WHERE m.space_id = ? ORDER BY m.joined_at ASC, u.login ASC",
      )
      .bind(spaceId)
      .all<Standing>()
  ).results;
}

/**
 * Where each repo in the pod stands: opted in or not, last served, open turn if any.
 * @param {Db} db
 * @param {string} spaceId
 */
async function rotationRepos(
  db: Db,
  spaceId: string,
): Promise<
  {
    repo_id: string;
    full_name: string;
    owner: string;
    added_by: string | null;
    turns: number;
    last_served_at: string | null;
    open_turn: string | null;
  }[]
> {
  return (
    await db
      .prepare(
        "SELECT r.id AS repo_id, (r.owner || '/' || r.name) AS full_name, r.owner AS owner, " +
          "sr.added_by AS added_by, " +
          "(SELECT COUNT(*) FROM rotation_turns t WHERE t.space_id = sr.space_id AND t.repo_id = sr.repo_id) AS turns, " +
          "(SELECT MAX(t.offered_at) FROM rotation_turns t WHERE t.space_id = sr.space_id AND t.repo_id = sr.repo_id) AS last_served_at, " +
          "(SELECT t.id FROM rotation_turns t WHERE t.space_id = sr.space_id AND t.repo_id = sr.repo_id " +
          "AND t.state IN ('offered', 'accepted') LIMIT 1) AS open_turn " +
          "FROM space_repos sr JOIN repos r ON r.id = sr.repo_id WHERE sr.space_id = ? " +
          "ORDER BY COALESCE(last_served_at, '') ASC, r.id ASC",
      )
      .bind(spaceId)
      .all<{
        repo_id: string;
        full_name: string;
        owner: string;
        added_by: string | null;
        turns: number;
        last_served_at: string | null;
        open_turn: string | null;
      }>()
  ).results;
}

/**
 * The next repo: the opted-in one served longest ago, ties by repo id. A repo with an open turn is
 * not next - it is being worked.
 * @param {Db} db
 * @param {{ spaceId: string, now: string }} input
 */
export async function nextRepo(db: Db, input: { spaceId: string; now: string }): Promise<string | null> {
  const repos = await rotationRepos(db, input.spaceId);
  const candidates = repos.filter((repo) => repo.open_turn === null);
  if (candidates.length === 0) return null;
  // rotationRepos is already ordered by last served (oldest first) then repo id.
  return candidates[0]?.repo_id ?? null;
}

/**
 * The logins with write access recorded for a repo: its owner, and anyone whose recorded
 * association on one of its pull requests is OWNER, MEMBER or COLLABORATOR.
 *
 * D23 says the repo's owner *or maintainers* are never offered its turn. Only the owner was
 * checked, so a maintainer - who can push to the repo the turn is for - was offered it like
 * anybody else (A4). Write access is read from what the sync already stored (`pr_events`
 * association, `actor_association` in GitHub's own vocabulary), because that is the only record
 * the platform has of who maintains a repo it does not own.
 * @param {Db} db
 * @param {string} repoId
 * @returns {Promise<string[]>} lowercased logins
 */
export async function repoWriters(db: Db, repoId: string): Promise<string[]> {
  const rows = (
    await db
      .prepare(
        "SELECT LOWER(r.owner) AS login FROM repos r WHERE r.id = ? " +
          "UNION " +
          "SELECT LOWER(e.actor_login) AS login FROM pr_events e " +
          "JOIN pull_requests p ON p.id = e.pr_id WHERE p.repo_id = ? " +
          "AND LOWER(e.actor_association) IN ('owner', 'member', 'collaborator')",
      )
      .bind(repoId, repoId)
      .all<{ login: string | null }>()
  ).results;
  return rows.map((row) => String(row.login ?? "")).filter((login) => login !== "");
}

/**
 * Whether a member may take a particular repo's turn. One function, because the rule appears in
 * two places - choosing the member, and counting who could take the turn for the starvation guard -
 * and two copies of a fairness rule drift.
 * @param {Standing} member
 * @param {{ holding: string[], skipped: string[], repoOwner: string, writers?: string[] }} context
 * @returns {boolean}
 */
export function isEligible(
  member: Standing,
  context: { holding: string[]; skipped: string[]; repoOwner: string; writers?: string[] },
): boolean {
  const login = member.login.toLowerCase();
  return (
    // A member who does not share with the pod is in none of its output (D22), so they are never
    // offered its turns: a turn names the person holding it, and a name is exactly what a
    // non-sharing member must not have on any of these surfaces (AUD-01).
    Number(member.sharing) === 1 &&
    Number(member.opted_in) === 1 &&
    Number(member.paused) === 0 &&
    !context.holding.includes(member.user_id) &&
    !context.skipped.includes(member.user_id) &&
    // The repo's own owner and every recorded maintainer are never offered it: the rotation exists
    // to spread work to somebody who is not already on it (D23, A4).
    login !== context.repoOwner.toLowerCase() &&
    !(context.writers ?? []).includes(login)
  );
}

/**
 * The turns that count against the live window, at the moment of choosing.
 *
 * A standing row keeps the turn count of the window it was counted in. Once that window has
 * rolled over, the count in it is history: the member is starting a fresh window and has taken
 * nothing in it yet. Reading the stored number without re-windowing let a member whose window
 * started three months ago keep a padded count while a current-window member lost the tie
 * (AUD-10).
 * @param {Standing} member
 * @param {string} now
 * @returns {number}
 */
export function turnsInLiveWindow(member: Standing, now: string): number {
  const started = member.window_start ?? "";
  if (started === "") return Number(member.turns_in_window);
  const rolled = Date.parse(now) - Date.parse(started) > WINDOW_DAYS * 86_400_000;
  return rolled ? 0 : Number(member.turns_in_window);
}

/**
 * The member a turn should go to, or null when nobody can take it.
 *
 * Excluded: members who have not opted in, who are paused, who skipped this repo, who already hold
 * an open turn, and the repo's own owner. Among the rest, fewest turns in the window wins, with the
 * longest wait breaking a tie.
 * @param {Db} db
 * @param {{ spaceId: string, repoId: string, repoOwner: string, now: string }} input
 */
export async function nextMember(
  db: Db,
  input: { spaceId: string; repoId: string; repoOwner: string; now: string },
): Promise<{ userId: string; login: string } | null> {
  const context = await rotationContext(db, input.spaceId);
  return chooseMember(context, { repoId: input.repoId, repoOwner: input.repoOwner, now: input.now });
}

/**
 * Everything a decision about one pod's rotation needs, in four queries for the whole pod.
 *
 * Every fairness rule reads at least one of these, and they were being re-fetched per candidate:
 * walking a queue of repos with nobody able to take the head cost the standing query, the
 * holding query, the skips query and the write-access query *per candidate*, which is where
 * most of the nightly's D1 budget went (AUD-04). They do not change while one decision is made,
 * so they are read once.
 * @param {Db} db
 * @param {string} spaceId
 * @returns {Promise<{ standing: Standing[], holding: string[], skipped: Map<string, string[]>, writers: Map<string, string[]> }>}
 */
export async function rotationContext(
  db: Db,
  spaceId: string,
): Promise<{
  standing: Standing[];
  holding: string[];
  skipped: Map<string, string[]>;
  writers: Map<string, string[]>;
}> {
  const [standing, holdingRows, skipRows, writerRows] = await Promise.all([
    rotationStanding(db, spaceId),
    db
      .prepare("SELECT user_id FROM rotation_turns WHERE space_id = ? AND state IN ('offered', 'accepted')")
      .bind(spaceId)
      .all<{ user_id: string }>(),
    db
      .prepare("SELECT repo_id, user_id FROM rotation_skips WHERE space_id = ?")
      .bind(spaceId)
      .all<{ repo_id: string; user_id: string }>(),
    db
      .prepare(
        "SELECT sr.repo_id AS repo_id, LOWER(r.owner) AS login FROM space_repos sr " +
          "JOIN repos r ON r.id = sr.repo_id WHERE sr.space_id = ? " +
          "UNION " +
          "SELECT p.repo_id AS repo_id, LOWER(e.actor_login) AS login FROM space_repos sr " +
          "JOIN pull_requests p ON p.repo_id = sr.repo_id JOIN pr_events e ON e.pr_id = p.id " +
          "WHERE sr.space_id = ? AND LOWER(e.actor_association) IN ('owner', 'member', 'collaborator')",
      )
      .bind(spaceId, spaceId)
      .all<{ repo_id: string; login: string | null }>(),
  ]);

  const skipped = new Map<string, string[]>();
  for (const row of skipRows.results) {
    const list = skipped.get(row.repo_id) ?? [];
    list.push(row.user_id);
    skipped.set(row.repo_id, list);
  }

  const writers = new Map<string, string[]>();
  for (const row of writerRows.results) {
    const login = String(row.login ?? "");
    if (login === "") continue;
    const list = writers.get(row.repo_id) ?? [];
    list.push(login);
    writers.set(row.repo_id, list);
  }

  return { standing, holding: holdingRows.results.map((row) => row.user_id), skipped, writers };
}

/**
 * The member a turn should go to, from a context already read - pure, so a queue of candidates
 * costs no queries at all.
 * @param {{ standing: Standing[], holding: string[], skipped: Map<string, string[]>, writers: Map<string, string[]> }} context
 * @param {{ repoId: string, repoOwner: string, now: string }} repo
 * @returns {{ userId: string, login: string } | null}
 */
function chooseMember(
  context: { standing: Standing[]; holding: string[]; skipped: Map<string, string[]>; writers: Map<string, string[]> },
  repo: { repoId: string; repoOwner: string; now: string },
): { userId: string; login: string } | null {
  const eligible = context.standing.filter((member) =>
    isEligible(member, {
      holding: context.holding,
      skipped: context.skipped.get(repo.repoId) ?? [],
      repoOwner: repo.repoOwner,
      writers: context.writers.get(repo.repoId) ?? [],
    }),
  );
  if (eligible.length === 0) return null;

  // Fewest turns in the *live* window, then longest wait: `joined_at` is the stable stand-in for
  // "who has been waiting longer", and the user id breaks a genuine tie so the choice is
  // deterministic.
  eligible.sort(
    (a, b) =>
      turnsInLiveWindow(a, repo.now) - turnsInLiveWindow(b, repo.now) ||
      Date.parse(a.joined_at) - Date.parse(b.joined_at) ||
      a.user_id.localeCompare(b.user_id),
  );
  const chosen = eligible[0];
  return chosen === undefined ? null : { userId: chosen.user_id, login: chosen.login };
}

/**
 * Offer the next turn, or explain why there is not one.
 *
 * Returns the turn row it created. The decision is taken and written in one place so the REST route
 * and the MCP tool cannot disagree about who is next.
 * @param {Db} db
 * @param {{ spaceId: string, now: string }} input
 * @returns {Promise<
 *   | { ok: true, turn: { id: string, repoId: string, repo: string, userId: string, login: string, deadline: string } }
 *   | { ok: false, reason: "no_repo" | "no_member" | "busy" }
 * >}
 */
export async function offerNextTurn(
  db: Db,
  input: { spaceId: string; now: string },
): Promise<
  | { ok: true; turn: { id: string; repoId: string; repo: string; userId: string; login: string; deadline: string } }
  | { ok: false; reason: "no_repo" | "no_member" | "busy" }
> {
  // Walk the queue in order rather than testing only its head: a repo whose only able member is
  // its own owner, or which everybody has skipped, must not stall the rotation for the repos behind
  // it. The starvation guard is what tells the owner about a repo nobody can take. The pod's
  // standing, holds, skips and write access are read once for the whole walk.
  const queue = await rotationRepos(db, input.spaceId);
  const candidates = queue.filter((entry) => entry.open_turn === null);
  if (candidates.length === 0) return { ok: false, reason: "no_repo" };

  const context = await rotationContext(db, input.spaceId);
  let repoId = "";
  let repo: { full_name: string; owner: string } | null = null;
  let member: { userId: string; login: string } | null = null;

  for (const candidate of candidates) {
    const able = chooseMember(context, { repoId: candidate.repo_id, repoOwner: candidate.owner, now: input.now });
    if (able === null) continue;
    repoId = candidate.repo_id;
    repo = { full_name: candidate.full_name, owner: candidate.owner };
    member = able;
    break;
  }

  if (repo === null || member === null || repoId === "") return { ok: false, reason: "no_member" };

  const id = crypto.randomUUID();
  const deadline = daysFrom(input.now, TURN_DAYS);
  try {
    await db
      .prepare(
        "INSERT INTO rotation_turns (id, space_id, repo_id, user_id, state, claim_id, offered_at, deadline_at) " +
          "VALUES (?, ?, ?, ?, 'offered', NULL, ?, ?)",
      )
      .bind(id, input.spaceId, repoId, member.userId, input.now, deadline)
      .run();
  } catch (error) {
    // Two offers decided at the same instant: the unique indexes (one open turn per repo, one per
    // member) refuse the second, and the honest answer is "the board moved, try again", not a 500.
    if (error instanceof Error && /UNIQUE|constraint/i.test(error.message)) {
      return { ok: false, reason: "busy" };
    }
    throw error;
  }

  return {
    ok: true,
    turn: { id, repoId, repo: repo.full_name, userId: member.userId, login: member.login, deadline },
  };
}

/** The turn a member is holding, if any. */
export async function heldTurn(
  db: Db,
  input: { spaceId: string; userId: string },
): Promise<{ id: string; repo_id: string; state: string; deadline_at: string; claim_id: string | null } | null> {
  return db
    .prepare(
      "SELECT id, repo_id, state, deadline_at, claim_id FROM rotation_turns " +
        "WHERE space_id = ? AND user_id = ? AND state IN ('offered', 'accepted') LIMIT 1",
    )
    .bind(input.spaceId, input.userId)
    .first<{ id: string; repo_id: string; state: string; deadline_at: string; claim_id: string | null }>();
}

/**
 * Count a completed turn against the member's window, resetting the window when it has rolled over.
 * @param {Db} db
 * @param {{ spaceId: string, userId: string, now: string }} input
 */
async function countTurn(db: Db, input: { spaceId: string; userId: string; now: string }): Promise<void> {
  const row = await db
    .prepare("SELECT window_start, turns_in_window FROM rotation_members WHERE space_id = ? AND user_id = ?")
    .bind(input.spaceId, input.userId)
    .first<{ window_start: string | null; turns_in_window: number }>();

  const rolled =
    row?.window_start === null ||
    row?.window_start === undefined ||
    Date.parse(input.now) - Date.parse(row.window_start) > WINDOW_DAYS * 86_400_000;

  await db
    .prepare(
      "INSERT INTO rotation_members (space_id, user_id, opted_in, paused, not_now_count, window_start, turns_in_window, updated_at) " +
        "VALUES (?, ?, 1, 0, 0, ?, 1, ?) ON CONFLICT(space_id, user_id) DO UPDATE SET " +
        "window_start = CASE WHEN ? THEN excluded.window_start ELSE rotation_members.window_start END, " +
        "turns_in_window = CASE WHEN ? THEN 1 ELSE rotation_members.turns_in_window + 1 END, " +
        "updated_at = excluded.updated_at",
    )
    .bind(input.spaceId, input.userId, input.now, input.now, rolled ? 1 : 0, rolled ? 1 : 0)
    .run();
}

/* --------------------------------------------------------------------------- */
/* The routes                                                                    */
/* --------------------------------------------------------------------------- */

/**
 * GET /api/v1/spaces/:id/rotation - the whole board: who is opted in, where each repo stands, and
 * the open turn. A repo's skip count is shown to the pod owner without names (D23).
 * @param {RouteContext} ctx
 * @returns {Promise<Response>}
 */
export async function rotationGet(ctx: RouteContext): Promise<Response> {
  const found = await podFor(ctx.env.DB, ctx.params["id"] ?? "", ctx.member.id);
  if (found === null) return jsonError(404, "not_found");

  // One read of the whole pod's standing, holds, skips and maintainers, shared by the page and the
  // forecast: the forecast must decide by the same rule the offer route uses, so it is handed the
  // same context rather than reading its own copy (CR-10).
  const [context, repos, lengths] = await Promise.all([
    rotationContext(ctx.env.DB, found.pod.id),
    rotationRepos(ctx.env.DB, found.pod.id),
    turnLengths(ctx.env.DB, found.pod.id),
  ]);
  const standing = context.standing;

  const openTurns = (
    await ctx.env.DB.prepare(
      "SELECT t.id AS id, t.repo_id AS repo_id, t.user_id AS user_id, t.state AS state, t.deadline_at AS deadline_at, " +
        "t.offered_at AS offered_at, t.claim_id AS claim_id, " +
        "u.login AS login, r.owner AS owner, r.name AS name " +
        "FROM rotation_turns t JOIN users u ON u.id = t.user_id JOIN repos r ON r.id = t.repo_id " +
        "WHERE t.space_id = ? AND t.state IN ('offered', 'accepted')",
    )
      .bind(found.pod.id)
      .all<{
        id: string;
        repo_id: string;
        user_id: string;
        state: string;
        deadline_at: string;
        offered_at: string;
        claim_id: string | null;
        login: string;
        owner: string;
        name: string;
      }>()
  ).results;

  const [extras, activity] = await Promise.all([
    turnExtras(ctx.env.DB, found.pod.id),
    turnActivity(ctx.env.DB, found.pod.id),
  ]);

  // The issue each open turn is for, its title and its own URL, in one read: the row says what the
  // work is, and the link is the one the sync stored rather than one this code makes up.
  const issues = new Map<string, { number: number; title: string; url: string }>();
  for (const row of (
    await ctx.env.DB.prepare(
      "SELECT t.id AS turn_id, i.number AS number, i.title AS title, i.url AS url FROM rotation_turns t " +
        "JOIN open_issues i ON i.repo_id = t.repo_id WHERE t.space_id = ? AND t.state IN ('offered', 'accepted') " +
        "AND i.number = (SELECT MIN(oi.number) FROM open_issues oi WHERE oi.repo_id = t.repo_id)",
    )
      .bind(found.pod.id)
      .all<{ turn_id: string; number: number; title: string; url: string }>()
  ).results) {
    issues.set(row.turn_id, { number: Number(row.number), title: row.title, url: row.url });
  }

  // Recently: the turns that have ended, newest first, so the page can say what happened (CR-9).
  const recent = (
    await ctx.env.DB.prepare(
      "SELECT t.state AS state, t.offered_at AS at, u.login AS login, r.owner AS owner, r.name AS name " +
        "FROM rotation_turns t JOIN users u ON u.id = t.user_id JOIN repos r ON r.id = t.repo_id " +
        "WHERE t.space_id = ? AND t.state IN ('lapsed', 'completed') ORDER BY t.deadline_at DESC LIMIT 6",
    )
      .bind(found.pod.id)
      .all<{ state: string; at: string; login: string; owner: string; name: string }>()
  ).results;

  const forecast = await forecastTurns(ctx.env.DB, {
    spaceId: found.pod.id,
    now: ctx.now,
    preload: { context, repos, lengths, open: openTurns },
  });

  const sharing = standing.filter((member) => Number(member.sharing) === 1);
  const mine = standing.find((member) => member.user_id === ctx.member.id);

  // A turn's own span: its repository's length, plus the weeks it has been extended by.
  const spanOf = (turn: { repo_id: string; id: string }): { span: number; used: number; days: number } => {
    const days = lengths.get(turn.repo_id) ?? TURN_DAYS;
    const used = extras.get(turn.id)?.extensions_used ?? 0;
    return { span: days + used * EXTENSION_DAYS, used, days };
  };

  return json(
    200,
    {
      id: found.pod.id,
      name: found.pod.name,
      you: ctx.member.login,
      role: found.role,
      opted_in: Number(mine?.opted_in ?? 0) === 1,
      paused: Number(mine?.paused ?? 0) === 1,
      // FEAT-CR (C1): the standing the page draws - the window's count, the passes left, and the
      // repositories this member has skipped, so they can rejoin one.
      turns_in_window: mine === undefined ? 0 : turnsInLiveWindow(mine, ctx.now),
      not_now_used: Number(mine?.not_now_count ?? 0),
      skipped: [...context.skipped.entries()]
        .filter(([, members]) => members.includes(ctx.member.id))
        .map(([repoId]) => {
          const repo = repos.find((candidate) => candidate.repo_id === repoId);
          return { repo_id: repoId, full_name: repo?.full_name ?? repoId };
        }),
      // Only members who share with the pod are listed: a member who has not opted in to sharing
      // appears in no activity, metrics, leaderboard or rotation output (D22, AUD-01). Their own
      // standing is still answered above, so the page can offer them the choice.
      members: sharing.map((member) => ({
        login: member.login,
        opted_in: Number(member.opted_in) === 1,
        paused: Number(member.paused) === 1,
        // The same number the decision uses: a window that has rolled over counts as zero.
        turns: turnsInLiveWindow(member, ctx.now),
        you: member.user_id === ctx.member.id,
      })),
      members_display: n(sharing.length),
      repos: repos.map((repo) => ({
        id: repo.repo_id,
        full_name: repo.full_name,
        owner: repo.owner,
        turns: Number(repo.turns),
        last_served_display: repo.last_served_at === null ? "never" : repo.last_served_at.slice(0, 10),
        // The count of skips, and never who - and only to the pod's owner: a member who skipped a
        // repository is told apart from one who did not by nothing on this page (D23).
        skips: found.role === "owner" ? (context.skipped.get(repo.repo_id) ?? []).length : 0,
        // FEAT-CR (C4): the length its owner set, and whether this caller may change it. A
        // repository owned by an organisation has no GitHub login to match, so the member who added
        // it to the pod and the pod's owner may set it too (CR-13, R1-3).
        turn_days: lengths.get(repo.repo_id) ?? TURN_DAYS,
        can_set_length: canSetTurnLength(
          { owner: repo.owner, addedBy: repo.added_by, podOwnerId: found.pod.owner_id },
          ctx.member,
        ),
      })),
      turns: openTurns.map((turn) => {
        const { span, used, days } = spanOf(turn);
        const seen = activity.get(turn.id);
        const last = seen?.last ?? null;
        const quiet = last === null ? 0 : Math.max(0, Math.floor((Date.parse(ctx.now) - Date.parse(last)) / 86_400_000));
        const started = Date.parse(turn.offered_at);
        const dayOf = Math.max(1, Math.min(span, Math.floor((Date.parse(ctx.now) - started) / 86_400_000) + 1));
        return {
          id: turn.id,
          repo_id: turn.repo_id,
          full_name: `${turn.owner}/${turn.name}`,
          login: turn.login,
          state: turn.state,
          deadline_display: turn.deadline_at.slice(0, 10),
          deadline_at: turn.deadline_at,
          you: turn.user_id === ctx.member.id,
          days,
          span_days: span,
          day_of: dayOf,
          extensions_used: used,
          extensions_left: Math.max(0, MAX_EXTENSIONS - used),
          issue: issues.get(turn.id) ?? null,
          // The pull request the turn is working through, when its claim has one: a draft counts,
          // which is what lets a member extend before the work is ready (C5).
          pull_request: seen?.pr === null || seen?.pr === undefined ? null : seen.pr,
          can_extend:
            turn.user_id === ctx.member.id &&
            turn.state === "accepted" &&
            seen?.pr !== null &&
            seen?.pr !== undefined &&
            seen.pr.state === "open" &&
            used < MAX_EXTENSIONS,
          activity_days: last === null ? null : quiet,
          quiet: quiet >= QUIET_DAYS,
        };
      }),
      // FEAT-CR (C2): the next offers in order, and the repositories nothing can be offered for
      // tonight, both computed on the server by the rule the offer route uses.
      forecast: {
        offers: forecast.offers,
        stuck: forecast.stuck.map((repoId) => {
          const repo = repos.find((candidate) => candidate.repo_id === repoId);
          const later = forecast.offers.find((offer) => offer.repo_id === repoId);
          return { repo_id: repoId, full_name: repo?.full_name ?? repoId, expected: later?.at ?? null, expected_login: later?.login ?? null };
        }),
      },
      recent: recent.map((row) => ({
        state: row.state,
        at: row.at.slice(0, 10),
        login: row.login,
        full_name: `${row.owner}/${row.name}`,
        you: row.login === ctx.member.login,
      })),
      limits: {
        not_now_cap: NOT_NOW_CAP,
        window_days: WINDOW_DAYS,
        turn_days: TURN_DAYS,
        turn_lengths: [...TURN_LENGTHS],
        extension_days: EXTENSION_DAYS,
        max_extensions: MAX_EXTENSIONS,
        quiet_days: QUIET_DAYS,
        quiet_return_days: QUIET_RETURN_DAYS,
        forecast_offers: FORECAST_OFFERS,
        offer_hour_utc: NIGHT_HOUR,
      },
      turn_days: TURN_DAYS,
      not_now_cap: NOT_NOW_CAP,
    },
    { "cache-control": "no-store" },
  );
}

/**
 * PUT /api/v1/spaces/:id/rotation/me - opt in, opt out, or pause. Opting back in is also how a
 * member who skipped a repo returns to it, which is what "one-way until they opt back in" means.
 * @param {RouteContext} ctx
 * @returns {Promise<Response>}
 */
export async function rotationMe(ctx: RouteContext): Promise<Response> {
  const found = await podFor(ctx.env.DB, ctx.params["id"] ?? "", ctx.member.id);
  if (found === null) return jsonError(404, "not_found");

  let body: { opted_in?: unknown; paused?: unknown };
  try {
    body = (await ctx.request.json()) as { opted_in?: unknown; paused?: unknown };
  } catch {
    return jsonError(400, "invalid_body");
  }
  if (typeof body.opted_in !== "boolean" && typeof body.paused !== "boolean") {
    return jsonError(400, "nothing_to_change");
  }

  const existing = await ctx.env.DB.prepare("SELECT opted_in, paused FROM rotation_members WHERE space_id = ? AND user_id = ?")
    .bind(found.pod.id, ctx.member.id)
    .first<{ opted_in: number; paused: number }>();

  const optedIn = typeof body.opted_in === "boolean" ? body.opted_in : Number(existing?.opted_in ?? 0) === 1;
  const paused = typeof body.paused === "boolean" ? body.paused : Number(existing?.paused ?? 0) === 1;

  await ctx.env.DB.prepare(
    "INSERT INTO rotation_members (space_id, user_id, opted_in, paused, not_now_count, window_start, turns_in_window, updated_at) " +
      "VALUES (?, ?, ?, ?, 0, NULL, 0, ?) ON CONFLICT(space_id, user_id) DO UPDATE SET " +
      "opted_in = excluded.opted_in, paused = excluded.paused, updated_at = excluded.updated_at",
  )
    .bind(found.pod.id, ctx.member.id, optedIn ? 1 : 0, paused ? 1 : 0, ctx.now)
    .run();

  // Opting back in clears every skip this member recorded in this pod: the skip was one-way, so this
  // is the one act that undoes it.
  if (optedIn) {
    await ctx.env.DB.prepare("DELETE FROM rotation_skips WHERE space_id = ? AND user_id = ?")
      .bind(found.pod.id, ctx.member.id)
      .run();
  }

  return json(200, { opted_in: optedIn, paused }, { "cache-control": "no-store" });
}

/**
 * POST /api/v1/spaces/:id/rotation/next - offer the next turn. Members only; the owner may call it
 * to fill an empty queue.
 * @param {RouteContext} ctx
 * @returns {Promise<Response>}
 */
export async function rotationNext(ctx: RouteContext): Promise<Response> {
  const found = await podFor(ctx.env.DB, ctx.params["id"] ?? "", ctx.member.id);
  if (found === null) return jsonError(404, "not_found");

  const offered = await offerNextTurn(ctx.env.DB, { spaceId: found.pod.id, now: ctx.now });
  // The guard runs either way: a queue that cannot move is the state the pod owner most needs to
  // hear about, and waiting for a successful offer would mean hearing about it never.
  await warnStarvedRepos(ctx.env, found.pod.id, ctx.now);
  if (!offered.ok) {
    return json(
      offered.reason === "no_repo" ? 409 : 409,
      {
        error: offered.reason,
        detail:
          offered.reason === "no_repo"
            ? "Every repo in the pod already has an open turn, or no repo has been opted in."
            : offered.reason === "busy"
              ? "Somebody else took the turn at the same moment. Ask again."
              : "Nobody can take a turn right now: everyone is paused, has skipped this repo, or is already holding one.",
      },
      { "cache-control": "no-store" },
    );
  }

  return json(201, offered.turn, { "cache-control": "no-store" });
}

/**
 * POST /api/v1/spaces/:id/rotation/accept - take the turn: it becomes a claim, so the member is
 * visibly on the issue and M8 can credit the merged pull request afterwards.
 * @param {RouteContext} ctx
 * @returns {Promise<Response>}
 */
export async function rotationAccept(ctx: RouteContext): Promise<Response> {
  const found = await podFor(ctx.env.DB, ctx.params["id"] ?? "", ctx.member.id);
  if (found === null) return jsonError(404, "not_found");

  const turn = await heldTurn(ctx.env.DB, { spaceId: found.pod.id, userId: ctx.member.id });
  if (turn === null) return jsonError(404, "no_turn");

  if (turn.claim_id !== null) {
    return json(200, { turn_id: turn.id, claim_id: turn.claim_id, state: "accepted" }, { "cache-control": "no-store" });
  }

  // A turn is a claim on an issue in that repo. The turn names the repo; the issue is the repo's
  // oldest open issue, which is the one the rotation is offering to move.
  const issue = await ctx.env.DB.prepare(
    "SELECT number FROM open_issues WHERE repo_id = ? ORDER BY number ASC LIMIT 1",
  )
    .bind(turn.repo_id)
    .first<{ number: number }>();

  if (issue === null) {
    return json(
      409,
      { error: "no_open_issue", detail: "That repository has no open issue stored yet, so there is nothing to claim." },
      { "cache-control": "no-store" },
    );
  }

  const claimed = await claimTask(ctx.env.DB, {
    spaceId: found.pod.id,
    userId: ctx.member.id,
    repoId: turn.repo_id,
    issue: issue.number,
    now: ctx.now,
  });
  if (!claimed.ok) {
    return json(
      409,
      { error: claimed.reason === "taken" ? "already_claimed" : claimed.reason },
      { "cache-control": "no-store" },
    );
  }

  await ctx.env.DB.prepare("UPDATE rotation_turns SET state = 'accepted', claim_id = ? WHERE id = ?")
    .bind(claimed.claimId, turn.id)
    .run();
  // FEAT-CR (C6): accepting is the first activity a turn has, and the quiet rule measures from it.
  await markAccepted(ctx.env.DB, { spaceId: found.pod.id, turnId: turn.id, now: ctx.now });
  await countTurn(ctx.env.DB, { spaceId: found.pod.id, userId: ctx.member.id, now: ctx.now });

  return json(201, { turn_id: turn.id, claim_id: claimed.claimId, state: "accepted", issue: issue.number }, {
    "cache-control": "no-store",
  });
}

/**
 * POST /api/v1/spaces/:id/rotation/skip - leave this repo's rotation until you opt back in.
 * One-way, and it carries no penalty.
 * @param {RouteContext} ctx
 * @returns {Promise<Response>}
 */
export async function rotationSkip(ctx: RouteContext): Promise<Response> {
  const found = await podFor(ctx.env.DB, ctx.params["id"] ?? "", ctx.member.id);
  if (found === null) return jsonError(404, "not_found");

  const turn = await heldTurn(ctx.env.DB, { spaceId: found.pod.id, userId: ctx.member.id });
  if (turn === null) return jsonError(404, "no_turn");

  await ctx.env.DB.batch([
    ctx.env.DB.prepare(
      "INSERT INTO rotation_skips (id, space_id, repo_id, user_id, at) VALUES (?, ?, ?, ?, ?)",
    ).bind(crypto.randomUUID(), found.pod.id, turn.repo_id, ctx.member.id, ctx.now),
    // The turn ends without becoming work: it is not counted as a contribution, and the repo goes
    // back to the front of the queue.
    ctx.env.DB.prepare("UPDATE rotation_turns SET state = 'lapsed' WHERE id = ?").bind(turn.id),
  ]);

  return json(200, { turn_id: turn.id, skipped: true, opted_in: true }, { "cache-control": "no-store" });
}

/**
 * POST /api/v1/spaces/:id/rotation/not-now - pass this turn without leaving the rotation, up to the
 * cap per window. Past the cap the member must take a turn or skip.
 * @param {RouteContext} ctx
 * @returns {Promise<Response>}
 */
export async function rotationNotNow(ctx: RouteContext): Promise<Response> {
  const found = await podFor(ctx.env.DB, ctx.params["id"] ?? "", ctx.member.id);
  if (found === null) return jsonError(404, "not_found");

  const turn = await heldTurn(ctx.env.DB, { spaceId: found.pod.id, userId: ctx.member.id });
  if (turn === null) return jsonError(404, "no_turn");

  const row = await ctx.env.DB.prepare(
    "SELECT not_now_count, window_start FROM rotation_members WHERE space_id = ? AND user_id = ?",
  )
    .bind(found.pod.id, ctx.member.id)
    .first<{ not_now_count: number; window_start: string | null }>();

  const rolled =
    row?.window_start === null ||
    row?.window_start === undefined ||
    Date.parse(ctx.now) - Date.parse(row.window_start) > WINDOW_DAYS * 86_400_000;
  const used = rolled ? 0 : Number(row?.not_now_count ?? 0);

  if (used >= NOT_NOW_CAP) {
    return json(
      429,
      {
        error: "not_now_capped",
        detail: `You have passed ${NOT_NOW_CAP} turns this window. Take this one, or skip the repository and come back to it later.`,
      },
      { "cache-control": "no-store" },
    );
  }

  await ctx.env.DB.batch([
    ctx.env.DB.prepare("UPDATE rotation_turns SET state = 'lapsed' WHERE id = ?").bind(turn.id),
    ctx.env.DB.prepare(
      "INSERT INTO rotation_members (space_id, user_id, opted_in, paused, not_now_count, window_start, turns_in_window, updated_at) " +
        "VALUES (?, ?, 1, 0, 1, ?, 0, ?) ON CONFLICT(space_id, user_id) DO UPDATE SET " +
        "not_now_count = CASE WHEN ? THEN 1 ELSE rotation_members.not_now_count + 1 END, " +
        "window_start = CASE WHEN ? THEN excluded.window_start ELSE rotation_members.window_start END, " +
        "updated_at = excluded.updated_at",
    ).bind(found.pod.id, ctx.member.id, ctx.now, ctx.now, rolled ? 1 : 0, rolled ? 1 : 0),
  ]);

  return json(200, { turn_id: turn.id, not_now: true, remaining: NOT_NOW_CAP - (used + 1) }, {
    "cache-control": "no-store",
  });
}

/**
 * Who could take a given repo's turn right now - the number the starvation guard watches.
 * @param {Db} db
 * @param {{ spaceId: string, repoId: string, repoOwner: string, now: string }} input
 * @returns {Promise<number>}
 */
export async function ableMembers(
  db: Db,
  input: { spaceId: string; repoId: string; repoOwner: string; now: string },
): Promise<number> {
  return ableMembersIn(await rotationContext(db, input.spaceId), input);
}

/**
 * The same count from a context already read, so the starvation sweep costs one context per pod
 * rather than a full set of queries per repo (AUD-04).
 * @param {{ standing: Standing[], holding: string[], skipped: Map<string, string[]>, writers: Map<string, string[]> }} context
 * @param {{ repoId: string, repoOwner: string }} repo
 * @returns {number}
 */
export function ableMembersIn(
  context: { standing: Standing[]; holding: string[]; skipped: Map<string, string[]>; writers: Map<string, string[]> },
  repo: { repoId: string; repoOwner: string },
): number {
  return context.standing.filter((member) =>
    isEligible(member, {
      holding: context.holding,
      skipped: context.skipped.get(repo.repoId) ?? [],
      repoOwner: repo.repoOwner,
      writers: context.writers.get(repo.repoId) ?? [],
    }),
  ).length;
}


/**
 * Raise the one alert, for a repo already known to be below the threshold.
 * @param {Env} env
 * @param {string} spaceId
 * @param {{ repo_id: string, full_name: string }} repo
 * @param {string} ownerId
 * @param {number} able
 * @param {string} now
 * @returns {Promise<boolean>}
 */
async function warnStarved(
  env: Env,
  spaceId: string,
  repo: { repo_id: string; full_name: string },
  ownerId: string,
  able: number,
  now: string,
): Promise<boolean> {
  const pod = await env.DB.prepare("SELECT name FROM spaces WHERE id = ?").bind(spaceId).first<{ name: string }>();
  await raiseAlert(env.DB, {
    userId: ownerId,
    type: "rotation_starved",
    prId: null,
    dedupKey: `rotation_starved:${spaceId}:${repo.repo_id}:${now.slice(0, 10)}`,
    now,
    message: starvationMessage(pod?.name, repo.full_name, able),
  });
  return true;
}

/**
 * Sweep the pod's repos for starvation: every repo with fewer than the threshold of able members
 * raises one alert to the pod owner (deduplicated per repo per day).
 *
 * Called after any offer and by the nightly run, so the guard does not depend on somebody pressing
 * a button: a pod that quietly empties out is exactly the case D23 exists for.
 * @param {Env} env
 * @param {string} spaceId
 * @param {string} now
 * @returns {Promise<number>} how many alerts were raised
 */
async function warnStarvedRepos(env: Env, spaceId: string, now: string): Promise<number> {
  const pod = await env.DB.prepare("SELECT owner_id FROM spaces WHERE id = ?").bind(spaceId).first<{ owner_id: string }>();
  if (pod === null) return 0;

  const repos = await rotationRepos(env.DB, spaceId);
  if (repos.length === 0) return 0;
  // One context for the whole pod: the standing, holds, skips and write access do not change
  // between two repos in the same sweep (AUD-04).
  const context = await rotationContext(env.DB, spaceId);

  let raised = 0;
  for (const repo of starvedRepos(context, repos)) {
    if (await warnStarved(env, spaceId, repo, pod.owner_id, repo.able, now)) raised += 1;
  }
  return raised;
}

/**
 * The starvation verdict for a pod: every repository with fewer than the threshold of members able
 * to take its turn, with that number. One rule, read from a context already in hand: the nightly's
 * guard and the "offer now" route both call this, so the threshold and the count cannot drift apart
 * (AUD-04, R1).
 * @param {{ standing: Standing[], holding: string[], skipped: Map<string, string[]>, writers: Map<string, string[]> }} context
 * @param {{ repo_id: string, full_name: string, owner: string }[]} repos
 * @returns {{ repo_id: string, full_name: string, able: number }[]}
 */
export function starvedRepos(
  context: { standing: Standing[]; holding: string[]; skipped: Map<string, string[]>; writers: Map<string, string[]> },
  repos: { repo_id: string; full_name: string; owner: string }[],
): { repo_id: string; full_name: string; able: number }[] {
  const starved: { repo_id: string; full_name: string; able: number }[] = [];
  for (const repo of repos) {
    const able = ableMembersIn(context, { repoId: repo.repo_id, repoOwner: repo.owner });
    if (able >= STARVATION_THRESHOLD) continue;
    starved.push({ repo_id: repo.repo_id, full_name: repo.full_name, able });
  }
  return starved;
}

/** The sentence a starved repo's alert carries; one wording for the per-pod and nightly paths. */
function starvationMessage(podName: string | undefined, fullName: string, able: number): string {
  return (
    `Only ${able === 1 ? "one member is" : "no members are"} able to take a turn on ${fullName} in ${podName ?? "your pod"}. ` +
    "Nothing has been reassigned: somebody needs to opt in, or the repo will wait."
  );
}

/**
 * Close the turns whose claim was merged: the work happened, so the turn is done.
 *
 * A turn only had 'offered', 'accepted' and 'lapsed'. Nothing moved it on when its claim merged,
 * so it stayed open for ever: it lapsed at its deadline (a completed turn "expiring", and the
 * member's real contribution silently returned to the queue), and until then the unique index
 * kept both the member and the repo from being served again (A3). Marking it 'completed' is what
 * frees them, and it is written once, from the claim's own state - never from anything a member
 * says.
 * @param {Db} db
 * @returns {Promise<number>} how many turns were closed
 */
export async function completeMergedTurns(db: Db): Promise<number> {
  return affectedRows(
    await db
      .prepare(
        "UPDATE rotation_turns SET state = 'completed' WHERE state IN ('offered', 'accepted') " +
          "AND claim_id IN (SELECT id FROM claims WHERE state = 'merged')",
      )
      .run(),
  );
}

/**
 * A completed pod review is the reviewer's turn for that repository (F2-R14, D23).
 *
 * D23: "a turn counts when its pull request is merged, or when a pod review asked for through the
 * platform is completed." The merge case closes a turn from its claim's state; this is the other
 * evidence a turn can count on. The member's live turn for the reviewed repository - `offered`
 * (they are next for it) or `accepted` (they hold it) - becomes `completed` in one conditional
 * write. It is only ever their own turn, in that one repository: another member's turn, or a turn
 * for another repository, cannot be reached by this statement, and a second review of the same
 * repository changes nothing because the turn is no longer offered or accepted.
 * @param {Db} db
 * @param {{ spaceId: string, userId: string, repoId: string }} input
 * @returns {Promise<boolean>} whether a turn was closed
 */
export async function completeReviewTurn(
  db: Db,
  input: { spaceId: string; userId: string; repoId: string },
): Promise<boolean> {
  return (
    affectedRows(
      await db
        .prepare(
          "UPDATE rotation_turns SET state = 'completed' WHERE space_id = ? AND user_id = ? AND repo_id = ? AND state IN ('offered', 'accepted')",
        )
        .bind(input.spaceId, input.userId, input.repoId)
        .run(),
    ) > 0
  );
}

/**
 * Return turns to the queue: the state changes, and a claim made from each turn is dropped with it.
 *
 * The one release writer. A lapse and a quiet return are the same write (the pod's rule is that
 * neither is a skip or a contribution and both leave the repository where it was), and the nightly
 * pass and every route call this. A claim dropped this way is not counted as released by the member:
 * nothing is held against them.
 *
 * The nightly runs its whole pass as one batch (D1 counts a batch as one query - NFR3, D9), so the
 * caller may pass `sink`: the statements are appended to it instead of being batched here. One
 * implementation either way.
 * @param {Db} db
 * @param {{ id: string, claim_id: string | null }[]} turns
 * @param {string} now
 * @param {DbStatement[]} [sink]
 */
export async function returnTurnsToQueue(
  db: Db,
  turns: { id: string; claim_id: string | null }[],
  now: string,
  sink?: DbStatement[],
): Promise<void> {
  const statements: DbStatement[] = [];
  for (const turn of turns) {
    statements.push(db.prepare("UPDATE rotation_turns SET state = 'lapsed' WHERE id = ?").bind(turn.id));
    if (turn.claim_id !== null) {
      statements.push(
        db
          .prepare("UPDATE claims SET state = 'dropped', updated_at = ? WHERE id = ? AND state NOT IN ('merged', 'dropped')")
          .bind(now, turn.claim_id),
      );
    }
  }
  if (sink !== undefined) {
    sink.push(...statements);
    return;
  }
  if (statements.length > 0) await db.batch(statements);
}

/* --------------------------------------------------------------------------- */
/* FEAT-CR: long work in the rotation (D23a)                                     */
/* --------------------------------------------------------------------------- */

/**
 * PUT /api/v1/spaces/:id/rotation/repos/:repoId/turn-length - a repository's owner sets how long a
 * turn on it lasts (C4). Everybody else is refused, and the refusal says who may.
 * @param {RouteContext} ctx
 * @returns {Promise<Response>}
 */
export async function rotationTurnLength(ctx: RouteContext): Promise<Response> {
  const found = await podFor(ctx.env.DB, ctx.params["id"] ?? "", ctx.member.id);
  if (found === null) return jsonError(404, "not_found");

  let body: { turn_days?: unknown };
  try {
    body = (await ctx.request.json()) as { turn_days?: unknown };
  } catch {
    return jsonError(400, "bad_request");
  }
  const days = Number(body.turn_days);
  if (!Number.isInteger(days) || !TURN_LENGTHS.includes(days as (typeof TURN_LENGTHS)[number])) {
    return json(
      400,
      { error: "bad_length", detail: "A turn lasts 1, 2 or 4 weeks." },
      { "cache-control": "no-store" },
    );
  }

  const result = await setTurnLength(ctx.env.DB, {
    spaceId: found.pod.id,
    repoId: ctx.params["repoId"] ?? "",
    userId: ctx.member.id,
    login: ctx.member.login,
    days,
    now: ctx.now,
  });
  if (!result.ok) {
    if (result.reason === "no_repo") return jsonError(404, "not_found");
    if (result.reason === "bad_length") return jsonError(400, "bad_length");
    return json(
      403,
      {
        error: "not_owner",
        detail: "Only the repository's owner, the member who added it to the pod, or the pod's owner sets how long a turn on it lasts.",
      },
      { "cache-control": "no-store" },
    );
  }

  return json(200, { repo_id: ctx.params["repoId"] ?? "", turn_days: days }, { "cache-control": "no-store" });
}

/**
 * POST /api/v1/spaces/:id/rotation/extend - the member holding an accepted turn extends it by a week,
 * twice at most, and only while there is a pull request linked to its claim (C5). Each refusal says
 * in plain words what is missing.
 * @param {RouteContext} ctx
 * @returns {Promise<Response>}
 */
export async function rotationExtend(ctx: RouteContext): Promise<Response> {
  const found = await podFor(ctx.env.DB, ctx.params["id"] ?? "", ctx.member.id);
  if (found === null) return jsonError(404, "not_found");

  const result = await extendTurn(ctx.env.DB, { spaceId: found.pod.id, userId: ctx.member.id, now: ctx.now });
  if (result.ok) {
    return json(
      200,
      { deadline: result.deadline, extensions_used: result.used, extension_days: result.days },
      { "cache-control": "no-store" },
    );
  }

  const detail: Record<string, string> = {
    no_turn: "You are not holding a turn in this pod.",
    not_taken: "Take the turn first, then you can extend it.",
    no_pull_request: "Open a pull request first (a draft is fine): an extension needs visible work.",
    limit: "You have used both extensions. When it ends the turn goes back to the queue, and you can be offered it again.",
  };
  const status = result.reason === "no_turn" ? 404 : 409;
  return json(status, { error: result.reason, detail: detail[result.reason] ?? "" }, { "cache-control": "no-store" });
}

/* --------------------------------------------------------------------------- */
/* The rule, run forward (C2, C3, C6)                                            */
/* --------------------------------------------------------------------------- */

/** The three turn lengths a repository's owner may set, in days (C4). */
export const TURN_LENGTHS = [7, 14, 28] as const;
/** How many days one extension adds, and how many a turn may have (C5). */
export const EXTENSION_DAYS = 7;
export const MAX_EXTENSIONS = 2;
/** After this many quiet days the pod is shown a turn has gone quiet (C6). */
export const QUIET_DAYS = 7;
/** And at twice that, the nightly run returns it to the queue exactly like a lapse. */
export const QUIET_RETURN_DAYS = QUIET_DAYS * 2;
/** How many offers the forecast shows. */
export const FORECAST_OFFERS = 6;

/** The hour the nightly offers go out, UTC (C3). */
const NIGHT_HOUR = 2;

/**
 * The turn length each of a pod's repositories runs to. No row means a week, so every repository
 * that already takes turns keeps behaving exactly as it did before this round.
 * @param {Db} db
 * @param {string} spaceId
 */
export async function turnLengths(db: Db, spaceId: string): Promise<Map<string, number>> {
  const rows = (
    await db
      .prepare("SELECT repo_id, turn_days FROM rotation_repo_settings WHERE space_id = ?")
      .bind(spaceId)
      .all<{ repo_id: string; turn_days: number }>()
  ).results;
  return new Map(rows.map((row) => [row.repo_id, Number(row.turn_days)]));
}

/**
 * Whether this member may set a repository's turn length (CR-13, R1-3).
 *
 * Three people may, and nobody else: the repository's own owner by GitHub login (the same test the
 * rotation uses to keep an owner off their own repo's turns); the member who added the repository
 * to this pod (`space_repos.added_by`); and the pod's owner. The second and third exist because a
 * repository owned by an organisation (e.g. `NousResearch/hermes-agent`) has an owner string that
 * matches no member's GitHub login, so without them nobody could set its length at all.
 * @param {{ owner: string, addedBy: string | null, podOwnerId: string }} who
 * @param {{ id: string, login: string }} member
 * @returns {boolean}
 */
export function canSetTurnLength(
  who: { owner: string; addedBy: string | null; podOwnerId: string },
  member: { id: string; login: string },
): boolean {
  return (
    who.owner.toLowerCase() === member.login.toLowerCase() ||
    (who.addedBy !== null && who.addedBy === member.id) ||
    who.podOwnerId === member.id
  );
}

/**
 * Set one repository's turn length. Who may: the repository's owner, the member who added it to
 * the pod, or the pod's owner - `canSetTurnLength` holds the rule for both this and the view.
 *
 * The new length applies to turns offered after the change. A turn already running keeps its own
 * deadline, which is why the deadline is stored on the turn rather than recomputed on read.
 * @param {Db} db
 * @param {{ spaceId: string, repoId: string, userId: string, login: string, days: number, now: string }} input
 * @returns {Promise<{ ok: true } | { ok: false, reason: "not_owner" | "bad_length" | "no_repo" }>}
 */
export async function setTurnLength(
  db: Db,
  input: { spaceId: string; repoId: string; userId: string; login: string; days: number; now: string },
): Promise<{ ok: true } | { ok: false; reason: "not_owner" | "bad_length" | "no_repo" }> {
  if (!TURN_LENGTHS.includes(input.days as (typeof TURN_LENGTHS)[number])) return { ok: false, reason: "bad_length" };

  const repo = await db
    .prepare(
      "SELECT r.owner AS owner, sr.added_by AS added_by, s.owner_id AS pod_owner " +
        "FROM space_repos sr JOIN repos r ON r.id = sr.repo_id JOIN spaces s ON s.id = sr.space_id " +
        "WHERE sr.space_id = ? AND sr.repo_id = ?",
    )
    .bind(input.spaceId, input.repoId)
    .first<{ owner: string; added_by: string | null; pod_owner: string }>();
  if (repo === null) return { ok: false, reason: "no_repo" };
  if (
    !canSetTurnLength({ owner: repo.owner, addedBy: repo.added_by, podOwnerId: repo.pod_owner }, { id: input.userId, login: input.login })
  ) {
    return { ok: false, reason: "not_owner" };
  }

  await db
    .prepare(
      "INSERT INTO rotation_repo_settings (space_id, repo_id, turn_days, set_by, set_at) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT (space_id, repo_id) DO UPDATE SET turn_days = excluded.turn_days, set_by = excluded.set_by, set_at = excluded.set_at",
    )
    .bind(input.spaceId, input.repoId, input.days, null, input.now)
    .run();
  return { ok: true };
}

/** What a turn carries beyond its own row: when it was accepted, and the extensions it has used. */
export interface TurnExtra {
  turn_id: string;
  accepted_at: string | null;
  extensions_used: number;
  extension_days: number;
}

/**
 * The turns' extras, keyed by turn id. A turn with no row has never been accepted and never extended,
 * so a turn that was already running when this round deployed reads as "no extras yet" rather than
 * as an error.
 * @param {Db} db
 * @param {string} spaceId
 */
export async function turnExtras(db: Db, spaceId: string): Promise<Map<string, TurnExtra>> {
  const rows = (
    await db
      .prepare(
        "SELECT turn_id, accepted_at, extensions_used, extension_days FROM rotation_turn_extra WHERE space_id = ?",
      )
      .bind(spaceId)
      .all<{ turn_id: string; accepted_at: string | null; extensions_used: number; extension_days: number }>()
  ).results;
  return new Map(
    rows.map((row) => [
      row.turn_id,
      {
        turn_id: row.turn_id,
        accepted_at: row.accepted_at,
        extensions_used: Number(row.extensions_used),
        extension_days: Number(row.extension_days),
      },
    ]),
  );
}

/**
 * Record that a turn was accepted. This is the first activity a turn can have, and the quiet rule
 * measures from it.
 * @param {Db} db
 * @param {{ spaceId: string, turnId: string, now: string }} input
 */
export async function markAccepted(db: Db, input: { spaceId: string; turnId: string; now: string }): Promise<void> {
  await db
    .prepare(
      "INSERT INTO rotation_turn_extra (turn_id, space_id, accepted_at) VALUES (?, ?, ?) " +
        "ON CONFLICT (turn_id) DO UPDATE SET accepted_at = COALESCE(rotation_turn_extra.accepted_at, excluded.accepted_at)",
    )
    .bind(input.turnId, input.spaceId, input.now)
    .run();
}

/**
 * Extend the turn the caller holds by a week, up to the limit, and only while there is an open pull
 * request linked to its claim (a draft counts): an extension needs visible work, not a promise.
 * @param {Db} db
 * @param {{ spaceId: string, userId: string, now: string }} input
 * @returns {Promise<{ ok: true, deadline: string, used: number, days: number } | { ok: false, reason: "no_turn" | "not_taken" | "no_pull_request" | "limit" }>}
 */
export async function extendTurn(
  db: Db,
  input: { spaceId: string; userId: string; now: string },
): Promise<
  | { ok: true; deadline: string; used: number; days: number }
  | { ok: false; reason: "no_turn" | "not_taken" | "no_pull_request" | "limit" }
> {
  const turn = await db
    .prepare(
      "SELECT t.id AS id, t.state AS state, t.claim_id AS claim_id, t.deadline_at AS deadline_at, " +
        "c.pr_id AS pr_id, c.state AS claim_state, p.state AS pr_state, " +
        "COALESCE(e.extensions_used, 0) AS used, COALESCE(e.extension_days, 0) AS ext_days " +
        "FROM rotation_turns t LEFT JOIN claims c ON c.id = t.claim_id " +
        "LEFT JOIN pull_requests p ON p.id = c.pr_id " +
        "LEFT JOIN rotation_turn_extra e ON e.turn_id = t.id " +
        "WHERE t.space_id = ? AND t.user_id = ? AND t.state IN ('offered', 'accepted')",
    )
    .bind(input.spaceId, input.userId)
    .first<{
      id: string;
      state: string;
      claim_id: string | null;
      deadline_at: string;
      pr_id: string | null;
      claim_state: string | null;
      pr_state: string | null;
      used: number;
      ext_days: number;
    }>();
  if (turn === null) return { ok: false, reason: "no_turn" };
  if (turn.state !== "accepted") return { ok: false, reason: "not_taken" };
  // An OPEN pull request (a draft counts, C5): a closed, unmerged one is not work in progress.
  if (turn.pr_id === null || turn.pr_id === "" || turn.pr_state !== "open") return { ok: false, reason: "no_pull_request" };
  if (Number(turn.used) >= MAX_EXTENSIONS) return { ok: false, reason: "limit" };

  const used = Number(turn.used) + 1;
  const deadline = daysFrom(turn.deadline_at, EXTENSION_DAYS);
  await db.batch([
    db
      .prepare(
        "UPDATE rotation_turns SET deadline_at = ? WHERE id = ?",
      )
      .bind(deadline, turn.id),
    db
      .prepare(
        "INSERT INTO rotation_turn_extra (turn_id, space_id, extensions_used, extension_days) VALUES (?, ?, ?, ?) " +
          "ON CONFLICT (turn_id) DO UPDATE SET extensions_used = excluded.extensions_used, extension_days = excluded.extension_days",
      )
      .bind(turn.id, input.spaceId, used, Number(turn.ext_days) + EXTENSION_DAYS),
  ]);
  return { ok: true, deadline, used, days: Number(turn.ext_days) + EXTENSION_DAYS };
}

/**
 * When each open turn last showed any activity, from data already stored.
 *
 * The newest of: the moment it was accepted, and the newest thing the sync already recorded about
 * the pull request its claim points at - the same "newest event, else when it was opened" rule the
 * stale sweep uses, so two surfaces cannot disagree about whether a pull request has gone quiet.
 * No GitHub call is made here (D14).
 * @param {Db} db
 * @param {string} spaceId
 */
export async function turnActivity(db: Db, spaceId: string): Promise<Map<string, { last: string | null; pr: { id: string; number: number; draft: boolean; state: string } | null }>> {
  const rows = (
    await db
      .prepare(
        "SELECT t.id AS turn_id, e.accepted_at AS accepted_at, p.id AS pr_id, p.number AS pr_number, " +
          "p.is_draft AS pr_draft, p.state AS pr_state, p.opened_at AS pr_opened_at, " +
          "(SELECT MAX(ev.at) FROM pr_events ev WHERE ev.pr_id = p.id) AS pr_last_event " +
          "FROM rotation_turns t LEFT JOIN rotation_turn_extra e ON e.turn_id = t.id " +
          "LEFT JOIN claims c ON c.id = t.claim_id LEFT JOIN pull_requests p ON p.id = c.pr_id " +
          "WHERE t.space_id = ? AND t.state IN ('offered', 'accepted')",
      )
      .bind(spaceId)
      .all<{
        turn_id: string;
        accepted_at: string | null;
        pr_id: string | null;
        pr_number: number | null;
        pr_draft: number | null;
        pr_state: string | null;
        pr_opened_at: string | null;
        pr_last_event: string | null;
      }>()
  ).results;

  const out = new Map<string, { last: string | null; pr: { id: string; number: number; draft: boolean; state: string } | null }>();
  for (const row of rows) {
    const candidates = [row.accepted_at, row.pr_last_event, row.pr_opened_at].filter(
      (value): value is string => typeof value === "string" && value !== "",
    );
    const last = candidates.length === 0 ? null : candidates.reduce((newest, value) => (Date.parse(value) > Date.parse(newest) ? value : newest));
    out.set(row.turn_id, {
      last,
      pr:
        row.pr_id === null
          ? null
          : {
              id: row.pr_id,
              number: Number(row.pr_number ?? 0),
              draft: Number(row.pr_draft ?? 0) === 1,
              state: String(row.pr_state ?? "open"),
            },
    });
  }
  return out;
}

/** Whole days between two instants, floored, never negative. */
function wholeDays(from: string, to: string): number {
  return Math.max(0, Math.floor((Date.parse(to) - Date.parse(from)) / 86_400_000));
}

/**
 * One open turn's fate for the night: completed, lapsed, quiet, or left alone.
 *
 * The single rule, pure. The nightly pass calls it once per open turn and writes the result; there
 * is no second copy of the deadline, completion or quiet rule anywhere (R1). The order matters: a
 * turn whose claim merged is finished whatever its clock says (A3); then its deadline passing is a
 * lapse; then an accepted turn with no activity for twice the quiet window goes back; anything else
 * waits. Quiet is measured from the newest of the moment it was accepted and the newest thing the
 * sync already stored about its pull request - no GitHub call (D14).
 * @param {{ state: string, deadline_at: string, accepted_at: string | null, pr_opened_at: string | null, pr_last_event: string | null, claim_state: string | null }} turn
 * @param {string} now
 * @returns {"completed" | "lapsed" | "quiet" | "keep"}
 */
export function turnOutcome(
  turn: {
    state: string;
    deadline_at: string;
    accepted_at: string | null;
    pr_opened_at: string | null;
    pr_last_event: string | null;
    claim_state: string | null;
  },
  now: string,
): "completed" | "lapsed" | "quiet" | "keep" {
  if (turn.claim_state === "merged") return "completed";
  if (turn.deadline_at <= now) return "lapsed";
  if (turn.state !== "accepted") return "keep";
  const marks = [turn.accepted_at, turn.pr_last_event, turn.pr_opened_at].filter(
    (value): value is string => typeof value === "string" && value !== "",
  );
  if (marks.length === 0) return "keep";
  const last = marks.reduce((newest, value) => (Date.parse(value) > Date.parse(newest) ? value : newest));
  return wholeDays(last, now) >= QUIET_RETURN_DAYS ? "quiet" : "keep";
}

/**
 * The next time an offer goes out at or after `at`: 02:00 UTC, today if that is still to come,
 * otherwise tomorrow.
 * @param {string | number} at
 * @returns {string}
 */
function nextNight(at: string | number): string {
  const time = typeof at === "number" ? at : Date.parse(at);
  const date = new Date(time);
  const tonight = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), NIGHT_HOUR);
  return new Date(tonight > time ? tonight : tonight + 86_400_000).toISOString();
}

/** One line of the forecast: an offer as the rule would make it, and when. */
export interface ForecastOffer {
  repo_id: string;
  repo: string;
  user_id: string;
  login: string;
  at: string;
  days: number;
  reason: string;
  /** The turn whose end frees this one, when it is not tonight's. */
  after: string | null;
  after_at: string | null;
  /** Who is next if the person named passes. */
  others: string[];
}

/**
 * Who's next (CR-10): the next offers in order, by running the real rule forward in time.
 *
 * This is not a second rule. It reads the same context the offer route reads (`rotationContext`), the
 * same repository order (`rotationRepos`), and hands each candidate step to `chooseMember` - the very
 * function `offerNextTurn` uses. What it adds is time: turns in progress hold their person and their
 * repository until their deadline (the latest they can end), and a repository offered later lasts its
 * own turn length. That is what makes the first entry exactly the turn an offer would create now, and
 * the second exactly the turn after it.
 *
 * Estimates, deliberately: an early merge frees a repository sooner than this says.
 * @param {Db} db
 * @param {{ spaceId: string, now: string, limit?: number }} input
 */
export async function forecastTurns(
  db: Db,
  input: {
    spaceId: string;
    now: string;
    limit?: number;
    /** What the caller already read, so the tab does not pay for the same four queries twice. */
    preload?: {
      context: Awaited<ReturnType<typeof rotationContext>>;
      repos: Awaited<ReturnType<typeof rotationRepos>>;
      lengths: Map<string, number>;
      open: { id: string; repo_id: string; user_id: string; deadline_at: string }[];
    };
  },
): Promise<{ offers: ForecastOffer[]; stuck: string[] }> {
  const limit = input.limit ?? FORECAST_OFFERS;
  const [context, repos, lengths] = input.preload === undefined
    ? await Promise.all([rotationContext(db, input.spaceId), rotationRepos(db, input.spaceId), turnLengths(db, input.spaceId)])
    : [input.preload.context, input.preload.repos, input.preload.lengths];
  const open = input.preload === undefined
    ? (
        await db
          .prepare(
            "SELECT id, repo_id, user_id, deadline_at FROM rotation_turns WHERE space_id = ? AND state IN ('offered', 'accepted')",
          )
          .bind(input.spaceId)
          .all<{ id: string; repo_id: string; user_id: string; deadline_at: string }>()
      ).results
    : input.preload.open;

  const DAY = 86_400_000;
  const now = Date.parse(input.now);
  const holdUntil = new Map<string, number>(open.map((turn) => [turn.user_id, Date.parse(turn.deadline_at)]));
  const repoBusy = new Map<string, number>(open.map((turn) => [turn.repo_id, Date.parse(turn.deadline_at)]));
  const turnsOf = new Map<string, number>(context.standing.map((member) => [member.user_id, turnsInLiveWindow(member, input.now)]));
  const waited = new Map<string, number>(context.standing.map((member) => [member.user_id, Date.parse(member.joined_at)]));
  const lastServed = new Map<string, number>(
    repos.map((repo) => [repo.repo_id, Math.max(repoBusy.get(repo.repo_id) ?? 0, repo.last_served_at === null ? 0 : Date.parse(repo.last_served_at))]),
  );
  const freedBy = new Map<number, string>(
    open.map((turn) => {
      const who = context.standing.find((member) => member.user_id === turn.user_id);
      const repo = repos.find((candidate) => candidate.repo_id === turn.repo_id);
      const name = who === undefined ? "a turn" : who.login === "" ? "a turn" : `${who.login}'s turn`;
      return [Date.parse(turn.deadline_at), `${name} on ${repo?.full_name ?? "a repository"} ends`];
    }),
  );

  const offers: ForecastOffer[] = [];
  const stuck: string[] = [];
  let at = now;

  /** The standing a member would have at this point in time. */
  const standingAt = (): Standing[] =>
    context.standing.map((member) => ({
      ...member,
      // The simulated count and wait, in the shape chooseMember reads them.
      window_start: null,
      turns_in_window: turnsOf.get(member.user_id) ?? 0,
      joined_at: new Date(waited.get(member.user_id) ?? now).toISOString(),
    }));

  for (let guard = 0; offers.length < limit && guard < 120; guard += 1) {
    // The repositories free at this moment, in the same order the offer route walks them.
    const free = repos
      .filter((repo) => (repoBusy.get(repo.repo_id) ?? 0) <= at)
      .sort((a, b) => (lastServed.get(a.repo_id) ?? 0) - (lastServed.get(b.repo_id) ?? 0) || a.repo_id.localeCompare(b.repo_id));

    const simulated = standingAt();
    const holding = simulated.filter((member) => (holdUntil.get(member.user_id) ?? 0) > at).map((member) => member.user_id);
    let made: ForecastOffer | null = null;

    for (const repo of free) {
      const chosen = chooseMember(
        { standing: simulated, holding, skipped: context.skipped, writers: context.writers },
        { repoId: repo.repo_id, repoOwner: repo.owner, now: new Date(at).toISOString() },
      );
      if (chosen === null) {
        if (at === now && !stuck.includes(repo.repo_id)) stuck.push(repo.repo_id);
        continue;
      }

      // Everyone else who could take it, in the rule's own order, for "if X passes" and for the
      // sentence that names who is out and why.
      const able = simulated
        .filter((member) =>
          isEligible(member, {
            holding,
            skipped: context.skipped.get(repo.repo_id) ?? [],
            repoOwner: repo.owner,
            writers: context.writers.get(repo.repo_id) ?? [],
          }),
        )
        .sort(
          (a, b) =>
            turnsInLiveWindow(a, new Date(at).toISOString()) - turnsInLiveWindow(b, new Date(at).toISOString()) ||
            Date.parse(a.joined_at) - Date.parse(b.joined_at) ||
            a.user_id.localeCompare(b.user_id),
        );

      const days = lengths.get(repo.repo_id) ?? TURN_DAYS;
      const when = nextNight(at);
      const reason = explainChoice(repo.repo_id, repo.owner, chosen.login, able, simulated, at, holdUntil, context);
      made = {
        repo_id: repo.repo_id,
        repo: repo.full_name,
        user_id: chosen.userId,
        login: chosen.login,
        at: when,
        days,
        reason,
        after: at === now ? null : (freedBy.get(at) ?? "an earlier turn ends"),
        after_at: at === now ? null : new Date(at).toISOString(),
        others: able.slice(1, 3).map((member) => member.login),
      };

      const end = Date.parse(when) + days * DAY;
      holdUntil.set(chosen.userId, end);
      repoBusy.set(repo.repo_id, end);
      lastServed.set(repo.repo_id, end);
      freedBy.set(end, `${chosen.login}'s turn on ${repo.full_name} ends`);
      turnsOf.set(chosen.userId, (turnsOf.get(chosen.userId) ?? 0) + 1);
      waited.set(chosen.userId, end);
      break;
    }

    if (made !== null) {
      offers.push(made);
      continue;
    }
    // Nothing can be offered now: move to the next moment something frees up.
    const next = [...holdUntil.values(), ...repoBusy.values()].filter((value) => value > at).sort((a, b) => a - b)[0];
    if (next === undefined) break;
    at = next;
  }

  return { offers, stuck };
}

/**
 * Why this person, in one plain sentence's worth of words: fewest turns, then the longest wait, and
 * when only one person could take it, who is out and why - names, never a count.
 */
function explainChoice(
  repoId: string,
  owner: string,
  login: string,
  able: Standing[],
  standing: Standing[],
  at: number,
  holdUntil: Map<string, number>,
  context: { skipped: Map<string, string[]>; writers: Map<string, string[]> },
): string {
  if (able.length === 1) {
    const outs: string[] = [];
    const ownerLogin = owner.toLowerCase();
    const writers = context.writers.get(repoId) ?? [];
    for (const member of standing) {
      if (member.user_id === able[0]?.user_id) continue;
      const lowered = member.login.toLowerCase();
      if (lowered === ownerLogin) outs.push(`it is ${member.login}'s repository`);
      else if (writers.includes(lowered)) outs.push(`${member.login} maintains it`);
      else if ((context.skipped.get(repoId) ?? []).includes(member.user_id)) outs.push(`${member.login} skipped it`);
      else if (Number(member.paused) === 1) outs.push(`${member.login} is paused`);
      else if ((holdUntil.get(member.user_id) ?? 0) > at) outs.push(`${member.login} is on a turn`);
    }
    return outs.length === 0 ? "the only person free to take it" : `the only person free to take it: ${outs.join(", ")}`;
  }
  const mine = able[0] === undefined ? 0 : turnsInLiveWindow(able[0], new Date(at).toISOString());
  const next = able[1];
  if (next !== undefined && mine < turnsInLiveWindow(next, new Date(at).toISOString())) {
    return `fewest turns (${mine} in ${WINDOW_DAYS} days)`;
  }
  return next === undefined ? "the only person free to take it" : `same turns as ${next.login}, waited longer`;
}

/**
 * The night's whole rotation pass, in one walk over the pods (CR-12, CR-15, D23a).
 *
 * One rule ends a turn and starts one: `turnOutcome` decides each open turn's fate (completed,
 * lapsed, quiet or keep), `returnTurnsToQueue` is the one release writer, `starvedRepos` is the one
 * starvation check, and `chooseMember` is the one offer rule. All of them need the same per-pod
 * facts (the repositories, who is standing, who holds what, who skipped what, who maintains what),
 * so reading them once per pod is what keeps the night inside the 50-query invocation budget the
 * free plan allows (NFR3, D9).
 *
 * Order inside the pass: releases first (so a repository they free can be offered the same night),
 * then the starvation guard, then the offers. The guard and the offers both read the pod as the
 * releases leave it: a member whose turn went back tonight counts as free, not busy.
 *
 * D23a: one night offers one turn per free repository the pod has (each to a different able member,
 * because a member holds one open turn at a time), up to the number of free repositories.
 * @param {Db} db
 * @param {string} now
 * @returns {Promise<{ lapsed: number, quiet: number, starved: number, offered: number, completed: number }>}
 */
export async function nightlyRotation(
  db: Db,
  now: string,
  options: { instanceUrl?: string } = {},
): Promise<{ lapsed: number; quiet: number; starved: number; offered: number; completed: number }> {
  // FEAT-PDC (D26): the pod's channel switch joins the one pod read, so a pod with no channel
  // adds no query to the night (the night stays inside its pinned budget).
  const pods = (
    await db
      .prepare(
        "SELECT s.id AS id, s.owner_id AS owner_id, s.name AS name, " +
          "c.post_rotation AS post_rotation, c.broken AS channel_broken " +
          "FROM spaces s LEFT JOIN pod_channels c ON c.space_id = s.id",
      )
      .all<{
        id: string;
        owner_id: string;
        name: string;
        post_rotation: number | null;
        channel_broken: number | null;
      }>()
  ).results;

  // Every pod's repositories in one read, in the order the offer walks them (the one served longest
  // ago first): that order is the rule, so it is done here rather than in the loop.
  const repoRows = (
    await db
      .prepare(
        "SELECT sr.space_id AS space_id, r.id AS repo_id, r.owner AS owner, (r.owner || '/' || r.name) AS full_name, " +
          "COALESCE((SELECT MAX(t.offered_at) FROM rotation_turns t WHERE t.space_id = sr.space_id AND t.repo_id = sr.repo_id), '') AS last_served " +
          "FROM space_repos sr JOIN repos r ON r.id = sr.repo_id ORDER BY sr.space_id ASC, last_served ASC, r.id ASC",
      )
      .all<{ space_id: string; repo_id: string; owner: string; full_name: string; last_served: string }>()
  ).results;

  // Every open turn, with what the decision reads: its deadline, when it was accepted, the newest
  // thing the sync already stored about its pull request (no GitHub call, D14), and whether its
  // claim merged.
  const openTurns = (
    await db
      .prepare(
        "SELECT t.id AS id, t.space_id AS space_id, t.repo_id AS repo_id, t.user_id AS user_id, " +
          "t.claim_id AS claim_id, t.state AS state, t.deadline_at AS deadline_at, " +
          "e.accepted_at AS accepted_at, p.opened_at AS pr_opened_at, " +
          "(SELECT MAX(ev.at) FROM pr_events ev WHERE ev.pr_id = p.id) AS pr_last_event, " +
          "(SELECT c.state FROM claims c WHERE c.id = t.claim_id) AS claim_state " +
          "FROM rotation_turns t LEFT JOIN rotation_turn_extra e ON e.turn_id = t.id " +
          "LEFT JOIN claims c ON c.id = t.claim_id LEFT JOIN pull_requests p ON p.id = c.pr_id " +
          "WHERE t.state IN ('offered', 'accepted')",
      )
      .all<{
        id: string;
        space_id: string;
        repo_id: string;
        user_id: string;
        claim_id: string | null;
        state: string;
        deadline_at: string;
        accepted_at: string | null;
        pr_opened_at: string | null;
        pr_last_event: string | null;
        claim_state: string | null;
      }>()
  ).results;

  // One pure decision per open turn; the pass only counts and records what it answers.
  const released: { id: string; claim_id: string | null }[] = [];
  const completedIds: string[] = [];
  let lapsed = 0;
  let quiet = 0;
  for (const turn of openTurns) {
    const outcome = turnOutcome(turn, now);
    if (outcome === "completed") {
      completedIds.push(turn.id);
    } else if (outcome === "lapsed") {
      released.push({ id: turn.id, claim_id: turn.claim_id });
      lapsed += 1;
    } else if (outcome === "quiet") {
      released.push({ id: turn.id, claim_id: turn.claim_id });
      quiet += 1;
    }
  }

  // One batch for every write the pass makes: the releases, the starvation alerts and the offers.
  // D1 counts a batch as one query, and these are all the night's own bookkeeping.
  const statements: DbStatement[] = [];
  // FEAT-MCP2 (D18a): a revoked token's MCP call log is kept for 30 days, then dropped here. One
  // statement inside the batch this pass already runs, so the night costs no extra query, and the
  // statement is always present so a quiet night still drops what has expired.
  statements.push(
    db
      .prepare(
        "DELETE FROM mcp_calls WHERE token_id IN " +
          "(SELECT id FROM api_tokens WHERE revoked_at IS NOT NULL AND julianday(revoked_at) < julianday(?) - 30)",
      )
      .bind(now),
  );
  await returnTurnsToQueue(db, released, now, statements);
  const freedTurnIds = new Set([...released.map((turn) => turn.id), ...completedIds]);
  const freedUserIds = new Set(openTurns.filter((turn) => freedTurnIds.has(turn.id)).map((turn) => turn.user_id));
  for (const id of completedIds) statements.push(db.prepare("UPDATE rotation_turns SET state = 'completed' WHERE id = ?").bind(id));

  let starved = 0;
  let offered = 0;
  for (const pod of pods) {
    const repos = repoRows.filter((row) => row.space_id === pod.id);
    if (repos.length === 0) continue;
    const context = await rotationContext(db, pod.id);
    const lengths = await turnLengths(db, pod.id);

    // The pod as tonight's releases leave it: a member whose turn was released or completed counts
    // as free for both the guard and the offer (R1: the guard must not raise a false starvation
    // alert because it read the holds from before the releases).
    const liveHolding = context.holding.filter((userId) => !freedUserIds.has(userId));
    const live = { standing: context.standing, holding: liveHolding, skipped: context.skipped, writers: context.writers };

    // The starvation guard, read from the live context the offer also uses.
    for (const repo of starvedRepos(live, repos)) {
      starved += 1;
      statements.push(
        db
          .prepare(
            "INSERT OR IGNORE INTO alerts (id, user_id, type, pr_id, dedup_key, message, created_at, delivery_status) " +
              "VALUES (?, ?, ?, ?, ?, ?, ?, 'not_requested')",
          )
          .bind(
            crypto.randomUUID(),
            pod.owner_id,
            "rotation_starved",
            null,
            `rotation_starved:${pod.id}:${repo.repo_id}:${now.slice(0, 10)}`,
            starvationMessage(pod.name, repo.full_name, repo.able),
            now,
          ),
      );
    }

    // The offer: the same walk `offerNextTurn` does, on the facts just read. A repository the pass
    // released or completed this second counts as free, and so does its member; each offer adds
    // the person it chose to the holds, so one night gives a member one turn at most.
    const busyRepos = new Set(
      openTurns.filter((turn) => turn.space_id === pod.id && !freedTurnIds.has(turn.id)).map((turn) => turn.repo_id),
    );
    const holding = [...liveHolding];
    // FEAT-PDC (D26): the offers made to this pod tonight, as one channel post at the end.
    const tonightsOffers: RotationOffer[] = [];
    const offerUserIds: string[] = [];
    for (const candidate of repos) {
      if (busyRepos.has(candidate.repo_id)) continue;
      const chosen = chooseMember(
        { standing: live.standing, holding, skipped: live.skipped, writers: live.writers },
        { repoId: candidate.repo_id, repoOwner: candidate.owner, now },
      );
      if (chosen === null) continue;
      holding.push(chosen.userId);
      tonightsOffers.push({ repo: candidate.full_name, login: chosen.login });
      offerUserIds.push(chosen.userId);
      const days = lengths.get(candidate.repo_id) ?? TURN_DAYS;
      statements.push(
        db
          .prepare(
            "INSERT INTO rotation_turns (id, space_id, repo_id, user_id, state, claim_id, offered_at, deadline_at) " +
              "VALUES (?, ?, ?, ?, 'offered', NULL, ?, ?)",
          )
          .bind(crypto.randomUUID(), pod.id, candidate.repo_id, chosen.userId, now, daysFrom(now, days)),
      );
      offered += 1;
    }

    // FEAT-PDC (D26): one post for tonight's offers, in the same batch, only when the pod has a
    // channel with rotation offers switched on (the INSERT ... SELECT checks that itself). Every
    // member named must be sharing (D22), so a member who stopped sharing is never named.
    if (tonightsOffers.length > 0 && Number(pod.post_rotation) === 1 && Number(pod.channel_broken) !== 1) {
      const link = podLink(options.instanceUrl ?? "", pod.id, "rotation");
      const entry = enqueuePostSql({
        spaceId: pod.id,
        kind: "rotation",
        dedupKey: `rotation:${pod.id}:${now.slice(0, 10)}`,
        body: rotationBody(tonightsOffers, link),
        createdAt: now,
        requireSharing: offerUserIds,
      });
      statements.push(db.prepare(entry.sql).bind(...entry.values));
    }
  }

  if (statements.length > 0) await db.batch(statements);
  return { lapsed, quiet, starved, offered, completed: completedIds.length };
}
