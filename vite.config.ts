import oxfmt from "@agntn/ox/oxfmt";
import oxlint from "@agntn/ox/oxlint";
import { defineConfig } from "vite-plus";

const [severity, options] = oxlint.rules["typescript/prefer-readonly-parameter-types"];

export default defineConfig({
  test: {
    globals: true,
    include: ["test/**/*.test.ts"],
  },
  fmt: { ...oxfmt, ignorePatterns: ["dist", "coverage", "docs"] },
  lint: {
    ...oxlint,
    rules: {
      ...oxlint.rules,
      /** Existing public and host DTOs stay mutable for source compatibility. */
      "typescript/prefer-readonly-parameter-types": [
        severity,
        {
          ...options,
          allow: [
            ...options.allow,
            {
              from: "file",
              name: [
                "AgentsConfig",
                "DryRun",
                "Harness",
                "HarnessInfoResult",
                "HarnessInvocation",
                "HarnessLocation",
                "HarnessStatus",
                "InvokeOptions",
                "InvokeResult",
                "ListModelsOptions",
                "McpConfigFile",
                "McpConfigListing",
                "McpServerConfig",
                "McpServerParams",
                "ModelsOptions",
                "ModelsOutcome",
                "RenderedToolResult",
                "RenderOptions",
                "ResolveOptions",
                "RunFailure",
                "RunOptions",
                "StatusTheme",
              ],
            },
            { from: "package", name: "ToolCallContext", package: "@agntn/tools" },
          ],
        },
      ],
    },
    ignorePatterns: ["dist", "coverage", "docs"],
  },
});
