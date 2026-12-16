/**
 * The ledger row shape a timeline read produces, and the event types the ledger keeps.
 *
 * The production read is GraphQL (src/graphql-timeline.ts); the REST mapper that used to
 * live here is now tests/node/rest-oracle.ts, kept only to prove the two reads agree on
 * synthetic inputs. Nothing in src/ imports the REST path any more.
 */

export type ReviewState = "approved" | "changes_requested" | "commented" | "dismissed";

/** The fields pr_events keeps (docs/tech-spec.md data model). No raw payload. */
export interface PrEventRow {
  github_event_id: string;
  type: string;
  actor_login: string;
  actor_is_bot: number;
  actor_association: string | null;
  at: string;
  review_state: ReviewState | null;
}

export const KEPT_TYPES: ReadonlySet<string> = new Set([
  "reviewed",
  "committed",
  "commented",
  "closed",
  "merged",
  "reopened",
  "head_ref_force_pushed",
  "ready_for_review",
]);
