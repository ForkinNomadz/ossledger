import type { Db } from "./d1.ts";
import type { Member } from "./sync.ts";

/**
 * GET /prlist (FR4 is the ledger half; the list half is "own PRs by state").
 *
 * `state=review` means an open PR of the member's that a reviewer has already
 * looked at - the one place a member needs to act. The tech-spec names the four
 * filter values without defining `review`; the definition follows.
 */

export const PR_LIST_SQL: Record<PrListState, string> = {
  open:
    "SELECT p.id, p.number, p.title, p.state, p.is_draft, p.reached_review, p.opened_at, p.merged_at, " +
    "p.move_state, p.move_reason, p.move_since, " +
    "p.pr_url, r.owner || '/' || r.name AS repo FROM pull_requests p JOIN repos r ON r.id = p.repo_id " +
    "WHERE p.user_id = ? AND p.state = 'open' ORDER BY p.opened_at DESC, p.id DESC LIMIT ? OFFSET ?",
  closed:
    "SELECT p.id, p.number, p.title, p.state, p.is_draft, p.reached_review, p.opened_at, p.merged_at, " +
    "p.move_state, p.move_reason, p.move_since, " +
    "p.pr_url, r.owner || '/' || r.name AS repo FROM pull_requests p JOIN repos r ON r.id = p.repo_id " +
    "WHERE p.user_id = ? AND p.state = 'closed' ORDER BY p.opened_at DESC, p.id DESC LIMIT ? OFFSET ?",
  merged:
    "SELECT p.id, p.number, p.title, p.state, p.is_draft, p.reached_review, p.opened_at, p.merged_at, " +
    "p.move_state, p.move_reason, p.move_since, " +
    "p.pr_url, r.owner || '/' || r.name AS repo FROM pull_requests p JOIN repos r ON r.id = p.repo_id " +
    "WHERE p.user_id = ? AND p.state = 'merged' ORDER BY p.opened_at DESC, p.id DESC LIMIT ? OFFSET ?",
  review:
    "SELECT p.id, p.number, p.title, p.state, p.is_draft, p.reached_review, p.opened_at, p.merged_at, " +
    "p.move_state, p.move_reason, p.move_since, " +
    "p.pr_url, r.owner || '/' || r.name AS repo FROM pull_requests p JOIN repos r ON r.id = p.repo_id " +
    "WHERE p.user_id = ? AND p.state = 'open' AND p.reached_review = 1 " +
    "ORDER BY p.opened_at DESC, p.id DESC LIMIT ? OFFSET ?",
};

export type PrListState = "open" | "closed" | "merged" | "review";

const PR_STATES: readonly PrListState[] = ["open", "closed", "merged", "review"];

export interface PrListRow {
  id: string;
  number: number;
  title: string;
  state: string;
  is_draft: number;
  reached_review: number;
  opened_at: string;
  merged_at: string | null;
  /** Whose move it is, why, and since when (see "Whose move" in the tech-spec). */
  move_state: string | null;
  move_reason: string | null;
  move_since: string | null;
  pr_url: string;
  repo: string;
}

export async function listPrs(
  db: Db,
  member: Member,
  state: PrListState,
  limit: number,
  offset: number,
): Promise<PrListRow[]> {
  return (
    await db.prepare(PR_LIST_SQL[state]).bind(member.id, limit, offset).all<PrListRow>()
  ).results;
}

export function isPrListState(value: string): value is PrListState {
  return (PR_STATES as readonly string[]).includes(value);
}
