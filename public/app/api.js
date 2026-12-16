// @ts-check
/**
 * The API client.
 *
 * Same origin only, and every failure is turned into a message the interface can show.
 * Nothing here calls console.error: a failed fetch must be visible on the page (an
 * error card) rather than in a console the member will never open, which is also what
 * keeps the browser check's "no console error" rule meaningful.
 */

/**
 * @param {string} path
 * @returns {Promise<any>}
 */
async function read(path) {
  const response = await fetch(path, { credentials: "same-origin", headers: { accept: "application/json" } });
  const text = await response.text();
  /** @type {any} */
  let body = null;
  try {
    body = text === "" ? null : JSON.parse(text);
  } catch {
    throw new Error(`${path} did not answer JSON`);
  }
  if (!response.ok) {
    const code = body && typeof body.error === "string" ? body.error : `HTTP ${response.status}`;
    const detail = body && typeof body.detail === "string" ? `: ${body.detail}` : "";
    throw new Error(`${code}${detail}`);
  }
  return body;
}

/**
 * @param {string} path
 * @param {Record<string, unknown>} body
 * @returns {Promise<any>}
 */
async function postJson(path, body) {
  const response = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  /** @type {any} */
  let parsed = null;
  try {
    parsed = text === "" ? null : JSON.parse(text);
  } catch {
    throw new Error(`${path} did not answer JSON`);
  }
  if (!response.ok) {
    const code = parsed && typeof parsed.error === "string" ? parsed.error : `HTTP ${response.status}`;
    throw new Error(code);
  }
  return parsed;
}

/** The four read models, one call per page. */
export const api = {
  /** @param {string} id */
  detail: (/** @type {string} */ id) => read(`/api/v1/prs/detail?id=${encodeURIComponent(id)}`),
  /** @param {string} query */
  prs: (query) => read(`/api/v1/prs?${query}`),
  overview: () => read("/api/v1/overview"),
  stats: () => read("/api/v1/stats"),
  sync: () => read("/api/v1/sync"),
  /** @param {string} id */
  snooze: (id) => postJson("/api/v1/prs/snooze", { id }),
  /** @param {string} id */
  handle: (id) => postJson("/api/v1/prs/handle", { id }),
  /** @param {string} id */
  restore: (id) => postJson("/api/v1/prs/restore", { id }),
  /** One sync chunk: the Worker's budget bounds what one press can do. */
  syncChunk: () => postJson("/api/v1/sync", {}),

  // ---- M3: the account ------------------------------------------------------
  /** Profile, GitHub connection state and sync state for the signed-in member. */
  me: () => read("/api/v1/me"),
  appearance: () => read("/api/v1/me/appearance"),
  saveAppearance: (/** @type {string} */ variant, /** @type {string} */ mode) =>
    send("/api/v1/me/appearance", "PUT", { variant, mode }),
  tokens: () => read("/api/v1/settings/tokens"),
  createToken: (/** @type {string} */ name, /** @type {string} */ permission) =>
    postJson("/api/v1/settings/tokens", { name, permission }),
  /** @param {string} id */
  revokeToken: (id) => send(`/api/v1/settings/tokens?id=${encodeURIComponent(id)}`, "DELETE", null),
  disconnect: () => send("/api/v1/me/github", "DELETE", null),
  deleteAccount: () => send("/api/v1/me", "DELETE", null),
  logout: () => send("/api/v1/logout", "POST", null),

  // ---- M4: pods (the table is `spaces`) --------------------------------------
  pods: () => read("/api/v1/spaces"),
  /** @param {string} name */
  createPod: (name) => postJson("/api/v1/spaces", { name }),
  /**
   * @param {string} code
   * @param {boolean} share whether to share activity with the pod, asked at the join
   */
  joinPod: (code, share) => postJson("/api/v1/spaces/join", { code, share }),
  /** @param {string} id */
  /** @param {string} id @param {string} [member] */
  podActivity: (id, member) =>
    read(
      `/api/v1/spaces/${encodeURIComponent(id)}/activity` +
        (member === undefined || member === "" ? "" : `?member=${encodeURIComponent(member)}`),
    ),
  /** @param {string} id */
  podMetrics: (id) => read(`/api/v1/spaces/${encodeURIComponent(id)}/metrics`),
  /**
   * The pod timeline (FEAT-AML): one page of 25 events before the cursor, narrowed by kind
   * chips, member or project.
   * @param {string} id
   * @param {{ before?: string, kinds?: string, member?: string, project?: string }} [query]
   */
  podActivityEvents: (id, query = {}) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== "") params.set(key, value);
    }
    const text = params.toString();
    return read(`/api/v1/spaces/${encodeURIComponent(id)}/activity/events${text === "" ? "" : `?${text}`}`);
  },
  /** @param {string} id @param {string} [week] */
  podLeaderboard: (id, week) =>
    read(`/api/v1/spaces/${encodeURIComponent(id)}/leaderboard${week === undefined ? "" : `?week=${encodeURIComponent(week)}`}`),
  /** @param {string} id */
  podMembers: (id) => read(`/api/v1/spaces/${encodeURIComponent(id)}/members`),
  /** @param {string} id @param {boolean} share */
  setPodSharing: (id, share) => send(`/api/v1/spaces/${encodeURIComponent(id)}/sharing`, "PUT", { share }),
  /** @param {string} id */
  rotatePodInvite: (id) => send(`/api/v1/spaces/${encodeURIComponent(id)}/invite/rotate`, "POST", null),
  // FEAT-PDC (D26): the pod's Discord channel. The webhook is never read back, only written.
  /** @param {string} id */
  podChannel: (id) => read(`/api/v1/spaces/${encodeURIComponent(id)}/channel`),
  /** @param {string} id @param {{ webhook_url?: string, kinds?: Record<string, boolean> }} body */
  savePodChannel: (id, body) => send(`/api/v1/spaces/${encodeURIComponent(id)}/channel`, "PUT", body),
  /** @param {string} id */
  testPodChannel: (id) => send(`/api/v1/spaces/${encodeURIComponent(id)}/channel/test`, "POST", null),
  /** @param {string} id */
  removePodChannel: (id) => send(`/api/v1/spaces/${encodeURIComponent(id)}/channel`, "DELETE", null),

  // ---- lane B / M5: alerts --------------------------------------------------
  /** The unseen alerts, the counts and the note the page shows above the list. */
  alerts: () => read("/api/v1/alerts"),
  /** The full history, newest first, optionally one kind. @param {string} [kind] @param {string} [cursor] */
  alertHistory: (kind, cursor) => {
    const params = new URLSearchParams();
    if (kind !== undefined && kind !== "") params.set("kind", kind);
    if (cursor !== undefined && cursor !== "") params.set("cursor", cursor);
    const query = params.toString();
    return read(`/api/v1/alerts/history${query === "" ? "" : `?${query}`}`);
  },
  /** @param {string} id */
  markAlertSeen: (id) => postJson(`/api/v1/alerts/${encodeURIComponent(id)}/seen`, {}),
  /** Own opt-in, whether a webhook is set, and the follow-up threshold. Never the webhook. */
  alertSettings: () => read("/api/v1/settings/alerts"),
  /**
   * @param {{ discord_opt_in?: boolean, webhook_url?: string, followup_days?: number }} body
   */
  saveAlertSettings: (body) => send("/api/v1/settings/alerts", "PUT", body),

  // ---- lane B / M6: lessons -------------------------------------------------
  /** Own lessons, whether the caller is the instance owner, and the queue size for them. */
  lessons: () => read("/api/v1/lessons"),
  /**
   * @param {{ text: string, target: string, pr_id?: string }} body
   */
  createLesson: (body) => postJson("/api/v1/lessons", body),
  /** @param {string} id @param {boolean} optIn */
  lessonOptIn: (id, optIn) => postJson(`/api/v1/lessons/${encodeURIComponent(id)}/optin`, { opt_in: optIn }),
  /** The instance owner's queue: anonymised drafts only. */
  lessonQueue: () => read("/api/v1/lessons/queue"),
  /** @param {string} id - approve one queued draft (the instance owner only) */
  approveLesson: (id) => postJson(`/api/v1/lessons/queue/${encodeURIComponent(id)}/approve`, {}),

  // ---- M4b: Find work ---------------------------------------------------------
  /** @param {string} id */
  podTasks: (id) => read(`/api/v1/spaces/${encodeURIComponent(id)}/tasks`),
  /** @param {string} id */
  podRepos: (id) => read(`/api/v1/spaces/${encodeURIComponent(id)}/repos`),
  /** @param {string} id @param {string} repo @param {number} issue */
  claimTask: (id, repo, issue) => postJson(`/api/v1/spaces/${encodeURIComponent(id)}/tasks/claim`, { repo, issue }),
  /** @param {string} id @param {string} claim */
  releaseTask: (id, claim) => postJson(`/api/v1/spaces/${encodeURIComponent(id)}/tasks/release`, { claim }),

  // ---- M4c: the rotation (D23) ------------------------------------------------
  /** @param {string} id */
  rotation: (id) => read(`/api/v1/spaces/${encodeURIComponent(id)}/rotation`),
  /** @param {string} id @param {{ opted_in?: boolean, paused?: boolean }} body */
  rotationMe: (id, body) => send(`/api/v1/spaces/${encodeURIComponent(id)}/rotation/me`, "PUT", body),
  /** @param {string} id */
  rotationNext: (id) => send(`/api/v1/spaces/${encodeURIComponent(id)}/rotation/next`, "POST", null),
  /** @param {string} id */
  rotationAccept: (id) => send(`/api/v1/spaces/${encodeURIComponent(id)}/rotation/accept`, "POST", null),
  /** @param {string} id */
  rotationSkip: (id) => send(`/api/v1/spaces/${encodeURIComponent(id)}/rotation/skip`, "POST", null),
  /** @param {string} id */
  rotationNotNow: (id) => send(`/api/v1/spaces/${encodeURIComponent(id)}/rotation/not-now`, "POST", null),

  // FEAT-CR: a repository's turn length, and extending the turn you hold.
  /**
   * @param {string} id
   * @param {string} repoId
   * @param {number} turnDays
   */
  setTurnLength: (id, repoId, turnDays) =>
    send(`/api/v1/spaces/${encodeURIComponent(id)}/rotation/repos/${encodeURIComponent(repoId)}/turn-length`, "PUT", { turn_days: turnDays }),

  /** @param {string} id */
  extendTurn: (id) => send(`/api/v1/spaces/${encodeURIComponent(id)}/rotation/extend`, "POST", null),

  // ---- M8 and M9: credits and balances ---------------------------------------
  /** @param {string} id */
  credits: (id) => read(`/api/v1/spaces/${encodeURIComponent(id)}/credits`),
  /** @param {string} id - the pod owner's audit view */
  creditsAudit: (id) => read(`/api/v1/spaces/${encodeURIComponent(id)}/credits/audit`),
  /** @param {string} id - balances only, for the inference add-on */
  balances: (id) => read(`/api/v1/spaces/${encodeURIComponent(id)}/balances`),

  // ---- FEAT-2: pod review requests (D22) and editable task terms (D24) -------
  /** The Reviews tab: asked of you, and what you asked for. @param {string} id */
  podReviews: (id) => read(`/api/v1/spaces/${encodeURIComponent(id)}/reviews`),
  /** @param {string} id @param {string} pr @param {string} [note] */
  askReview: (id, pr, note) =>
    postJson(`/api/v1/spaces/${encodeURIComponent(id)}/reviews`, note === undefined || note === "" ? { pr } : { pr, note }),
  /** @param {string} id @param {string} request */
  withdrawReview: (id, request) => postJson(`/api/v1/spaces/${encodeURIComponent(id)}/reviews/withdraw`, { request }),
  /** @param {string} id @param {string} request */
  takeReview: (id, request) => postJson(`/api/v1/spaces/${encodeURIComponent(id)}/reviews/take`, { request }),
  /** @param {string} id @param {string} request @param {string} outcome @param {string} [url] */
  finishReview: (id, request, outcome, url) =>
    postJson(`/api/v1/spaces/${encodeURIComponent(id)}/reviews/done`, url === undefined || url === "" ? { request, outcome } : { request, outcome, url }),
  /** @param {string} id @param {string} request */
  releaseReview: (id, request) => postJson(`/api/v1/spaces/${encodeURIComponent(id)}/reviews/release`, { request }),
  /** @param {string} id @param {{ repo: string, issue: number, points: number | null, done_when: string | null }} body */
  setTaskTerms: (id, body) => send(`/api/v1/spaces/${encodeURIComponent(id)}/tasks/terms`, "PUT", body),
  // ---- FEAT-1: followed repos and their label filters (D22) -------------------
  /** The caller's own follows, their numbers, and the open issues to list. */
  followed: () => read("/api/v1/followed"),
  /** @param {string} repo `owner/repository` */
  follow: (repo) => postJson("/api/v1/followed", { repo }),
  /** @param {string} id */
  unfollow: (id) => send(`/api/v1/followed?id=${encodeURIComponent(id)}`, "DELETE", null),
  /** @param {string} id @param {string[]} labels */
  setFollowedLabels: (id, labels) => send(`/api/v1/followed/${encodeURIComponent(id)}/labels`, "PUT", { labels }),
};

/** Where the browser goes to sign in. A redirect, not a fetch: the OAuth flow needs the top-level navigation. */
export const SIGN_IN_URL = "/oauth/github/start";

/**
 * A request with a method and an optional JSON body, for the account routes that are not
 * reads. The session cookie rides along; the Origin header is sent by the browser itself,
 * and the Worker refuses a state-changing request without it.
 * @param {string} path
 * @param {"POST" | "PUT" | "DELETE"} method
 * @param {Record<string, unknown> | null} body
 * @returns {Promise<any>}
 */
async function send(path, method, body) {
  const response = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: body === null ? { accept: "application/json" } : { accept: "application/json", "content-type": "application/json" },
    body: body === null ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  /** @type {any} */
  let parsed = null;
  try {
    parsed = text === "" ? null : JSON.parse(text);
  } catch {
    throw new Error(`${path} did not answer JSON`);
  }
  if (!response.ok) {
    const code = parsed && typeof parsed.error === "string" ? parsed.error : `HTTP ${response.status}`;
    throw new Error(code);
  }
  return parsed;
}