/** Types for public/app/mcpGuide.js. */
import type { McpToolLine } from "./mcpTools.js";

export declare const MCP_ENDPOINT_PATH: string;
export declare const MCP_TOKEN_PLACEHOLDER: string;
export declare const MCP_EXAMPLE_ORIGIN: string;
export declare function mcpEndpoint(origin: string): string;
export declare function hermesSnippet(endpoint: string): string;
export declare function claudeCodeSnippet(endpoint: string): string;
export declare function connectGuide(endpoint?: string): {
  endpoint: string;
  tokenNote: string;
  snippets: { title: string; code: string }[];
  tools: McpToolLine[];
};
export declare function toolListLines(tools?: McpToolLine[]): string[];
