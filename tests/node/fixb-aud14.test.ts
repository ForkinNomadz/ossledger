import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeGitHub } from "./fake-github.ts";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { createGithubClient, newBudget } from "../../src/github.ts";
import { runSyncChunk, bodyExcerpt, BODY_EXCERPT_CHARS, type Member } from "../../src/sync.ts";
import { writeCredits } from "../../src/credits.ts";

/**
 * AUD-14: the sync never populated `body_excerpt` or `merge_commit`, so claim-linking and credit
 * traceability degraded to title-only on real data (0 of 272 live-imported pull requests had
 * either, while the fixtures filled both by hand).
 *
 * Both facts come out of payloads the sync already fetches: the description is in the search
 * response's own item, and the merge sha is a field of the pull request node the timeline call
 * already reads. So the fix adds NO GitHub calls - the assertions below also pin that, by
 * counting what the run spent.
 */

const NOW = "2026-12-11T00:00:00.000Z";
const MEMBER: Member = { id: "member-fixture", githubId: "1001", login: "fixture-dev" };

function harness(items: Record<string, unknown>[]): { handle: SqliteDb; gh: FakeGitHub } {
  const handle = sqliteDb();
  seedMember(handle, MEMBER);
  const gh = new FakeGitHub();
  gh.totalCount = items.length;
  gh.searchPages = [items];
  gh.repos.set("acme/rocket", { id: 501, full_name: "acme/rocket", language: "TypeScript" });
  return { handle, gh };
}

/** One search item, GitHub-shaped, for a pull request in acme/rocket. */
function item(number: number, input: { title?: string; body?: string; mergedAt?: string; mergedSha?: string } = {}): Record<string, unknown> {
  return {
    id: 900000 + number,
    number,
    title: input.title ?? `Change ${number}`,
    body: input.body,
    state: input.mergedAt === undefined ? "open" : "closed",
    html_url: `https://github.com/acme/rocket/pull/${number}`,
    created_at: "2026-12-01T00:00:00Z",
    draft: false,
    repository_url: "https://api.github.com/repos/acme/rocket",
    user: { id: 1001, login: "fixture-dev", type: "User" },
    pull_request: {
      merged_at: input.mergedAt ?? null,
      merge_commit_sha: input.mergedSha,
      base: { ref: "main" },
    },
  };
}

async function run(handle: SqliteDb, gh: FakeGitHub, budget = 50): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    const result = await runSyncChunk({
      db: handle.db,
      github: createGithubClient({
        base: "http://fake.local",
        token: "x",
        budget: newBudget(budget),
        fetchImpl: gh.fetch as unknown as typeof fetch,
        sleep: async () => {},
      }),
      member: MEMBER,
      now: () => NOW,
      queryBudget: 200,
    });
    if (result.status !== "ok" && result.status !== "budget_exhausted") break;
    if (result.status === "ok" && result.passComplete) break;
  }
}

test("AUD-14: discovery stores the description, including a reference that is not on the first line", async () => {
  const body = [
    "## What this does",
    "",
    "Adds the retry budget the fetch loop was missing, plus a test.",
    "",
    "## Linked issues",
    "",
    "This fixes #12 and nothing else.",
  ].join("\n");
  const { handle, gh } = harness([item(1, { body })]);
  await run(handle, gh);

  const row = handle.raw.prepare("SELECT body_excerpt FROM pull_requests WHERE number = 1").get() as {
    body_excerpt: string | null;
  };
  assert.ok(row.body_excerpt !== null, "the sync stored no description at all");
  assert.match(String(row.body_excerpt), /fixes #12/, "the issue reference was lost, so a claim can never be linked");

  // The whole point of keeping it: the claim scan can now find the reference it links on.
  const claims = handle.raw
    .prepare("SELECT COUNT(*) AS n FROM pull_requests WHERE body_excerpt LIKE '%#12%'")
    .get() as { n: number };
  assert.equal(Number(claims.n), 1);
  handle.close();
});

test("AUD-14: a long description keeps its tail, where a template's reference usually sits", () => {
  const long = `${"a".repeat(3000)}\n\nCloses #77\n`;
  const excerpt = bodyExcerpt(long);
  assert.ok(excerpt !== null);
  assert.ok(String(excerpt).length <= BODY_EXCERPT_CHARS, "the excerpt is wider than the column it documents");
  assert.match(String(excerpt), /Closes #77/, "the tail of a long description was dropped");
  assert.equal(bodyExcerpt("   "), null, "an empty description is stored as no description");
  assert.equal(bodyExcerpt(undefined), null);
});

test("AUD-14: the detail phase records the merge sha GitHub reports, and a credit entry carries it", async () => {
  const { handle, gh } = harness([item(1, { mergedAt: "2026-12-05T10:00:00Z" })]);
  // The timeline says it merged; the node carries the commit it merged as.
  gh.timelines.set("acme/rocket#1", [
    [{ id: 11, event: "merged", actor: { login: "maintainer-ana", id: 7001, type: "User" }, created_at: "2026-12-05T10:00:00Z" }],
  ]);
  gh.pullRequests.set("acme/rocket#1", { merged: true, state: "MERGED", mergeCommit: "9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c" });

  await run(handle, gh);

  const row = handle.raw.prepare("SELECT merged_commit, state FROM pull_requests WHERE number = 1").get() as {
    merged_commit: string | null;
    state: string;
  };
  assert.equal(row.state, "merged");
  assert.equal(row.merged_commit, "9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c", "the merge sha was never stored");

  // And the ledger gains it without a lookup: the entry is what an auditor checks GitHub against.
  const repo = handle.raw.prepare("SELECT id FROM repos WHERE owner = 'acme' AND name = 'rocket'").get() as { id: string };
  handle.raw
    .prepare("INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('sp-1', 'Pod', ?, 'C1', '2026-12-01T00:00:00Z')")
    .run(MEMBER.id);
  handle.raw
    .prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('sp-1', ?, 'owner', '2026-12-01T00:00:00Z')")
    .run(MEMBER.id);
  handle.raw
    .prepare("INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES ('sp-1', ?, ?, '2026-12-01T00:00:00Z')")
    .run(repo.id, MEMBER.id);
  handle.raw
    .prepare("INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at, points) VALUES (?, 12, 'A task', '[]', 'u12', '2026-12-01T00:00:00Z', 4)")
    .run(repo.id);
  // A description naming the task, as the sync now stores it.
  handle.raw.prepare("UPDATE pull_requests SET body_excerpt = 'Closes #12' WHERE number = 1").run();

  await writeCredits(handle.db, { spaceId: "sp-1", now: NOW });
  const entry = handle.raw
    .prepare("SELECT merge_commit, points, earned, reason FROM credit_entries WHERE space_id = 'sp-1'")
    .get() as { merge_commit: string | null; points: number; earned: number; reason: string };
  assert.equal(entry.reason, "earned", "the merge into somebody else's repository should earn");
  assert.equal(entry.earned, 4);
  assert.equal(entry.merge_commit, "9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c", "the credit entry cannot be checked against GitHub without the commit");
  assert.equal(entry.points, 4, "the task's points came from the stored description reference");
  handle.close();
});

test("AUD-14: neither fact costs a GitHub call beyond what the sync already spent", async () => {
  const { handle, gh } = harness([item(1, { mergedAt: "2026-12-05T10:00:00Z", body: "Closes #12" })]);
  gh.timelines.set("acme/rocket#1", [
    [{ id: 11, event: "merged", actor: { login: "maintainer-ana", id: 7001, type: "User" }, created_at: "2026-12-05T10:00:00Z" }],
  ]);
  gh.pullRequests.set("acme/rocket#1", { merged: true, state: "MERGED", mergeCommit: "aaa111" });

  await run(handle, gh);

  // One search call for discovery, one repo lookup, one GraphQL call for the timeline. The
  // description came from the search response and the sha from the GraphQL node, so there is
  // no per-pull-request or per-description call in the list.
  const searchCalls = gh.calls.filter((url) => url.includes("/search/issues")).length;
  const timelineCalls = gh.calls.filter((url) => url.includes("/graphql")).length;
  const contentsCalls = gh.calls.filter((url) => url.includes("/contents/") || url.includes("/commits/")).length;
  assert.equal(contentsCalls, 0, "the sync spent a call it did not need on the description or the sha");
  assert.equal(timelineCalls, 1, `the timeline call count changed: ${timelineCalls}`);
  assert.ok(searchCalls >= 1);
  handle.close();
});
