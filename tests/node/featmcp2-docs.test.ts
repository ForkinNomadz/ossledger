import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MCP_TOOLS } from "../../src/mcp.ts";
import { renderMcpToolsModule } from "../../scripts/gen_mcp_tools.mjs";
import { MCP_TOOL_LINES } from "../../public/app/mcpTools.js";
import {
  MCP_TOKEN_PLACEHOLDER,
  claudeCodeSnippet,
  connectGuide,
  hermesSnippet,
  mcpEndpoint,
  toolListLines,
} from "../../public/app/mcpGuide.js";
import { agentGuideLines, HOW_FACTS, HOW_SECTIONS, howStrings } from "../../public/app/howFacts.js";

/**
 * FEAT-MCP2 (MCP2-7): the member docs list every tool from MCP_TOOLS (so the list cannot drift)
 * and show how to connect an agent, with a placeholder token and never a real one.
 */

const ROOT = fileURLToPath(new URL("../../", import.meta.url).toString());
const ORIGIN = "https://ossledger.example";
const ENDPOINT = "https://ossledger.example/mcp";

test("MCP2-7: public/app/mcpTools.js is the generator's own output for MCP_TOOLS", () => {
  const committed = readFileSync(join(ROOT, "public", "app", "mcpTools.js"), "utf8");
  assert.equal(committed, renderMcpToolsModule(), "public/app/mcpTools.js is stale: run npm run gen:mcp-tools");
  assert.equal(MCP_TOOL_LINES.length, MCP_TOOLS.length, "the generated tool list and MCP_TOOLS differ in length");
  for (const [index, tool] of MCP_TOOLS.entries()) {
    const line = MCP_TOOL_LINES[index]!;
    assert.equal(line.name, tool.name);
    assert.equal(line.permission, tool.permission);
    assert.equal(line.description, tool.description);
  }
});

test("MCP2-7: the connection guide has the endpoint, both snippets and every tool one line each", () => {
  const guide = connectGuide(ENDPOINT);
  assert.equal(guide.endpoint, ENDPOINT);
  assert.ok(guide.tokenNote.includes("read") && guide.tokenNote.includes("read and write"));
  assert.equal(guide.tools.length, MCP_TOOLS.length);
  assert.equal(mcpEndpoint(`${ORIGIN}/`), ENDPOINT, "a trailing slash doubled");

  const hermes = hermesSnippet(ENDPOINT);
  assert.ok(hermes.includes("mcp_servers:"), "the Hermes snippet is not a config.yaml mcp_servers block");
  assert.ok(hermes.includes(`url: "${ENDPOINT}"`), "the Hermes snippet does not carry the endpoint");
  assert.ok(hermes.includes(`Authorization: "Bearer ${MCP_TOKEN_PLACEHOLDER}"`), "the Hermes snippet has no placeholder bearer token");

  const claude = claudeCodeSnippet(ENDPOINT);
  assert.ok(claude.startsWith("claude mcp add --transport http ossledger "), "the Claude Code snippet is not the add command");
  assert.ok(claude.includes(ENDPOINT));
  assert.ok(claude.includes(`Authorization: Bearer ${MCP_TOKEN_PLACEHOLDER}`));

  const lines = toolListLines();
  assert.equal(lines.length, MCP_TOOLS.length, "one line per tool, no more, no fewer");
  for (const tool of MCP_TOOLS) {
    const line = lines.find((entry) => entry.startsWith(`${tool.name} (`));
    assert.ok(line !== undefined, `${tool.name} has no line in the tool list`);
    assert.ok(line.includes(tool.description), `${tool.name}'s line does not carry its MCP_TOOLS description`);
    assert.equal(tool.description.match(/\.(?:\s|$)/g)?.length, 1, `${tool.name}'s line is not one sentence`);
  }
});

test("MCP2-7: How it works shows the guide and the tool list, with a placeholder and never a real token", () => {
  const section = HOW_SECTIONS.find((entry) => entry.id === "agent");
  assert.ok(section !== undefined, "How it works has no agent section");
  const prose = section.body(HOW_FACTS).join("\n");
  assert.ok(prose.includes("/mcp"), "How it works' agent section does not mention the endpoint path");
  assert.ok(prose.includes("guide below"), "How it works' agent section does not point at its connection guide");
  const how = readFileSync(join(ROOT, "public", "app", "pages", "how.js"), "utf8");
  assert.ok(how.includes("agentGuideLines"), "how.js no longer draws the agent connection guide");
  assert.ok(how.includes("data-agent-guide"), "how.js no longer marks the connection guide");

  const lines = agentGuideLines(ENDPOINT);
  const text = lines.join("\n");
  assert.ok(text.includes(ENDPOINT), "the guide does not show the endpoint");
  assert.ok(text.includes("/mcp"));
  assert.ok(text.includes("mcp_servers:"), "the guide has no Hermes snippet");
  assert.ok(text.includes("claude mcp add --transport http ossledger"), "the guide has no Claude Code snippet");
  assert.ok(text.includes(MCP_TOKEN_PLACEHOLDER), "the guide does not show the placeholder token");
  for (const tool of MCP_TOOLS) {
    assert.ok(text.includes(tool.name), `the guide omits the tool ${tool.name}`);
    assert.ok(text.includes(tool.description), `the guide omits ${tool.name}'s one-line description`);
  }
  // The static page (no origin) uses the example address; the live page passes its own.
  const fallback = agentGuideLines().join("\n");
  assert.ok(fallback.includes("your-ossledger.example/mcp"));
  assert.ok(!fallback.includes(ENDPOINT));
  // Never a real token: nothing that looks like a freshly generated ol_ token (32 hex chars).
  for (const line of [...lines, ...howStrings()]) {
    assert.ok(!/ol_[A-Za-z0-9]{20,}/.test(line), `a real-looking token appears in the member docs: ${line.slice(0, 80)}`);
  }
});

test("MCP2-7: the Settings token card renders the guide and the call log, and main passes the calls through", () => {
  const settings = readFileSync(join(ROOT, "public", "app", "pages", "settings.js"), "utf8");
  for (const needle of ["connectGuide", "toolListLines", "data-agent-guide", "data-call-log", "Recent agent actions", "agoLabel"]) {
    assert.ok(settings.includes(needle), `settings.js no longer carries ${needle}`);
  }
  const main = readFileSync(join(ROOT, "public", "app", "main.js"), "utf8");
  assert.ok(main.includes("tokens.recent_calls"), "main.js does not pass the token's recent calls to Settings");
  const api = readFileSync(join(ROOT, "public", "app", "api.js"), "utf8");
  assert.ok(api.includes("/api/v1/settings/tokens"), "the token read is gone from the API client");
});
