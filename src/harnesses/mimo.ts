import { isAbsolute, join } from "node:path";
import type { Harness } from "../harness.ts";
import type { EnvOverride, PathCategory } from "../types.ts";
import { XdgHarness } from "../xdg-harness.ts";

const configPaths: PathCategory[] = ["config", "instructions", "skills", "commands"];

/** MiMoCode calls the binary `mimo` but keeps both XDG directories under `mimocode`. */
export default class Mimo extends XdgHarness {
  readonly id = "mimo";
  readonly name = "MiMoCode";
  readonly binaries = ["mimo"];
  readonly capabilities = {
    mcp: true,
    vision: true,
    audio: false,
    video: false,
    tools: true,
    streaming: true,
  };
  override readonly envOverrides: EnvOverride[] = [
    {
      variable: "MIMOCODE_HOME",
      path: "~/.config/mimocode",
      scope: "user",
      level: "official",
      relocates: configPaths,
      note: "Uses the config subdirectory instead of XDG_CONFIG_HOME/mimocode.",
    },
    {
      variable: "MIMOCODE_HOME",
      path: "~/.local/share/mimocode",
      scope: "data",
      level: "official",
      relocates: ["sessions"],
      note: "Uses the data subdirectory instead of XDG_DATA_HOME/mimocode.",
    },
    {
      variable: "XDG_CONFIG_HOME",
      path: "~/.config",
      scope: "user",
      level: "official",
      relocates: configPaths,
    },
    {
      variable: "XDG_DATA_HOME",
      path: "~/.local/share",
      scope: "data",
      level: "official",
      relocates: ["sessions"],
    },
  ];

  protected override overrideRoot(
    entry: Readonly<Pick<EnvOverride, "variable" | "scope">>,
  ): string | undefined {
    const root = super.overrideRoot(entry);
    if (!root || entry.variable !== "MIMOCODE_HOME") return root;
    if (!isAbsolute(root)) throw new Error("MIMOCODE_HOME must be an absolute path");
    return join(root, entry.scope === "data" ? "data" : "config");
  }

  readonly config: Harness["config"] = [
    { path: "~/.config/mimocode/mimocode.jsonc", scope: "user", level: "official" },
    { path: "~/.config/mimocode/mimocode.json", scope: "user", level: "official" },
    { path: "mimocode.jsonc", scope: "project", level: "official" },
    { path: "mimocode.json", scope: "project", level: "official" },
    { path: ".mimocode/mimocode.jsonc", scope: "project", level: "official" },
    { path: ".mimocode/mimocode.json", scope: "project", level: "official" },
  ];
  readonly sessions: Harness["sessions"] = [
    { path: "~/.local/share/mimocode/mimocode.db", scope: "data", level: "official" },
  ];
  readonly persistence: Harness["persistence"] = [
    { format: "JSON/JSONC", level: "official", note: "Configuration files." },
    { format: "SQLite", level: "official", note: "Sessions and messages." },
  ];
  override readonly agentsFile = "~/.config/mimocode/AGENTS.md";
  readonly instructions: Harness["instructions"] = [
    { path: this.agentsFile, scope: "user", level: "official" },
    { path: "AGENTS.md", scope: "project", level: "official" },
    { path: "CLAUDE.md", scope: "project", level: "official" },
    { path: "~/.claude/CLAUDE.md", scope: "user", level: "official" },
  ];
  override readonly skillsSyncTarget = {
    path: "~/.config/mimocode/skills/",
    scope: "user",
    level: "official",
  } as const;
  readonly skills: Harness["skills"] = [
    this.skillsSyncTarget,
    { path: "~/.config/mimocode/skill/", scope: "user", level: "official" },
    { path: ".mimocode/skills/", scope: "project", level: "official" },
    { path: ".mimocode/skill/", scope: "project", level: "official" },
    { path: "~/.mimocode/skills/", scope: "user", level: "official" },
    { path: "~/.mimocode/skill/", scope: "user", level: "official" },
    ...[".agents", ".claude", ".codex", ".opencode"].flatMap((dir) => [
      { path: `~/${dir}/skills/`, scope: "user", level: "official" } as const,
      { path: `${dir}/skills/`, scope: "project", level: "official" } as const,
    ]),
  ];
  readonly commands: Harness["commands"] = [
    { path: "~/.config/mimocode/commands/", scope: "user", level: "inferred" },
    { path: ".mimocode/commands/", scope: "project", level: "inferred" },
  ];
  readonly hooks: Harness["hooks"] = [];
  readonly invocation = null;
  readonly detection = {
    envVars: [],
    projectMarkers: [".mimocode", "mimocode.json", "mimocode.jsonc"],
  };
}
