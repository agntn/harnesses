import { Harness } from "../harness.ts";

/** Qoder CLI 1.1.13. `--list-sessions` reads projects, not the similarly named logs. */
export default class Qoder extends Harness {
  readonly id = "qoder";
  readonly name = "Qoder CLI";
  readonly binaries = ["qodercli"];
  readonly capabilities = {
    mcp: true,
    vision: false,
    audio: false,
    video: false,
    tools: true,
    streaming: true,
  };
  readonly config: Harness["config"] = [
    { path: "~/.qoder/settings.json", scope: "user", level: "official" },
    { path: ".qoder/settings.json", scope: "project", level: "official" },
    { path: ".qoder/settings.local.json", scope: "project", level: "official" },
  ];
  readonly sessions: Harness["sessions"] = [
    {
      path: "~/.qoder/projects/<dash-encoded-cwd>/*.jsonl",
      scope: "data",
      platforms: ["linux"],
      level: "inferred",
    },
  ];
  readonly persistence: Harness["persistence"] = [
    { format: "JSON", level: "official", note: "User and project settings." },
    { format: "JSONL", level: "inferred", note: "Sessions by project on Linux." },
  ];
  readonly instructions: Harness["instructions"] = [
    { path: "~/.qoder/AGENTS.md", scope: "user", level: "inferred" },
    { path: "AGENTS.md", scope: "project", level: "inferred" },
  ];
  readonly skills: Harness["skills"] = [
    { path: "~/.qoder/skills/", scope: "user", level: "official" },
    { path: ".qoder/skills/", scope: "project", level: "official" },
    { path: "~/.agents/skills/", scope: "user", level: "inferred" },
    { path: ".agents/skills/", scope: "project", level: "inferred" },
  ];
  readonly commands: Harness["commands"] = [
    { path: "~/.qoder/commands/", scope: "user", level: "inferred" },
    { path: ".qoder/commands/", scope: "project", level: "inferred" },
  ];
  readonly hooks: Harness["hooks"] = [];
  readonly invocation = null;
  readonly detection = { envVars: [], projectMarkers: [".qoder"] };
}
