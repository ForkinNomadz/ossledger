import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeGitHub } from "./fake-github.ts";
import { sqliteDb, seedMember, dumpTable } from "./sqlite-d1.ts";
import {
  createGithubClient,
  GithubCrossOriginError,
  newBudget,
} from "../../src/github.ts";
import { runSyncChunk, type Member } from "../../src/sync.ts";
import { MEMBER, NOW, PRS, applyTo, searchItem } from "../../fixtures/metrics-fixture.ts";

/**
 * The GraphQL-specific behaviour of the detail phase: pagination that survives a run
 * boundary, the rate-limit cost recorded beside the call count, and the same token rules
 * as every other call (same origin, no blind redirects).
 */

const MEMBER_ROW: Member = { id: MEMBER.id, githubId: MEMBER.githubId, login: MEMBER.login };

function clientFor(gh: FakeGitHub, limit = 1000) {
  return createGithubClient({
    base: "http://fake.local",
    token: "x",
    budget: newBudget(limit),
    fetchImpl: gh.fetch as unknown as typeof fetch,
    sleep: async () => {},
  });
}

test("a timeline longer than one GraphQL page resumes across runs and derives the rounds once", async () => {
  const handle = sqliteDb();
  seedMember(handle, MEMBER_ROW);
  const gh = new FakeGitHub();
  const target = PRS[7]; // CR, push, approve, close, reopen, merge
  assert.ok(target !== undefined);
  gh.repos.set("acme/rocket", { id: 5001, full_name: "acme/rocket", language: "Rust" });
  gh.totalCount = 1;
  gh.searchPages = [[searchItem(target, 0)]];
  // Two pages: discovery costs 2 calls (search + repo), so a budget of 3 stops after the
  // first GraphQL page.
  gh.timelines.set("acme/rocket#5", [target.timeline.slice(0, 3), target.timeline.slice(3)]);

  const first = await runSyncChunk({
    db: handle.db,
    github: clientFor(gh, 3),
    member: MEMBER_ROW,
    now: () => NOW,
    queryBudget: 1000,
  });
  assert.equal(first.status, "budget_exhausted");
  assert.equal(first.inserted.events, 3, "the first page's events were not stored");
  assert.equal(dumpTable(handle, "review_rounds").length, 0, "rounds were derived from half a timeline");

  const cursor = handle.raw
    .prepare("SELECT cursor FROM sync_cursors WHERE user_id = ? AND phase = 'detail'")
    .get(MEMBER_ROW.id) as { cursor: string } | undefined;
  assert.ok(cursor !== undefined, "no detail cursor was saved");
  const parsed = JSON.parse(cursor.cursor) as { pr_id: string | null; cursor: string | null };
  assert.equal(parsed.pr_id !== null, true, "the detail cursor did not hold the PR being paged");
  assert.equal(parsed.cursor, "1", "the GraphQL end cursor was not kept");

  const second = await runSyncChunk({
    db: handle.db,
    github: clientFor(gh, 1000),
    member: MEMBER_ROW,
    now: () => NOW,
    queryBudget: 1000,
  });
  assert.equal(second.status, "ok");
  const events = dumpTable(handle, "pr_events");
  assert.equal(events.length, target.timeline.length, `expected the whole timeline, got ${events.length} events`);
  assert.equal(dumpTable(handle, "review_rounds").length, 1, "the round was not derived once the timeline was complete");
  handle.close();
});

test("GRAPHQL cost is recorded on the run beside the call count", async () => {
  const handle = sqliteDb();
  seedMember(handle, MEMBER_ROW);
  const gh = new FakeGitHub();
  applyTo(gh);

  const result = await runSyncChunk({
    db: handle.db,
    github: clientFor(gh, 1000),
    member: MEMBER_ROW,
    now: () => NOW,
    queryBudget: 1000,
  });

  const run = handle.raw
    .prepare("SELECT github_calls, graphql_cost FROM sync_runs ORDER BY started_at DESC LIMIT 1")
    .get() as { github_calls: number; graphql_cost: number };
  assert.equal(result.status, "ok");
  assert.equal(Number(run.graphql_cost), result.graphqlCost, "the stored cost and the reported cost disagree");
  assert.ok(Number(run.graphql_cost) > 0, "no GraphQL cost was recorded");
  assert.ok(
    Number(run.graphql_cost) <= Number(run.github_calls),
    `cost ${run.graphql_cost} exceeds the calls made ${run.github_calls}`,
  );
  handle.close();
});

test("the GraphQL endpoint obeys the same origin rule as everything else", async () => {
  const gh = new FakeGitHub();
  const client = clientFor(gh);

  await assert.rejects(
    async () => client.post("https://evil.example/graphql", { query: "{}" }),
    (error: unknown) => error instanceof GithubCrossOriginError,
    "a GraphQL POST to a foreign origin was allowed",
  );
  assert.equal(gh.calls.length, 0, "the client contacted a foreign origin");
});

test("a redirect off the API origin is refused for a GraphQL call too", async () => {
  const gh = new FakeGitHub();
  gh.redirectTo.set("/graphql", "https://evil.example/graphql");
  const client = clientFor(gh);

  await assert.rejects(
    async () => client.post("/graphql", { query: "{}" }),
    (error: unknown) => error instanceof GithubCrossOriginError,
    "a cross-origin redirect was followed for GraphQL",
  );
  assert.ok(
    gh.calls.every((url) => new URL(url).origin === "http://fake.local"),
    `a request left the API origin: ${gh.calls.join(", ")}`,
  );
});

test("a GraphQL error body fails the call instead of being stored as an empty timeline", async () => {
  const gh = new FakeGitHub();
  const original = gh.fetch;
  gh.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof URL ? input.toString() : typeof input === "string" ? input : input.url;
    if (new URL(url).pathname === "/graphql") {
      gh.calls.push(url);
      return gh.respond({ errors: [{ message: "Field 'x' doesn't exist" }] }, 200, url);
    }
    return original(input, init);
  };
  const client = clientFor(gh);
  await assert.rejects(
    async () => client.post("/graphql", { query: "{ x }" }),
    /graphql error/,
    "a GraphQL error envelope was treated as success",
  );
});
