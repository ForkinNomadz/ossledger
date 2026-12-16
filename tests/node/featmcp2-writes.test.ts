import test from "node:test";
import assert from "node:assert/strict";
import { MCP_TOOLS } from "../../src/mcp.ts";
import { NOTE_MAX, OUTCOME_MAX } from "../../src/reviews.ts";
import { buildWorld, callTool, restAs, POD, REPO, A, B, C } from "./featmcp2-helpers.ts";
import type { Person, World } from "./featmcp2-helpers.ts";

/**
 * FEAT-MCP2 (MCP2-9): write tools.
 *
 * Every write tool changes exactly what its own REST route changes: the tool runs against one
 * seeded world and the route against an identical twin, and the two worlds' rows must match
 * afterwards (volatile columns - UUIDs and clock times - normalised). Each refusal path returns
 * isError with the route's reason, and an idempotent route stays idempotent through the tool.
 */

const VOLATILE = new Set([
  "id",
  "at",
  "created_at",
  "updated_at",
  "claimed_at",
  "offered_at",
  "deadline_at",
  "requested_at",
  "lapse_at",
  "taken_at",
  "done_at",
  "closed_at",
  "set_at",
  "accepted_at",
  "last_used_at",
  "quiet_noticed_at",
]);

/** A stable projection of every table except the call log and the token's last-used clock. */
function fingerprint(world: World): Record<string, string> {
  const tables = (
    world.handle.raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as { name: string }[]
  )
    .map((row) => row.name)
    .filter((name) => name !== "mcp_calls" && name !== "sessions");
  const out: Record<string, string> = {};
  for (const table of tables) {
    const rows = (world.handle.raw.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[]).map((row) => {
      const clean: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(row)) {
        if (VOLATILE.has(key) || key === "token_hash") continue;
        // A claim_id/turn_id that is a random UUID is not comparable across worlds; what matters
        // is that the reference is there. Fixture ids ("cl-b-1", "t-b-offered", ...) stay.
        if ((key === "claim_id" || key === "turn_id") && typeof value === "string") {
          clean[key] = /^[0-9a-f-]{36}$/i.test(value) ? "<uuid>" : value;
          continue;
        }
        // Clock times are normalised: the two worlds are built milliseconds apart.
        clean[key] = typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value) ? "<ts>" : value;
      }
      return clean;
    });
    const sortable = rows.map((row) => JSON.stringify(row)).sort();
    out[table] = sortable.join("\n");
  }
  return out;
}

interface WriteCase {
  name: string;
  person: Person;
  args: Record<string, unknown>;
  rest: { method: string; path: string; body?: unknown };
  setup?: (world: World) => Promise<void>;
}

/** The link the sync would write: an open pull request on the claim, so an extension is allowed. */
async function acceptAndLink(world: World): Promise<void> {
  const accept = await callTool(world.env, world.tokens.B.write.token, "rotation_accept", { space: POD });
  assert.equal(accept.result?.isError, false, `setup accept failed: ${JSON.stringify(accept.body)}`);
  const claimId = accept.result.structuredContent.claim_id as string;
  world.handle.raw.prepare("UPDATE claims SET pr_id = 'pr-b-open', state = 'pr_opened' WHERE id = ?").run(claimId);
}

async function takeAsAlpha(world: World): Promise<void> {
  const take = await callTool(world.env, world.tokens.A.write.token, "pod_review_take", { space: POD, request: "req-b-open" });
  assert.equal(take.result?.isError, false, `setup take failed: ${JSON.stringify(take.body)}`);
}

const WRITE_CASES: WriteCase[] = [
  {
    name: "claim_task",
    person: A,
    args: { space: POD, repo: "acme/rocket", issue: 3 },
    rest: { method: "POST", path: `/api/v1/spaces/${POD}/tasks/claim`, body: { repo: "acme/rocket", issue: 3 } },
  },
  {
    name: "rotation_next",
    person: A,
    args: { space: POD },
    rest: { method: "POST", path: `/api/v1/spaces/${POD}/rotation/next` },
    setup: async (world) => {
      world.handle.raw.prepare("DELETE FROM rotation_turns").run();
    },
  },
  {
    name: "rotation_accept",
    person: B,
    args: { space: POD },
    rest: { method: "POST", path: `/api/v1/spaces/${POD}/rotation/accept` },
  },
  {
    name: "rotation_skip",
    person: B,
    args: { space: POD },
    rest: { method: "POST", path: `/api/v1/spaces/${POD}/rotation/skip` },
  },
  {
    name: "rotation_not_now",
    person: B,
    args: { space: POD },
    rest: { method: "POST", path: `/api/v1/spaces/${POD}/rotation/not-now` },
  },
  {
    name: "release_task",
    person: B,
    args: { space: POD, claim: "cl-b-1" },
    rest: { method: "POST", path: `/api/v1/spaces/${POD}/tasks/release`, body: { claim: "cl-b-1" } },
  },
  {
    name: "rotation_extend",
    person: B,
    args: { space: POD },
    rest: { method: "POST", path: `/api/v1/spaces/${POD}/rotation/extend` },
    setup: acceptAndLink,
  },
  {
    name: "rotation_set_turn_length",
    person: A,
    args: { space: POD, repo: REPO, turn_days: 14 },
    rest: { method: "PUT", path: `/api/v1/spaces/${POD}/rotation/repos/${REPO}/turn-length`, body: { turn_days: 14 } },
  },
  {
    name: "pod_review_ask",
    person: A,
    args: { space: POD, pr: "pr-a-open", note: "Please look at the retry path" },
    rest: { method: "POST", path: `/api/v1/spaces/${POD}/reviews`, body: { pr: "pr-a-open", note: "Please look at the retry path" } },
  },
  {
    name: "pod_review_take",
    person: A,
    args: { space: POD, request: "req-b-open" },
    rest: { method: "POST", path: `/api/v1/spaces/${POD}/reviews/take`, body: { request: "req-b-open" } },
  },
  {
    name: "pod_review_finish",
    person: A,
    args: { space: POD, request: "req-b-open", outcome: "One comment on the cache key; addressed.", url: "https://github.com/acme/rocket/pull/11#review-1" },
    rest: {
      method: "POST",
      path: `/api/v1/spaces/${POD}/reviews/done`,
      body: { request: "req-b-open", outcome: "One comment on the cache key; addressed.", url: "https://github.com/acme/rocket/pull/11#review-1" },
    },
    setup: takeAsAlpha,
  },
  {
    name: "pod_review_release",
    person: A,
    args: { space: POD, request: "req-b-open" },
    rest: { method: "POST", path: `/api/v1/spaces/${POD}/reviews/release`, body: { request: "req-b-open" } },
    setup: takeAsAlpha,
  },
  {
    name: "pod_review_withdraw",
    person: B,
    args: { space: POD, request: "req-b-open" },
    rest: { method: "POST", path: `/api/v1/spaces/${POD}/reviews/withdraw`, body: { request: "req-b-open" } },
  },
];

test("MCP2-9: every write tool has a case, and the cases cover the whole write table", () => {
  const names = WRITE_CASES.map((entry) => entry.name).sort();
  const writeTools = MCP_TOOLS.filter((tool) => tool.permission === "write").map((tool) => tool.name).sort();
  assert.deepEqual(names, writeTools);
});

for (const entry of WRITE_CASES) {
  test(`MCP2-9 write: ${entry.name} changes exactly what its route changes`, async () => {
    const throughTool = await buildWorld();
    const throughRoute = await buildWorld();
    if (entry.setup !== undefined) {
      await entry.setup(throughTool);
      await entry.setup(throughRoute);
    }
    const beforeTool = fingerprint(throughTool);
    const beforeRoute = fingerprint(throughRoute);
    assert.deepEqual(beforeTool, beforeRoute, "the two worlds differ before the action");

    const tokenKey = entry.person.id === A.id ? "A" : entry.person.id === B.id ? "B" : entry.person.id === C.id ? "C" : "D";
    const tool = await callTool(throughTool.env, throughTool.tokens[tokenKey as "A" | "B" | "C" | "D"].write.token, entry.name, entry.args);
    assert.equal(tool.error, undefined, `${entry.name}: ${JSON.stringify(tool.body)}`);
    assert.equal(tool.result.isError, false, `${entry.name} refused a valid call: ${JSON.stringify(tool.body)}`);

    const route = await restAs(throughRoute.handle, entry.person, entry.rest.method, entry.rest.path, entry.rest.body);
    assert.ok(route.status < 400, `${entry.name}: the route answered ${route.status}: ${JSON.stringify(route.body)}`);

    const afterTool = fingerprint(throughTool);
    const afterRoute = fingerprint(throughRoute);
    assert.notDeepEqual(afterTool, beforeTool, `${entry.name} changed nothing through the tool`);
    const differing = Object.keys(afterTool).filter((table) => afterTool[table] !== afterRoute[table]);
    const detail = differing
      .map((table) => `${table}: tool=${(afterTool[table] ?? "").slice(0, 260)} | route=${(afterRoute[table] ?? "").slice(0, 260)}`)
      .join("\n");
    assert.deepEqual(differing, [], `${entry.name} left the rows different from its own route:\n${detail}`);

    throughTool.handle.close();
    throughRoute.handle.close();
  });
}

test("MCP2-9: the browser-visible state after each write matches what the app reads", async () => {
  const world = await buildWorld();
  // Taking a request through the tool shows up on the Reviews tab's own read.
  const take = await callTool(world.env, world.tokens.A.write.token, "pod_review_take", { space: POD, request: "req-b-open" });
  assert.equal(take.result?.isError, false);
  const reviews = await restAs(world.handle, A, "GET", `/api/v1/spaces/${POD}/reviews`);
  const row = reviews.body.asked_of_you.rows.find((item: { id: string }) => item.id === "req-b-open");
  assert.equal(row.state, "taken");
  assert.equal(row.taken_by, "alpha");
  assert.equal(row.taken_by_you, true);

  // Setting the turn length through the tool shows on the rotation read's repository row.
  const set = await callTool(world.env, world.tokens.A.write.token, "rotation_set_turn_length", { space: POD, repo: REPO, turn_days: 28 });
  assert.equal(set.result?.isError, false);
  const rotation = await restAs(world.handle, A, "GET", `/api/v1/spaces/${POD}/rotation`);
  assert.equal(rotation.body.repos[0].turn_days, 28);

  // Asking through the tool shows on the member's own request list.
  const ask = await callTool(world.env, world.tokens.A.write.token, "pod_review_ask", { space: POD, pr: "pr-a-open", note: "A note" });
  assert.equal(ask.result?.isError, false);
  const afterAsk = await restAs(world.handle, A, "GET", `/api/v1/spaces/${POD}/reviews`);
  assert.ok(afterAsk.body.you_asked.rows.some((item: { pr: { id: string }; state: string }) => item.pr.id === "pr-a-open" && item.state === "open"));
  world.handle.close();
});

test("MCP2-9: refusal paths return isError with the route's own reason", async () => {
  const world = await buildWorld();

  // Not yours: gamma cannot finish a review alpha holds (404 not_found), nor withdraw beta's ask.
  await takeAsAlpha(world);
  const notYours = await callTool(world.env, world.tokens.C.write.token, "pod_review_finish", { space: POD, request: "req-b-open", outcome: "done" });
  assert.equal(notYours.result.isError, true);
  assert.equal(JSON.parse(notYours.result.content[0].text).error, "not_found");
  const notYourAsk = await callTool(world.env, world.tokens.A.write.token, "pod_review_withdraw", { space: POD, request: "req-b-open" });
  assert.equal(notYourAsk.result.isError, true);
  assert.equal(JSON.parse(notYourAsk.result.content[0].text).error, "not_found", "only the requester may withdraw");

  // Taken: a second take is refused with request_taken.
  const taken = await callTool(world.env, world.tokens.C.write.token, "pod_review_take", { space: POD, request: "req-b-open" });
  assert.equal(taken.result.isError, true);
  assert.equal(JSON.parse(taken.result.content[0].text).error, "request_taken");

  // Own request: beta cannot take their own ask (fresh world).
  const own = await buildWorld();
  const ownTake = await callTool(own.env, own.tokens.B.write.token, "pod_review_take", { space: POD, request: "req-b-open" });
  assert.equal(ownTake.result.isError, true);
  assert.equal(JSON.parse(ownTake.result.content[0].text).error, "own_request");
  own.handle.close();

  // Limit: a third extension is refused with the route's words.
  const limits = await buildWorld();
  await acceptAndLink(limits);
  for (const expected of ["ok", "ok", "limit"]) {
    const extend = await callTool(limits.env, limits.tokens.B.write.token, "rotation_extend", { space: POD });
    if (expected === "ok") assert.equal(extend.result.isError, false, JSON.stringify(extend.body));
    else {
      assert.equal(extend.result.isError, true, JSON.stringify(extend.body));
      assert.equal(JSON.parse(extend.result.content[0].text).error, "limit");
    }
  }
  limits.handle.close();

  // Owner rule: a plain member cannot set a repository's turn length.
  const owner = await callTool(world.env, world.tokens.B.write.token, "rotation_set_turn_length", { space: POD, repo: REPO, turn_days: 14 });
  assert.equal(owner.result.isError, true);
  assert.equal(JSON.parse(owner.result.content[0].text).error, "not_owner");

  // Note too long: the route's own limit, answered by the route (not the schema).
  const longNote = "n".repeat(NOTE_MAX + 1);
  const tooLong = await callTool(world.env, world.tokens.A.write.token, "pod_review_ask", { space: POD, pr: "pr-a-open", note: longNote });
  assert.equal(tooLong.error, undefined, "a long note was refused as invalid params instead of by the route");
  assert.equal(tooLong.result.isError, true);
  assert.equal(JSON.parse(tooLong.result.content[0].text).error, "note_too_long");

  // Outcome too long and a non-http link: the route's own refusals.
  const outcomes = await buildWorld();
  await takeAsAlpha(outcomes);
  const longOutcome = await callTool(outcomes.env, outcomes.tokens.A.write.token, "pod_review_finish", {
    space: POD,
    request: "req-b-open",
    outcome: "o".repeat(OUTCOME_MAX + 1),
  });
  assert.equal(longOutcome.result.isError, true);
  assert.equal(JSON.parse(longOutcome.result.content[0].text).error, "outcome_too_long");
  const badLink = await callTool(outcomes.env, outcomes.tokens.A.write.token, "pod_review_finish", {
    space: POD,
    request: "req-b-open",
    outcome: "fine",
    url: "javascript:alert(1)",
  });
  assert.equal(badLink.result.isError, true);
  assert.equal(JSON.parse(badLink.result.content[0].text).error, "invalid_url");
  outcomes.handle.close();

  // Asking on a merged pull request is the route's 409 pull_request_not_open.
  const merged = await buildWorld();
  const notOpen = await callTool(merged.env, merged.tokens.A.write.token, "pod_review_ask", { space: POD, pr: "pr-a-merged" });
  assert.equal(notOpen.result.isError, true);
  assert.equal(JSON.parse(notOpen.result.content[0].text).error, "pull_request_not_open");
  merged.handle.close();

  // A member who does not share cannot ask.
  const sharing = await callTool(world.env, world.tokens.D.write.token, "pod_review_ask", { space: POD, pr: "pr-d-open" });
  assert.equal(sharing.result.isError, true);
  assert.equal(JSON.parse(sharing.result.content[0].text).error, "sharing_off");
  world.handle.close();
});

test("MCP2-9: an idempotent route stays idempotent through the tool", async () => {
  const world = await buildWorld();
  const first = await callTool(world.env, world.tokens.A.write.token, "rotation_set_turn_length", { space: POD, repo: REPO, turn_days: 14 });
  assert.equal(first.result.isError, false, JSON.stringify(first.body));
  const rowsAfterFirst = world.handle.raw.prepare("SELECT COUNT(*) AS n FROM rotation_repo_settings").get() as { n: number };
  assert.equal(Number(rowsAfterFirst.n), 1);
  const second = await callTool(world.env, world.tokens.A.write.token, "rotation_set_turn_length", { space: POD, repo: REPO, turn_days: 14 });
  assert.equal(second.result.isError, false, JSON.stringify(second.body));
  const rowsAfterSecond = world.handle.raw.prepare("SELECT COUNT(*) AS n FROM rotation_repo_settings").get() as { n: number };
  assert.equal(Number(rowsAfterSecond.n), 1, "setting the same turn length twice added a second row");
  assert.deepEqual(first.result.structuredContent, second.result.structuredContent);
  world.handle.close();
});
