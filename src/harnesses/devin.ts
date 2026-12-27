import type { Harness } from "../harness.ts";
import { XdgHarness } from "../xdg-harness.ts";

/** Devin CLI 3000.11.234: `skills paths`, `rules paths` and a local `list --format json`. */
export default class Devin extends XdgHarness {
  readonly id = "devin";
  readonly name = "Devin CLI";
  readonly binaries = ["devin"];
  readonly capabilities = {
    mcp: true,
    vision: false,
    audio: false,
    video: false,
    tools: true,
    streaming: false,
  };
  override readonly envOverrides: Harness["envOverrides"] = [
    {
      variable: "XDG_CONFIG_HOME",
      path: "~/.config",
      scope: "user",
      level: "inferred",
      relocates: ["config", "skills"],
    },
    {
      variable: "XDG_DATA_HOME",
      path: "~/.local/share",
      scope: "data",
      level: "inferred",
      relocates: ["sessions"],
    },
  ];
  readonly config: Harness["config"] = [
    { path: "~/.config/devin/config.json", scope: "user", platforms: ["linux"], level: "official" },
  ];
  readonly sessions: Harness["sessions"] = [
    {
      path: "~/.local/share/devin/cli/sessions.db",
      scope: "data",
      platforms: ["linux"],
      level: "inferred",
    },
  ];
  readonly persistence: Harness["persistence"] = [
    { format: "JSON", level: "official", note: "User configuration." },
    { format: "SQLite", level: "inferred", note: "Local session database on Linux." },
  ];
  readonly instructions: Harness["instructions"] = [
    { path: ".windsurf/rules/*.md", scope: "project", level: "official", note: "Always on." },
    { path: ".cursor/rules/*.md", scope: "project", level: "official", note: "Conditional rules." },
  ];
  readonly skills: Harness["skills"] = [
    { path: "~/.config/devin/skills/", scope: "user", platforms: ["linux"], level: "official" },
    { path: "~/.config/cognition/skills/", scope: "user", platforms: ["linux"], level: "official" },
    { path: "~/.agents/skills/", scope: "user", level: "official" },
    { path: ".devin/skills/", scope: "project", level: "official" },
    { path: ".cognition/skills/", scope: "project", level: "official" },
    { path: ".agents/skills/", scope: "project", level: "official" },
  ];
  readonly commands: Harness["commands"] = [];
  readonly hooks: Harness["hooks"] = [];
  override readonly mcpConfigs: Harness["mcpConfigs"] = [
    { path: "~/.config/devin/mcp_config.json", scope: "user" as const },
    { path: ".devin/mcp_config.json", scope: "project" as const },
    { path: ".devin/mcp_config.local.json", scope: "project" as const },
  ].map((entry) => ({
    ...entry,
    level: "inferred",
    format: "json",
    key: ["mcpServers"],
    dialect: "devin",
    readOnly: true,
  }));
  readonly invocation = null;
  readonly detection = { envVars: [], projectMarkers: [".devin/skills", ".cognition/skills"] };
}
