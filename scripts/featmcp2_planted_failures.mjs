#!/usr/bin/env node
/**
 * Planted-failure proofs for FEAT-MCP2 (the agent endpoint, extended).
 *
 * For every rule this round adds, the copy of the repository is mutated with one specific
 * defect and the named test must fail. A test that has never failed is not evidence. The
 * control run comes first, so a copy that was broken for an unrelated reason cannot be
 * mistaken for a caught defect.
 *
 * Nothing here touches the working tree: the copies live in the scratch directory.
 *
 *   node scripts/featmcp2_planted_failures.mjs           # proof run
 *   node scripts/featmcp2_planted_failures.mjs --keep    # leave the copies in place
 */

import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url).toString());
const KEEP = process.argv.includes("--keep");
const EVIDENCE = join(ROOT, "docs", "evidence", "FEAT-MCP2");

/** Each entry: the defect, the file it lives in, and the test that must catch it. */
const PLANTS = [
  {
    id: "write-tool-with-read-token",
    claim: "a write tool is refused to a read token with -32003",
    file: "src/mcp.ts",
    find: `  if (tool.permission === "write" && ctx.caller.permission !== "write") {`,
    replace: `  if (false && tool.permission === "write" && ctx.caller.permission !== "write") { // planted: a read token may write`,
    test: "tests/node/featmcp2-permission.test.ts",
    expect: "refused every write tool with -32003",
  },
  {
    id: "scope-skip",
    claim: "a tool cannot skip the route's scope check (a non-member is refused like a missing pod)",
    file: "src/spaces.ts",
    find: `"FROM spaces s JOIN space_members m ON m.space_id = s.id AND m.user_id = ? WHERE s.id = ?",`,
    replace: `"FROM spaces s JOIN space_members m ON m.space_id = s.id AND (m.user_id = ? OR 1 = 1) WHERE s.id = ?", // planted: any member of any pod`,
    test: "tests/node/featmcp2-scope.test.ts",
    expect: "let a non-member through",
  },
  {
    id: "non-sharing-in-result",
    claim: "a member who does not share appears in no other member's tool result",
    file: "src/credits.ts",
    find: `"JOIN sharing_prefs s ON s.user_id = m.user_id AND s.space_id = m.space_id AND s.share_activity = 1 " +`,
    replace: `"JOIN sharing_prefs s ON s.user_id = m.user_id AND s.space_id = m.space_id AND s.share_activity IN (0, 1) " + // planted: non-sharers included`,
    test: "tests/node/featmcp2-scope.test.ts",
    expect: "names the non-sharing member's login",
  },
  {
    id: "missing-parity",
    claim: "a read tool answers exactly what its REST route answers",
    file: "src/mcp.ts",
    find: `    invoke: (ctx, args) => callHandler(ctx, creditsGet, { params: { id: String(args.space) } }),`,
    replace: `    invoke: async (ctx, args) => { const outcome = await callHandler(ctx, creditsGet, { params: { id: String(args.space) } }); return { status: outcome.status, body: { ...(outcome.body as Record<string, unknown>), mutated: true } }; }, // planted: a different shape`,
    test: "tests/node/featmcp2-parity.test.ts",
    expect: "my_credits answers exactly what its REST route answers",
  },
  {
    id: "inputSchema-no-additional-properties",
    claim: "every inputSchema refuses unknown properties",
    file: "src/mcp.ts",
    find: `    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    outputSchema: OUT_SPACES,`,
    replace: `    inputSchema: { type: "object", properties: {} }, // planted: additionalProperties dropped
    outputSchema: OUT_SPACES,`,
    test: "tests/node/featmcp2-schema.test.ts",
    expect: "does not refuse unknown properties",
  },
  {
    id: "refusal-as-jsonrpc-error",
    claim: "a member's refusal is a tool result with isError, not a JSON-RPC error",
    file: "src/mcp.ts",
    find: `  if (isError) {
    return json(
      200,
      { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: textBody }], isError: true } },
      { "cache-control": "no-store" },
    );
  }`,
    replace: `  if (isError) return rpcError(-32000, textBody, id); // planted: a refusal as a protocol error`,
    test: "tests/node/featmcp2-protocol.test.ts",
    expect: "a refusal was returned as a JSON-RPC error",
  },
  {
    id: "notification-with-body",
    claim: "a notification gets HTTP 202 with no body",
    file: "src/mcp.ts",
    find: `  if (!hasId || method.startsWith("notifications/")) {
    return new Response(null, { status: 202, headers: { "cache-control": "no-store" } });
  }`,
    replace: `  if (!hasId || method.startsWith("notifications/")) { return json(200, { jsonrpc: "2.0", id: null, result: {} }, { "cache-control": "no-store" }); } // planted: a body for a notification`,
    test: "tests/node/featmcp2-protocol.test.ts",
    expect: "notifications get HTTP 202 with no body",
  },
  {
    id: "write-not-logged",
    claim: "every write tool call writes exactly one log row",
    file: "src/mcp.ts",
    find: `  if (tool.permission === "write") await logCall(ctx, tool.name, spaceId, outcomeClass(outcome.status));`,
    replace: `  if (false && tool.permission === "write") await logCall(ctx, tool.name, spaceId, outcomeClass(outcome.status)); // planted: the write is not logged`,
    test: "tests/node/featmcp2-secrets.test.ts",
    expect: "did not write exactly one log row",
  },
  {
    id: "refused-logged-ok",
    claim: "a failed action is logged refused or error, never ok",
    file: "src/mcp.ts",
    find: `  if (status < 400) return "ok";
  if (status < 500) return "refused";
  return "error";`,
    replace: `  return "ok"; // planted: every outcome is ok`,
    test: "tests/node/featmcp2-secrets.test.ts",
    expect: "a refused route action was logged ok",
  },
  {
    id: "token-echoed-in-error",
    claim: "no error ever contains a token",
    file: "src/mcp.ts",
    find: `    .replace(/ol_[A-Za-z0-9_-]{8,}/g, "[redacted]")`,
    replace: `    .replace(/never-match-this-placeholder/g, "[redacted]") // planted: tokens are not scrubbed`,
    test: "tests/node/featmcp2-secrets.test.ts",
    expect: "contained a token",
  },
];

/**
 * Copy the repository, plant one defect, and run one test file. Returns what happened.
 * @param {{ file: string, find: string, replace: string, test: string }} plant
 */
function runPlant(plant) {
  const copy = mkdtempSync(join(tmpdir(), "featmcp2-plant-"));
  cpSync(ROOT, copy, {
    recursive: true,
    filter: (source) =>
      !source.endsWith("/.git") && !source.includes("/.git/") && !source.includes("node_modules") && !source.includes("docs/evidence"),
  });
  try {
    symlinkSync(join(ROOT, "node_modules"), join(copy, "node_modules"));

    const path = join(copy, plant.file);
    const source = readFileSync(path, "utf8");
    if (!source.includes(plant.find)) {
      return { ok: false, reason: `the plant's anchor is not in ${plant.file} any more`, output: "" };
    }
    writeFileSync(path, source.replace(plant.find, plant.replace));

    const run = spawnSync("node", ["--test", plant.test], { cwd: copy, encoding: "utf8", timeout: 180_000 });
    const output = `${run.stdout ?? ""}\n${run.stderr ?? ""}`;
    // A planted defect is "caught" when the run fails AND the test it was aimed at is the one
    // that failed: a copy that broke for another reason must not count.
    const failed = run.status !== 0;
    const named = output.includes(plant.expect);
    return { ok: failed && named, reason: failed ? (named ? "caught" : "failed, but not the named test") : "the test still passed", output };
  } finally {
    if (!KEEP) rmSync(copy, { recursive: true, force: true });
  }
}

/** The control: the same tree, unplanted, must pass the same test files. */
function control() {
  const run = spawnSync(
    "node",
    [
      "--test",
      "tests/node/featmcp2-parity.test.ts",
      "tests/node/featmcp2-schema.test.ts",
      "tests/node/featmcp2-permission.test.ts",
      "tests/node/featmcp2-scope.test.ts",
      "tests/node/featmcp2-protocol.test.ts",
      "tests/node/featmcp2-writes.test.ts",
      "tests/node/featmcp2-secrets.test.ts",
    ],
    { cwd: ROOT, encoding: "utf8", timeout: 300_000 },
  );
  return { ok: run.status === 0, output: `${run.stdout ?? ""}\n${run.stderr ?? ""}` };
}

const lines = [
  "Planted-failure proofs for FEAT-MCP2 (the agent endpoint, extended; D18a).",
  "Each plant is one defect a rule exists to catch; the unplanted control runs first.",
  "",
];

console.log(lines[0]);
const controlRun = control();
lines.push(`CONTROL  ${controlRun.ok ? "PASS" : "FAIL"}  the lane's seven test files, unplanted`);
console.log(lines.at(-1));
if (!controlRun.ok) {
  console.error(controlRun.output.slice(-2000));
  process.exitCode = 1;
}

let caught = 0;
for (const plant of PLANTS) {
  const result = runPlant(plant);
  if (result.ok) caught += 1;
  const line = `${result.ok ? "CAUGHT" : "MISSED"}  ${plant.id.padEnd(32)} ${plant.claim}`;
  lines.push(line);
  console.log(line);
  if (!result.ok) {
    lines.push(`        ${result.reason}`);
    console.log(`        ${result.reason}`);
    console.log(result.output.split("\n").filter((row) => row.includes("not ok") || row.includes("✖")).slice(0, 4).join("\n"));
  }
}

lines.push("");
lines.push(`RESULT: ${caught} of ${PLANTS.length} planted defects caught.`);
console.log(`\n${caught} of ${PLANTS.length} planted defects caught.`);

mkdirSync(EVIDENCE, { recursive: true });
writeFileSync(join(EVIDENCE, "planted-failures.txt"), `${lines.join("\n")}\n`);

if (caught !== PLANTS.length) process.exitCode = 1;
