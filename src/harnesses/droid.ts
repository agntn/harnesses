import { Harness } from "../harness.ts";

/** Factory Droid 1.31.0. The CLI's default autonomy level isn't a tool allowlist. */
export default class Droid extends Harness {
  readonly id = "droid";
  readonly name = "Factory Droid";
  readonly binaries = ["droid"];
  readonly capabilities = {
    mcp: true,
    vision: true,
    audio: false,
    video: false,
    tools: true,
    streaming: true,
  };
  readonly config: Harness["config"] = [
    { path: "~/.factory/settings.json", scope: "user", level: "official" },
    { path: "~/.factory/settings.local.json", scope: "user", level: "official" },
    { path: ".factory/settings.json", scope: "project", level: "official" },
    { path: ".factory/settings.local.json", scope: "project", level: "official" },
  ];
  readonly sessions: Harness["sessions"] = [
    {
      path: "~/.factory/sessions/<dash-encoded-cwd>/*.jsonl",
      scope: "data",
      platforms: ["linux"],
      level: "inferred",
    },
  ];
  readonly persistence: Harness["persistence"] = [
    { format: "JSON", level: "official", note: "Settings and local overrides." },
    { format: "JSONL", level: "inferred", note: "Session transcripts on Linux." },
  ];
  readonly instructions: Harness["instructions"] = [
    { path: "~/.factory/AGENTS.md", scope: "user", level: "official" },
    { path: "~/.agents/AGENTS.md", scope: "user", level: "official" },
    { path: "~/.agent/AGENTS.md", scope: "user", level: "official" },
    { path: "AGENTS.md", scope: "project", level: "official" },
    { path: "CLAUDE.md", scope: "project", level: "official" },
  ];
  readonly skills: Harness["skills"] = [
    { path: "~/.factory/skills/", scope: "user", level: "official" },
    { path: ".factory/skills/", scope: "project", level: "official" },
    { path: "~/.agents/skills/", scope: "user", level: "official" },
    { path: ".agents/skills/", scope: "project", level: "official" },
    { path: "~/.agent/skills/", scope: "user", level: "official" },
    { path: ".agent/skills/", scope: "project", level: "official" },
  ];
  readonly commands: Harness["commands"] = [
    { path: "~/.factory/commands/", scope: "user", level: "inferred" },
    { path: ".factory/commands/", scope: "project", level: "inferred" },
  ];
  readonly hooks: Harness["hooks"] = [
    { path: "~/.factory/hooks.json", scope: "user", level: "official" },
    { path: ".factory/hooks.json", scope: "project", level: "official" },
    ...this.config,
  ];
  readonly invocation: Harness["invocation"] = {
    args: ["exec", "--", "{prompt}"],
    jsonArgs: ["exec", "--output-format", "json", "--", "{prompt}"],
    level: "official",
    note: "Uses Droid's default autonomy. Even with --only-tools Read,Grep,Glob,LS, version 1.31.0 lists Script and WaitForScript as allowed.",
  };
  readonly detection = { envVars: [], projectMarkers: [".factory"] };
}
