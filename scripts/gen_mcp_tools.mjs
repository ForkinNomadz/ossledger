#!/usr/bin/env node
/**
 * Generate public/app/mcpTools.js from src/mcp.ts MCP_TOOLS.
 *
 * "How it works" and the Settings token card list every tool with one line each, and the list
 * must come from MCP_TOOLS rather than being typed twice (FEAT-MCP2, MCP2-7). This script is the
 * generator; tests/node/featmcp2-docs.test.ts re-renders the module and fails if the committed
 * file differs, so the list cannot drift.
 *
 *   node scripts/gen_mcp_tools.mjs           # write public/app/mcpTools.js
 *   node scripts/gen_mcp_tools.mjs --check   # exit 1 if the file is stale
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MCP_TOOLS } from "../src/mcp.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url).toString());
const TARGET = join(ROOT, "public", "app", "mcpTools.js");

/** The whole generated module, as text. Pure, so the test can compare without writing. */
export function renderMcpToolsModule(tools = MCP_TOOLS) {
  const rows = tools.map((tool) => {
    return `  { name: ${JSON.stringify(tool.name)}, permission: ${JSON.stringify(tool.permission)}, description: ${JSON.stringify(tool.description)} },`;
  });
  return [
    "// @ts-check",
    "/**",
    " * GENERATED FILE - do not edit by hand.",
    " * Source: src/mcp.ts MCP_TOOLS. Regenerate with: npm run gen:mcp-tools",
    " *",
    " * One line per agent tool: its name, whether it needs a read or read-write token, and the",
    " * one-sentence description MCP_TOOLS gives it. How it works and the Settings token card read",
    " * this list, so the member docs cannot name a tool the endpoint does not have.",
    " */",
    "/** @type {{ name: string, permission: \"read\" | \"write\", description: string }[]} */",
    "export const MCP_TOOL_LINES = [",
    ...rows,
    "];",
    "",
  ].join("\n");
}

const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  const content = renderMcpToolsModule();
  if (process.argv.includes("--check")) {
    const current = readFileSync(TARGET, "utf8");
    if (current !== content) {
      console.error("public/app/mcpTools.js is stale: run npm run gen:mcp-tools");
      process.exit(1);
    }
    console.log("public/app/mcpTools.js is current");
  } else {
    writeFileSync(TARGET, content);
    const lines = MCP_TOOLS.length;
    console.log(`wrote public/app/mcpTools.js (${lines} tools)`);
  }
}
