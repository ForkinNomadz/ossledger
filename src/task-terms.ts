import { parseIssueLabels } from "./issue-labels.ts";
import { json, jsonError } from "./http.ts";
import { affectedRows } from "./d1.ts";
import type { RouteContext } from "./routes.ts";
import { podFor } from "./spaces.ts";
import { taskPoints } from "./credits.ts";

/**
 * Editable task terms (D24, F2-T1..T3): the repository's owner sets a task's points and its
 * one-line "done when" before anybody claims it.
 *
 * The rules that matter, and why each one exists:
 *
 *  - **Only the repository's owner sets them.** A pod task's terms decide what the work is worth
 *    and how it finishes; that judgement belongs to the people who maintain the repository, not
 *    to every member of a pod that happens to track it.
 *  - **Frozen once claimed.** The refusal and the write are one conditional statement (F2-T2):
 *    an UPDATE whose WHERE carries "no live claim exists" cannot lose a race against a claim
 *    made at the same moment, and a terms change cannot reprice work somebody is already doing.
 *  - **Every change is recorded, and a no-op records nothing** (F2-T3). The history is what lets
 *    a member ask why a task was worth what it was.
 *  - **The terms belong to the repository's task, not to one pod.** The same issue in two pods
 *    has one set of terms, so the change and its row are keyed by repo and issue number.
 */

/** The range a repository owner may set on a task (D24). Exported for the How it works page. */
export const TERM_POINTS_MIN = 1;
export const TERM_POINTS_MAX = 10;
const DONE_WHEN_MAX = 240;

/**
 * The one predicate that freezes a task's terms: any live claim on it, in any pod (F2-T2). It is
 * used twice in one batch - by the update and by the guarded history insert - so a change and its
 * record cannot disagree about whether the terms were frozen.
 */
const NO_LIVE_CLAIM =
  "NOT EXISTS (SELECT 1 FROM claims WHERE repo_id = ? AND issue_number = ? AND state NOT IN ('merged', 'dropped'))";

interface TaskRow {
  points: number | null;
  done_when: string | null;
  labels: string;
}

/**
 * Which rule produced a task's effective points, in the words the page shows (F2-T4).
 * @param {{ points: number | null, labels: string[] }} task
 * @returns {"owner" | "label" | "none"}
 */
function pointsSource(task: { points: number | null; labels: string[] }): "owner" | "label" | "none" {
  if (task.points !== null && Number.isFinite(task.points)) return "owner";
  for (const label of task.labels) {
    if (taskPoints({ points: null, labels: [label] }) > 0) return "label";
  }
  return "none";
}

/**
 * PUT /api/v1/spaces/:id/tasks/terms - body `{ repo, issue, points, done_when }`.
 *
 * `points` is a whole number 1-10, or null/absent to clear the owner's number so the label map
 * applies. `done_when` is one line of at most 240 characters, or null/absent. The caller must be
 * the repository's owner on GitHub and a member of the pod the change is made through.
 * @param {RouteContext} ctx
 * @returns {Promise<Response>}
 */
export async function tasksTermsPut(ctx: RouteContext): Promise<Response> {
  const found = await podFor(ctx.env.DB, ctx.params["id"] ?? "", ctx.member.id);
  if (found === null) return jsonError(404, "not_found");
  const db = ctx.env.DB;

  let body: { repo?: unknown; issue?: unknown; points?: unknown; done_when?: unknown };
  try {
    body = (await ctx.request.json()) as { repo?: unknown; issue?: unknown; points?: unknown; done_when?: unknown };
  } catch {
    return jsonError(400, "invalid_body");
  }

  const repoRef = typeof body.repo === "string" ? body.repo.trim() : "";
  const issue = Number(body.issue);
  if (repoRef === "" || !Number.isInteger(issue) || issue <= 0) return jsonError(400, "repo_and_issue_required");

  // The repository must be one this pod tracks - the terms route is a pod member's route, and a
  // repository the pod does not know is not there (404), as everywhere else.
  const repo = await db
    .prepare(
      "SELECT r.id AS id, r.owner AS owner, (r.owner || '/' || r.name) AS full_name FROM space_repos s " +
        "JOIN repos r ON r.id = s.repo_id WHERE s.space_id = ? " +
        "AND (r.id = ? OR lower(r.owner || '/' || r.name) = lower(?))",
    )
    .bind(found.pod.id, repoRef, repoRef)
    .first<{ id: string; owner: string; full_name: string }>();
  if (repo === null) return jsonError(404, "repo_not_in_pod");

  // F2-T1: only the repository's owner. Being the pod's owner is not enough; being the repo's
  // owner is not enough either if they are not in the pod (that already answered 404 above).
  if (repo.owner.toLowerCase() !== ctx.member.login.toLowerCase()) return jsonError(403, "repo_owner_only");

  // Points: a whole number from 1 to 10, or nothing (which clears the owner's number).
  let points: number | null = null;
  if (body.points !== undefined && body.points !== null) {
    if (typeof body.points !== "number" || !Number.isInteger(body.points) || body.points < TERM_POINTS_MIN || body.points > TERM_POINTS_MAX) {
      return jsonError(400, "points_invalid");
    }
    points = body.points;
  }

  // "Done when" is one line: a newline would turn a one-line promise into a paragraph, and every
  // surface shows it inline. An empty string is the same as none.
  let doneWhen: string | null = null;
  if (body.done_when === undefined || body.done_when === null) {
    doneWhen = null;
  } else if (typeof body.done_when !== "string") {
    return jsonError(400, "done_when_invalid");
  } else {
    const text = body.done_when.trim();
    if (/[\r\n]/.test(text)) return jsonError(400, "done_when_multiline");
    if (text.length > DONE_WHEN_MAX) return jsonError(400, "done_when_too_long");
    doneWhen = text === "" ? null : text;
  }

  const task = await db
    .prepare("SELECT points, done_when, labels FROM open_issues WHERE repo_id = ? AND number = ?")
    .bind(repo.id, issue)
    .first<TaskRow>();
  if (task === null) return jsonError(404, "issue_not_found");

  const beforePoints = task.points === null ? null : Number(task.points);
  const beforeDoneWhen = task.done_when === null ? null : String(task.done_when);
  const labels = parseIssueLabels(task.labels);

  // A change that sets the same values again records nothing (F2-T3). It is still a successful
  // write: the caller asked for a state, and the task is already in it.
  if (beforePoints === points && beforeDoneWhen === doneWhen) {
    return json(
      200,
      {
        terms: {
          repo: repo.full_name,
          issue,
          points,
          points_source: pointsSource({ points, labels }),
          done_when: doneWhen,
          points_effective: taskPoints({ points, labels }),
        },
        changed: false,
      },
      { "cache-control": "no-store" },
    );
  }

  // The refusal, the write and its history are one transaction (F2-T2, F2-T3): if any live claim
  // exists on this task, in any pod, the UPDATE changes nothing and the answer is 409. A claim
  // made at the same moment as the change cannot both win, because the claim's index and this
  // UPDATE's subquery see the same rows. The history row is written by a guarded SELECT in the
  // same batch, so a change can never exist without its record, and a refused change writes
  // neither.
  const results = (await db.batch([
    db
      .prepare(`UPDATE open_issues SET points = ?, done_when = ? WHERE repo_id = ? AND number = ? AND ${NO_LIVE_CLAIM}`)
      .bind(points, doneWhen, repo.id, issue, repo.id, issue),
    db
      .prepare(
        "INSERT INTO task_term_changes (id, repo_id, issue_number, user_id, points_before, points_after, done_when_before, done_when_after, changed_at) " +
          "SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? " +
          "WHERE EXISTS (SELECT 1 FROM open_issues WHERE repo_id = ? AND number = ? AND points IS ? AND done_when IS ?) " +
          `AND ${NO_LIVE_CLAIM}`,
      )
      .bind(
        crypto.randomUUID(),
        repo.id,
        issue,
        ctx.member.id,
        beforePoints,
        points,
        beforeDoneWhen,
        doneWhen,
        ctx.now,
        repo.id,
        issue,
        points,
        doneWhen,
        repo.id,
        issue,
      ),
  ])) as { success: true; meta: { changes: number } }[];
  const changed = affectedRows(results[0] as { success: true; meta: { changes: number } });

  if (changed === 0) {
    return json(
      409,
      {
        error: "terms_frozen",
        detail: "A live claim on this task has frozen its terms. They can change once the claim has ended.",
      },
      { "cache-control": "no-store" },
    );
  }

  return json(
    200,
    {
      terms: {
        repo: repo.full_name,
        issue,
        points,
        points_source: pointsSource({ points, labels }),
        done_when: doneWhen,
        points_effective: taskPoints({ points, labels }),
      },
      changed: true,
      change: {
        points_before: beforePoints,
        points_after: points,
        done_when_before: beforeDoneWhen,
        done_when_after: doneWhen,
        changed_at: ctx.now,
      },
    },
    { "cache-control": "no-store" },
  );
}
