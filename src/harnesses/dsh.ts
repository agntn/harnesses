import { execFileSync } from "node:child_process";
import { anyOnPath, Harness, type HarnessProbe, versionOutput } from "../harness.ts";

/** A bare version. Dancer's shell, also called `dsh`, prints a banner instead. */
const DSH_VERSION = /^v?(\d+\.\d+\.\d+(?:-[\w.]+)?)\s*$/u;

/**
 * @param output - What `dsh --version` printed.
 * @returns {string | null} The version, or null for another `dsh`.
 */
function dshVersion(output: string): string | null {
  return DSH_VERSION.exec(output)?.[1] ?? null;
}

export default class Dsh extends Harness {
  readonly id = "dsh";
  readonly name = "DeepSeek Harness";
  readonly binaries = ["dsh"];

  /**
   * A `dsh` without a bare version is someone else's. Windows' `dsh.cmd` won't run unshelled.
   *
   * @returns {boolean} Whether the `dsh` on PATH is DeepSeek Harness.
   */
  override isInstalled(): boolean {
    if (!super.isInstalled()) return false;
    return process.platform === "win32" || this.version !== null;
  }

  override get version(): string | null {
    try {
      const output = execFileSync(this.binaries[0] ?? "dsh", ["--version"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 5000,
      });
      return dshVersion(output);
    } catch {
      return null;
    }
  }

  /**
   * One `--version` serves both answers.
   *
   * @returns {Promise<HarnessProbe>} Install state and the DSH version.
   */
  override async probe(): Promise<HarnessProbe> {
    if (!(await anyOnPath(this.binaries))) return { installed: false, version: null };
    if (process.platform === "win32") return { installed: true, version: this.version };
    const output = await versionOutput(this.binaries[0] ?? "dsh");
    const version = output === null ? null : dshVersion(output);
    return { installed: version !== null, version };
  }

  readonly capabilities = {
    mcp: true,
    vision: true,
    audio: false,
    video: false,
    tools: true,
    streaming: true,
  };
  readonly config: Harness["config"] = [
    {
      path: "~/.dsh/cordis.patch.yml",
      scope: "user",
      level: "official",
      note: "Home patch layer, applied over every profile's own. ~/.dsh on Windows too, and DSH_HOME moves the whole home.",
    },
    {
      path: "~/.dsh/profiles/<profile>/cordis.patch.yml",
      scope: "user",
      level: "official",
      note: "Your layer for one profile, such as web or headless. In the web profile, MCP servers sit here under config.servers of the mcp-manager entry. Edit this file, not cordis.yml beside it.",
    },
    {
      path: "~/.dsh/profiles/<profile>/package.json",
      scope: "user",
      level: "official",
      note: "dsh.profile.bundles lists the plugin bundles the profile boots. dsh plugin installs into it.",
    },
    {
      path: "~/.dsh/.credentials.yaml",
      scope: "user",
      level: "official",
      note: "Keys and sign-ins saved from the GUI, under refs. A stored entry beats an exported variable.",
    },
    {
      path: "~/.dsh/.env",
      scope: "user",
      level: "official",
      note: "Last fallback for API keys, after the environment and the cwd's .env.",
    },
  ];
  readonly sessions: Harness["sessions"] = [
    {
      path: "~/.dsh/sessions/--<dash-encoded-cwd>--/<session-id>/",
      scope: "data",
      level: "official",
      note: "One append-only session.vN.jsonl.zstd log per format generation, the highest N current. Zstandard unless compression is none.",
    },
    {
      path: "~/.dsh/storages/",
      scope: "data",
      level: "official",
      note: "JSON storage domains beside the logs, the session projection cache among them.",
    },
  ];
  readonly persistence: Harness["persistence"] = [
    { format: "JSONL", level: "official", note: "Session logs, Zstandard-compressed by default." },
    { format: "YAML", level: "official", note: "cordis.patch.yml layers and .credentials.yaml." },
    { format: "JSON", level: "official", note: "Profile package.json files and storage domains." },
  ];
  readonly instructions: Harness["instructions"] = [
    {
      path: "AGENTS.md",
      scope: "project",
      level: "official",
      note: "Every one from the git root down to the session cwd, broadest first.",
    },
    {
      path: "CLAUDE.md",
      scope: "project",
      level: "official",
      note: "Read beside AGENTS.md. A copy with the same content renders once.",
    },
    {
      path: "AGENTS.local.md",
      scope: "project",
      level: "official",
      note: "Local overlay after the base files. CLAUDE.local.md works the same way.",
    },
    {
      path: "~/.dsh/AGENTS.md",
      scope: "user",
      level: "official",
      note: "User-global chain, read before ~/.agents/AGENTS.md.",
    },
    {
      path: "~/.agents/AGENTS.md",
      scope: "user",
      level: "official",
      note: "Shared agents root, read second. A copy of ~/.dsh/AGENTS.md collapses behind it.",
    },
  ];
  readonly skills: Harness["skills"] = [
    { path: ".dsh/skills/", scope: "project", level: "official", note: "Highest rank of all." },
    { path: ".agents/skills/", scope: "project", level: "official" },
    {
      path: "~/.dsh/skills/",
      scope: "user",
      level: "official",
      note: "Its .system child is skipped.",
    },
    {
      path: "~/.agents/skills/",
      scope: "user",
      level: "official",
      note: "Read by default, so the Codex skills target covers DSH too. A name already found higher up wins.",
    },
  ];
  override readonly skillsSyncTarget: Harness["skillsSyncTarget"] = {
    path: "~/.dsh/skills/",
    scope: "user",
    level: "official",
    note: "DSH also scans ~/.agents/skills/, so after a full sync it finds each skill twice and keeps this copy.",
  };
  readonly commands: Harness["commands"] = [];
  readonly hooks: Harness["hooks"] = [];
  readonly invocation: Harness["invocation"] = null;
  override readonly envOverrides: Harness["envOverrides"] = [
    {
      variable: "DSH_HOME",
      path: "~/.dsh",
      scope: "user",
      level: "official",
      relocates: ["config", "sessions", "instructions", "skills"],
    },
    {
      variable: "DSH_AGENTS_HOME",
      path: "~/.agents",
      scope: "user",
      level: "official",
      relocates: ["instructions", "skills"],
    },
  ];
  override readonly agentsFile = "~/.dsh/AGENTS.md";
  readonly detection = {
    envVars: ["DSH_SHELL"],
    projectMarkers: [".dsh"],
  };
}
