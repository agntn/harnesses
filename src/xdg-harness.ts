import { join } from "node:path";
import { Harness } from "./harness.ts";
import { resolvePathTemplate } from "./resolve.ts";
import type { EnvOverride, PathCandidate, ResolveOptions } from "./types.ts";

/** Only paths below a declared XDG root move. Shared ~/.agents skills stay put. */
export abstract class XdgHarness extends Harness {
  protected overrideRoot(
    entry: Readonly<Pick<EnvOverride, "variable" | "scope">>,
  ): string | undefined {
    return process.env[entry.variable];
  }

  override resolveCandidates<T extends PathCandidate>(
    entries: readonly T[],
    options: ResolveOptions = {},
  ): T[] {
    const resolved = super.resolveCandidates(entries, options);
    for (const entry of resolved) {
      for (const override of this.envOverrides) {
        const root = this.overrideRoot(override);
        if (!root) continue;
        const prefix = `${resolvePathTemplate(override.path, options)}/`;
        if (!entry.path.startsWith(prefix)) continue;
        entry.path = join(root, entry.path.slice(prefix.length));
        break;
      }
    }
    return resolved;
  }
}
