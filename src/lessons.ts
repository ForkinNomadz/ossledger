import { json, jsonError } from "./http.ts";
import type { Db } from "./d1.ts";
import type { Env } from "./env.ts";
import type { RouteContext } from "./routes.ts";
import { affectedRows } from "./d1.ts";
import { n, nDate } from "./format.ts";
import { publishLesson, targetRepoFor, type PublishOutcome } from "./upstream.ts";

/**
 * Lessons (M6): the private record a member keeps about their own pull requests, the opt-in
 * that offers one to the Standard, the owner's approval queue, and the hand-off to
 * `upstream-writer`.
 *
 * Three rules decide everything here.
 *
 *  - **A lesson is private until its author offers it** (D11, D6). `opt_in` is the only door:
 *    the queue reads opted-in lessons only, and what the queue returns is the *draft* - the
 *    anonymised text - never the raw lesson and never its author.
 *  - **The owner approves, then the platform opens the PR** (D15). Approval records who
 *    approved and when; `upstream-writer` (src/upstream.ts) is the only module that may write
 *    to GitHub and it refuses without that record. With no credential configured, approval
 *    still works and the draft becomes `manual` for the owner to open by hand (A7c).
 *  - **The anonymisation runs before anything leaves** (D11). A draft is the lesson text with
 *    repository names, people, links and issue numbers replaced, because a lesson is written
 *    for the member's own benefit and only its method is offered to the Standard.
 */

export const MAX_LESSON_LENGTH = 2000;

/* --------------------------------------------------------------------------- */
/* Anonymisation                                                               */
/* --------------------------------------------------------------------------- */

/**
 * What an anonymiser is allowed to know: the member's own login and the repository the lesson
 * came from, so both can be replaced by name rather than by pattern alone.
 */
export interface AnonContext {
  /** The member's own login. */
  login?: string;
  /** The repository the lesson came from, when the caller knows it. */
  repo?: string;
  /**
   * The logins that appear on that member's own pull requests (reviewers, commenters), from
   * `pr_events`. They are the people a lesson is most likely to name, and the platform already
   * knows them - so they are replaced by name rather than hoped about.
   */
  people?: string[];
}

/**
 * Strip everything that would identify a person or a repository from a lesson.
 *
 * This is deliberately conservative: it over-removes. "a repository" instead of a name costs a
 * reader nothing, while a leaked name is a private fact published to a public repo. The
 * patterns are ordered so a full URL is replaced before the bare `owner/repo` inside it can be
 * matched on its own.
 * @param {string} text
 * @param {AnonContext} [context]
 * @returns {string}
 */
export function anonymise(text: string, context: AnonContext = {}): string {
  let out = text.replace(/\r\n/g, "\n");

  // A URL, including the markdown form, becomes "a link".
  out = out.replace(/\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g, "$1 (a link)");
  out = out.replace(/https?:\/\/[^\s<>"')]+/g, "a link");
  out = out.replace(/\bwww\.[^\s<>"')]+/g, "a link");

  // An e-mail address.
  out = out.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "an address");

  // The member's own login, anywhere it appears, before the generic handles rule.
  const login = (context.login ?? "").trim();
  if (login !== "") {
    out = out.replace(new RegExp(`@?\\b${escapeRegExp(login)}\\b`, "gi"), "the author");
  }

  // Everyone else who appears on the member's own pull requests. A login is a personal
  // reference even when it is written bare ("maintainer-ana asked for changes"), and the
  // platform knows these logins from the timeline it already stored, so they are replaced by
  // name. Longest first, so a login that contains another is replaced whole.
  const people = [...new Set((context.people ?? []).map((value) => value.trim()).filter((value) => value !== "" && value !== login))]
    .sort((a, b) => b.length - a.length);
  for (const person of people) {
    out = out.replace(new RegExp(`@?\\b${escapeRegExp(person)}\\b`, "gi"), "a person");
  }

  // The repository the lesson came from, by name, before the generic `owner/repo` rule.
  const repo = (context.repo ?? "").trim();
  if (repo !== "") {
    out = out.replace(new RegExp(`\\b${escapeRegExp(repo)}\\b`, "gi"), "a repository");
  }

  // Any other `owner/repository`, with or without the GitHub host in front of it.
  out = out.replace(/\b[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}\b/g, "a repository");

  // @handles, and `by <name>` attributions a lesson might carry.
  out = out.replace(/(^|[^\w])@[A-Za-z0-9](?:[A-Za-z0-9-]{0,38}[A-Za-z0-9])?/g, "$1a person");

  // Issue and pull-request numbers: "the bug in #412" carries nothing but the number away.
  // The noun in front of the number goes with it, so the sentence does not read "issue an issue".
  out = out.replace(/\b(?:issue|pull request|pr)\s+\B#[0-9]+\b/gi, "an issue");
  out = out.replace(/\B#[0-9]+\b/g, "an issue");

  // Commit shas: a 7-to-40 character hex run in a word context.
  out = out.replace(/\b[0-9a-f]{7,40}\b/gi, "a commit");

  return out.trim();
}

/** @param {string} value */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The draft a target receives: a short markdown file with the anonymised lesson in it, shaped
 * so a reviewer can read it in a minute.
 * @param {{ id: string, target: "bundle" | "app", text: string, repoRef: string }} input
 * @returns {string}
 */
export function draftBody(input: { id: string; target: "bundle" | "app"; text: string; repoRef: string }): string {
  const heading = input.target === "bundle" ? "Contributor-practice lesson" : "Platform lesson";
  return [
    `# ${heading}`,
    "",
    "Offered by a member through OSSLedger, anonymised before it left their account.",
    "",
    "## What happened, and what to do differently",
    "",
    input.text,
    "",
    "## Where it came from",
    "",
    `${input.repoRef}. Recorded by the member in their own ledger; the raw lesson and the member's`,
    "identity stay private and are not part of this draft.",
    "",
    "---",
    "",
    `Draft id: ${input.id}. Reviewed and approved in the platform before this pull request was opened.`,
    "",
  ].join("\n");
}

/* --------------------------------------------------------------------------- */
/* The instances' own settings                                                 */
/* --------------------------------------------------------------------------- */

/**
 * The instance owner's user id, from `OWNER_GITHUB_ID` (tech-spec "Identity"). Null when the
 * variable is unset or nobody matches: an instance with no owner cannot approve anything, and
 * saying so is better than guessing at the first member.
 * @param {Db} db
 * @param {Env} env
 * @returns {Promise<string | null>}
 */
async function instanceOwnerId(db: Db, env: Env): Promise<string | null> {
  const githubId = (env.OWNER_GITHUB_ID ?? "").trim();
  if (githubId === "") return null;
  const row = await db.prepare("SELECT id FROM users WHERE github_id = ?").bind(githubId).first<{ id: string }>();
  return row?.id ?? null;
}

/* --------------------------------------------------------------------------- */
/* Routes: the member's own lessons                                            */
/* --------------------------------------------------------------------------- */

interface LessonRow {
  id: string;
  user_id: string;
  repo_ref_anonymised: string;
  lesson_text: string;
  created_at: string;
  opt_in: number;
  target: string;
  draft_body: string | null;
  approved_at: string | null;
  approved_by: string | null;
  publish_status: string;
  upstream_pr_url: string | null;
}

const LESSON_COLUMNS =
  "id, user_id, repo_ref_anonymised, lesson_text, created_at, opt_in, target, draft_body, " +
  "approved_at, approved_by, publish_status, upstream_pr_url";

/** The status wording the page shows, so a member is never told less than the row knows. */
export function publishWording(status: string): string {
  if (status === "opened") return "A pull request was opened";
  if (status === "manual") return "Approved; open it by hand";
  if (status === "failed") return "Approved; opening the pull request failed";
  return "";
}

/**
 * GET /api/v1/lessons - the caller's own lessons, newest first.
 * @param {RouteContext} ctx
 * @returns {Promise<Response>}
 */
export async function lessonsGet(ctx: RouteContext): Promise<Response> {
  const rows = (
    await ctx.env.DB.prepare(
      `SELECT ${LESSON_COLUMNS} FROM lessons WHERE user_id = ? ORDER BY created_at DESC, id DESC`,
    )
      .bind(ctx.member.id)
      .all<LessonRow>()
  ).results;

  const ownerId = await instanceOwnerId(ctx.env.DB, ctx.env);
  return json(
    200,
    {
      rows: rows.map((row) => lessonFor(row)),
      total: rows.length,
      total_display: n(rows.length),
      is_owner: ownerId !== null && ownerId === ctx.member.id,
      note:
        rows.length === 0
          ? "No lessons yet. Open any pull request and choose \"Save a lesson\", for example after a maintainer asks for changes."
          : "Lessons are private. Offering one sends an anonymised draft to the project owner, and nothing is published unless they approve it.",
      queue_size: ownerId !== null && ownerId === ctx.member.id ? await queueSize(ctx.env.DB) : 0,
    },
    { "cache-control": "no-store" },
  );
}

/**
 * @param {LessonRow} row
 * @param {string} now
 * @returns {Record<string, unknown>}
 */
function lessonFor(row: LessonRow): Record<string, unknown> {
  return {
    id: row.id,
    text: row.lesson_text,
    from: row.repo_ref_anonymised,
    created_at: row.created_at,
    created_display: nDate(row.created_at),
    target: row.target,
    opt_in: Number(row.opt_in) === 1,
    // What offering it does, in the page's words: the anonymised draft, and where it is up to.
    draft: row.draft_body,
    approved: row.approved_at !== null,
    approved_display: row.approved_at === null ? null : nDate(row.approved_at),
    publish_status: row.publish_status,
    publish_display: publishWording(row.publish_status),
    upstream_pr_url: row.upstream_pr_url,
  };
}

/**
 * POST /api/v1/lessons - record one, for the caller only.
 *
 * The repository reference is stored anonymised (the page shows "a public repository #12" and
 * the raw reference never reaches the row), and the draft is built at the moment the member
 * opts in rather than now: a lesson nobody offers costs nothing to keep.
 * @param {RouteContext} ctx
 * @returns {Promise<Response>}
 */
export async function lessonsPost(ctx: RouteContext): Promise<Response> {
  let body: { text?: unknown; target?: unknown; from?: unknown; pr_id?: unknown };
  try {
    body = (await ctx.request.json()) as typeof body;
  } catch {
    return jsonError(400, "invalid_body");
  }

  const text = (typeof body.text === "string" ? body.text : "").trim();
  if (text === "") return jsonError(400, "text_required");
  if (text.length > MAX_LESSON_LENGTH) return jsonError(400, "text_too_long");
  const target = body.target === "app" ? "app" : "bundle";

  // What it came from: the pull request the member says, or nothing. A pull request id that is
  // not theirs is refused as not found, exactly like every other route that takes an id.
  let from = "a public repository";
  let number: number | null = null;
  let login = "";
  const prId = typeof body.pr_id === "string" ? body.pr_id.trim() : "";
  if (prId !== "") {
    const pr = await ctx.env.DB.prepare(
      "SELECT p.number AS number, r.owner AS owner, r.name AS name FROM pull_requests p " +
        "JOIN repos r ON r.id = p.repo_id WHERE p.id = ? AND p.user_id = ?",
    )
      .bind(prId, ctx.member.id)
      .first<{ number: number; owner: string; name: string }>();
    if (pr === null) return jsonError(404, "not_found");
    // Stored anonymised: the owner's name and the repository's name are exactly the two things
    // that must not travel with a lesson.
    from = "a public repository";
    number = pr.number;
    login = ctx.member.login;
  } else if (typeof body.from === "string" && body.from.trim() !== "") {
    from = "a repository the member named";
  }

  const id = crypto.randomUUID();
  await ctx.env.DB.prepare(
    "INSERT INTO lessons (id, user_id, repo_ref_anonymised, lesson_text, created_at, opt_in, target, draft_body) " +
      "VALUES (?, ?, ?, ?, ?, 0, ?, NULL)",
  )
    .bind(id, ctx.member.id, number === null ? from : `${from} #${number}`, text, ctx.now, target)
    .run();

  return json(
    201,
    { id, text, target, opt_in: false, created_at: ctx.now, login_present: login !== "" },
    { "cache-control": "no-store" },
  );
}

/**
 * POST /api/v1/lessons/:id/optin - offer one (or withdraw the offer).
 *
 * Offering builds the anonymised draft immediately, so the owner's queue has something to read
 * and the member can be told exactly what would leave their account. Withdrawing clears the
 * draft: an offer that has been taken back must not still be sitting in a queue.
 * @param {RouteContext} ctx
 * @returns {Promise<Response>}
 */
export async function lessonsOptIn(ctx: RouteContext): Promise<Response> {
  const id = ctx.params["id"] ?? "";
  const row = await ctx.env.DB.prepare(`SELECT ${LESSON_COLUMNS} FROM lessons WHERE id = ? AND user_id = ?`)
    .bind(id, ctx.member.id)
    .first<LessonRow>();
  // Someone else's lesson is not found, never forbidden (the id is not theirs to know about).
  if (row === null) return jsonError(404, "not_found");

  let body: { opt_in?: unknown };
  try {
    body = (await ctx.request.json()) as typeof body;
  } catch {
    body = {};
  }
  if (typeof body.opt_in !== "boolean") return jsonError(400, "opt_in_required");
  if (row.approved_at !== null) {
    // Once the owner has approved it, taking it back would mean retracting a draft they have
    // already read; the member withdraws by asking the owner instead.
    return jsonError(409, "already_approved");
  }

  let draft: string | null = null;
  if (body.opt_in) {
    // The people the platform already knows are on this member's pull requests: reviewers and
    // commenters, from the timeline it stored. A lesson names them bare as often as with an @,
    // so they are replaced by name rather than left to a pattern.
    const people = (
      await ctx.env.DB.prepare(
        "SELECT DISTINCT e.actor_login AS login FROM pr_events e JOIN pull_requests p ON p.id = e.pr_id " +
          "WHERE p.user_id = ? AND e.actor_login != ''",
      )
        .bind(ctx.member.id)
        .all<{ login: string }>()
    ).results.map((entry) => entry.login);

    const text = anonymise(row.lesson_text, { login: ctx.member.login, repo: "", people });
    draft = draftBody({
      id: row.id,
      target: row.target === "app" ? "app" : "bundle",
      text,
      // The number stays on the member's own row - it is their record - but not in the draft:
      // "a public repository #12" plus a date is closer to a fingerprint than to no detail.
      repoRef: row.repo_ref_anonymised.replace(/\s*#\d+$/, ""),
    });
  }

  await ctx.env.DB.prepare("UPDATE lessons SET opt_in = ?, draft_body = ? WHERE id = ? AND user_id = ?")
    .bind(body.opt_in ? 1 : 0, draft, row.id, ctx.member.id)
    .run();

  return json(200, { id: row.id, opt_in: body.opt_in, draft }, { "cache-control": "no-store" });
}

/* --------------------------------------------------------------------------- */
/* Routes: the owner's approval queue                                          */
/* --------------------------------------------------------------------------- */

/** How many drafts are waiting: the number the Lessons page shows the owner. */
async function queueSize(db: Db): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM lessons WHERE opt_in = 1 AND approved_at IS NULL")
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

/**
 * GET /api/v1/lessons/queue - the instance owner's queue.
 *
 * Only opted-in lessons, and never the raw lesson or its author: the queue returns the draft
 * (which is the anonymised text) and an opaque draft id. A non-owner is refused with 403, the
 * one place in the product that answers 403 rather than 404, because the queue is not a
 * per-member resource and hiding it would tell the caller nothing (A7a).
 * @param {RouteContext} ctx
 * @returns {Promise<Response>}
 */
export async function lessonsQueue(ctx: RouteContext): Promise<Response> {
  // No owner configured means nobody is authorised, which is a permission answer rather than a
  // fault of the server: 403 with the reason in `detail`, so the operator reads what to set and
  // a caller learns nothing else. (A 5xx here would also be indistinguishable from a crash,
  // which it is not.)
  const ownerId = await instanceOwnerId(ctx.env.DB, ctx.env);
  if (ownerId === null) {
    return json(
      403,
      {
        error: "owner_only",
        detail: "This instance has no OWNER_GITHUB_ID set, so nobody can approve a lesson.",
      },
      { "cache-control": "no-store" },
    );
  }
  if (ownerId !== ctx.member.id) return jsonError(403, "owner_only");

  const rows = (
    await ctx.env.DB.prepare(
      `SELECT ${LESSON_COLUMNS} FROM lessons WHERE opt_in = 1 AND approved_at IS NULL ORDER BY created_at ASC, id ASC`,
    )
      .all<LessonRow>()
  ).results;

  return json(
    200,
    {
      rows: rows.map((row) => ({
        id: row.id,
        target: row.target,
        draft: row.draft_body,
        created_at: row.created_at,
        created_display: nDate(row.created_at),
        // Deliberately absent: user_id, the raw lesson text, the author's login. The owner
        // reviews the method, not the person.
      })),
      total: rows.length,
      total_display: n(rows.length),
      approved_recently: await approvedRecently(ctx.env.DB),
      note:
        rows.length === 0
          ? "Nothing is waiting for a decision."
          : "Each draft is anonymised already. Approving one records the decision; the platform opens the pull request if a write credential is configured, and offers the draft to open by hand if not.",
    },
    { "cache-control": "no-store" },
  );
}

/** The last few decisions, so the owner can see what happened to what they approved. */
async function approvedRecently(db: Db): Promise<Record<string, unknown>[]> {
  const rows = (
    await db
      .prepare(
        "SELECT id, target, approved_at, publish_status, upstream_pr_url FROM lessons " +
          "WHERE approved_at IS NOT NULL ORDER BY approved_at DESC LIMIT 10",
      )
      .all<{ id: string; target: string; approved_at: string; publish_status: string; upstream_pr_url: string | null }>()
  ).results;
  return rows.map((row) => ({
    id: row.id,
    target: row.target,
    approved_display: nDate(row.approved_at),
    publish_status: row.publish_status,
    publish_display: publishWording(row.publish_status),
    pr_url: row.upstream_pr_url,
  }));
}

/**
 * POST /api/v1/lessons/queue/:id/approve - the owner's decision.
 *
 * Three refusals before anything happens, in this order, because each is a cheaper answer than
 * the next: not the owner (403), not an opted-in draft (404), already approved (409). Then the
 * approval is *recorded first* and the write attempted after it, so a failed write is a lesson
 * the owner can still open by hand rather than a decision that was lost.
 * @param {RouteContext} ctx
 * @returns {Promise<Response>}
 */
export async function lessonsApprove(ctx: RouteContext): Promise<Response> {
  const ownerId = await instanceOwnerId(ctx.env.DB, ctx.env);
  if (ownerId === null) {
    return json(
      403,
      { error: "owner_only", detail: "This instance has no OWNER_GITHUB_ID set, so nobody can approve." },
      { "cache-control": "no-store" },
    );
  }
  if (ownerId !== ctx.member.id) return jsonError(403, "owner_only");

  const id = ctx.params["id"] ?? "";
  const row = await ctx.env.DB.prepare(`SELECT ${LESSON_COLUMNS} FROM lessons WHERE id = ?`).bind(id).first<LessonRow>();
  if (row === null || Number(row.opt_in) !== 1) return jsonError(404, "not_found");
  if (row.approved_at !== null) return jsonError(409, "already_approved");

  // 1. The decision, recorded on its own. From here on the approval exists whatever happens to
  // the write, which is what A7c is about.
  await ctx.env.DB.prepare("UPDATE lessons SET approved_at = ?, approved_by = ? WHERE id = ? AND approved_at IS NULL")
    .bind(ctx.now, ctx.member.id, row.id)
    .run();

  // 2. The write, through the only module allowed to make one.
  let outcome: PublishOutcome;
  try {
    outcome = await publishLesson(
      { env: ctx.env, db: ctx.env.DB },
      { id: row.id, target: row.target === "app" ? "app" : "bundle", draft: row.draft_body ?? "", approvedBy: ctx.member.id },
    );
  } catch (error) {
    // A thrown writer is a failed write, not a lost approval: the row says so and the draft is
    // offered for a manual open.
    outcome = {
      status: "failed",
      prUrl: null,
      reason: error instanceof Error ? error.message : String(error),
      calls: [],
    };
  }

  await ctx.env.DB.prepare("UPDATE lessons SET publish_status = ?, upstream_pr_url = ? WHERE id = ?")
    .bind(outcome.status, outcome.prUrl, row.id)
    .run();

  return json(
    200,
    {
      id: row.id,
      approved_at: ctx.now,
      publish_status: outcome.status,
      publish_display: publishWording(outcome.status),
      pr_url: outcome.prUrl,
      // What the writer did, in order, so the owner's report and the evidence can quote it.
      calls: outcome.calls,
      reason: outcome.reason,
      draft: row.draft_body,
      target: row.target,
      target_repo: targetRepoFor(ctx.env, row.target === "app" ? "app" : "bundle"),
    },
    { "cache-control": "no-store" },
  );
}

/** Exposed for the report: how many rows a write touched, from either database shape. */
export { affectedRows };
