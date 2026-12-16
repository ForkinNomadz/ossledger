import { text as asString } from "./d1.ts";
import type { GithubClient } from "./github.ts";
import { KEPT_TYPES, type PrEventRow, type ReviewState } from "./timeline.ts";

/**
 * The timeline read, over GitHub's GraphQL API.
 *
 * REST returns the whole event object - actor, body, reactions, labels - and the ledger
 * keeps seven fields. Measured against five real PRs, GraphQL returned the same rows in
 * 6% of the bytes at a fifth of the parse CPU, so the detail phase reads timelines this way
 * and discovery stays on REST.
 *
 * Two behaviours are load-bearing:
 *   - every stored event type has a fragment, including `head_ref_force_pushed` and
 *     `ready_for_review`, which the first draft of this query missed;
 *   - anything else in the timeline (a label change, a future event type) is skipped
 *     silently, because a PR must not fail to sync over an event we do not store.
 */

const TIMELINE_QUERY = `query TimelineFields($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  rateLimit {
    cost
    remaining
    resetAt
  }
  repository(owner: $owner, name: $name) {
    # The repository's CURRENT full name: GraphQL resolves a rename here, which is how the
    # ledger learns that a repo moved. (It is a field of Repository, not of PullRequest -
    # the first draft of this query had it in the wrong place and the real API said so.)
    nameWithOwner
    pullRequest(number: $number) {
      isDraft
      state
      merged
      mergeable
      reviewDecision
      baseRefName
      # The commit GitHub merged it as (AUD-14). A field of the same node, read by the same
      # call that reads the timeline: recording it costs no extra GitHub call.
      mergeCommit {
        oid
      }
      timelineItems(first: ${"100"}, after: $cursor) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          __typename
          ... on PullRequestReview {
            id
            submittedAt
            state
            author {
              login
              __typename
            }
            authorAssociation
          }
          ... on PullRequestCommit {
            commit {
              oid
              committedDate
              author {
                date
              }
            }
          }
          ... on IssueComment {
            id
            createdAt
            author {
              login
              __typename
            }
            authorAssociation
          }
          ... on ClosedEvent {
            id
            createdAt
            actor {
              login
              __typename
            }
          }
          ... on MergedEvent {
            id
            createdAt
            actor {
              login
              __typename
            }
          }
          ... on ReopenedEvent {
            id
            createdAt
            actor {
              login
              __typename
            }
          }
          ... on HeadRefForcePushedEvent {
            id
            createdAt
            actor {
              login
              __typename
            }
          }
          ... on ReadyForReviewEvent {
            id
            createdAt
            actor {
              login
              __typename
            }
          }
        }
      }
    }
  }
}`;

/** The PR-level facts the detail phase needs, from the same call as the timeline. */
export interface TimelinePrFacts {
  /** The repository's current full name: GraphQL resolves renames, so this is how a move shows. */
  nameWithOwner: string | null;
  isDraft: boolean;
  state: string | null;
  merged: boolean;
  /** "MERGEABLE" | "CONFLICTING" | "UNKNOWN" */
  mergeable: string | null;
  /** "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null */
  reviewDecision: string | null;
  baseRefName: string | null;
  /**
   * The commit the pull request was merged as (AUD-14), or null for an unmerged one. It comes
   * from `mergeCommit.oid` on the same node the timeline is read from, so no second call is
   * made for it.
   */
  mergedCommit: string | null;
}

export interface TimelinePage {
  nodes: Record<string, unknown>[];
  hasNextPage: boolean;
  endCursor: string | null;
  pullRequest: TimelinePrFacts | null;
  /** What this call cost against GitHub's rate limit, and what is left. */
  cost: number | null;
  remaining: number | null;
}

type Node = Record<string, unknown>;

function person(node: Node | undefined): { login: string; isBot: boolean } {
  if (node === undefined || node === null) return { login: "", isBot: false };
  const login = asString(node["login"]);
  const typename = asString(node["__typename"]);
  return { login, isBot: typename === "Bot" || login.endsWith("[bot]") };
}

const REVIEW_STATES: Recordable = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes_requested",
  COMMENTED: "commented",
  DISMISSED: "dismissed",
};
type Recordable = Record<string, ReviewState>;

/** Parse one GraphQL page into the same row shape the ledger stores. */
export function parseTimelinePage(body: unknown): TimelinePage {
  const data = (body as { data?: Record<string, unknown> } | null)?.data ?? {};
  const rateLimit = (data["rateLimit"] ?? {}) as Record<string, unknown>;
  const repository = data["repository"] === null || data["repository"] === undefined
    ? null
    : (data["repository"] as Record<string, unknown>);
  const pullRequest = (repository?.["pullRequest"] as Record<string, unknown> | null) ?? null;

  if (pullRequest === null) {
    return {
      nodes: [],
      hasNextPage: false,
      endCursor: null,
      pullRequest: null,
      cost: typeof rateLimit["cost"] === "number" ? rateLimit["cost"] : null,
      remaining: typeof rateLimit["remaining"] === "number" ? rateLimit["remaining"] : null,
    };
  }

  const items = (pullRequest["timelineItems"] ?? {}) as Record<string, unknown>;
  const pageInfo = (items["pageInfo"] ?? {}) as Record<string, unknown>;
  const rawNodes = Array.isArray(items["nodes"]) ? (items["nodes"] as unknown[]) : [];

  return {
    nodes: rawNodes.filter((node): node is Node => node !== null && typeof node === "object"),
    hasNextPage: pageInfo["hasNextPage"] === true,
    endCursor: typeof pageInfo["endCursor"] === "string" ? pageInfo["endCursor"] : null,
    pullRequest: {
      nameWithOwner: typeof repository?.["nameWithOwner"] === "string" ? repository["nameWithOwner"] : null,
      isDraft: pullRequest["isDraft"] === true,
      state: typeof pullRequest["state"] === "string" ? pullRequest["state"] : null,
      merged: pullRequest["merged"] === true,
      mergeable: typeof pullRequest["mergeable"] === "string" ? pullRequest["mergeable"] : null,
      reviewDecision:
        typeof pullRequest["reviewDecision"] === "string" ? pullRequest["reviewDecision"] : null,
      baseRefName: typeof pullRequest["baseRefName"] === "string" ? pullRequest["baseRefName"] : null,
      mergedCommit:
        typeof (pullRequest["mergeCommit"] as Record<string, unknown> | null | undefined)?.["oid"] === "string"
          ? String((pullRequest["mergeCommit"] as Record<string, unknown>)["oid"])
          : null,
    },
    cost: typeof rateLimit["cost"] === "number" ? rateLimit["cost"] : null,
    remaining: typeof rateLimit["remaining"] === "number" ? rateLimit["remaining"] : null,
  };
}

/**
 * Map GraphQL timeline nodes to ledger rows.
 *
 * Keys are GraphQL node ids, except `committed`, which is keyed on the commit sha because
 * the ledger has always keyed commits that way (a commit pushed to two PRs is one commit).
 * Types outside KEPT_TYPES - and any future type this query does not select - are skipped.
 */
export function mapTimelineNodes(nodes: Record<string, unknown>[]): PrEventRow[] {
  const rows: PrEventRow[] = [];

  for (const node of nodes) {
    const typename = asString(node["__typename"]);
    let type: string | null = null;
    let reviewState: ReviewState | null = null;
    let at = "";
    let actor: { login: string; isBot: boolean } = { login: "", isBot: false };
    let association: string | null = null;
    let key = "";

    switch (typename) {
      case "PullRequestReview": {
        type = "reviewed";
        key = asString(node["id"]);
        at = asString(node["submittedAt"]);
        actor = person(node["author"] as Node | undefined);
        association = asString(node["authorAssociation"]) || null;
        const mapped = REVIEW_STATES[asString(node["state"])];
        reviewState = mapped ?? null;
        break;
      }
      case "PullRequestCommit": {
        const commit = (node["commit"] ?? {}) as Record<string, unknown>;
        type = "committed";
        key = asString(commit["oid"]);
        at = asString(commit["committedDate"]) || asString((commit["author"] as Node | undefined)?.["date"]);
        break;
      }
      case "IssueComment": {
        type = "commented";
        key = asString(node["id"]);
        at = asString(node["createdAt"]);
        actor = person(node["author"] as Node | undefined);
        association = asString(node["authorAssociation"]) || null;
        break;
      }
      case "ClosedEvent":
      case "MergedEvent":
      case "ReopenedEvent":
      case "HeadRefForcePushedEvent":
      case "ReadyForReviewEvent": {
        type =
          typename === "ClosedEvent"
            ? "closed"
            : typename === "MergedEvent"
              ? "merged"
              : typename === "ReopenedEvent"
                ? "reopened"
                : typename === "HeadRefForcePushedEvent"
                  ? "head_ref_force_pushed"
                  : "ready_for_review";
        key = asString(node["id"]);
        at = asString(node["createdAt"]);
        actor = person(node["actor"] as Node | undefined);
        break;
      }
      default:
        continue;
    }

    if (type === null || !KEPT_TYPES.has(type)) continue;
    // A row without a key or a timestamp could never be deduplicated or ordered.
    if (key === "" || at === "") continue;

    rows.push({
      github_event_id: key,
      type,
      actor_login: actor.login,
      actor_is_bot: actor.isBot ? 1 : 0,
      actor_association: association,
      at,
      review_state: reviewState,
    });
  }

  return rows;
}

export interface TimelineRequest {
  owner: string;
  name: string;
  number: number;
  cursor: string | null;
}

/** One GraphQL call: the PR's facts plus one page of its timeline. */
export async function fetchTimelinePage(
  client: GithubClient,
  request: TimelineRequest,
): Promise<{ page: TimelinePage; rows: PrEventRow[]; cost: number | null }> {
  const response = await client.post("/graphql", {
    query: TIMELINE_QUERY,
    variables: {
      owner: request.owner,
      name: request.name,
      number: request.number,
      cursor: request.cursor,
    },
  });
  const page = parseTimelinePage(response.body);
  return { page, rows: mapTimelineNodes(page.nodes), cost: page.cost };
}
