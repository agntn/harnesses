import { defineTool, Type } from "@agntn/tools";
import type { McpServerParams } from "../tool-operations.ts";
import { harnessToolSchemas } from "../tool-schemas.ts";
import { refusal } from "./output.ts";

const { properties } = harnessToolSchemas().mcpAdd;

/**
 * @param pairs - `KEY=VALUE` words, each with a key.
 * @returns {Record<string, string>} The variables, split on the first `=`.
 */
function parseEnv(pairs: readonly string[]): Record<string, string> {
  return Object.fromEntries(
    pairs.map((pair) => {
      const split = pair.indexOf("=");
      return [pair.slice(0, split), pair.slice(split + 1)];
    }),
  );
}

/** The tool's schema, with `--env` as `KEY=VALUE` words a shell can type. */
export default defineTool({
  name: "harnesses_mcp_add",
  title: "Add MCP Server",
  description: "Add or replace one MCP server in a harness config",
  effect: "destructive",
  idempotent: true,
  input: Type.Object(
    {
      ...properties,
      env: Type.Optional(
        Type.Array(Type.String(), {
          description: "Environment variable for a stdio server, as KEY=VALUE",
          maxItems: 64,
        }),
      ),
    },
    { additionalProperties: false },
  ),
  cli: { command: "mcp-servers add", positional: ["id", "name"], plain: ["id", "name"] },
  async execute(input) {
    const { id, scope, env, ...server } = input;
    const keyless = env?.find((pair) => pair.indexOf("=") < 1);
    if (keyless !== undefined) {
      return refusal(`--env takes KEY=VALUE, not ${JSON.stringify(keyless)}`);
    }
    const { mcpAdd } = await import("../tool-operations.ts");
    return mcpAdd(
      id,
      {
        ...(server satisfies Omit<McpServerParams, "env">),
        ...(env ? { env: parseEnv(env) } : {}),
      },
      scope,
    );
  },
});
