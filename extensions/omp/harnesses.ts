import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { registerOmpTools, type OmpRenderers } from "@agntn/tools/omp";

import type * as HarnessToolList from "../../dist/tools.d.mts";
import {
  harnessToolNames,
  wrapCells,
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
 * Plain rows, since OMP 19.2 took `Text` away.
 *
 * @param draw - Text at a width.
 * @returns {{ render: (width: number) => string[] }} Rows cached per width.
 */
function rows(draw: (width: number) => string): { render: (width: number) => string[] } {
  let drawn = { width: Number.NaN, lines: [] as string[] };
  return {
    render(width: number) {
      if (drawn.width !== width) {
        const room = Math.max(1, Math.floor(width));
        drawn = {
          width,
          lines: draw(width)
            .split("\n")
            .flatMap((line) => wrapCells(line, room)),
        };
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
        return rows(() => renderToolCall({ tool, args, options }, theme));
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
    loadMode: "essential",
    renderers: Object.fromEntries(harnessToolNames.map((name) => [name, statusRenderers(name)])),
  });
}
