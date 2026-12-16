import { test } from "node:test";
import assert from "node:assert/strict";
import { mapTimelineNodes, parseTimelinePage } from "../../src/graphql-timeline.ts";
import { mapRestTimelinePage } from "./rest-oracle.ts";
import type { PrEventRow } from "../../src/timeline.ts";

/**
 * The GraphQL read must produce the same ledger rows the REST read did.
 *
 * Owner-approved item 1 of the final round moved the timeline read to GraphQL. The REST
 * mapper survives in tests/node/rest-oracle.ts only as this comparison's oracle: same
 * synthetic lifecycle expressed both ways, every kept event type, compared field by field.
 *
 * Two differences are intended and asserted rather than smoothed over:
 *   - keys are GraphQL node ids, not REST numeric ids (commits stay keyed on the sha);
 *   - a type neither transport stores is skipped by both.
 */

/** One REST page with every kept type, plus a type the ledger does not keep. */
function restPage(): Record<string, unknown>[] {
  return [
    {
      id: 101,
      event: "reviewed",
      user: { login: "maintainer-ana", type: "User" },
      submitted_at: "2026-12-01T10:00:00Z",
      state: "changes_requested",
      author_association: "MEMBER",
    },
    {
      event: "committed",
      sha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
      author: { name: "Fixture Dev", date: "2026-12-01T11:00:00Z" },
    },
    {
      id: 102,
      event: "commented",
      user: { login: "maintainer-bo", type: "User" },
      actor: { login: "maintainer-bo", type: "User" },
      created_at: "2026-12-01T12:00:00Z",
      author_association: "COLLABORATOR",
    },
    { id: 103, event: "head_ref_force_pushed", actor: { login: "fixture-dev", type: "User" }, created_at: "2026-12-01T13:00:00Z" },
    { id: 104, event: "ready_for_review", actor: { login: "fixture-dev", type: "User" }, created_at: "2026-12-01T13:30:00Z" },
    { id: 105, event: "closed", actor: { login: "maintainer-ana", type: "User" }, created_at: "2026-12-02T09:00:00Z" },
    { id: 106, event: "reopened", actor: { login: "fixture-dev", type: "User" }, created_at: "2026-12-02T10:00:00Z" },
    { id: 107, event: "merged", actor: { login: "maintainer-ana", type: "User" }, created_at: "2026-12-02T11:00:00Z" },
    {
      id: 108,
      event: "commented",
      user: { login: "dependabot[bot]", type: "Bot" },
      actor: { login: "dependabot[bot]", type: "Bot" },
      created_at: "2026-12-02T12:00:00Z",
      author_association: "NONE",
    },
    // A type the ledger does not store: both mappers must drop it.
    { id: 109, event: "labeled", actor: { login: "maintainer-ana", type: "User" }, created_at: "2026-12-02T13:00:00Z" },
  ];
}

/** The same lifecycle as GraphQL nodes, as GitHub returns it. */
function graphqlNodes(): Record<string, unknown>[] {
  return [
    {
      __typename: "PullRequestReview",
      id: "PRR_kwDOA1",
      submittedAt: "2026-12-01T10:00:00Z",
      state: "CHANGES_REQUESTED",
      author: { login: "maintainer-ana", __typename: "User" },
      authorAssociation: "MEMBER",
    },
    { __typename: "PullRequestCommit", commit: { oid: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678", committedDate: "2026-12-01T11:00:00Z" } },
    {
      __typename: "IssueComment",
      id: "IC_kwDOA2",
      createdAt: "2026-12-01T12:00:00Z",
      author: { login: "maintainer-bo", __typename: "User" },
      authorAssociation: "COLLABORATOR",
    },
    { __typename: "HeadRefForcePushedEvent", id: "HRFP_kwDOA3", createdAt: "2026-12-01T13:00:00Z", actor: { login: "fixture-dev", __typename: "User" } },
    { __typename: "ReadyForReviewEvent", id: "RFR_kwDOA4", createdAt: "2026-12-01T13:30:00Z", actor: { login: "fixture-dev", __typename: "User" } },
    { __typename: "ClosedEvent", id: "CE_kwDOA5", createdAt: "2026-12-02T09:00:00Z", actor: { login: "maintainer-ana", __typename: "User" } },
    { __typename: "ReopenedEvent", id: "RE_kwDOA6", createdAt: "2026-12-02T10:00:00Z", actor: { login: "fixture-dev", __typename: "User" } },
    { __typename: "MergedEvent", id: "ME_kwDOA7", createdAt: "2026-12-02T11:00:00Z", actor: { login: "maintainer-ana", __typename: "User" } },
    {
      __typename: "IssueComment",
      id: "IC_kwDOA8",
      createdAt: "2026-12-02T12:00:00Z",
      author: { login: "dependabot[bot]", __typename: "Bot" },
      authorAssociation: "NONE",
    },
    // A type the query does not select (GitHub would still send it if asked): dropped.
    { __typename: "LabeledEvent", id: "LE_kwDOA9", createdAt: "2026-12-02T13:00:00Z", actor: { login: "maintainer-ana", __typename: "User" } },
  ];
}

function withoutKey(row: PrEventRow): Omit<PrEventRow, "github_event_id"> {
  const { github_event_id: _ignored, ...rest } = row;
  return rest;
}

test("GraphQL and REST produce the same rows for the same lifecycle, type for type", () => {
  const rest = mapRestTimelinePage(restPage());
  const graphql = mapTimelineNodes(graphqlNodes());

  assert.equal(graphql.length, rest.length, "row counts differ");
  assert.deepEqual(graphql.map(withoutKey), rest.map(withoutKey), "stored fields differ");

  // Every kept type was exercised, and the unkept one was dropped by both.
  const types = new Set(rest.map((row) => row.type));
  for (const type of ["reviewed", "committed", "commented", "closed", "merged", "reopened", "head_ref_force_pushed", "ready_for_review"]) {
    assert.ok(types.has(type), `the fixture never exercised ${type}`);
  }
  assert.equal(rest.some((row) => row.type === "labeled"), false);
  assert.equal(graphql.some((row) => row.type === "labeled"), false);
});

test("keys are GraphQL node ids, except commits which stay keyed on the sha", () => {
  const rest = mapRestTimelinePage(restPage());
  const graphql = mapTimelineNodes(graphqlNodes());

  const restCommits = rest.filter((row) => row.type === "committed").map((row) => row.github_event_id);
  const graphqlCommits = graphql.filter((row) => row.type === "committed").map((row) => row.github_event_id);
  assert.deepEqual(graphqlCommits, restCommits, "commit keys must be identical across transports");

  for (const row of graphql.filter((entry) => entry.type !== "committed")) {
    assert.ok(row.github_event_id.startsWith("PRR_") || row.github_event_id.startsWith("IC_") || /^[A-Z]+_kw/.test(row.github_event_id),
      `unexpected key shape: ${row.github_event_id}`);
  }
  const restKeys = new Set(rest.map((row) => row.github_event_id));
  assert.equal(graphql.some((row) => restKeys.has(row.github_event_id) && row.type !== "committed"), false,
    "a non-commit key was reused across transports");
});

test("a future or unknown timeline item is skipped, not fatal", () => {
  const rows = mapTimelineNodes([
    { __typename: "SomeEventGitHubAddsNextYear", id: "NEW_1", createdAt: "2026-12-01T00:00:00Z" },
    { __typename: "PullRequestReview", id: "PRR_1", submittedAt: "2026-12-01T01:00:00Z", state: "APPROVED", author: { login: "a", __typename: "User" }, authorAssociation: "MEMBER" },
    { __typename: "PullRequestReview", id: "PRR_2", submittedAt: "", state: "APPROVED", author: { login: "a", __typename: "User" }, authorAssociation: "MEMBER" },
  ]);
  assert.equal(rows.length, 1, "an unknown type or a keyless row produced a ledger row");
  assert.equal(rows[0]?.type, "reviewed");
});

test("parseTimelinePage reads the PR facts and the rate-limit cost from the same call", () => {
  const page = parseTimelinePage({
    data: {
      rateLimit: { cost: 1, remaining: 4990 },
      repository: {
        nameWithOwner: "acme/rocket",
        pullRequest: {
          isDraft: true,
          state: "OPEN",
          merged: false,
          mergeable: "CONFLICTING",
          reviewDecision: "CHANGES_REQUESTED",
          baseRefName: "main",
          timelineItems: { pageInfo: { hasNextPage: true, endCursor: "Y3Vyc29y" }, nodes: [] },
        },
      },
    },
  });

  assert.equal(page.cost, 1);
  assert.equal(page.remaining, 4990);
  assert.equal(page.hasNextPage, true);
  assert.equal(page.endCursor, "Y3Vyc29y");
  assert.deepEqual(page.pullRequest, {
    nameWithOwner: "acme/rocket",
    isDraft: true,
    state: "OPEN",
    merged: false,
    mergeable: "CONFLICTING",
    reviewDecision: "CHANGES_REQUESTED",
    baseRefName: "main",
    // AUD-14: the merge commit is a field of the same node; an unmerged pull request has none.
    mergedCommit: null,
  });
});

test("a missing repository (a 404 shape) is an empty page, not a crash", () => {
  const page = parseTimelinePage({ data: { rateLimit: { cost: 0, remaining: 10 }, repository: null } });
  assert.equal(page.pullRequest, null);
  assert.equal(page.nodes.length, 0);
  assert.deepEqual(mapTimelineNodes(page.nodes), []);
});
