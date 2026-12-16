import type { StoredEvent } from "./sync.ts";

/**
 * "Whose move is it?" - which side of an open PR has to act next.
 *
 * A dashboard that sorts open PRs has to know whether the member is waiting on someone or
 * someone is waiting on the member, and it has to be able to say why. The state is
 * derived in the sync from data already fetched (the timeline events plus the PR-level
 * facts from the same GraphQL call), stored on the row, and exposed on GET /prlist.
 *
 * Precedence is fixed and documented, because a PR can satisfy several rules at once (an
 * approved PR can also be conflicting). Your move wins over their move: something the
 * member must do is more urgent than something they are waiting for, and a conflict or a
 * failing check blocks the PR no matter what reviewers have said.
 *
 *   1. own_repo           the repo belongs to the member: a separate group, never "your move"
 *   2. your_move
 *        conflicts_with_base, failing_checks, changes_requested_unaddressed,
 *        maintainer_commented
 *   3. their_move
 *        awaiting_merge, awaiting_review_after_push, awaiting_verdict,
 *        awaiting_first_response
 *
 * `since` is the timestamp the current state has held: the triggering event's own time
 * where one exists, so it does not drift on every sync, and the previous `since` when the
 * state and reason are unchanged.
 */

export type MoveState = "your_move" | "their_move" | "own_repo";

export type MoveReason =
  | "own_repository"
  | "conflicts_with_base"
  | "failing_checks"
  | "changes_requested_unaddressed"
  | "maintainer_commented"
  | "awaiting_merge"
  | "awaiting_review_after_push"
  | "awaiting_verdict"
  | "awaiting_first_response";

export interface MoveFacts {
  /** "clean" | "dirty" | "unknown" - from the GraphQL `mergeable` field. */
  mergeableState: string;
  /** "passing" | "failing" | "unknown" - populated when check runs are synced. */
  ciState: string;
  /** "approved" | "changes_requested" | "none" - from `reviewDecision`. */
  reviewDecision: string;
}

export interface MoveInput {
  repoOwner: string;
  memberLogin: string;
  facts: MoveFacts;
  /** Timeline events, oldest first. */
  events: StoredEvent[];
  openedAt: string;
  previous: { state: string | null; reason: string | null; since: string | null };
  now: string;
}

export interface MoveResult {
  state: MoveState;
  reason: MoveReason;
  since: string;
}

const MAINTAINER_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

function isAuthor(event: StoredEvent, member: string): boolean {
  return event.actor_login !== "" && event.actor_login.toLowerCase() === member;
}

/** The last time the member pushed a commit (or the PR was opened). */
function lastPushAt(events: StoredEvent[], openedAt: string): string {
  let last = openedAt;
  for (const event of events) {
    if (event.type !== "committed") continue;
    // Commit events carry no login; the ledger treats every commit on the PR as the
    // author's push (the tech-spec records the maintainer-push limit).
    if (event.at > last) last = event.at;
  }
  return last;
}

/**
 * A review that a later dismissal has withdrawn (AUD-25).
 *
 * GitHub's timeline records a dismissal as its own `reviewed` event with state `dismissed`, from
 * the reviewer whose review was withdrawn (or with no actor when the record does not say). Until
 * this existed, a withdrawn "changes requested" stayed an outstanding one: the pull request sat in
 * your_move / changes_requested_unaddressed for ever, and a withdrawn approval sat in
 * their_move / awaiting_merge - both telling the member to act on a verdict that no longer stands.
 * @param {StoredEvent} event
 * @param {StoredEvent[]} events
 * @returns {boolean}
 */
function wasDismissed(event: StoredEvent, events: StoredEvent[]): boolean {
  const reviewer = event.actor_login.toLowerCase();
  return events.some(
    (other) =>
      other.type === "reviewed" &&
      other.review_state === "dismissed" &&
      other.at > event.at &&
      (other.actor_login === "" || other.actor_login.toLowerCase() === reviewer),
  );
}

/** Reviews that still stand: the ones no later dismissal has withdrawn. */
function standingReviews(events: StoredEvent[], state: string): StoredEvent[] {
  return events.filter(
    (event) => event.type === "reviewed" && event.review_state === state && !wasDismissed(event, events),
  );
}

export function deriveMove(input: MoveInput): MoveResult {
  const member = input.memberLogin.toLowerCase();
  const settle = (state: MoveState, reason: MoveReason, trigger: string | null): MoveResult => {
    const unchanged = input.previous.state === state && input.previous.reason === reason;
    const since = unchanged && input.previous.since !== null ? input.previous.since : (trigger ?? input.now);
    return { state, reason, since };
  };

  // 1. The member's own repository: a separate group, never "your move".
  if (input.repoOwner.toLowerCase() === member) {
    // Nothing to act on from anyone else; the clock starts when it became their own repo.
    const trigger = input.events.find((event) => event.type === "reopened")?.at ?? input.openedAt;
    return settle("own_repo", "own_repository", trigger);
  }

  const pushAt = lastPushAt(input.events, input.openedAt);
  const afterPush = input.events.filter((event) => event.at > pushAt);

  // 2a. Conflicts with the base branch: nothing can merge until they are resolved.
  if (input.facts.mergeableState === "dirty") {
    return settle("your_move", "conflicts_with_base", null);
  }

  // 2b. A failing check on the head commit.
  if (input.facts.ciState === "failing") {
    return settle("your_move", "failing_checks", null);
  }

  // 2c. A "changes requested" review that no push has answered yet, and that still stands: a
  // withdrawn one is not an outstanding request (AUD-25).
  const openChangesRequested = standingReviews(afterPush, "changes_requested");
  if (openChangesRequested.length > 0) {
    return settle("your_move", "changes_requested_unaddressed", openChangesRequested[0]?.at ?? null);
  }

  // 2d. A maintainer commented after the last push.
  const maintainerComments = afterPush.filter(
    (event) =>
      event.type === "commented" &&
      event.actor_is_bot !== 1 &&
      event.actor_association !== null &&
      MAINTAINER_ASSOCIATIONS.has(event.actor_association.toUpperCase()) &&
      !isAuthor(event, member),
  );
  if (maintainerComments.length > 0) {
    return settle("your_move", "maintainer_commented", maintainerComments[0]?.at ?? null);
  }

  // 3a. Changes were requested once and a push has answered them: the reviewers' move.
  const answeredReview = standingReviews(input.events, "changes_requested").sort((a, b) => (a.at < b.at ? -1 : 1));
  const lastAnswered = answeredReview[answeredReview.length - 1];
  if (lastAnswered !== undefined && pushAt > lastAnswered.at) {
    return settle("their_move", "awaiting_review_after_push", pushAt);
  }

  // 3b. Approved and unmerged: waiting for the merge. A dismissed approval is not an approval.
  const approvals = standingReviews(input.events, "approved");
  const lastApproval = approvals[approvals.length - 1];
  if (input.facts.reviewDecision === "approved" || lastApproval !== undefined) {
    return settle("their_move", "awaiting_merge", lastApproval?.at ?? pushAt);
  }

  // 3c. A review exists but left no verdict (a COMMENTED review): someone has looked and
  // said nothing either way. Distinct from "nobody has looked", which the live data proved
  // matters: a reached_review PR was being labelled as never reviewed.
  const firstReview = input.events.find(
    (event) => event.type === "reviewed" && event.actor_is_bot !== 1 && !isAuthor(event, member),
  );
  if (firstReview !== undefined) {
    return settle("their_move", "awaiting_verdict", firstReview.at);
  }

  // 3d. Nobody has looked yet.
  return settle("their_move", "awaiting_first_response", pushAt);
}
