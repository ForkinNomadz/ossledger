import type { Db } from "./d1.ts";
import { githubApiBase } from "./hosts.ts";
import type { Env } from "./env.ts";
import { createGithubClient, newBudget, GithubCrossOriginError, GithubRateLimitedError, GithubUnauthorizedError, BudgetExhaustedError } from "./github.ts";

/**
 * `upstream-writer` (M6): the ONLY module in this Worker that may call a GitHub write endpoint
 * (D15, A8).
 *
 * It is deliberately small and deliberately paranoid:
 *
 *  - **It never sees a member's token.** The credential is the instance's own Workers secret
 *    (`UPSTREAM_WRITE_TOKEN`), read here and nowhere else, and it is used against one repo.
 *  - **It refuses unless all three hold:** the lesson has an approval recorded (`approved_at`
 *    and `approved_by`), that approval is the instance owner's, and the lesson's target
 *    resolves to a repository in `UPSTREAM_TARGETS`. There is no way to call it "just to try
 *    something": a missing approval is a refusal with a reason, not a warning (A7b).
 *  - **It does one thing:** pushes one branch (`lessons/<id>`), commits one file, opens one
 *    pull request. It never merges, never comments, never labels.
 *  - **With no credential configured it does nothing at all** and says so; the caller records
 *    `publish_status = manual` and offers the draft for the owner to open by hand (A7c).
 *
 * `UPSTREAM_TARGETS` is a plain list, because a Worker var has to be a string:
 *
 *     UPSTREAM_TARGETS = "bundle=owner/repo,app=owner/repo"
 *
 * D20: on the hosted instance both kinds resolve to this one repository - `bundle` to the
 * `contributor-standard/` folder, `app` to the Worker's own documentation - and nothing else
 * may ever appear in the list.
 */

export interface LessonDraft {
  id: string;
  target: "bundle" | "app";
  draft: string;
  approvedBy: string;
}

export interface PublishOutcome {
  status: "opened" | "manual" | "failed";
  prUrl: string | null;
  /** Why it is `manual` or `failed`, in words the owner can act on. */
  reason: string | null;
  /** Every GitHub call this module made, in order, for the evidence. */
  calls: string[];
}

/** Where a lesson's file goes, per target (D20). */
export function pathForTarget(target: "bundle" | "app", id: string): string {
  return target === "bundle" ? `contributor-standard/lessons/${id}.md` : `docs/lessons/${id}.md`;
}

/**
 * Parse `UPSTREAM_TARGETS` into the allow-list. A malformed entry is dropped rather than
 * guessed at: an empty list refuses everything, which is the safe direction.
 * @param {string | undefined} raw
 * @returns {Map<"bundle" | "app", string>}
 */
export function parseTargets(raw: string | undefined): Map<"bundle" | "app", string> {
  const out = new Map<"bundle" | "app", string>();
  for (const part of (raw ?? "").split(",")) {
    const [key, repo] = part.split("=").map((piece) => (piece ?? "").trim());
    if (key !== "bundle" && key !== "app") continue;
    // `owner/repo` and nothing else: a URL, a path or a wildcard is not a target.
    if (repo === undefined || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/.test(repo)) continue;
    out.set(key, repo);
  }
  return out;
}

/** The repo a target resolves to, or null when the allow-list does not carry it. */
export function targetRepoFor(env: Env, target: "bundle" | "app"): string | null {
  return parseTargets(env.UPSTREAM_TARGETS).get(target) ?? null;
}

export interface Refusal {
  status: "manual" | "failed";
  reason: string;
  calls: string[];
}

/**
 * The three refusals, as one function, so a test can call it directly (A7b) and the writer
 * cannot be reached around it.
 * @param {object} input
 * @param {Env} input.env
 * @param {Db} input.db
 * @param {LessonDraft} input.lesson
 * @returns {Promise<Refusal | null>} null means "allowed"
 */
export async function refusalFor(input: { env: Env; db: Db; lesson: LessonDraft }): Promise<Refusal | null> {
  const { env, db, lesson } = input;

  // 1. An approval record for this exact draft.
  const row = await db
    .prepare("SELECT approved_at, approved_by, draft_body, target FROM lessons WHERE id = ?")
    .bind(lesson.id)
    .first<{ approved_at: string | null; approved_by: string | null; draft_body: string | null; target: string }>();
  if (row === null) return { status: "failed", reason: "no such lesson", calls: [] };
  if (row.approved_at === null || row.approved_by === null) {
    return { status: "failed", reason: "refused: this lesson has no approval record", calls: [] };
  }

  // 2. The approval is the instance owner's, not any member's.
  const ownerGithubId = (env.OWNER_GITHUB_ID ?? "").trim();
  const owner =
    ownerGithubId === ""
      ? null
      : await db.prepare("SELECT id FROM users WHERE github_id = ?").bind(ownerGithubId).first<{ id: string }>();
  if (owner === null || row.approved_by !== owner.id) {
    return { status: "failed", reason: "refused: the approval is not the instance owner's", calls: [] };
  }

  // 3. The target resolves to a repository the instance's owner allowed.
  //
  // Two different situations, two different answers, and the difference matters to whoever
  // reads the row: an instance that has configured NO targets at all has not broken anything -
  // it has simply not turned publishing on, and the draft is for a manual open (D15: "self-
  // hosters configure their own targets or leave it off"). An instance that HAS a list and not
  // this target is a refusal, because something allowed is being asked for something that is
  // not.
  const targets = parseTargets(env.UPSTREAM_TARGETS);
  if (targets.size === 0) {
    return {
      status: "manual",
      reason: "this instance has no UPSTREAM_TARGETS configured, so the draft is for a manual open",
      calls: [],
    };
  }
  if (!targets.has(lesson.target)) {
    return {
      status: "failed",
      reason: `refused: ${lesson.target} is not in UPSTREAM_TARGETS, so there is nowhere allowed to write`,
      calls: [],
    };
  }

  // 4. A credential, and the draft it would publish. Absent credential is not a failure: it is
  // the documented "open it by hand" path (A7c).
  if ((env.UPSTREAM_WRITE_TOKEN ?? "").trim() === "") {
    return { status: "manual", reason: "no write credential is configured, so the draft is for a manual open", calls: [] };
  }
  if ((row.draft_body ?? "").trim() === "") {
    return { status: "failed", reason: "refused: this lesson has no draft to publish", calls: [] };
  }
  return null;
}

/**
 * Publish one approved lesson: branch, file, pull request. Three write calls, in that order,
 * and one read to find the base commit.
 * @param {{ env: Env, db: Db }} deps
 * @param {LessonDraft} lesson
 * @returns {Promise<PublishOutcome>}
 */
export async function publishLesson(deps: { env: Env; db: Db }, lesson: LessonDraft): Promise<PublishOutcome> {
  const calls: string[] = [];
  const refusal = await refusalFor({ env: deps.env, db: deps.db, lesson });
  if (refusal !== null) return { status: refusal.status, prUrl: null, reason: refusal.reason, calls };

  const repo = targetRepoFor(deps.env, lesson.target);
  // refusalFor already proved this, but the value is read again here so the rest of the
  // function cannot run with a null repository.
  if (repo === null) return { status: "failed", prUrl: null, reason: "no target repository", calls };

  // The write credential rides this request, so the host comes from the one helper that
  // refuses an override outside development (src/hosts.ts).
  const base = githubApiBase(deps.env);
  const budget = newBudget(10);
  const client = createGithubClient({
    base,
    token: (deps.env.UPSTREAM_WRITE_TOKEN ?? "").trim(),
    budget,
    // The instance credential is never retried blindly: a 5xx on a write is answered to the
    // owner, not repeated, so a half-made branch cannot become two branches.
    retries: 0,
  });

  const branch = `lessons/${lesson.id}`;
  const path = pathForTarget(lesson.target, lesson.id);

  try {
    // 1. The default branch's head, so the new branch starts from it. A read.
    const head = await client.get(`/repos/${repo}/git/ref/heads/main`);
    calls.push(`GET /repos/${repo}/git/ref/heads/main`);
    const sha = (head.body as { object?: { sha?: unknown } } | null)?.object?.sha;
    if (typeof sha !== "string" || sha === "") {
      return { status: "failed", prUrl: null, reason: "the default branch did not resolve to a commit", calls };
    }

    // 2. The branch. One write.
    await client.post(`/repos/${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha });
    calls.push(`POST /repos/${repo}/git/refs (refs/heads/${branch})`);

    // 3. The file, committed on that branch. One write.
    await client.put(`/repos/${repo}/contents/${path}`, {
      message: `docs(lessons): an approved lesson from OSSLedger (${lesson.id})`,
      content: base64Of(lesson.draft),
      branch,
    });
    calls.push(`PUT /repos/${repo}/contents/${path} (branch ${branch})`);

    // 4. The pull request. One write.
    const pr = await client.post(`/repos/${repo}/pulls`, {
      title: lesson.target === "bundle" ? "A contributor-practice lesson from OSSLedger" : "A platform lesson from OSSLedger",
      head: branch,
      base: "main",
      body:
        "Opened by OSSLedger after the instance owner approved the draft.\n\n" +
        "The lesson was recorded privately by a member and anonymised before it left their account. " +
        "The raw lesson and the member's identity are not part of this pull request.\n",
      draft: false,
    });
    calls.push(`POST /repos/${repo}/pulls (head ${branch})`);
    const url = (pr.body as { html_url?: unknown } | null)?.html_url;

    return {
      status: "opened",
      prUrl: typeof url === "string" ? url : null,
      reason: null,
      calls,
    };
  } catch (error) {
    // Every failure is answered to the owner in words, with the calls already made, because a
    // branch left behind is something they may have to delete by hand.
    return { status: "failed", prUrl: null, reason: describeWriteFailure(error), calls };
  }
}

/** @param {unknown} error */
function describeWriteFailure(error: unknown): string {
  if (error instanceof GithubUnauthorizedError) return "GitHub refused the write credential (401)";
  if (error instanceof GithubRateLimitedError) return "GitHub rate-limited the write; try again later";
  if (error instanceof GithubCrossOriginError) return "the write was aimed at a host that is not the GitHub API";
  if (error instanceof BudgetExhaustedError) return "the write needed more GitHub calls than one lesson is allowed";
  return error instanceof Error ? error.message : String(error);
}

/**
 * base64 of a UTF-8 string, without Buffer: the Worker runtime has btoa and TextEncoder and
 * nothing else, and the file contents must not be mangled by a UTF-16 shortcut.
 * @param {string} value
 * @returns {string}
 */
export function base64Of(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
