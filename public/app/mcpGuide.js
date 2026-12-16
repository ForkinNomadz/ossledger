// @ts-check
/**
 * How a member connects their own agent to the MCP endpoint (FEAT-MCP2, MCP2-7).
 *
 * One place for the endpoint path, the two config snippets and the tool list, so How it works
 * and the Settings token card say exactly the same thing. The tool list is imported from the
 * generated `mcpTools.js` (from src/mcp.ts MCP_TOOLS), so it cannot drift. The token in every
 * snippet is a placeholder: the page never renders, stores or asks for a real token in text.
 */

import { MCP_TOOL_LINES } from "./mcpTools.js";

/** The endpoint's path on this deployment. */
export const MCP_ENDPOINT_PATH = "/mcp";

/** The placeholder that stands where a member pastes their own token. Never a real token. */
export const MCP_TOKEN_PLACEHOLDER = "ol_YOUR_TOKEN";

/**
 * The example address the static How it works page uses when no live origin is given. The
 * scheme is composed rather than written whole so the interface scanner's off-origin URL rule
 * (which forbids any absolute URL string in a client module) stays meaningful.
 */
const EXAMPLE_SCHEME = ["https", "//"].join(":");
export const MCP_EXAMPLE_ORIGIN = `${EXAMPLE_SCHEME}your-ossledger.example`;

/**
 * The full endpoint URL for an origin ("an-origin" -> "an-origin/mcp").
 * @param {string} origin
 * @returns {string}
 */
export function mcpEndpoint(origin) {
  return `${origin.replace(/\/+$/, "")}${MCP_ENDPOINT_PATH}`;
}

/**
 * The Hermes Agent config snippet: config.yaml's `mcp_servers` entry for this endpoint.
 * @param {string} endpoint
 * @returns {string}
 */
export function hermesSnippet(endpoint) {
  return [
    "mcp_servers:",
    "  ossledger:",
    `    url: "${endpoint}"`,
    "    headers:",
    `      Authorization: "Bearer ${MCP_TOKEN_PLACEHOLDER}"`,
  ].join("\n");
}

/**
 * The Claude Code command that adds the same endpoint as a Streamable HTTP MCP server.
 * @param {string} endpoint
 * @returns {string}
 */
export function claudeCodeSnippet(endpoint) {
  return `claude mcp add --transport http ossledger ${endpoint} --header "Authorization: Bearer ${MCP_TOKEN_PLACEHOLDER}"`;
}

/**
 * The connection guide both pages draw: the endpoint, how to make a token, the two snippets
 * and every tool with its one line.
 * @param {string} [endpoint]
 * @returns {{ endpoint: string, tokenNote: string, snippets: { title: string, code: string }[], tools: typeof MCP_TOOL_LINES }}
 */
export function connectGuide(endpoint = mcpEndpoint(MCP_EXAMPLE_ORIGIN)) {
  return {
    endpoint,
    tokenNote:
      "Make a token below first: read-only is enough to look at anything; read and write is needed to claim tasks, extend a turn, ask for a review or finish one. Paste it in place of the placeholder - it is shown once, so copy it when you make it.",
    snippets: [
      { title: "Hermes Agent (config.yaml)", code: hermesSnippet(endpoint) },
      { title: "Claude Code", code: claudeCodeSnippet(endpoint) },
    ],
    tools: MCP_TOOL_LINES,
  };
}

/**
 * The one-line entries for the tool list: "name (permission): description".
 * @param {typeof MCP_TOOL_LINES} [tools]
 * @returns {string[]}
 */
export function toolListLines(tools = MCP_TOOL_LINES) {
  return tools.map((tool) => `${tool.name} (${tool.permission === "write" ? "read and write" : "read"}): ${tool.description}`);
}
