/**
 * The M2 metrics fixture: one PR per row of the worked-examples table in
 * docs/tech-spec.md ("Metric definitions"), plus the closed -> reopened -> merged
 * case, shaped as real GitHub search results and timeline pages so the sync engine
 * (not a hand-written insert) produces the rows the metrics are computed from.
 *
 * The expected values are hand-computed and committed beside this file in
 * fixtures/metrics-expected.md, with the working shown. The test compares the
 * engine's output to them; if they disagree, one of the two is wrong and the
 * disagreement is investigated, never rounded away.
 */

import type { FakeGitHub } from "../tests/node/fake-github.ts";

export const NOW = "2026-12-11T00:00:00.000Z";

export const MEMBER = {
  id: "member-fixture",
  githubId: "1001",
  login: "fixture-dev",
};

/** The member's own repo: the self-merge row of the worked-examples table lives here. */
const OWN_REPO = "fixture-dev/own-project";

export type TimelineEventFixture = Record<string, unknown>;

export interface PrFixture {
  repo: string;
  number: number;
  title: string;
  opened: string;
  state: "open" | "closed" | "merged";
  merged?: string;
  timeline: TimelineEventFixture[];
}

export interface RepoFixture {
  id: number;
  full_name: string;
  language: string;
}

function review(id: number, login: string, submittedAt: string, state: string): TimelineEventFixture {
  return {
    id,
    event: "reviewed",
    user: { login, id: 9000 + id, type: "User" },
    submitted_at: submittedAt,
    state,
    author_association: "MEMBER",
  };
}

function commit(sha: string, date: string): TimelineEventFixture {
  return {
    event: "committed",
    sha,
    author: { name: "Fixture Dev", email: "fixture@example.invalid", date },
    committer: { name: "GitHub", email: "noreply@github.invalid", date },
  };
}

function actorEvent(id: number, event: string, login: string, at: string, type = "User"): TimelineEventFixture {
  return { id, event, actor: { login, id: 8000 + id, type }, created_at: at };
}

function comment(
  id: number,
  login: string,
  at: string,
  type = "User",
  association = "NONE",
): TimelineEventFixture {
  return {
    id,
    event: "commented",
    user: { login, id: 7000 + id, type },
    actor: { login, id: 7000 + id, type },
    created_at: at,
    author_association: association,
  };
}

/**
 * Every PR, with what the worked-examples table says about it:
 *   p1 approved by a maintainer, merged
 *   p2 two reviewers request changes the same day, one push, approved, merged
 *   p3 changes requested, push, changes requested again, push, merged
 *   p4 author merges own PR in own repo, no review
 *   p5 reviewed, then closed unmerged
 *   p6 only a bot commented, merged by a maintainer
 *   p7 still open
 *   p8 closed -> reopened -> merged, one review round
 */
export const PRS: readonly PrFixture[] = [
  {
    repo: "acme/rocket",
    number: 1,
    title: "Tighten the parser error path",
    opened: "2026-12-01T09:00:00Z",
    state: "merged",
    merged: "2026-12-01T19:00:00Z",
    timeline: [
      review(101, "maintainer-ana", "2026-12-01T12:00:00Z", "approved"),
      actorEvent(201, "merged", "maintainer-ana", "2026-12-01T19:00:00Z"),
    ],
  },
  {
    repo: "acme/rocket",
    number: 2,
    title: "Add a retry budget to the fetch loop",
    opened: "2026-11-25T00:00:00Z",
    state: "merged",
    merged: "2026-11-25T20:00:00Z",
    timeline: [
      review(102, "maintainer-ana", "2026-11-25T10:00:00Z", "changes_requested"),
      review(103, "maintainer-bo", "2026-11-25T11:00:00Z", "changes_requested"),
      commit("a1b2c3d4e5f60718293a4b5c6d7e8f9012345678", "2026-11-25T12:00:00Z"),
      review(104, "maintainer-ana", "2026-11-25T15:00:00Z", "approved"),
      actorEvent(202, "merged", "maintainer-ana", "2026-11-25T20:00:00Z"),
    ],
  },
  {
    repo: "acme/rocket",
    number: 3,
    title: "Document the retry budget",
    opened: "2026-11-20T00:00:00Z",
    state: "merged",
    merged: "2026-11-21T06:00:00Z",
    timeline: [
      review(105, "maintainer-ana", "2026-11-20T08:00:00Z", "changes_requested"),
      commit("b1b2c3d4e5f60718293a4b5c6d7e8f9012345678", "2026-11-20T09:00:00Z"),
      review(106, "maintainer-bo", "2026-11-20T10:00:00Z", "changes_requested"),
      commit("b2b2c3d4e5f60718293a4b5c6d7e8f9012345678", "2026-11-20T11:00:00Z"),
      actorEvent(203, "merged", "maintainer-bo", "2026-11-21T06:00:00Z"),
    ],
  },
  {
    repo: OWN_REPO,
    number: 1,
    title: "Release 0.2.0",
    opened: "2026-12-05T00:00:00Z",
    state: "merged",
    merged: "2026-12-05T05:00:00Z",
    timeline: [actorEvent(204, "merged", "fixture-dev", "2026-12-05T05:00:00Z")],
  },
  {
    repo: "acme/docs",
    number: 1,
    title: "Rewrite the install page",
    opened: "2026-09-01T00:00:00Z",
    state: "closed",
    timeline: [
      review(107, "maintainer-ana", "2026-09-01T10:00:00Z", "approved"),
      actorEvent(205, "closed", "maintainer-ana", "2026-09-02T00:00:00Z"),
    ],
  },
  {
    repo: "acme/rocket",
    number: 4,
    title: "Bump the lockfile",
    opened: "2026-11-28T00:00:00Z",
    state: "merged",
    merged: "2026-11-29T16:00:00Z",
    timeline: [
      comment(108, "dependabot[bot]", "2026-11-28T05:00:00Z", "Bot"),
      actorEvent(206, "merged", "maintainer-ana", "2026-11-29T16:00:00Z"),
    ],
  },
  {
    repo: "acme/docs",
    number: 2,
    title: "Draft: glossary",
    opened: "2026-11-01T00:00:00Z",
    state: "open",
    timeline: [],
  },
  {
    repo: "acme/rocket",
    number: 5,
    title: "Fix the flaky parser test",
    opened: "2026-12-02T00:00:00Z",
    state: "merged",
    merged: "2026-12-04T02:00:00Z",
    timeline: [
      review(109, "maintainer-ana", "2026-12-02T06:00:00Z", "changes_requested"),
      commit("c1b2c3d4e5f60718293a4b5c6d7e8f9012345678", "2026-12-02T07:00:00Z"),
      review(110, "maintainer-ana", "2026-12-02T10:00:00Z", "approved"),
      actorEvent(207, "closed", "maintainer-ana", "2026-12-03T00:00:00Z"),
      actorEvent(208, "reopened", "fixture-dev", "2026-12-03T01:00:00Z"),
      actorEvent(209, "merged", "maintainer-ana", "2026-12-04T02:00:00Z"),
    ],
  },
];

export const REPOS: readonly RepoFixture[] = [
  { id: 5001, full_name: "acme/rocket", language: "Rust" },
  { id: 5002, full_name: "acme/docs", language: "Markdown" },
  { id: 5003, full_name: OWN_REPO, language: "Rust" },
];

/** A search item as GitHub returns it: no repo id, but the repo URL. */
export function searchItem(pr: PrFixture, index: number): Record<string, unknown> {
  return {
    id: 900000 + index,
    number: pr.number,
    title: pr.title,
    state: pr.state === "open" ? "open" : "closed",
    html_url: `https://github.com/${pr.repo}/pull/${pr.number}`,
    created_at: pr.opened,
    draft: false,
    repository_url: `https://api.github.com/repos/${pr.repo}`,
    user: { id: Number(MEMBER.githubId), login: MEMBER.login, type: "User" },
    pull_request: {
      merged_at: pr.state === "merged" ? pr.merged : null,
      base: { ref: "main" },
    },
  };
}

export function applyTo(gh: FakeGitHub): FakeGitHub {
  gh.totalCount = PRS.length;
  gh.searchPages = [PRS.map(searchItem)];
  for (const repo of REPOS) gh.repos.set(repo.full_name, { ...repo });
  for (const pr of PRS) gh.timelines.set(`${pr.repo}#${pr.number}`, [pr.timeline]);
  return gh;
}

export interface ExpectedBucket {
  key: string;
  contribution_count: number;
  open: number;
  closed: number;
  merged: number;
  finished: number;
  reached_review: number;
  first_time_passes: number;
  first_time_pass_rate: number | null;
  median_time_to_merge_hours: number | null;
  review_rounds: number;
}

/**
 * Hand-computed expected values; the working is in fixtures/metrics-expected.md.
 *
 * A window selects by finish time (merged_at, else closed_at); the contribution count
 * is the one figure that counts by opened_at; the open/closed/merged split is not
 * windowed at all. Merge durations in hours: p1 10, p2 20, p3 30, p4 5, p6 40, p8 50.
 */
export const EXPECTED: {
  all: { totals: ExpectedBucket; byRepo: ExpectedBucket[]; byLanguage: ExpectedBucket[] };
  "30d": { totals: ExpectedBucket };
  "90d": { totals: ExpectedBucket };
} = {
  all: {
    totals: {
      key: "all",
      contribution_count: 8,
      open: 1,
      closed: 1,
      merged: 6,
      finished: 7,
      reached_review: 6,
      first_time_passes: 2,
      first_time_pass_rate: 33.33,
      median_time_to_merge_hours: 25,
      review_rounds: 4,
    },
    byRepo: [
      {
        key: "acme/docs",
        contribution_count: 2,
        open: 1,
        closed: 1,
        merged: 0,
        finished: 1,
        reached_review: 1,
        first_time_passes: 0,
        first_time_pass_rate: 0,
        median_time_to_merge_hours: null,
        review_rounds: 0,
      },
      {
        key: "acme/rocket",
        contribution_count: 5,
        open: 0,
        closed: 0,
        merged: 5,
        finished: 5,
        reached_review: 5,
        first_time_passes: 2,
        first_time_pass_rate: 40,
        median_time_to_merge_hours: 30,
        review_rounds: 4,
      },
      {
        key: OWN_REPO,
        contribution_count: 1,
        open: 0,
        closed: 0,
        merged: 1,
        finished: 1,
        reached_review: 0,
        first_time_passes: 0,
        first_time_pass_rate: null,
        median_time_to_merge_hours: 5,
        review_rounds: 0,
      },
    ],
    byLanguage: [
      {
        key: "Markdown",
        contribution_count: 2,
        open: 1,
        closed: 1,
        merged: 0,
        finished: 1,
        reached_review: 1,
        first_time_passes: 0,
        first_time_pass_rate: 0,
        median_time_to_merge_hours: null,
        review_rounds: 0,
      },
      {
        key: "Rust",
        contribution_count: 6,
        open: 0,
        closed: 0,
        merged: 6,
        finished: 6,
        reached_review: 5,
        first_time_passes: 2,
        first_time_pass_rate: 40,
        median_time_to_merge_hours: 25,
        review_rounds: 4,
      },
    ],
  },
  "30d": {
    totals: {
      key: "all",
      contribution_count: 6,
      open: 1,
      closed: 1,
      merged: 6,
      finished: 6,
      reached_review: 5,
      first_time_passes: 2,
      first_time_pass_rate: 40,
      median_time_to_merge_hours: 25,
      review_rounds: 4,
    },
  },
  "90d": {
    totals: {
      key: "all",
      contribution_count: 7,
      open: 1,
      closed: 1,
      merged: 6,
      finished: 6,
      reached_review: 5,
      first_time_passes: 2,
      first_time_pass_rate: 40,
      median_time_to_merge_hours: 25,
      review_rounds: 4,
    },
  },
};
