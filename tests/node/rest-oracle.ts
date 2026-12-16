/**
 * The REST timeline mapper, kept ONLY as the comparison oracle for the GraphQL mapper.
 *
 * M2 read timelines with this; owner-approved item 1 of the final round moved the
 * production read to GraphQL, so this copy exists to prove the two agree row for row on
 * synthetic inputs (tests/node/m2-graphql-parity.test.ts). It is not imported by src/.
 */

import { text as asString } from "../../src/d1.ts";
import { KEPT_TYPES, type PrEventRow, type ReviewState } from "../../src/timeline.ts";

export interface TimelinePerson {
  login?: unknown;
  type?: unknown;
  author_association?: unknown;
}

export interface TimelineSignature {
  name?: unknown;
  email?: unknown;
  date?: unknown;
}

export interface TimelineEvent {
  id?: unknown;
  event?: unknown;
  actor?: TimelinePerson;
  user?: TimelinePerson;
  author_association?: unknown;
  created_at?: unknown;
  submitted_at?: unknown;
  state?: unknown;
  sha?: unknown;
  author?: TimelineSignature;
  committer?: TimelineSignature;
}

const REVIEW_STATES: ReadonlySet<string> = new Set([
  "approved",
  "changes_requested",
  "commented",
  "dismissed",
]);

function isBot(login: string, actorType: string): boolean {
  return actorType.toLowerCase() === "bot" || login.endsWith("[bot]");
}

export function restEventKey(raw: TimelineEvent, type: string): string | null {
  if (type === "committed") {
    const sha = asString(raw.sha);
    return sha === "" ? null : sha;
  }
  const id = raw.id;
  if (typeof id === "number" || typeof id === "string") return String(id);
  return null;
}

export function restEventTime(raw: TimelineEvent, type: string): string {
  if (type === "committed") {
    return asString(raw.author?.date) || asString(raw.committer?.date);
  }
  return asString(raw.submitted_at) || asString(raw.created_at);
}

function reviewState(raw: TimelineEvent, type: string): ReviewState | null {
  if (type !== "reviewed") return null;
  const state = asString(raw.state);
  return REVIEW_STATES.has(state) ? (state as ReviewState) : null;
}

/** Map one parsed REST timeline page to ledger rows. Unknown event types are dropped. */
export function mapRestTimelinePage(page: unknown): PrEventRow[] {
  if (!Array.isArray(page)) throw new Error("timeline page must be a JSON array");
  const rows: PrEventRow[] = [];

  for (const raw of page as TimelineEvent[]) {
    if (raw === null || typeof raw !== "object") continue;
    const type = asString(raw.event);
    if (type === "" || !KEPT_TYPES.has(type)) continue;

    const key = restEventKey(raw, type);
    if (key === null) continue;

    const login = asString(raw.user?.login) || asString(raw.actor?.login);
    const actorType = asString(raw.user?.type) || asString(raw.actor?.type);
    const association =
      asString(raw.author_association) || asString(raw.actor?.author_association);

    rows.push({
      github_event_id: key,
      type,
      actor_login: login,
      actor_is_bot: isBot(login, actorType) ? 1 : 0,
      actor_association: association === "" ? null : association,
      at: restEventTime(raw, type),
      review_state: reviewState(raw, type),
    });
  }

  return rows;
}
