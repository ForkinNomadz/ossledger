import Ajv from "ajv";
import { MCP_TOOLS } from "../../src/mcp.ts";

/**
 * FEAT-MCP2: output-schema validation with ajv (a devDependency, pinned), shared by the lane's
 * tests. Every successful tool result's `structuredContent` must validate against the tool's
 * own `outputSchema` - the same schema `tools/list` hands a real client.
 */

const ajv = new Ajv({ strict: false, allErrors: true });

/** Throws with ajv's own errors when `value` does not validate against the tool's outputSchema. */
export function assertValidOutput(toolName: string, value: unknown): void {
  const tool = MCP_TOOLS.find((entry) => entry.name === toolName);
  if (tool === undefined) throw new Error(`no tool named ${toolName}`);
  const validate = ajv.compile(tool.outputSchema);
  if (!validate(value)) {
    throw new Error(
      `structuredContent for ${toolName} does not validate against its outputSchema: ` +
        `${ajv.errorsText(validate.errors)}; value: ${JSON.stringify(value).slice(0, 600)}`,
    );
  }
}
