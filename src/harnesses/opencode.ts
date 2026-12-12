import { join } from "node:path";
import { Harness } from "../harness.ts";
import { resolvePathTemplate } from "../resolve.ts";
import type { AvailableModel, PathCandidate, ResolveOptions } from "../types.ts";

/**
 * Splits each `opencode models` or `kilo models` row at its first slash.
 *
 * @param stdout - Native model-listing output.
 * @param harness - Harness name for the error message.
 * @returns {AvailableModel[]} The listed models.
 */
export function parseOpenCodeModels(stdout: string, harness: string): AvailableModel[] {
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const slash = line.indexOf("/");
      if (slash < 1 || slash === line.length - 1 || /\s/.test(line))
        throw new Error(`Unexpected ${harness} model-list row: ${JSON.stringify(line)}`);
      return { provider: line.slice(0, slash), id: line.slice(slash + 1) };
    });
}

export default class OpenCode extends Harness {
  readonly id = "opencode";
  readonly name = "OpenCode CLI";
  readonly binaries = ["opencode"];
  readonly capabilities = {
    mcp: true,
    vision: true,
    audio: false,
    video: false,
    tools: true,
    streaming: true,
  };
  override readonly envOverrides: Harness["envOverrides"] = [
    {
      variable: "XDG_CONFIG_HOME",
      path: "~/.config",
      scope: "user",
      level: "official",
      relocates: ["config", "instructions", "skills", "commands", "promptTemplates"],
    },
    {
      variable: "XDG_DATA_HOME",
      path: "~/.local/share",
      scope: "data",
      level: "official",
      relocates: ["sessions"],
    },
  ];

  override resolveCandidates<T extends PathCandidate>(
    entries: readonly T[],
    options: ResolveOptions = {},
  ): T[] {
    const resolved = super.resolveCandidates(entries, options);
    for (const entry of resolved) {
      for (const { variable, path } of this.envOverrides) {
        const root = process.env[variable];
        if (!root) continue;
        const prefix = `${resolvePathTemplate(path, options)}/`;
        if (!entry.path.startsWith(prefix)) continue;
        entry.path = join(root, entry.path.slice(prefix.length));
        break;
      }
    }
    return resolved;
  }

  readonly config: Harness["config"] = [
    {
      path: "~/.config/opencode/opencode.jsonc",
      scope: "user",
      level: "official",
      note: "XDG-based, same path on all platforms.",
    },
    {
      path: "~/.config/opencode/opencode.json",
      scope: "user",
      level: "official",
    },
    {
      path: "opencode.jsonc",
      scope: "project",
      level: "official",
    },
    {
      path: "opencode.json",
      scope: "project",
      level: "official",
    },
    {
      path: ".opencode/opencode.jsonc",
      scope: "project",
      level: "official",
    },
    {
      path: ".opencode/opencode.json",
      scope: "project",
      level: "official",
    },
  ];
  readonly sessions: Harness["sessions"] = [
    {
      path: "~/.local/share/opencode/opencode.db",
      scope: "data",
      level: "official",
      note: "SQLite database with sessions, messages, and parts. XDG-based, same path on all platforms.",
    },
  ];
  readonly persistence: Harness["persistence"] = [
    { format: "JSON/JSONC", level: "official", note: "Config files." },
    {
      format: "SQLite",
      level: "official",
      note: "Session and message storage via Drizzle ORM.",
    },
  ];
  readonly instructions: Harness["instructions"] = [
    { path: "AGENTS.md", scope: "project", level: "official" },
    {
      path: "CLAUDE.md",
      scope: "project",
      level: "official",
      note: "Supported for Claude Code compatibility.",
    },
    {
      path: "~/.config/opencode/AGENTS.md",
      scope: "user",
      level: "official",
      note: "Global user-level instructions.",
    },
  ];
  readonly skills: Harness["skills"] = [
    { path: ".opencode/skills/", scope: "project", level: "official" },
    {
      path: ".claude/skills/",
      scope: "project",
      level: "official",
      note: "Claude Code compatible.",
    },
    { path: ".agents/skills/", scope: "project", level: "official" },
    { path: "~/.config/opencode/skills/", scope: "user", level: "official" },
    {
      path: "~/.claude/skills/",
      scope: "user",
      level: "official",
      note: "Claude Code compatible.",
    },
    { path: "~/.agents/skills/", scope: "user", level: "official" },
  ];
  override readonly skillsSyncTarget: Harness["skillsSyncTarget"] = {
    path: "~/.config/opencode/skills/",
    scope: "user",
    level: "official",
    note: "OpenCode also scans ~/.claude/skills/ and ~/.agents/skills/; skill names must be unique across them.",
  };
  readonly commands: Harness["commands"] = [
    {
      path: ".opencode/commands/",
      scope: "project",
      level: "official",
      note: "Markdown prompt commands; also configurable through command entries in opencode.json.",
    },
    {
      path: "~/.config/opencode/commands/",
      scope: "user",
      level: "official",
      note: "Global Markdown prompt commands.",
    },
  ];
  override readonly promptTemplates = this.commands;
  override readonly promptTemplateSyncTarget: Harness["promptTemplateSyncTarget"] = {
    path: "~/.config/opencode/commands/",
    scope: "user",
    level: "official",
    format: "markdown",
  };
  readonly hooks: Harness["hooks"] = [];
  readonly invocation: Harness["invocation"] = {
    args: ["run", "{prompt}"],
    jsonArgs: ["run", "--format", "json", "{prompt}"],
    modelArgs: ["--model", "{model}"],
    level: "official",
  };
  override readonly modelListing: Harness["modelListing"] = {
    args: ["models"],
    level: "official",
    note: "Prints provider/model per line for providers with credentials, plus OpenCode's free models. A run takes an optional #variant after the id.",
  };
  override readonly mcpConfigs: Harness["mcpConfigs"] = [
    {
      path: "~/.config/opencode/opencode.json",
      scope: "user",
      level: "official",
      format: "json",
      key: ["mcp"],
      dialect: "opencode",
      note: "opencode mcp add writes to the first of opencode.json and opencode.jsonc that exists, and so does sync. It clears its servers from the other.",
    },
    {
      path: "~/.config/opencode/opencode.jsonc",
      scope: "user",
      level: "official",
      format: "jsonc",
      key: ["mcp"],
      dialect: "opencode",
    },
    {
      path: "opencode.json",
      scope: "project",
      level: "official",
      format: "json",
      key: ["mcp"],
      dialect: "opencode",
    },
  ];
  override readonly agentsFile = "~/.config/opencode/AGENTS.md";
  readonly detection = {
    envVars: ["OPENCODE", "OPENCODE_SESSION_ID"],
    projectMarkers: [".opencode", "opencode.jsonc", "opencode.json"],
  };

  protected override parseModelListingOutput(stdout: string): AvailableModel[] {
    return parseOpenCodeModels(stdout, "OpenCode");
  }
}
