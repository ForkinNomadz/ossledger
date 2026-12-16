import test from "node:test";
import assert from "node:assert/strict";
import { MCP_TOOLS } from "../../src/mcp.ts";
import { assertValidOutput } from "./featmcp2-ajv.ts";
import { buildWorld, callTool, VALID_ARGS, POD, A } from "./featmcp2-helpers.ts";

/**
 * FEAT-MCP2 (MCP2-2, T2/T3): every tool's inputSchema is precise, every successful result
 * validates against its outputSchema (ajv), and every schema violation is invalid params
 * (-32602) rather than a tool result.
 */

// VALID_ARGS (one valid argument object per tool) is shared with the permission and scope tests.

test("MCP2-2: every tool has an object inputSchema with additionalProperties: false, typed properties and a description that says it acts as the token's owner", () => {
  for (const tool of MCP_TOOLS) {
    const input = tool.inputSchema as Record<string, any>;
    assert.equal(input["type"], "object", `${tool.name}: inputSchema is not an object schema`);
    assert.equal(input["additionalProperties"], false, `${tool.name}: inputSchema does not refuse unknown properties`);
    for (const [key, schema] of Object.entries((input["properties"] ?? {}) as Record<string, any>)) {
      assert.ok(typeof schema["type"] === "string" || Array.isArray(schema["type"]) || schema["enum"] !== undefined, `${tool.name}.${key}: no type`);
    }
    for (const key of (input["required"] ?? []) as string[]) {
      assert.ok(key in ((input["properties"] ?? {}) as Record<string, unknown>), `${tool.name}: required ${key} is not a property`);
    }
    const output = tool.outputSchema as Record<string, any>;
    assert.equal(output["type"], "object", `${tool.name}: outputSchema is not an object schema`);
    assert.ok(Array.isArray(output["required"]) && output["required"].length > 0, `${tool.name}: outputSchema has no required fields`);
    assert.match(tool.description, /acts as the token's owner\.$/, `${tool.name}: description does not say it acts as the token's owner`);
    const sentences = tool.description.match(/\.(?:\s|$)/g) ?? [];
    assert.equal(sentences.length, 1, `${tool.name}: description is not one sentence`);
    assert.ok(!tool.description.includes("  "), `${tool.name}: description has stray spacing`);
  }
});

test("MCP2-2: every tool's inputSchema rejects unknown properties, missing required fields and wrong types with -32602", async () => {
  const world = await buildWorld();
  for (const tool of MCP_TOOLS) {
    const token = tool.permission === "write" ? world.tokens.A.write.token : world.tokens.A.read.token;
    const schema = tool.inputSchema as Record<string, any>;
    const properties = (schema["properties"] ?? {}) as Record<string, any>;
    const required = (schema["required"] ?? []) as string[];
    const base = VALID_ARGS[tool.name];
    assert.ok(base !== undefined, `no valid argument object for ${tool.name} in this test`);

    // An unknown property.
    const withUnknown = { ...base, bogus: 1 };
    const unknown = await callTool(world.env, token, tool.name, withUnknown);
    assert.equal(unknown.error?.code, -32602, `${tool.name} accepted an unknown property: ${JSON.stringify(unknown.body)}`);
    assert.match(unknown.error?.message ?? "", /not allowed/);

    // The first required field, left out.
    if (required.length > 0) {
      const omitted = { ...base };
      delete omitted[required[0] as string];
      const missing = await callTool(world.env, token, tool.name, omitted);
      assert.equal(missing.error?.code, -32602, `${tool.name} accepted a missing ${required[0]}`);
      assert.match(missing.error?.message ?? "", /required/);
    }

    // One property given the wrong JSON type.
    const typed = Object.entries(properties).find(([, entry]) => entry["type"] === "string" || entry["type"] === "integer");
    if (typed !== undefined) {
      const [key, entry] = typed;
      const wrong = { ...base, [key]: entry["type"] === "string" ? 42 : "not a number" };
      const bad = await callTool(world.env, token, tool.name, wrong);
      assert.equal(bad.error?.code, -32602, `${tool.name} accepted ${key} as the wrong type: ${JSON.stringify(bad.body)}`);
    }
  }
  world.handle.close();
});

test("MCP2-2: out-of-range values and values outside an enum are invalid params (-32602)", async () => {
  const world = await buildWorld();
  const write = world.tokens.A.write.token;
  const read = world.tokens.A.read.token;
  const cases: [string, string, Record<string, unknown>, RegExp][] = [
    ["rotation_set_turn_length", write, { space: POD, repo: "r-rocket", turn_days: 21 }, /one of/],
    ["my_credit_statement", read, { space: POD, page: 0 }, /at least 1/],
    ["my_credit_statement", read, { space: POD, per_page: 101 }, /at most 100/],
    ["my_credit_statement", read, { space: POD, show: "maybe" }, /one of/],
    ["my_credit_statement", read, { space: POD, from: "merged" }, /one of/],
    ["pod_metrics", read, { space: POD, period: "week" }, /one of/],
    ["pod_leaderboard", read, { space: POD, week: "last-week" }, /wrong shape/],
    ["claim_task", write, { space: POD, repo: "acme/rocket", issue: 0 }, /at least 1/],
    ["my_prs", read, { state: "draft" }, /one of/],
  ];
  for (const [name, token, args, pattern] of cases) {
    const call = await callTool(world.env, token, name, args);
    assert.equal(call.error?.code, -32602, `${name} with ${JSON.stringify(args)} was not -32602: ${JSON.stringify(call.body)}`);
    assert.match(call.error?.message ?? "", pattern, `${name}: ${call.error?.message}`);
  }
  world.handle.close();
});

test("MCP2-2: every read tool's successful result validates against its outputSchema (ajv)", async () => {
  const world = await buildWorld();
  world.handle.raw
    .prepare("INSERT INTO leaderboard_snapshots (space_id, week, member_id, score, computed_at, frozen) VALUES (?, '2026-W49', ?, 9, ?, 1)")
    .run(POD, A.id, world.at);
  for (const tool of MCP_TOOLS.filter((entry) => entry.permission === "read")) {
    const args = VALID_ARGS[tool.name] ?? (tool.name === "pod_leaderboard" ? { space: POD, week: "2026-W49" } : {});
    const call = await callTool(world.env, world.tokens.A.read.token, tool.name, args);
    assert.equal(call.result?.isError, false, `${tool.name}: ${JSON.stringify(call.body)}`);
    assert.doesNotThrow(() => assertValidOutput(tool.name, call.result.structuredContent), `${tool.name} failed output validation`);
  }
  world.handle.close();
});

test("MCP2-2: every write tool's successful result validates against its outputSchema (ajv)", async () => {
  // Each scenario gets its own fresh world so one tool's change cannot hide another's failure.
  const scenarios: [string, Record<string, unknown>, (world: Awaited<ReturnType<typeof buildWorld>>) => Promise<void>][] = [
    ["claim_task", { space: POD, repo: "acme/rocket", issue: 3 }, async () => {}],
    [
      "rotation_next",
      { space: POD },
      async (world) => {
        world.handle.raw.prepare("DELETE FROM rotation_turns").run();
      },
    ],
    ["rotation_accept", { space: POD }, async () => {}],
    ["rotation_skip", { space: POD }, async () => {}],
    ["rotation_not_now", { space: POD }, async () => {}],
    ["release_task", { space: POD, claim: "cl-b-1" }, async () => {}],
    [
      "rotation_extend",
      { space: POD },
      async (world) => {
        const accept = await callTool(world.env, world.tokens.B.write.token, "rotation_accept", { space: POD });
        const claimId = accept.result.structuredContent.claim_id as string;
        // A pull request linked to the claim is what an extension requires; the sync is what
        // would normally link one, so the scenario writes the link it would have written.
        world.handle.raw.prepare("UPDATE claims SET pr_id = 'pr-b-open', state = 'pr_opened' WHERE id = ?").run(claimId);
      },
    ],
    ["rotation_set_turn_length", { space: POD, repo: "r-rocket", turn_days: 14 }, async () => {}],
    ["pod_review_ask", { space: POD, pr: "pr-a-open", note: "Please look" }, async () => {}],
    ["pod_review_take", { space: POD, request: "req-b-open" }, async () => {}],
    [
      "pod_review_finish",
      { space: POD, request: "req-b-open", outcome: "Looks good" },
      async (world) => {
        const take = await callTool(world.env, world.tokens.A.write.token, "pod_review_take", { space: POD, request: "req-b-open" });
        assert.equal(take.result?.isError, false);
      },
    ],
    [
      "pod_review_release",
      { space: POD, request: "req-b-open" },
      async (world) => {
        const take = await callTool(world.env, world.tokens.A.write.token, "pod_review_take", { space: POD, request: "req-b-open" });
        assert.equal(take.result?.isError, false);
      },
    ],
    ["pod_review_withdraw", { space: POD, request: "req-b-open" }, async () => {}],
  ];
  const seen = new Set<string>();
  const asBeta = new Set(["rotation_accept", "rotation_skip", "rotation_not_now", "rotation_extend", "pod_review_withdraw"]);
  for (const [name, args, setup] of scenarios) {
    const world = await buildWorld();
    await setup(world);
    const token = asBeta.has(name) ? world.tokens.B.write.token : world.tokens.A.write.token;
    const call = await callTool(world.env, token, name, args);
    assert.equal(call.result?.isError, false, `${name}: ${JSON.stringify(call.body)}`);
    assert.doesNotThrow(() => assertValidOutput(name, call.result.structuredContent), `${name} failed output validation`);
    assert.deepEqual(JSON.parse(call.result.content[0].text), call.result.structuredContent, `${name}: text and structuredContent differ`);
    seen.add(name);
    world.handle.close();
  }
  const writeTools = MCP_TOOLS.filter((entry) => entry.permission === "write").map((entry) => entry.name);
  assert.deepEqual(
    writeTools.filter((name) => !seen.has(name)),
    [],
    "a write tool has no successful-call scenario validating its outputSchema",
  );
});
