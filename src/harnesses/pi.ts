import { execFileSync } from "node:child_process";
import { stripVTControlCharacters } from "node:util";
import {
  anyOnPath,
  executeCommand,
  Harness,
  type CommandOptions,
  type HarnessProbe,
  versionOutput,
} from "../harness.ts";
import type {
  AvailableModel,
  InvokeOptions,
  InvokeResult,
  ListModelsOptions,
  ListModelsResult,
} from "../types.ts";

const MODEL_HEADERS = ["provider", "model", "context", "max-out", "thinking", "images"];

/** Pi reads `--tools` as an allowlist: no extension tools, no codemode or tool_search for MCP. */
const READ_ONLY_TOOLS = ["read", "grep", "find", "ls"];

/** Pi's own advice after an extension stopped it before the prompt. */
const EXTENSION_STOP_HINT = /Start without extensions using\b/u;

/** Pi prints its bare version; CLN's `pi` calculator prints `pi (CLN 1.3.7)`. */
const PI_VERSION = /^v?(\d+\.\d+\.\d+(?:-[\w.]+)?)\s*$/u;

/** Same cap the base class gives `--version`. */
const VERSION_TIMEOUT_MS = 5000;

const IMPOSTOR_ERROR =
  "The pi on PATH isn't the Pi coding agent: its --version names no Pi release. " +
  "Put the coding agent's directory first on PATH";

function parseTokenCount(value: string, harness: string): number {
  const match = /^(\d+(?:\.\d+)?)([KM])?$/.exec(value);
  if (!match?.[1]) throw new Error(`Invalid ${harness} token count: ${JSON.stringify(value)}`);
  const multiplier = match[2] === "M" ? 1_000_000 : match[2] === "K" ? 1_000 : 1;
  return Number(match[1]) * multiplier;
}

function parseBoolean(value: string, column: string, harness: string): boolean {
  if (value === "yes") return true;
  if (value === "no") return false;
  throw new Error(`Invalid ${harness} ${column} value: ${JSON.stringify(value)}`);
}

/**
 * Parses the model table Pi and its forks print, one row per model with
 * two or more spaces between columns.
 *
 * @param stdout - Native model-listing output.
 * @param harness - Harness name for error messages.
 * @returns {AvailableModel[]} The normalized models; empty when the CLI reports no matching models.
 */
export function parsePiModelTable(stdout: string, harness: string): AvailableModel[] {
  const lines = stripVTControlCharacters(stdout)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const first = lines[0];
  if (!first) throw new Error(`Unexpected empty ${harness} model-list output`);
  if (first.startsWith("No models available.") || first.startsWith("No models matching ")) {
    return [];
  }

  const headers = first.split(/\s{2,}/);
  if (
    headers.length !== MODEL_HEADERS.length ||
    headers.some((value, i) => value !== MODEL_HEADERS[i])
  ) {
    throw new Error(`Unexpected ${harness} model-list header: ${JSON.stringify(first)}`);
  }

  return lines.slice(1).map((line) => {
    const columns = line.split(/\s{2,}/);
    const [provider, id, context, maxOutput, thinking, images] = columns;
    if (
      columns.length !== MODEL_HEADERS.length ||
      !provider ||
      !id ||
      !context ||
      !maxOutput ||
      !thinking ||
      !images
    ) {
      throw new Error(`Unexpected ${harness} model-list row: ${JSON.stringify(line)}`);
    }
    return {
      provider,
      id,
      contextWindow: parseTokenCount(context, harness),
      maxOutputTokens: parseTokenCount(maxOutput, harness),
      thinking: parseBoolean(thinking, "thinking", harness),
      images: parseBoolean(images, "images", harness),
    };
  });
}

/**
 * Asks a binary on this process's PATH for its Pi version.
 *
 * @param command - Binary to ask.
 * @returns {string | null} The version, or null when it isn't Pi or doesn't run.
 */
function readVersion(command: string): string | null {
  try {
    const output = execFileSync(command, ["--version"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: VERSION_TIMEOUT_MS,
    });
    return PI_VERSION.exec(output)?.[1] ?? null;
  } catch {
    return null;
  }
}

/**
 * @param timeoutMs - The caller's deadline; unset or 0 means none.
 * @returns {boolean} Whether it ends before the probe's own cap does.
 */
function deadlineBeforeCap(timeoutMs: number | undefined): boolean {
  return timeoutMs !== undefined && timeoutMs > 0 && timeoutMs <= VERSION_TIMEOUT_MS;
}

/**
 * Asks the binary a run would start for `--version`, inside the run's deadline and signal.
 *
 * @param command - Binary the run spawns.
 * @param options - The run's working directory, env, deadline and signal.
 * @returns {Promise<InvokeResult | null>} The probe, or null when it couldn't start.
 */
async function askVersion(command: string, options: CommandOptions): Promise<InvokeResult | null> {
  const callerFirst = deadlineBeforeCap(options.timeoutMs);
  const timeoutMs = callerFirst ? options.timeoutMs : VERSION_TIMEOUT_MS;
  try {
    return await executeCommand(command, ["--version"], { ...options, timeoutMs });
  } catch {
    return null;
  }
}

/**
 * @param probe - The `--version` run.
 * @param options - The caller's deadline and signal.
 * @returns {boolean} Whether the probe ended the run: cancelled, or out of the caller's time.
 */
function usedUpRun(probe: InvokeResult, options: CommandOptions): boolean {
  return probe.aborted || (probe.timedOut && deadlineBeforeCap(options.timeoutMs));
}

/**
 * Checks the binary a run would start before the run itself.
 *
 * @param command - Binary the run spawns.
 * @param options - The run's working directory, env, deadline and signal.
 * @returns {Promise<InvokeResult | string | null>} The probe when it used up the run, the refusal,
 *   or null when the run may start.
 */
async function probeRun(
  command: string,
  options: CommandOptions,
): Promise<InvokeResult | string | null> {
  if (process.platform === "win32" || options.signal?.aborted) return null;
  const probe = await askVersion(command, options);
  if (probe === null) return null;
  if (usedUpRun(probe, options)) return { ...probe, stdout: "", stderr: "" };
  if (probe.exitCode !== 0) return null;
  return PI_VERSION.test(probe.stdout) ? null : IMPOSTOR_ERROR;
}

/**
 * @param timeoutMs - The caller's deadline, if any.
 * @param started - When the run started, from `performance.now()`.
 * @returns {number | undefined} What's left of it.
 */
function remaining(timeoutMs: number | undefined, started: number): number | undefined {
  if (!timeoutMs) return timeoutMs;
  return Math.max(1, Math.ceil(timeoutMs - (performance.now() - started)));
}

export default class Pi extends Harness {
  readonly id = "pi";
  readonly name = "Pi Coding Agent";
  readonly binaries = ["pi"];

  #probe: { path: string | undefined; at: number; version: string | null } | undefined;

  /**
   * A `pi` without a bare Pi version is someone else's. Windows' `pi.cmd` won't run unshelled.
   *
   * @returns {boolean} Whether the `pi` on PATH is the coding agent.
   */
  override isInstalled(): boolean {
    if (!super.isInstalled()) return false;
    return process.platform === "win32" || this.version !== null;
  }

  /**
   * Detection reads this right after `isInstalled()`, so one probe serves both for a second.
   *
   * @returns {string | null} The Pi version, or null when no `pi` answers like Pi.
   */
  override get version(): string | null {
    const path = process.env.PATH;
    const now = performance.now();
    const probe = this.#probe;
    if (probe !== undefined && probe.path === path && now - probe.at < 1000) return probe.version;
    const version = readVersion(this.binaries[0] ?? "pi");
    this.#probe = { path, at: now, version };
    return version;
  }

  /**
   * One `--version` serves both answers.
   *
   * @returns {Promise<HarnessProbe>} Install state and the Pi version.
   */
  override async probe(): Promise<HarnessProbe> {
    if (!(await anyOnPath(this.binaries))) return { installed: false, version: null };
    if (process.platform === "win32") return { installed: true, version: this.version };
    const output = await versionOutput(this.binaries[0] ?? "pi");
    const version = output === null ? null : (PI_VERSION.exec(output)?.[1] ?? null);
    return { installed: version !== null, version };
  }

  override async invoke(prompt: string, options: InvokeOptions = {}): Promise<InvokeResult> {
    if (options.images !== undefined) {
      const error = this.invocationError(options);
      if (error !== null) throw new TypeError(error);
    }
    const command = this.invocation?.binary ?? this.binaries[0] ?? "pi";
    const started = performance.now();
    const probe = await probeRun(command, options);
    if (typeof probe === "string") throw new TypeError(probe);
    if (probe !== null) return probe;
    return super.invoke(prompt, { ...options, timeoutMs: remaining(options.timeoutMs, started) });
  }

  protected override stoppedByExtension(stderr: string): boolean {
    return EXTENSION_STOP_HINT.test(stderr);
  }

  override async listModels(options: ListModelsOptions = {}): Promise<ListModelsResult> {
    const command = this.binaries[0] ?? "pi";
    const started = performance.now();
    const probe = await probeRun(command, options);
    if (typeof probe === "string") throw new TypeError(probe);
    if (probe !== null) return { ...probe, models: [] };
    return super.listModels({ ...options, timeoutMs: remaining(options.timeoutMs, started) });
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
      path: "~/.pi/agent/settings.json",
      scope: "user",
      level: "official",
    },
    { path: ".pi/settings.json", scope: "project", level: "official" },
  ];
  readonly sessions: Harness["sessions"] = [
    {
      path: "~/.pi/agent/sessions/<dash-encoded-cwd>/<timestamp>_<session-id>.jsonl",
      scope: "data",
      level: "official",
      note: "Per-project session transcripts in JSONL format; session ids are UUIDv7. Overridable with --session-dir.",
    },
  ];
  readonly persistence: Harness["persistence"] = [
    {
      format: "JSON",
      level: "official",
      note: "Settings, auth, trust, models, and keybindings files.",
    },
    { format: "JSONL", level: "official", note: "Session transcripts." },
  ];
  readonly instructions: Harness["instructions"] = [
    {
      path: "AGENTS.md",
      scope: "project",
      level: "official",
      note: "Loaded from parent directories and cwd; CLAUDE.md accepted as an alternative, AGENTS.override.md takes precedence over both in a directory.",
    },
    {
      path: ".pi/SYSTEM.md",
      scope: "project",
      level: "official",
      note: "Replaces the default system prompt; APPEND_SYSTEM.md appends instead.",
    },
    {
      path: "~/.pi/agent/AGENTS.md",
      scope: "user",
      level: "official",
      note: "Global user-level instructions.",
    },
    {
      path: "~/.pi/agent/SYSTEM.md",
      scope: "user",
      level: "official",
      note: "Global system prompt replacement; APPEND_SYSTEM.md appends instead.",
    },
  ];
  readonly skills: Harness["skills"] = [
    { path: ".pi/skills/", scope: "project", level: "official" },
    {
      path: "~/.pi/agent/skills/",
      scope: "user",
      level: "official",
      note: "Global user-level skills.",
    },
  ];
  override readonly skillsSyncTarget: Harness["skillsSyncTarget"] = {
    path: "~/.pi/agent/skills/",
    scope: "user",
    level: "official",
  };
  readonly commands: Harness["commands"] = [
    {
      path: ".pi/prompts/",
      scope: "project",
      level: "official",
      note: "Prompt templates invoked as slash commands.",
    },
    {
      path: "~/.pi/agent/prompts/",
      scope: "user",
      level: "official",
      note: "Global user-level prompt templates.",
    },
  ];
  override readonly promptTemplates = this.commands;
  override readonly promptTemplateSyncTarget: Harness["promptTemplateSyncTarget"] = {
    path: "~/.pi/agent/prompts/",
    scope: "user",
    level: "official",
    format: "markdown",
  };
  readonly hooks: Harness["hooks"] = [];
  readonly invocation: Harness["invocation"] = {
    args: ["-p", "{prompt}"],
    jsonArgs: ["-p", "--mode", "json", "{prompt}"],
    noToolsArgs: ["-p", "--no-tools", "{prompt}"],
    noToolsJsonArgs: ["-p", "--no-tools", "--mode", "json", "{prompt}"],
    readOnlyArgs: ["-p", "--tools", READ_ONLY_TOOLS.join(","), "{prompt}"],
    readOnlyJsonArgs: ["-p", "--tools", READ_ONLY_TOOLS.join(","), "--mode", "json", "{prompt}"],
    readOnlyTools: READ_ONLY_TOOLS,
    modelArgs: ["--model", "{model}"],
    effortArgs: ["--thinking", "{effort}"],
    noExtensionsArgs: ["--no-extensions"],
    level: "official",
    note: "Add --mode json for structured event output.",
  };
  override readonly modelListing: Harness["modelListing"] = {
    args: ["--list-models"],
    searchArgs: ["--list-models", "{search}"],
    level: "official",
    note: "Lists models with configured provider authentication; accepts an optional fuzzy search.",
  };
  override readonly mcpConfigs: Harness["mcpConfigs"] = [
    {
      path: "~/.pi/agent/mcp.json",
      scope: "user",
      level: "official",
      format: "json",
      key: ["mcpServers"],
      dialect: "pi",
      note: "Read by the built-in MCP extension, which -builtin:mcp in the extensions setting turns off.",
    },
    {
      path: ".pi/mcp.json",
      scope: "project",
      level: "official",
      format: "json",
      key: ["mcpServers"],
      dialect: "pi",
      note: "Read only after the project is trusted.",
    },
  ];
  override readonly envOverrides: Harness["envOverrides"] = [
    {
      variable: "PI_CODING_AGENT_DIR",
      path: "~/.pi/agent",
      scope: "user",
      level: "official",
      relocates: ["config", "sessions", "instructions", "skills", "commands", "promptTemplates"],
      note: "A leading ~ in the value is expanded.",
    },
    {
      variable: "PI_CODING_AGENT_SESSION_DIR",
      path: "~/.pi/agent/sessions",
      scope: "data",
      level: "official",
      relocates: ["sessions"],
      note: "Takes precedence over PI_CODING_AGENT_DIR for sessions; --session-dir beats both.",
    },
  ];
  override readonly agentsFile = "~/.pi/agent/AGENTS.md";
  readonly detection = {
    envVars: ["PI_CODING_AGENT", "PI_SESSION_ID", "PI_SESSION_FILE"],
    projectMarkers: [".pi"],
  };

  protected override parseModelListingOutput(stdout: string): AvailableModel[] {
    return parsePiModelTable(stdout, "Pi");
  }
}
