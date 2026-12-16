import { json, jsonError } from "./http.ts";
import type { Db, DbStatement } from "./d1.ts";
import type { Env } from "./env.ts";
import type { RouteContext } from "./routes.ts";
import { DecryptFailedError, openForPod, sealForPod } from "./crypto.ts";
import { checkWebhook } from "./alerts.ts";
import { REVIEW_POINTS } from "./credits.ts";

/**
 * FEAT-PDC (D26): the pod's Discord channel.
 *
 * Four rules govern everything here.
 *
 *  - **One webhook per pod, and it is a secret.** It is sealed with TOKEN_KEY and the pod's id as
 *    additional data, never returned by any route, never written into an error, a log line, a
 *    post or `delivery_error`. A value that cannot be opened is treated as absent.
 *  - **The night only queues; the ten-minute tick delivers.** Events write a row into
 *    `pod_channel_posts` with `INSERT OR IGNORE ... SELECT ... WHERE` the pod has a channel, that
 *    kind is on and the channel is not broken. A pod with no channel costs the night nothing, and
 *    a retried run never posts twice because the dedup key is UNIQUE.
 *  - **What is posted is safe and small.** Every member-written or GitHub-sourced string is
 *    escaped for Discord (no pings, no markdown, no links but the ones the app builds), mentions
 *    are never parsed, and the body is capped below Discord's 2,000 characters.
 *  - **D22 holds.** A member who does not share with the pod is never named and never counted, and
 *    a post about their own request or turn is not sent at all.
 */

export type PodChannelKind = "rotation" | "review_asked" | "review_done" | "weekly";

export const POD_CHANNEL_KINDS: PodChannelKind[] = ["rotation", "review_asked", "review_done", "weekly"];

/** The switch column for each kind, as the table names it. */
const KIND_COLUMN: Record<PodChannelKind, string> = {
  rotation: "post_rotation",
  review_asked: "post_review_asked",
  review_done: "post_review_done",
  weekly: "post_weekly",
};

/** At most this many posts are sent in one ten-minute tick. See the tech-spec (PDC-5). */
export const POD_POSTS_PER_TICK = 2;

/** Delivery attempts for a 5xx or network failure before the post is marked failed (PDC-6). */
export const POD_MAX_ATTEMPTS = 5;

/** A queued post older than this is dropped as stale rather than sent late (PDC-6). */
export const POD_STALE_HOURS = 24;

/** The hard ceiling below Discord's 2,000-character limit, leaving room for the ellipsis. */
export const POD_BODY_MAX = 1900;

/* --------------------------------------------------------------------------- */
/* Safe content (PDC-3, PDC-4)                                                 */
/* --------------------------------------------------------------------------- */

/**
 * Make any string safe to sit inside a post: plain text on one line, no URL scheme Discord
 * would turn into a link, no mention marker, and markdown characters escaped, then capped.
 * @param {string} value
 * @param {number} [max]
 * @returns {string}
 */
export function escapeDiscord(value: string, max = 240): string {
  let out = String(value ?? "").replace(/\s+/g, " ").trim();
  // Break every URL scheme: a title that says https://evil.example is text, not a link the
  // member could be tricked into tapping. The app's own links are added afterwards, unescaped.
  out = out.replace(/https?:\/\//gi, (match) => `${match.slice(0, 4)}\u200b${match.slice(4)}`);
  // No ping: neither @everyone/@here nor the <@id>, <@&id> and <#channel> forms.
  out = out.replace(/@/g, "@\u200b");
  // Markdown: escape the characters Discord reads as formatting, and the escape itself first.
  out = out.replace(/([\\*_~|>`])/g, "\\$1");
  return cap(out, max);
}

/** Cut a string to `max` characters with an ellipsis when it was longer. */
export function cap(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

/** The app's own address for a pod tab, from INSTANCE_URL (or a root-relative path in tests). */
export function appLink(env: Env, spaceId: string, tab: string): string {
  return podLink(env.INSTANCE_URL ?? "", spaceId, tab);
}

/** The pod tab's address from a base URL (already stripped of a trailing slash). */
export function podLink(base: string, spaceId: string, tab: string): string {
  return `${base.replace(/\/+$/, "")}/#/pods/${tab}?pod=${encodeURIComponent(spaceId)}`;
}

/** The GitHub pull request URL, built by the app from stored owner, name and number. */
function prLink(owner: string, name: string, number: number): string {
  return `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pull/${number}`;
}

/** Final size guard for a whole post (Discord's limit is 2,000 characters). */
export function capBody(body: string): string {
  return cap(body, POD_BODY_MAX);
}

export interface RotationOffer {
  repo: string;
  login: string;
}

/** Rotation offers: one post a pod a night (PDC-3). */
export function rotationBody(offers: RotationOffer[], link: string): string {
  const parts = offers.map((offer) => `${escapeDiscord(offer.repo, 80)} to ${escapeDiscord(offer.login, 80)}`);
  return capBody(`Tonight's turns: ${parts.join(", ")}\nTake a turn: ${link}`);
}

export interface ReviewAskedInput {
  asker: string;
  repo: string;
  number: number;
  title: string;
  owner: string;
  name: string;
  link: string;
}

/** A pod review asked for (PDC-3). */
export function reviewAskedBody(input: ReviewAskedInput): string {
  return capBody(
    `${escapeDiscord(input.asker, 80)} asked for a review: ${escapeDiscord(input.repo, 80)}#${input.number} ` +
      `"${escapeDiscord(input.title, 200)}"\nTake it in OSSLedger: ${input.link}\n${prLink(input.owner, input.name, input.number)}`,
  );
}

export interface ReviewDoneInput {
  reviewer: string;
  requester: string;
  repo: string;
  number: number;
  outcome: string;
  link: string;
}

/** A pod review finished, with the outcome line and the credits it earned (PDC-3). */
export function reviewDoneBody(input: ReviewDoneInput): string {
  return capBody(
    `${escapeDiscord(input.reviewer, 80)} reviewed ${escapeDiscord(input.requester, 80)}'s ${escapeDiscord(input.repo, 80)}#${input.number}` +
      ` "${escapeDiscord(input.outcome, 300)}"\n+${REVIEW_POINTS} credits · ${input.link}`,
  );
}

export interface WeeklyEntry {
  login: string;
  score: number;
}

/** The weekly result: top three with scores, how many scored, nobody else named (PDC-3). */
export function weeklyBody(podName: string, week: string, entries: WeeklyEntry[], scoredCount: number, link: string): string {
  const head = `${escapeDiscord(podName, 80)}, week ${week}`;
  if (entries.length === 0) {
    return capBody(`${head}: nobody scored this week.\n${link}`);
  }
  const top = entries
    .slice(0, 3)
    .map((entry, index) => `${index + 1}. ${escapeDiscord(entry.login, 80)} ${entry.score}`)
    .join(" · ");
  const suffix = scoredCount === 1 ? "1 member scored" : `${scoredCount} members scored`;
  return capBody(`${head}: ${top}. ${suffix}.\n${link}`);
}

/* --------------------------------------------------------------------------- */
/* Queueing (PDC-5)                                                            */
/* --------------------------------------------------------------------------- */

/** One statement, as its text and its bound values, for a caller building a batch. */
export interface SqlValue {
  sql: string;
  values: unknown[];
}

/**
 * The `INSERT OR IGNORE ... SELECT ... WHERE` that queues one post (PDC-5).
 *
 * Nothing is written unless the pod has a channel, that kind is switched on and the channel is
 * not broken; and when `requireSharing` names members, nothing is written unless every one of
 * them is sharing with the pod (D22). So a pod with no channel or a non-sharer's own request
 * leaves no row at all, and the UNIQUE dedup key makes a retried write a no-op.
 * @param {object} input
 * @param {string} input.spaceId
 * @param {PodChannelKind} input.kind
 * @param {string} input.dedupKey
 * @param {string} input.body
 * @param {string} input.createdAt
 * @param {string[]} [input.requireSharing]
 * @returns {SqlValue}
 */
export function enqueuePostSql(input: {
  spaceId: string;
  kind: PodChannelKind;
  dedupKey: string;
  body: string;
  createdAt: string;
  requireSharing?: string[];
  /**
   * An extra condition the caller owns, appended to the WHERE with its own bound values - used
   * when the post is queued in the same batch as a state change that must have happened first
   * (a review that only queues once it really is 'done').
   */
  guard?: { sql: string; values: unknown[] };
}): SqlValue {
  const column = KIND_COLUMN[input.kind];
  const sharers = input.requireSharing ?? [];
  const shareClause = sharers.length === 0
    ? ""
    : " AND " + sharers
        .map(() => "EXISTS (SELECT 1 FROM sharing_prefs s WHERE s.space_id = ? AND s.user_id = ? AND s.share_activity = 1)")
        .join(" AND ");
  const guardClause = input.guard === undefined ? "" : ` AND (${input.guard.sql})`;
  const values: unknown[] = [
    crypto.randomUUID(),
    input.spaceId,
    input.kind,
    input.dedupKey,
    input.body,
    input.createdAt,
    input.spaceId,
    input.spaceId,
  ];
  for (const userId of sharers) values.push(input.spaceId, userId);
  for (const value of input.guard?.values ?? []) values.push(value);
  return {
    sql:
      "INSERT OR IGNORE INTO pod_channel_posts (id, space_id, kind, dedup_key, body, created_at, delivery_status) " +
      "SELECT ?, ?, ?, ?, ?, ?, 'queued' " +
      `WHERE EXISTS (SELECT 1 FROM pod_channels c WHERE c.space_id = ? AND c.${column} = 1 AND c.broken = 0)` +
      " AND EXISTS (SELECT 1 FROM spaces sp WHERE sp.id = ?)" +
      shareClause +
      guardClause,
    values,
  };
}

/* --------------------------------------------------------------------------- */
/* The channel state and its routes (PDC-1, PDC-2)                             */
/* --------------------------------------------------------------------------- */

interface ChannelRow {
  space_id: string;
  webhook_ciphertext: unknown;
  webhook_iv: unknown;
  key_id: unknown;
  post_rotation: number;
  post_review_asked: number;
  post_review_done: number;
  post_weekly: number;
  broken: number;
}

interface PodMemberRow {
  id: string;
  name: string;
  owner_id: string;
  role: "owner" | "member";
}

/** The pod and the caller's role in it; null means answer 404 (never a 403 to an outsider). */
async function podForCaller(db: Db, spaceId: string, userId: string): Promise<PodMemberRow | null> {
  return db
    .prepare(
      "SELECT s.id AS id, s.name AS name, s.owner_id AS owner_id, m.role AS role " +
        "FROM spaces s JOIN space_members m ON m.space_id = s.id AND m.user_id = ? WHERE s.id = ?",
    )
    .bind(userId, spaceId)
    .first<PodMemberRow>();
}

async function channelRow(db: Db, spaceId: string): Promise<ChannelRow | null> {
  return db.prepare("SELECT * FROM pod_channels WHERE space_id = ?").bind(spaceId).first<ChannelRow>();
}

/**
 * The channel's state as every member of the pod reads it: whether the pod has a working
 * channel, the four switches, whether the caller may manage it - and never the webhook.
 * A webhook that will not open is treated as absent and needs setting up again (PDC-2).
 */
function channelStatus(
  row: ChannelRow | null,
  role: "owner" | "member",
  opens: boolean,
): Record<string, unknown> {
  const present = row !== null;
  const broken = present && Number(row.broken) === 1;
  const usable = present && opens && !broken;
  return {
    configured: usable,
    broken,
    needs_setup: present && (!opens || broken),
    can_manage: role === "owner",
    kinds: present
      ? {
          rotation: Number(row.post_rotation) === 1,
          review_asked: Number(row.post_review_asked) === 1,
          review_done: Number(row.post_review_done) === 1,
          weekly: Number(row.post_weekly) === 1,
        }
      : null,
    messages: {
      needs_setup: "The channel needs setting up again.",
      no_channel: "This pod has no Discord channel yet.",
      member_view: "Only the pod's owner can change the channel.",
    },
  };
}

async function readStatus(env: Env, db: Db, spaceId: string, role: "owner" | "member"): Promise<Record<string, unknown>> {
  const row = await channelRow(db, spaceId);
  let opens = false;
  if (row !== null) {
    try {
      await openForPod(env, spaceId, {
        ciphertext: row.webhook_ciphertext,
        iv: row.webhook_iv,
        key_id: row.key_id,
      });
      opens = true;
    } catch (error) {
      if (!(error instanceof DecryptFailedError)) throw error;
      opens = false;
    }
  }
  return channelStatus(row, role, opens);
}

/** GET /api/v1/spaces/:id/channel - members only, else 404. Never the webhook. */
export async function channelGet(ctx: RouteContext): Promise<Response> {
  const found = await podForCaller(ctx.env.DB, ctx.params["id"] ?? "", ctx.member.id);
  if (found === null) return jsonError(404, "not_found");
  const channel = await readStatus(ctx.env, ctx.env.DB, found.id, found.role);
  return json(200, { channel }, { "cache-control": "no-store" });
}

/**
 * PUT /api/v1/spaces/:id/channel - the pod owner adds or replaces the webhook and/or turns
 * the four kinds on and off. Validation is the member path's exactly (PDC-1).
 */
export async function channelPut(ctx: RouteContext): Promise<Response> {
  const found = await podForCaller(ctx.env.DB, ctx.params["id"] ?? "", ctx.member.id);
  if (found === null) return jsonError(404, "not_found");
  if (found.role !== "owner") return jsonError(403, "owner_only");
  const spaceId = found.id;

  let body: { webhook_url?: unknown; kinds?: unknown };
  try {
    body = (await ctx.request.json()) as typeof body;
  } catch {
    return jsonError(400, "invalid_body");
  }

  /** @type {Partial<Record<PodChannelKind, boolean>>} */
  const kinds: Partial<Record<PodChannelKind, boolean>> = {};
  if (body.kinds !== undefined) {
    if (typeof body.kinds !== "object" || body.kinds === null || Array.isArray(body.kinds)) {
      return jsonError(400, "invalid_kinds");
    }
    const source = body.kinds as Record<string, unknown>;
    for (const kind of POD_CHANNEL_KINDS) {
      if (source[kind] === undefined) continue;
      if (typeof source[kind] !== "boolean") return jsonError(400, "invalid_kinds");
      kinds[kind] = source[kind];
    }
    for (const key of Object.keys(source)) {
      if (!POD_CHANNEL_KINDS.includes(key as PodChannelKind)) return jsonError(400, "invalid_kinds");
    }
  }

  let sealed: { ciphertext: string; iv: string; key_id: string } | null = null;
  if (body.webhook_url !== undefined && body.webhook_url !== null && body.webhook_url !== "") {
    const checked = checkWebhook(ctx.env, body.webhook_url);
    if (!checked.ok) {
      return json(
        400,
        {
          error: "webhook_not_allowed",
          detail: "Only a Discord webhook address is accepted: https://discord.com/api/webhooks/<id>/<token>.",
          reason: checked.reason,
        },
        { "cache-control": "no-store" },
      );
    }
    sealed = await sealForPod(ctx.env, spaceId, checked.url);
  }

  const existing = await channelRow(ctx.env.DB, spaceId);
  if (existing === null && sealed === null) {
    return json(
      400,
      { error: "webhook_required", detail: "Add a Discord webhook address to set up the pod's channel." },
      { "cache-control": "no-store" },
    );
  }

  const pick = (kind: PodChannelKind): number => {
    const chosen = kinds[kind];
    if (chosen !== undefined) return chosen ? 1 : 0;
    if (existing === null) return 1;
    if (kind === "rotation") return Number(existing.post_rotation);
    if (kind === "review_asked") return Number(existing.post_review_asked);
    if (kind === "review_done") return Number(existing.post_review_done);
    return Number(existing.post_weekly);
  };

  const next = {
    rotation: pick("rotation"),
    review_asked: pick("review_asked"),
    review_done: pick("review_done"),
    weekly: pick("weekly"),
  };

  if (sealed === null) {
    await ctx.env.DB.prepare(
      "UPDATE pod_channels SET post_rotation = ?, post_review_asked = ?, post_review_done = ?, post_weekly = ?, " +
        "updated_at = ? WHERE space_id = ?",
    )
      .bind(next.rotation, next.review_asked, next.review_done, next.weekly, ctx.now, spaceId)
      .run();
  } else {
    await ctx.env.DB.prepare(
      "INSERT INTO pod_channels (space_id, webhook_ciphertext, webhook_iv, key_id, post_rotation, post_review_asked, " +
        "post_review_done, post_weekly, broken, broken_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?) " +
        "ON CONFLICT(space_id) DO UPDATE SET webhook_ciphertext = excluded.webhook_ciphertext, " +
        "webhook_iv = excluded.webhook_iv, key_id = excluded.key_id, post_rotation = excluded.post_rotation, " +
        "post_review_asked = excluded.post_review_asked, post_review_done = excluded.post_review_done, " +
        "post_weekly = excluded.post_weekly, broken = 0, broken_at = NULL, updated_at = excluded.updated_at",
    )
      .bind(
        spaceId,
        sealed.ciphertext,
        sealed.iv,
        sealed.key_id,
        next.rotation,
        next.review_asked,
        next.review_done,
        next.weekly,
        ctx.now,
      )
      .run();
  }

  const channel = await readStatus(ctx.env, ctx.env.DB, spaceId, found.role);
  return json(200, { channel }, { "cache-control": "no-store" });
}

/**
 * Open the pod's webhook for sending. Returns null (treated as absent) when there is no row,
 * the value will not decrypt, or what it holds is not a Discord address any more.
 */
async function usableWebhook(
  env: Env,
  spaceId: string,
): Promise<{ url: string } | { missing: true } | { broken: true }> {
  const row = await channelRow(env.DB, spaceId);
  if (row === null) return { missing: true };
  if (Number(row.broken) === 1) return { broken: true };
  let url: string;
  try {
    url = await openForPod(env, spaceId, {
      ciphertext: row.webhook_ciphertext,
      iv: row.webhook_iv,
      key_id: row.key_id,
    });
  } catch (error) {
    if (error instanceof DecryptFailedError) return { missing: true };
    throw error;
  }
  const checked = checkWebhook(env, url);
  if (!checked.ok) return { missing: true };
  return { url: checked.url };
}

/** One outgoing post and what Discord's answer means for it (PDC-6). */
export type PodSendOutcome =
  | { status: "sent" }
  | { status: "retry"; error: string; retryAfterSeconds?: number }
  | { status: "failed"; error: string }
  | { status: "broken"; error: string };

/**
 * Send one post to a pod's webhook. Redirects are refused (never followed) and mentions are
 * never parsed, exactly as on the member path.
 */
async function sendPodPost(url: string, body: string, fetchImpl?: typeof fetch): Promise<PodSendOutcome> {
  const sender = fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await sender(url, {
      method: "POST",
      body: JSON.stringify({ content: body, allowed_mentions: { parse: [] } }),
      headers: { "content-type": "application/json" },
      redirect: "manual",
    });
  } catch {
    // Fixed text: the error object could carry the URL.
    return { status: "retry", error: "network_error" };
  }

  if (response.status >= 300 && response.status < 400) return { status: "failed", error: "redirect_refused" };
  if (response.status === 401 || response.status === 404) {
    return { status: "broken", error: `discord_${response.status}` };
  }
  if (response.status === 429) {
    const header = response.headers.get("retry-after");
    const seconds = header === null ? 60 : Math.max(1, Math.min(86_400, Number.parseInt(header, 10) || 60));
    return { status: "retry", error: "discord_429", retryAfterSeconds: seconds };
  }
  if (response.status >= 500) return { status: "retry", error: `discord_${response.status}` };
  if (!response.ok) return { status: "failed", error: `discord_${response.status}` };
  return { status: "sent" };
}

/** The message an owner sees in `alerts` when Discord says the webhook is gone. */
export const POD_CHANNEL_BROKEN_MESSAGE =
  "The pod's Discord channel stopped working. Set it up again on the pod's Members tab.";

/** The owner alert statement for a broken channel, deduplicated per pod per day. */
export function brokenAlertSql(input: { spaceId: string; now: string }): SqlValue {
  const day = input.now.slice(0, 10);
  return {
    sql:
      "INSERT OR IGNORE INTO alerts (id, user_id, type, pr_id, dedup_key, message, created_at, delivery_status) " +
      "SELECT ?, s.owner_id, 'pod_channel_broken', NULL, ?, ?, ?, 'not_requested' FROM spaces s WHERE s.id = ?",
    values: [
      crypto.randomUUID(),
      `pod_channel_broken:${input.spaceId}:${day}`,
      POD_CHANNEL_BROKEN_MESSAGE,
      input.now,
      input.spaceId,
    ],
  };
}

/**
 * POST /api/v1/spaces/:id/channel/test - the owner sends one test post now, to prove the
 * channel works. Nothing is queued: a test post is not an event.
 */
export async function channelTest(ctx: RouteContext): Promise<Response> {
  const found = await podForCaller(ctx.env.DB, ctx.params["id"] ?? "", ctx.member.id);
  if (found === null) return jsonError(404, "not_found");
  if (found.role !== "owner") return jsonError(403, "owner_only");
  const spaceId = found.id;

  const webhook = await usableWebhook(ctx.env, spaceId);
  if ("missing" in webhook || "broken" in webhook) {
    return json(
      409,
      { error: "channel_needs_setup", detail: "The channel needs setting up again." },
      { "cache-control": "no-store" },
    );
  }

  const outcome = await sendPodPost(webhook.url, "Test post from OSSLedger. Your pod's channel is set up.", undefined);
  if (outcome.status === "sent") return json(200, { sent: true }, { "cache-control": "no-store" });
  if (outcome.status === "retry" && outcome.error === "discord_429") {
    return json(
      429,
      { error: "rate_limited", detail: "Discord asked us to wait a moment. Try again shortly." },
      { "cache-control": "no-store" },
    );
  }
  if (outcome.status === "broken") {
    const statements = [
      ctx.env.DB.prepare("UPDATE pod_channels SET broken = 1, broken_at = ?, updated_at = ? WHERE space_id = ?").bind(
        ctx.now,
        ctx.now,
        spaceId,
      ),
    ];
    const alert = brokenAlertSql({ spaceId, now: ctx.now });
    statements.push(ctx.env.DB.prepare(alert.sql).bind(...alert.values));
    await ctx.env.DB.batch(statements);
    return json(
      409,
      { error: "channel_needs_setup", detail: "Discord says this channel no longer exists. Set it up again." },
      { "cache-control": "no-store" },
    );
  }
  return json(
    502,
    {
      error: "test_failed",
      detail: outcome.status === "failed" && outcome.error === "redirect_refused"
        ? "Discord answered with a redirect, which is not followed."
        : "Discord did not accept the test post. Try again.",
    },
    { "cache-control": "no-store" },
  );
}

/**
 * DELETE /api/v1/spaces/:id/channel - the owner removes the channel. Its queued posts go with
 * it in the same batch (PDC-7).
 */
export async function channelDelete(ctx: RouteContext): Promise<Response> {
  const found = await podForCaller(ctx.env.DB, ctx.params["id"] ?? "", ctx.member.id);
  if (found === null) return jsonError(404, "not_found");
  if (found.role !== "owner") return jsonError(403, "owner_only");
  const spaceId = found.id;

  await ctx.env.DB.batch([
    ctx.env.DB.prepare("DELETE FROM pod_channel_posts WHERE space_id = ?").bind(spaceId),
    ctx.env.DB.prepare("DELETE FROM pod_channels WHERE space_id = ?").bind(spaceId),
  ]);
  return json(200, { removed: true }, { "cache-control": "no-store" });
}

/* --------------------------------------------------------------------------- */
/* Delivery: the ten-minute tick (PDC-5, PDC-6)                                */
/* --------------------------------------------------------------------------- */

export interface PodDeliveryResult {
  /** Posts sent to Discord. */
  sent: number;
  /** Posts that failed for good (redirect, other 4xx, the attempt cap, a broken channel). */
  failed: number;
  /** Posts left queued to retry on a later tick. */
  retried: number;
  /** Posts dropped as older than the stale window. */
  stale: number;
  /** Channels marked broken this tick (401/404 or an unreadable webhook). */
  broken: number;
}

/**
 * Deliver queued pod-channel posts, oldest first, at most `limit` per tick (PDC-5, PDC-6).
 *
 * One SELECT, then one batch of result writes: two D1 queries per tick whatever the answers
 * (the tick's room check keeps this inside the invocation's 50).
 * @param {Env} env
 * @param {string} now
 * @param {{ limit?: number, fetchImpl?: typeof fetch }} [options]
 * @returns {Promise<PodDeliveryResult>}
 */
export async function deliverPodChannelPosts(
  env: Env,
  now: string,
  options: { limit?: number; fetchImpl?: typeof fetch } = {},
): Promise<PodDeliveryResult> {
  const result: PodDeliveryResult = { sent: 0, failed: 0, retried: 0, stale: 0, broken: 0 };
  const limit = options.limit ?? POD_POSTS_PER_TICK;

  const rows = (
    await env.DB.prepare(
      "SELECT p.id AS id, p.space_id AS space_id, p.body AS body, p.created_at AS created_at, p.attempts AS attempts, " +
        "c.webhook_ciphertext AS ciphertext, c.webhook_iv AS iv, c.key_id AS key_id " +
        "FROM pod_channel_posts p JOIN pod_channels c ON c.space_id = p.space_id " +
        "WHERE p.delivery_status = 'queued' AND c.broken = 0 AND (p.not_before IS NULL OR p.not_before <= ?) " +
        "ORDER BY p.created_at ASC, p.id ASC LIMIT ?",
    )
      .bind(now, 200)
      .all<{
        id: string;
        space_id: string;
        body: string;
        created_at: string;
        attempts: number;
        ciphertext: unknown;
        iv: unknown;
        key_id: unknown;
      }>()
  ).results;

  if (rows.length === 0) return result;

  const cutoff = Date.parse(now) - POD_STALE_HOURS * 3_600_000;
  const db = env.DB;
  const statements: DbStatement[] = [];
  const urls = new Map<string, string | null>();
  const brokenNow = new Set<string>();
  let attempted = 0;

  for (const row of rows) {
    if (attempted >= limit) break;
    if (brokenNow.has(row.space_id)) continue;

    if (Date.parse(row.created_at) < cutoff) {
      statements.push(
        db
          .prepare(
            "UPDATE pod_channel_posts SET delivery_status = 'stale', delivery_error = 'stale' WHERE id = ? AND delivery_status = 'queued'",
          )
          .bind(row.id),
      );
      result.stale += 1;
      continue;
    }

    // Open the pod's webhook once per pod per tick. A value that will not open is treated as
    // absent: the channel needs setting up again and nothing is sent.
    let url = urls.get(row.space_id);
    if (url === undefined) {
      try {
        const opened = await openForPod(env, row.space_id, {
          ciphertext: row.ciphertext,
          iv: row.iv,
          key_id: row.key_id,
        });
        const checked = checkWebhook(env, opened);
        url = checked.ok ? checked.url : null;
      } catch (error) {
        if (!(error instanceof DecryptFailedError)) throw error;
        url = null;
      }
      urls.set(row.space_id, url);
    }

    if (url === null) {
      const alert = brokenAlertSql({ spaceId: row.space_id, now });
      statements.push(
        db.prepare("UPDATE pod_channel_posts SET delivery_status = 'failed', delivery_error = 'webhook_unreadable' WHERE id = ?").bind(row.id),
        db.prepare("UPDATE pod_channels SET broken = 1, broken_at = ?, updated_at = ? WHERE space_id = ? AND broken = 0").bind(now, now, row.space_id),
        db.prepare(alert.sql).bind(...alert.values),
      );
      brokenNow.add(row.space_id);
      result.failed += 1;
      result.broken += 1;
      continue;
    }

    attempted += 1;
    const outcome = await sendPodPost(url, row.body, options.fetchImpl);
    const attempts = Number(row.attempts) + 1;

    if (outcome.status === "sent") {
      statements.push(
        db
          .prepare(
            "UPDATE pod_channel_posts SET delivery_status = 'sent', attempts = ?, delivered_at = ?, delivery_error = NULL, not_before = NULL WHERE id = ?",
          )
          .bind(attempts, now, row.id),
      );
      result.sent += 1;
      continue;
    }

    if (outcome.status === "retry") {
      if (outcome.retryAfterSeconds !== undefined) {
        // 429: honour Retry-After and leave it queued however many attempts it has had.
        const retryAt = new Date(Date.parse(now) + outcome.retryAfterSeconds * 1000).toISOString();
        statements.push(
          db
            .prepare(
              "UPDATE pod_channel_posts SET attempts = ?, delivery_error = ?, not_before = ? WHERE id = ? AND delivery_status = 'queued'",
            )
            .bind(attempts, outcome.error, retryAt, row.id),
        );
        result.retried += 1;
      } else if (attempts >= POD_MAX_ATTEMPTS) {
        statements.push(
          db
            .prepare(
              "UPDATE pod_channel_posts SET delivery_status = 'failed', attempts = ?, delivery_error = ?, not_before = NULL WHERE id = ?",
            )
            .bind(attempts, outcome.error, row.id),
        );
        result.failed += 1;
      } else {
        statements.push(
          db
            .prepare(
              "UPDATE pod_channel_posts SET attempts = ?, delivery_error = ?, not_before = NULL WHERE id = ? AND delivery_status = 'queued'",
            )
            .bind(attempts, outcome.error, row.id),
        );
        result.retried += 1;
      }
      continue;
    }

    if (outcome.status === "broken") {
      const alert = brokenAlertSql({ spaceId: row.space_id, now });
      statements.push(
        db
          .prepare("UPDATE pod_channel_posts SET delivery_status = 'failed', attempts = ?, delivery_error = ? WHERE id = ?")
          .bind(attempts, outcome.error, row.id),
        db.prepare("UPDATE pod_channels SET broken = 1, broken_at = ?, updated_at = ? WHERE space_id = ? AND broken = 0").bind(now, now, row.space_id),
        db.prepare(alert.sql).bind(...alert.values),
      );
      brokenNow.add(row.space_id);
      result.failed += 1;
      result.broken += 1;
      continue;
    }

    statements.push(
      db
        .prepare("UPDATE pod_channel_posts SET delivery_status = 'failed', attempts = ?, delivery_error = ? WHERE id = ?")
        .bind(attempts, outcome.error, row.id),
    );
    result.failed += 1;
  }

  if (statements.length > 0) await db.batch(statements);
  return result;
}
