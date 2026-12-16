/**
 * The life of a pod review request around its edges (D22): what happens to a member's requests
 * when they leave a pod, are removed from it, turn sharing off, or delete their account.
 *
 * The routes that create and move a request are in `src/reviews.ts`. This file is separate so the
 * pod routes (`src/spaces.ts`) and delete-account (`src/account.ts`) can use these without
 * importing the whole review surface, and without `spaces.ts` and `reviews.ts` importing each
 * other.
 *
 * Two rules decide everything here:
 *
 *  - **A member who stops sharing takes their requests with them.** Sharing is all or nothing
 *    per pod (D22): when a member leaves, is removed, turns sharing off or deletes their account,
 *    every request of theirs that is not finished is withdrawn and anything they hold is let go,
 *    so a pull request of a member who does not share is never shown in the pod (F2-R9).
 *  - **Finished requests are history and stay.** A finished request is the record of a review
 *    that happened, and a review credit is read from it (F2-R10). When its reviewer goes, the
 *    reviewer's name comes off it and the outcome stays for the member who asked.
 *
 * The statements are returned as text and values, not prepared, because the two callers run them
 * differently: the pod routes put them in a `db.batch` beside their own statements, and
 * delete-account puts them into the one deletion plan it already builds.
 */

/** One statement, as its text and its bound values. */
export interface SqlValue {
  sql: string;
  values: unknown[];
}

/** How many days an untaken request waits before it lapses. */
export const REQUEST_LAPSE_DAYS = 7;

/**
 * Let go of every held request a member has, in one statement.
 *
 * A held request goes back to the pool when it is still inside its seven days, and lapses when it
 * is not. Times are compared as times (`julianday`), never as strings: the same instant can be
 * written "...00Z" and "...00.000Z", and those two sort differently.
 * @param {string} scope an extra `column = ? AND` for one pod, or an empty string for every pod
 * @returns {string}
 */
function letGoSql(scope: string): string {
  return (
    "UPDATE pod_review_requests SET " +
    "state = CASE WHEN julianday(lapse_at) > julianday(?) THEN 'open' ELSE 'lapsed' END, " +
    "reviewer_id = NULL, taken_at = NULL, " +
    "closed_at = CASE WHEN julianday(lapse_at) > julianday(?) THEN NULL ELSE ? END " +
    `WHERE ${scope}reviewer_id = ? AND state = 'taken'`
  );
}

/**
 * The statements that end everything a member has going in ONE pod's reviews.
 *
 * Used when the member leaves the pod, is removed from it, or turns sharing off. Every request of
 * theirs that is not finished is withdrawn, and any request they are holding for somebody else is
 * let go. A request the member asked for that somebody else is reviewing goes too: the pod must
 * stop showing that member's pull request the moment the member stops sharing (D22, F2-R9).
 *
 * The caller runs these in one batch with whatever else the member's departure changes.
 * @param {{ spaceId: string, userId: string, now: string }} input
 * @returns {SqlValue[]}
 */
export function endMemberReviewsStatements(input: { spaceId: string; userId: string; now: string }): SqlValue[] {
  const { spaceId, userId, now } = input;
  return [
    {
      sql:
        "UPDATE pod_review_requests SET state = 'withdrawn', reviewer_id = NULL, taken_at = NULL, closed_at = ? " +
        "WHERE space_id = ? AND requester_id = ? AND state IN ('open', 'taken')",
      values: [now, spaceId, userId],
    },
    { sql: letGoSql("space_id = ? AND "), values: [now, now, now, spaceId, userId] },
  ];
}

/**
 * The statements that take a member off every review request in every pod, for delete-account.
 *
 * A request names up to two members: the one who asked and the one who took it. The deletion plan
 * (`src/deletion.ts`) follows the first route it finds from a table to the member, which for this
 * table is the requester, and removes those rows; the rows where the member is the reviewer are
 * settled here, first and in the same transaction. A request the member holds goes back to the
 * pool for somebody else (or lapses if its seven days are over), and a request the member finished
 * stays, with its outcome, as history for the member who asked, with the reviewer's name taken
 * off it - the same fate the member's credit ledger has (F2-R9, F2-R13).
 *
 * `now` is the time of the deletion, not the time the request was made, so a held request is
 * compared against the clock as it is.
 * @param {string} userId
 * @param {string} now
 * @returns {SqlValue[]}
 */
export function detachReviewerStatements(userId: string, now: string): SqlValue[] {
  return [
    { sql: letGoSql(""), values: [now, now, now, userId] },
    { sql: "UPDATE pod_review_requests SET reviewer_id = NULL WHERE reviewer_id = ?", values: [userId] },
  ];
}
