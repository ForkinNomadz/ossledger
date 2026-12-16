/**
 * The seed check: the browser-run fixtures must obey the same rules the schema and the API do.
 *
 * Audit gap A14: the M2u fixture was invalid in ways nothing noticed, because SQLite does not
 * enforce a rule it was never given and the browser run only compares the pages with the API,
 * which agrees with whatever it is fed. Credit entries credited a member for a pull request a
 * neighbour wrote and for one that was still open; merged pull requests had no close time; the
 * member's "own repository" belonged to somebody else; and the "whose move" column disagreed
 * with the facts and events beside it. Each was a lie the pages then repeated faithfully.
 *
 * This check loads the schema and a seed into an in-memory database with foreign keys on, then
 * asserts, row by row, the rules the product itself applies:
 *
 *   - the seed applies at all (schema CHECK, UNIQUE and foreign keys),
 *   - `foreign_key_check` finds nothing dangling,
 *   - a pull request's close and merge times follow its state, as the sync stores them,
 *   - `self_merged_own_repo` is exactly "the repo's owner is the member's login", as the sync derives it,
 *   - an open pull request's `move_state` and `move_reason` are what `deriveMove` (the sync's
 *     own rule, src/whose-move.ts) returns from the facts and events stored beside it, and a
 *     finished one has none,
 *   - a credit entry belongs to the author of a merged pull request, and `earned` is
 *     `max(0, points - rounds)` for an entry that earned and 0 for one that did not,
 *   - a rotation member with turns in its window has a window.
 *
 * `assertSeedValid` throws with every problem listed, so a bad fixture stops the run before a
 * browser opens, not after a page has repeated it back.
 */

import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { deriveMove } from "../src/whose-move.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url).toString());

/**
 * @param {string} seedSql everything the run applies, in order
 * @param {{ now?: string }} [options]
 * @returns {string[]} what is wrong, in words; empty when the seed is valid
 */
export function seedProblems(seedSql, options = {}) {
  const now = options.now ?? new Date().toISOString();
  const db = new DatabaseSync(":memory:");
  /** @type {string[]} */
  const problems = [];
  try {
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec(readFileSync(`${ROOT}schema.sql`, "utf8"));
    try {
      db.exec(seedSql);
    } catch (error) {
      problems.push(`the seed does not apply: ${error instanceof Error ? error.message : String(error)}`);
      return problems;
    }

    const all = (/** @type {string} */ sql) => /** @type {any[]} */ (db.prepare(sql).all());

    for (const row of all("PRAGMA foreign_key_check")) {
      problems.push(`${row.table} row ${row.rowid} points at a missing ${row.parent}`);
    }

    // ---- pull requests: times, the own-repo flag, and whose move it is ---------------------
    const prs = all(
      "SELECT p.id, p.state, p.opened_at, p.closed_at, p.merged_at, p.self_merged_own_repo, " +
        "p.mergeable_state, p.ci_state, p.review_decision, p.move_state, p.move_reason, p.move_since, " +
        "r.owner AS repo_owner, u.login AS login FROM pull_requests p " +
        "JOIN repos r ON r.id = p.repo_id JOIN users u ON u.id = p.user_id ORDER BY p.id",
    );
    for (const pr of prs) {
      const where = `pull request ${pr.id}`;
      if (pr.state === "open") {
        if (pr.closed_at !== null || pr.merged_at !== null) problems.push(`${where} is open but has a close or merge time`);
      } else if (pr.state === "merged") {
        if (pr.merged_at === null) problems.push(`${where} is merged but has no merge time`);
        else if (pr.closed_at !== pr.merged_at) problems.push(`${where} is merged but its close time is not its merge time (the sync stores them equal)`);
      } else if (pr.state === "closed") {
        if (pr.closed_at === null) problems.push(`${where} is closed but has no close time`);
        if (pr.merged_at !== null) problems.push(`${where} is closed without a merge but has a merge time`);
      }
      const end = pr.closed_at ?? pr.merged_at;
      if (end !== null && end < pr.opened_at) problems.push(`${where} ended before it was opened`);

      const owns = String(pr.repo_owner).toLowerCase() === String(pr.login).toLowerCase() ? 1 : 0;
      if (Number(pr.self_merged_own_repo) !== owns) {
        problems.push(
          `${where} says own-repo ${pr.self_merged_own_repo} but the repo belongs to ${pr.repo_owner} and the author is ${pr.login}`,
        );
      }

      if (pr.state !== "open") {
        if (pr.move_state !== null || pr.move_reason !== null) problems.push(`${where} is finished but still has a move state`);
        continue;
      }
      const events = /** @type {any[]} */ (
        db
          .prepare("SELECT type, actor_login, actor_is_bot, actor_association, at, review_state FROM pr_events WHERE pr_id = ? ORDER BY at ASC")
          .all(String(pr.id))
      );
      const derived = deriveMove({
        repoOwner: pr.repo_owner,
        memberLogin: pr.login,
        facts: { mergeableState: pr.mergeable_state, ciState: pr.ci_state, reviewDecision: pr.review_decision },
        events,
        openedAt: pr.opened_at,
        previous: { state: pr.move_state, reason: pr.move_reason, since: pr.move_since },
        now,
      });
      if (derived.state !== pr.move_state || derived.reason !== pr.move_reason) {
        problems.push(
          `${where} is stored as ${pr.move_state}/${pr.move_reason} but its own facts and events give ${derived.state}/${derived.reason}`,
        );
      }
    }

    // ---- credit entries ---------------------------------------------------------------------
    for (const entry of all(
      "SELECT c.id, c.user_id, c.pr_id, c.points, c.rounds, c.earned, c.reason, p.user_id AS author, p.state AS pr_state " +
        "FROM credit_entries c JOIN pull_requests p ON p.id = c.pr_id ORDER BY c.id",
    )) {
      const where = `credit entry ${entry.id}`;
      if (entry.pr_state !== "merged") problems.push(`${where} is for a pull request that is ${entry.pr_state}, not merged`);
      if (entry.user_id !== entry.author) problems.push(`${where} credits ${entry.user_id} for a pull request ${entry.author} wrote`);
      const expected = entry.reason === "earned" ? Math.max(0, Number(entry.points) - Number(entry.rounds)) : 0;
      if (Number(entry.earned) !== expected) problems.push(`${where} earned ${entry.earned} but its own points and rounds say ${expected}`);
    }

    // ---- rotation ---------------------------------------------------------------------------
    for (const member of all("SELECT space_id, user_id, window_start, turns_in_window FROM rotation_members")) {
      if (Number(member.turns_in_window) > 0 && member.window_start === null) {
        problems.push(`rotation member ${member.user_id} in ${member.space_id} has ${member.turns_in_window} turns in a window that has no start`);
      }
    }

    // ---- claims -----------------------------------------------------------------------------
    for (const claim of all("SELECT id, state, pr_id FROM claims")) {
      const needsPr = ["pr_opened", "changes_requested", "merged"].includes(claim.state);
      if (needsPr && claim.pr_id === null) problems.push(`claim ${claim.id} is ${claim.state} but names no pull request`);
    }
  } finally {
    db.close();
  }
  return problems;
}

/**
 * @param {string} seedSql
 * @param {string} label which fixture, for the message
 * @param {{ now?: string }} [options]
 */
export function assertSeedValid(seedSql, label, options = {}) {
  const problems = seedProblems(seedSql, options);
  if (problems.length > 0) {
    throw new Error(`the ${label} fixture is invalid:\n${problems.map((problem) => `  - ${problem}`).join("\n")}`);
  }
}
