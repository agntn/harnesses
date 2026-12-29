import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import {
  registerOmpTools,
  terminalRows,
  type OmpRenderers,
  type TerminalRows,
} from "@agntn/tools/omp";

import type * as HarnessToolList from "../../dist/tools.d.mts";
import {
  harnessToolNames,
  type HarnessToolName,
  type RenderedToolResult,
  type RenderOptions,
  renderToolCall,
  renderToolResult,
  type StatusTheme,
} from "../shared/tui.ts";

/**
 * The same definitions MCP serves. Both specifiers stay literal on purpose:
 * OMP's compiled loader rewrites bare dependencies only for imports it can
 * see statically.
 *
 * @returns {Promise<typeof HarnessToolList>} The shared tool list module.
 */
async function loadTools(): Promise<typeof HarnessToolList> {
  const sourceModulePath = fileURLToPath(new URL("../../src/tools.ts", import.meta.url));
  return existsSync(sourceModulePath)
    ? ((await import("../../src/tools.ts")) as unknown as typeof HarnessToolList)
    : ((await import("../../dist/tools.mjs")) as typeof HarnessToolList);
}

/**
 * Expanded answers reserve two cells for the indent, so a resize needs a fresh draw.
 *
 * @param draw - Text at a width.
 * @returns {TerminalRows} Rows cached per width.
 */
function rows(draw: (width: number) => string): TerminalRows {
  let drawn: { width: number; lines: readonly string[] } | undefined;
  return {
    render(width: number) {
      const room = Math.max(1, Math.floor(width));
      if (drawn?.width !== room) {
        drawn = { width: room, lines: terminalRows(draw(room)).render(room) };
      }
      return drawn.lines;
    },
  };
}

export default async function harnessesExtension(pi: ExtensionAPI): Promise<void> {
  pi.setLabel("Harnesses");

  function statusRenderers(tool: HarnessToolName): OmpRenderers {
    return {
      renderCall(args: unknown, options: RenderOptions, theme: StatusTheme) {
        return terminalRows(renderToolCall({ tool, args, options }, theme));
      },
      renderResult(result: RenderedToolResult, options: RenderOptions, theme: StatusTheme) {
        return rows((width) =>
          renderToolResult(
            {
              tool,
              result,
              isError: result.isError === true,
              options: { ...options, viewportWidth: width },
            },
            theme,
          ),
        );
      },
    };
  }

  const { harnessesTools } = await loadTools();
  registerOmpTools(pi, harnessesTools, {
    renderers: Object.fromEntries(harnessToolNames.map((name) => [name, statusRenderers(name)])),
  });
}
