import { health } from "./health.ts";
import { spaResponse } from "./spa.ts";
import {
  appearanceGet,
  appearancePut,
  deleteAccount,
  disconnectGithub,
  logoutPost,
  meGet,
  tokensDelete,
  tokensGet,
  tokensPost,
} from "./account.ts";
import { oauthCallback, oauthStart } from "./oauth.ts";
import { podReposDelete, podReposGet, podReposPost, tasksClaim, tasksGet, tasksRelease } from "./tasks.ts";
import { mcpPost } from "./mcp.ts";
import { rotationAccept, rotationExtend, rotationGet, rotationMe, rotationNext, rotationNotNow, rotationSkip, rotationTurnLength } from "./rotation.ts";
import {
  spacesActivity,
  spacesDelete,
  spacesGet,
  spacesJoin,
  spacesLeaderboard,
  spacesMembersDelete,
  spacesMembersGet,
  spacesMetrics,
  spacesPost,
  spacesRotate,
  spacesSharing,
} from "./spaces.ts";
// FEAT-AML: the pod timeline's cursor read.
import { spacesActivityEvents } from "./pod-activity.ts";
import {
  contributionsGet,
  contributionsPost,
  handlePost,
  metricsGet,
  overviewGet,
  prDetailGet,
  prlistGet,
  prsGet,
  restorePost,
  snoozePost,
  statsGet,
  syncGet,
  syncPost,
} from "./api.ts";
// lane B / M5: the alert page's read models and the opt-in settings.
import { alertsGet, alertsHistory, alertsSeen, alertsSettingsGet, alertsSettingsPut } from "./alerts.ts";
// lane B / M6: the lessons loop and the owner's approval queue.
import { lessonsApprove, lessonsGet, lessonsOptIn, lessonsPost, lessonsQueue } from "./lessons.ts";
import { balancesGet, creditsAudit, creditsGet } from "./credits.ts";
// feature lane 2 (FEAT-2): pod review requests (D22) and editable task terms (D24).
import { reviewsAsk, reviewsGet, reviewsWithdraw, reviewsTake, reviewsDone, reviewsRelease } from "./reviews.ts";
import { tasksTermsPut } from "./task-terms.ts";
// FEAT-1 (D22): followed repositories and their label filters.
import { followedDelete, followedGet, followedLabels, followedPost } from "./followed.ts";
// FEAT-PDC (D26): the pod's Discord channel - owner setup, test post and removal.
import { channelDelete, channelGet, channelPut, channelTest } from "./pod-channel.ts";
import type { Env } from "./env.ts";
import type { Member } from "./sync.ts";
import type { Caller } from "./session.ts";

/**
 * The Worker's route table.
 *
 * This is the single source of truth that test A13 (test matrix, table-driven:
 * "walk the Worker's real route table as member B with member A's ids") walks in
 * M3. A route registered here but missing from the A13 expectations list must fail
 * that test, so a hand-kept list of remembered routes cannot drift.
 *
 * M2 adds the four single-user routes from the tech-spec API table plus the sync
 * trigger, and carries a `scope` note per route: what it reads or writes, and for
 * whom. Real authentication and personal API tokens are M3; until then a route with
 * auth other than "none" is only answerable in development (src/member.ts).
 */

export type AuthRequirement =
  | "none"
  | "session"
  | "token:read"
  | "token:write"
  | "session-or-token:read"
  | "session-or-token:write";

export interface RouteContext {
  request: Request;
  env: Env;
  url: URL;
  /** Resolved before the handler runs; empty on `auth: "none"` routes. */
  member: Member;
  /** How the caller proved who they are, and what they may do (src/auth.ts). */
  caller: Caller;
  /**
   * Path parameters from the route pattern - `/api/v1/spaces/:id/members` gives `{ id }`.
   * Empty on a route with no `:` segments.
   */
  params: Record<string, string>;
  now: string;
}

export type Handler = (ctx: RouteContext) => Promise<Response>;

export interface RouteDef {
  method: "GET" | "POST" | "PUT" | "DELETE";
  /** Exact path. Parameterised segments arrive with the space routes in M4. */
  path: string;
  auth: AuthRequirement;
  /** The scope rule in words, for the A13 expectations list and the review. */
  scope: string;
  handler: Handler;
}

const noMember: Member = { id: "", githubId: "", login: "" };

export const ROUTES: readonly RouteDef[] = [
  {
    method: "GET",
    path: "/",
    auth: "none",
    scope: "public shell; every value it shows is fetched per-member from /api/v1",
    handler: async () => spaResponse(),
  },
  {
    method: "GET",
    path: "/health",
    auth: "none",
    scope: "liveness only; no per-member field (A23)",
    handler: ({ env }) => health(env),
  },
  {
    method: "GET",
    path: "/api/v1/contributions",
    auth: "session-or-token:read",
    scope: "own ledger rows only",
    handler: contributionsGet,
  },
  {
    method: "POST",
    path: "/api/v1/contributions",
    auth: "session-or-token:write",
    scope: "creates a row for the caller only, always confirmed=0",
    handler: contributionsPost,
  },
  {
    method: "GET",
    path: "/api/v1/metrics",
    auth: "session-or-token:read",
    scope: "own confirmed rows only (FR3)",
    handler: metricsGet,
  },
  {
    method: "GET",
    path: "/api/v1/prlist",
    auth: "session-or-token:read",
    scope: "own PRs only (FR4)",
    handler: prlistGet,
  },
  {
    method: "GET",
    path: "/api/v1/sync",
    auth: "session-or-token:read",
    scope: "own sync progress only",
    handler: syncGet,
  },
  {
    method: "POST",
    path: "/api/v1/sync",
    auth: "session-or-token:write",
    scope: "spends the run budget for the caller's own sync only",
    handler: syncPost,
  },
  // M2u. The dashboard's read models: three pages, each answered whole, and the
  // drawer for one pull request. They read the caller's own rows only, and every
  // figure they return is computed here rather than in the browser.
  {
    method: "GET",
    path: "/api/v1/overview",
    auth: "session-or-token:read",
    scope: "own pull requests, own events, own hide state only",
    handler: overviewGet,
  },
  {
    method: "GET",
    path: "/api/v1/prs",
    auth: "session-or-token:read",
    scope: "own pull requests only, one group at a time",
    handler: prsGet,
  },
  {
    method: "GET",
    path: "/api/v1/prs/detail",
    auth: "session-or-token:read",
    scope: "one of the caller's own pull requests; any other id is not found",
    handler: prDetailGet,
  },
  {
    method: "GET",
    path: "/api/v1/stats",
    auth: "session-or-token:read",
    scope: "own pull requests and own review history only",
    handler: statsGet,
  },
  // D22. Snooze and handled are per member (`member_pr_state`), so each route writes
  // one row for the caller and never touches another member's: a pull request that is
  // not the caller's is answered 404, not 403.
  {
    method: "POST",
    path: "/api/v1/prs/snooze",
    auth: "session-or-token:write",
    scope: "hides one of the caller's own pull requests for 3 days",
    handler: snoozePost,
  },
  {
    method: "POST",
    path: "/api/v1/prs/handle",
    auth: "session-or-token:write",
    scope: "marks one of the caller's own pull requests handled",
    handler: handlePost,
  },
  {
    method: "POST",
    path: "/api/v1/prs/restore",
    auth: "session-or-token:write",
    scope: "brings back one of the caller's own hidden pull requests",
    handler: restorePost,
  },

  // ---- M3: sign-in, sessions, account and personal API tokens ----------------
  // The two sign-in routes are the only ones that write a session, and they are the only
  // ones that can be reached without one. Both answer only with a redirect and a cookie.
  {
    method: "GET",
    path: "/oauth/github/start",
    auth: "none",
    scope: "public; sets the state nonce cookie and redirects to GitHub with an empty scope",
    handler: oauthStart,
  },
  {
    method: "GET",
    path: "/oauth/github/callback",
    auth: "none",
    scope: "public; state-checked; refuses and discards a token that carries any scope",
    handler: oauthCallback,
  },
  {
    method: "POST",
    path: "/api/v1/logout",
    auth: "session",
    scope: "ends only the caller's own session",
    handler: logoutPost,
  },
  {
    method: "GET",
    path: "/api/v1/me",
    auth: "session-or-token:read",
    scope: "own profile, own token status, own sync status; never the token itself",
    handler: meGet,
  },
  {
    method: "DELETE",
    path: "/api/v1/me",
    auth: "session",
    scope: "deletes the caller's own rows in every table, their sessions and tokens",
    handler: deleteAccount,
  },
  {
    method: "DELETE",
    path: "/api/v1/me/github",
    auth: "session",
    scope: "deletes the caller's own stored GitHub token; their data stays",
    handler: disconnectGithub,
  },
  {
    method: "GET",
    path: "/api/v1/me/appearance",
    auth: "session",
    scope: "own theme and mode only",
    handler: appearanceGet,
  },
  {
    method: "PUT",
    path: "/api/v1/me/appearance",
    auth: "session",
    scope: "writes own theme and mode only",
    handler: appearancePut,
  },
  {
    method: "GET",
    path: "/api/v1/settings/tokens",
    auth: "session-or-token:read",
    scope: "lists the caller's own tokens; never a token value",
    handler: tokensGet,
  },
  {
    method: "POST",
    path: "/api/v1/settings/tokens",
    auth: "session",
    scope: "creates a token for the caller only; the value is returned once",
    handler: tokensPost,
  },
  {
    method: "DELETE",
    path: "/api/v1/settings/tokens",
    auth: "session",
    scope: "revokes one of the caller's own tokens; any other id is not found",
    handler: tokensDelete,
  },

  // ---- M4: pods (the table is `spaces`) --------------------------------------
  // Membership is the permission: every route with an :id answers 404 to a caller who is not
  // in that pod, never 403, so an outsider cannot learn that a pod id exists (A4).
  {
    method: "GET",
    path: "/api/v1/spaces",
    auth: "session-or-token:read",
    scope: "the pods the caller belongs to, with their own role and sharing choice",
    handler: spacesGet,
  },
  {
    method: "POST",
    path: "/api/v1/spaces",
    auth: "session",
    scope: "creates a pod with the caller as owner, and the caller sharing with it",
    handler: spacesPost,
  },
  {
    method: "POST",
    path: "/api/v1/spaces/join",
    auth: "session",
    scope: "joins by invite code; five attempts an hour per member, then 429",
    handler: spacesJoin,
  },
  {
    method: "GET",
    path: "/api/v1/spaces/:id/members",
    auth: "session-or-token:read",
    scope: "members only, else 404; the invite code is shown to the owner only",
    handler: spacesMembersGet,
  },
  {
    method: "DELETE",
    path: "/api/v1/spaces/:id/members/:userId",
    auth: "session",
    scope: "the pod owner removes a member, or a member removes themselves",
    handler: spacesMembersDelete,
  },
  {
    method: "POST",
    path: "/api/v1/spaces/:id/invite/rotate",
    auth: "session",
    scope: "the pod owner only; the old code stops working at once",
    handler: spacesRotate,
  },
  {
    method: "PUT",
    path: "/api/v1/spaces/:id/sharing",
    auth: "session",
    scope: "the caller's own sharing choice in that pod, and nothing else",
    handler: spacesSharing,
  },
  {
    method: "DELETE",
    path: "/api/v1/spaces/:id",
    auth: "session",
    scope: "the pod owner only; deletes the pod, its snapshots, claims and sharing rows",
    handler: spacesDelete,
  },
  {
    method: "GET",
    path: "/api/v1/spaces/:id/activity",
    auth: "session-or-token:read",
    scope: "members only; pull requests of members who share with the pod",
    handler: spacesActivity,
  },
  {
    method: "GET",
    path: "/api/v1/spaces/:id/activity/events",
    auth: "session-or-token:read",
    scope: "members only; the pod timeline over members who share, cursor paged, last 90 days only",
    handler: spacesActivityEvents,
  },
  {
    method: "GET",
    path: "/api/v1/spaces/:id/metrics",
    auth: "session-or-token:read",
    scope: "members only; combined and per-member figures for members who share",
    handler: spacesMetrics,
  },
  // ---- M4b: a pod's repos, its shared tasks, and claims ----------------------
  {
    method: "GET",
    path: "/api/v1/spaces/:id/repos",
    auth: "session-or-token:read",
    scope: "members only, else 404; the repositories the pod tracks",
    handler: podReposGet,
  },
  {
    method: "POST",
    path: "/api/v1/spaces/:id/repos",
    auth: "session",
    scope: "the pod owner only; public repositories only, by owner/name",
    handler: podReposPost,
  },
  {
    method: "DELETE",
    path: "/api/v1/spaces/:id/repos",
    auth: "session",
    scope: "the pod owner only; stops tracking a repo and drops its live claims",
    handler: podReposDelete,
  },
  {
    method: "GET",
    path: "/api/v1/spaces/:id/tasks",
    auth: "session-or-token:read",
    scope: "members only; the pod's open issues with their claim state",
    handler: tasksGet,
  },
  {
    method: "POST",
    path: "/api/v1/spaces/:id/tasks/claim",
    auth: "session-or-token:write",
    scope: "members only; one live claim per issue, the second claimant gets 409 (A21)",
    handler: tasksClaim,
  },
  {
    method: "POST",
    path: "/api/v1/spaces/:id/tasks/release",
    auth: "session-or-token:write",
    scope: "the claimant, or the pod owner; any other claim is not found",
    handler: tasksRelease,
  },
  {
    // FEAT-2 (D24): the repository's owner sets a task's points and its one-line "done when",
    // before the task is claimed. Frozen while any live claim exists (F2-T1..T3).
    method: "PUT",
    path: "/api/v1/spaces/:id/tasks/terms",
    auth: "session",
    scope: "the repository's owner, who is a member of the pod, before the task is claimed",
    handler: tasksTermsPut,
  },
  // ---- M8: credits -----------------------------------------------------------
  {
    method: "GET",
    path: "/api/v1/spaces/:id/credits",
    auth: "session-or-token:read",
    scope: "members only; the caller's own entries and the pod's totals, never another member's entries",
    handler: creditsGet,
  },
  {
    method: "GET",
    path: "/api/v1/spaces/:id/credits/audit",
    auth: "session",
    scope: "the pod owner only; every entry with its pull request, merge commit, points and rounds",
    handler: creditsAudit,
  },
  // ---- M9: the read-only balances route for the inference add-on (D25) -------
  {
    method: "GET",
    path: "/api/v1/spaces/:id/balances",
    auth: "session-or-token:read",
    scope: "members only; balances only, never entries; a read token is enough and a write one is not needed",
    handler: balancesGet,
  },

  // ---- feature lane 2 (FEAT-2): pod review requests (D22) --------------------
  // A member who shares with a pod asks it to review one of their own pull requests. FEAT-2 kept
  // the writes session-only; D18a (owner, 2026-12-15) lets a read-write personal token do them
  // too, because the MCP endpoint now covers every member action. The scope rules are unchanged.
  // Nothing here calls GitHub (D22): a request is this platform's own fact.
  {
    method: "GET",
    path: "/api/v1/spaces/:id/reviews",
    auth: "session-or-token:read",
    scope: "members only; the caller's own requests and the live requests of members who share, never another member's history",
    handler: reviewsGet,
  },
  {
    method: "POST",
    path: "/api/v1/spaces/:id/reviews",
    auth: "session-or-token:write",
    scope: "a member who shares with the pod, on one of their own open, confirmed pull requests; one live request per pull request per pod",
    handler: reviewsAsk,
  },
  {
    method: "POST",
    path: "/api/v1/spaces/:id/reviews/withdraw",
    auth: "session-or-token:write",
    scope: "the requester, while the request is untaken and inside its seven days",
    handler: reviewsWithdraw,
  },
  {
    method: "POST",
    path: "/api/v1/spaces/:id/reviews/take",
    auth: "session-or-token:write",
    scope: "a member who shares with the pod; never the requester; a second take, or a request past its seven days, is refused",
    handler: reviewsTake,
  },
  {
    method: "POST",
    path: "/api/v1/spaces/:id/reviews/done",
    auth: "session-or-token:write",
    scope: "the member holding the request; nobody else, the requester included",
    handler: reviewsDone,
  },
  {
    method: "POST",
    path: "/api/v1/spaces/:id/reviews/release",
    auth: "session-or-token:write",
    scope: "the member holding the request; inside its seven days it returns to the pool, past them it lapses",
    handler: reviewsRelease,
  },

  // ---- M4c: repo rotation (D23) ----------------------------------------------
  {
    method: "GET",
    path: "/api/v1/spaces/:id/rotation",
    auth: "session-or-token:read",
    scope: "members only; who is opted in, where each repo stands, and the open turn",
    handler: rotationGet,
  },
  {
    method: "PUT",
    path: "/api/v1/spaces/:id/rotation/me",
    auth: "session",
    scope: "the caller's own opt-in and pause, and nothing else; opting back in clears their skips",
    handler: rotationMe,
  },
  {
    method: "POST",
    path: "/api/v1/spaces/:id/rotation/next",
    auth: "session-or-token:write",
    scope: "members only; offers the next turn to the member the rules choose, else 409",
    handler: rotationNext,
  },
  {
    method: "POST",
    path: "/api/v1/spaces/:id/rotation/accept",
    auth: "session-or-token:write",
    scope: "the member holding the turn; it becomes a claim on the repo's oldest open issue",
    handler: rotationAccept,
  },
  {
    method: "POST",
    path: "/api/v1/spaces/:id/rotation/skip",
    auth: "session-or-token:write",
    scope: "the member holding the turn; leaves that repo's rotation until they opt back in",
    handler: rotationSkip,
  },
  {
    method: "POST",
    path: "/api/v1/spaces/:id/rotation/not-now",
    auth: "session-or-token:write",
    scope: "the member holding the turn; passes it, capped per window, without leaving the rotation",
    handler: rotationNotNow,
  },
  // ---- FEAT-CR: long work in the rotation (D23a) ------------------------------
  {
    method: "PUT",
    path: "/api/v1/spaces/:id/rotation/repos/:repoId/turn-length",
    auth: "session-or-token:write",
    scope: "the repository's owner only; sets how long a turn on it lasts (1, 2 or 4 weeks) for turns offered after the change",
    handler: rotationTurnLength,
  },
  {
    method: "POST",
    path: "/api/v1/spaces/:id/rotation/extend",
    auth: "session-or-token:write",
    scope: "the member holding an accepted turn; adds 7 days, twice at most, and only while its claim has a pull request",
    handler: rotationExtend,
  },

  // ---- M4b: the MCP endpoint. Bearer token only: a session cannot drive it, and the token's
  // own permission decides which tools answer (see src/mcp.ts).
  {
    method: "POST",
    path: "/mcp",
    auth: "token:read",
    scope: "bearer personal token only; each tool calls its REST handler, subject to the tool permission in MCP_TOOLS",
    handler: mcpPost,
  },
  {
    method: "GET",
    path: "/api/v1/spaces/:id/leaderboard",
    auth: "session-or-token:read",
    scope: "members only; ranks members who share, never names the others' scores",
    handler: spacesLeaderboard,
  },
  // ---- lane B / M5: alerts and their settings --------------------------------
  // The alert page reads two models: the unseen ones (with the filter's counts) and the full
  // history. Marking one seen is the only write in the product that touches a row this small,
  // and it is the member's own row: anyone else's id answers 404, not 403 (A13).
  // The webhook lives in `alert_prefs` sealed with the member's id as additional data and is
  // never returned by either of the settings routes (A2). Delivery is opt-in (A6) and a
  // webhook that is not Discord's own address is refused when it is saved (A12).
  {
    method: "GET",
    path: "/api/v1/alerts",
    auth: "session-or-token:read",
    scope: "own unseen alerts and own counts only",
    handler: alertsGet,
  },
  {
    method: "GET",
    path: "/api/v1/alerts/history",
    auth: "session-or-token:read",
    scope: "own alert history only, optionally one kind",
    handler: alertsHistory,
  },
  {
    method: "POST",
    path: "/api/v1/alerts/:id/seen",
    auth: "session",
    scope: "one of the caller's own alerts; any other id is not found",
    handler: alertsSeen,
  },
  {
    method: "GET",
    path: "/api/v1/settings/alerts",
    auth: "session",
    scope: "own opt-in, whether a webhook is set, and own follow-up threshold; never the webhook",
    handler: alertsSettingsGet,
  },
  {
    method: "PUT",
    path: "/api/v1/settings/alerts",
    auth: "session",
    scope: "writes own opt-in, own sealed webhook and own follow-up threshold only",
    handler: alertsSettingsPut,
  },
  // ---- end lane B / M5 ------------------------------------------------------

  // ---- lane B / M6: lessons -------------------------------------------------
  // A member's lessons are their own: every route that takes an id answers 404 to anyone else.
  // The queue and the approval are the instance owner's, and they are the one place in the
  // product that answers 403 rather than 404 - a queue is not a per-member resource, so hiding
  // its existence would tell the caller nothing (A7a). The approval route records the decision
  // and then calls `upstream-writer`, the only module that may write to GitHub (A8).
  {
    method: "GET",
    path: "/api/v1/lessons",
    auth: "session",
    scope: "own lessons only, plus whether the caller is the instance owner",
    handler: lessonsGet,
  },
  {
    method: "POST",
    path: "/api/v1/lessons",
    auth: "session",
    scope: "records a lesson for the caller only; a pull request that is not theirs is not found",
    handler: lessonsPost,
  },
  {
    method: "POST",
    path: "/api/v1/lessons/:id/optin",
    auth: "session",
    scope: "one of the caller's own lessons; any other id is not found",
    handler: lessonsOptIn,
  },
  {
    method: "GET",
    path: "/api/v1/lessons/queue",
    auth: "session",
    scope: "the instance owner only (403 otherwise); opted-in drafts, never the raw lesson or its author",
    handler: lessonsQueue,
  },
  {
    method: "POST",
    path: "/api/v1/lessons/queue/:id/approve",
    auth: "session",
    scope: "the instance owner only; records the approval, then hands the draft to upstream-writer",
    handler: lessonsApprove,
  },
  // ---- end lane B / M6 ------------------------------------------------------

  // ---- FEAT-1 (D22): followed repositories and their label filters -------------
  // A member's own rows, and nothing else's: every route is scoped to `ctx.member`, an id that
  // belongs to another member answers 404 exactly as an unknown one does (A31), and no pod
  // surface reads either table. The list is the caller's; the follow is resolved against GitHub
  // with the caller's OWN token, and a private or missing repository is refused (A32).
  {
    method: "GET",
    path: "/api/v1/followed",
    auth: "session-or-token:read",
    scope: "the caller's own followed repositories, their counts and filter state, and the issues to list",
    handler: followedGet,
  },
  {
    method: "POST",
    path: "/api/v1/followed",
    auth: "session",
    scope: "creates a follow for the caller only; public repositories only, resolved with the caller's own token",
    handler: followedPost,
  },
  {
    method: "DELETE",
    path: "/api/v1/followed",
    auth: "session",
    scope: "one of the caller's own follows, and the issues cached for it; any other id is not found",
    handler: followedDelete,
  },
  {
    method: "PUT",
    path: "/api/v1/followed/:id/labels",
    auth: "session",
    scope: "the label filter of one of the caller's own follows; any other id is not found",
    handler: followedLabels,
  },

  // ---- FEAT-PDC (D26): the pod's Discord channel ------------------------------
  // Members of a pod see whether it has a channel and which kinds it posts, never the webhook.
  // The owner (and only the owner) adds or replaces it, toggles the four kinds, sends a test
  // post and removes it. Any other member is refused 403; an outsider gets 404.
  {
    method: "GET",
    path: "/api/v1/spaces/:id/channel",
    auth: "session",
    scope: "members only, else 404; the channel's state and kinds, never the webhook",
    handler: channelGet,
  },
  {
    method: "PUT",
    path: "/api/v1/spaces/:id/channel",
    auth: "session",
    scope: "the pod owner only; adds or replaces the sealed webhook and switches the four kinds",
    handler: channelPut,
  },
  {
    method: "POST",
    path: "/api/v1/spaces/:id/channel/test",
    auth: "session",
    scope: "the pod owner only; sends one test post to the stored webhook now",
    handler: channelTest,
  },
  {
    method: "DELETE",
    path: "/api/v1/spaces/:id/channel",
    auth: "session",
    scope: "the pod owner only; removes the channel and drops its queued posts",
    handler: channelDelete,
  },
];

export type RouteMatch =
  | { kind: "found"; route: RouteDef; params: Record<string, string> }
  | { kind: "method_not_allowed"; allow: string }
  | { kind: "not_found" };

/**
 * Match a request against the table.
 *
 * A route path is a sequence of literal segments and `:name` captures, so
 * `/api/v1/spaces/:id/members` matches `/api/v1/spaces/abc/members` and yields `{ id: "abc" }`.
 * A capture never spans a `/` and never matches an empty segment, and the longest literal is
 * not preferred over a shorter one: the first route in table order wins, so the table stays
 * the one place a reader looks. Every route is still a fixed shape, which is what makes the
 * A13 walk enumerable.
 */
export function matchRoute(method: string, pathname: string): RouteMatch {
  const segments = pathname.split("/");
  const upper = method.toUpperCase();

  /** @type {{ route: Route, params: Record<string, string> }[]} */
  const onPath = [];
  for (const route of ROUTES) {
    const parts = route.path.split("/");
    if (parts.length !== segments.length) continue;
    /** @type {Record<string, string>} */
    const params: Record<string, string> = {};
    let matched = true;
    for (let i = 0; i < parts.length; i += 1) {
      const pattern = parts[i] ?? "";
      const actual = segments[i] ?? "";
      if (pattern.startsWith(":")) {
        if (actual === "") {
          matched = false;
          break;
        }
        params[pattern.slice(1)] = decodeURIComponent(actual);
        continue;
      }
      if (pattern !== actual) {
        matched = false;
        break;
      }
    }
    if (matched) onPath.push({ route, params });
  }

  if (onPath.length === 0) return { kind: "not_found" };

  const hit = onPath.find((entry) => entry.route.method === upper);
  if (hit) return { kind: "found", route: hit.route, params: hit.params };

  const allow = [...new Set(onPath.map((entry) => entry.route.method))].join(", ");
  return { kind: "method_not_allowed", allow };
}

/** Handlers on `auth: "none"` routes receive this instead of a member. */
export function anonymousContext(request: Request, env: Env, url: URL, now: string): RouteContext {
  return {
    request,
    env,
    url,
    member: noMember,
    caller: { member: noMember, via: "session", permission: null, sessionIdHash: null, tokenId: null },
    params: {},
    now,
  };
}