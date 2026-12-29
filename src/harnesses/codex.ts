import { Harness } from "../harness.ts";
import type { AvailableModel } from "../types.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Maps one catalog entry, or skips it when Codex leaves it out of its own picker.
 *
 * @param entry - One element of `models`.
 * @returns {AvailableModel | undefined} The model, or undefined for a hidden one.
 */
function codexModel(entry: unknown): AvailableModel | undefined {
  if (!isRecord(entry) || typeof entry["slug"] !== "string")
    throw new Error(`Unexpected Codex model-list entry: ${JSON.stringify(entry)?.slice(0, 200)}`);
  if (entry["visibility"] !== "list") return undefined;
  const {
    display_name: name,
    context_window: contextWindow,
    supported_reasoning_levels: levels,
    input_modalities: input,
  } = entry;
  return {
    provider: "openai",
    id: entry["slug"],
    ...(typeof name === "string" ? { name } : {}),
    ...(typeof contextWindow === "number" ? { contextWindow } : {}),
    ...(Array.isArray(levels) ? { thinking: levels.length > 0 } : {}),
    ...(Array.isArray(input) ? { images: input.includes("image") } : {}),
  };
}

/**
 * Parses `codex debug models`, the catalog Codex picks from, minus the models it hides.
 *
 * @param stdout - Native model-listing output.
 * @returns {AvailableModel[]} The listed models, in the CLI's order.
 */
export function parseCodexModels(stdout: string): AvailableModel[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error(`Unexpected Codex model-list output: ${JSON.stringify(stdout.slice(0, 200))}`);
  }
  if (!isRecord(parsed) || !Array.isArray(parsed["models"]))
    throw new Error(`Unexpected Codex model-list output: ${JSON.stringify(stdout.slice(0, 200))}`);

  return parsed["models"].flatMap((entry: unknown) => codexModel(entry) ?? []);
}

function parseEvent(line: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(line);
    return isRecord(parsed) && typeof parsed["type"] === "string" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function eventMessage(value: unknown): string | undefined {
  return isRecord(value) && typeof value["message"] === "string" ? value["message"] : undefined;
}

/** Sorts one run's events into what plain `codex exec` prints on stdout and on stderr. */
class CodexStreamFold {
  /** Finished agent messages, in order. */
  readonly messages: string[] = [];
  /** Output lines that are not events. */
  readonly other: string[] = [];
  /** Session header, warnings and errors, in plain mode's wording. */
  readonly diagnostics: string[] = [];

  add(line: string): void {
    if (line.trim().length === 0) return;
    const event = parseEvent(line);
    if (!event) this.other.push(line);
    else if (event["type"] === "item.completed") this.addItem(event["item"]);
    else this.addRunEvent(event);
  }

  private addItem(item: unknown): void {
    if (!isRecord(item)) return;
    if (item["type"] === "agent_message" && typeof item["text"] === "string")
      this.messages.push(item["text"]);
    const warning = item["type"] === "error" ? eventMessage(item) : undefined;
    if (warning !== undefined) this.diagnostics.push(`warning: ${warning}`);
  }

  /**
   * Keeps the session id and errors; a failed turn repeats its error, said once.
   *
   * @param event - One event outside an item.
   */
  private addRunEvent(event: Readonly<Record<string, unknown>>): void {
    if (event["type"] === "thread.started" && typeof event["thread_id"] === "string")
      this.diagnostics.push(`session id: ${event["thread_id"]}`);
    const error = event["type"] === "error" ? eventMessage(event) : undefined;
    const failure = event["type"] === "turn.failed" ? eventMessage(event["error"]) : undefined;
    const message = error ?? failure;
    if (message !== undefined && this.diagnostics.at(-1) !== `ERROR: ${message}`)
      this.diagnostics.push(`ERROR: ${message}`);
  }
}

/**
 * Reads every event, minus the one a stop cut in half.
 *
 * @param stdout - Captured event output.
 * @param complete - False when the run was stopped.
 * @returns {CodexStreamFold} The sorted events.
 */
function foldLines(stdout: string, complete: boolean): CodexStreamFold {
  const lines = stdout.split("\n");
  const tail = lines.at(-1);
  if (!complete && tail?.startsWith("{") && parseEvent(tail) === undefined) lines.pop();
  const fold = new CodexStreamFold();
  for (const line of lines) fold.add(line);
  return fold;
}

/**
 * Folds `codex exec --json` back into plain stdout, or every finished message after a stop.
 *
 * @param stdout - Captured event output.
 * @param complete - False when a deadline or cancellation stopped the run.
 * @returns {string} The answer, or the messages written before the stop.
 */
export function foldCodexStream(stdout: string, complete: boolean): string {
  const fold = foldLines(stdout, complete);
  const prefix = fold.other.map((line) => `${line}\n`).join("");
  const text = complete ? fold.messages.at(-1) : fold.messages.join("\n\n");
  return text ? `${prefix}${text}\n` : prefix;
}

/**
 * The session id, warnings and errors that `--json` moves off stderr.
 *
 * @param stdout - Captured event output.
 * @returns {string} The diagnostic lines, or an empty string.
 */
export function codexStreamDiagnostics(stdout: string): string {
  return foldLines(stdout, false)
    .diagnostics.map((line) => `${line}\n`)
    .join("");
}

export default class Codex extends Harness {
  readonly id = "codex";
  readonly name = "OpenAI Codex CLI";
  readonly binaries = ["codex"];
  readonly capabilities = {
    mcp: true,
    vision: true,
    audio: false,
    video: false,
    tools: true,
    streaming: true,
  };
  readonly config: Harness["config"] = [
    { path: "~/.codex/config.toml", scope: "user", level: "official" },
    {
      path: ".codex/config.toml",
      scope: "project",
      level: "official",
      note: "Searched from cwd up to project root (.git boundary).",
    },
    {
      path: "/etc/codex/config.toml",
      scope: "system",
      level: "official",
      platforms: ["linux", "darwin"],
    },
  ];
  readonly sessions: Harness["sessions"] = [
    {
      path: "~/.codex/sessions/",
      scope: "data",
      level: "official",
      note: "Session rollouts in JSONL format, organized by date.",
    },
    {
      path: "~/.codex/history.jsonl",
      scope: "data",
      level: "official",
      note: "Command history.",
    },
    {
      path: "~/.codex/state_5.sqlite",
      scope: "data",
      level: "official",
      note: "SQLite state database for threads and agent state.",
    },
  ];
  readonly persistence: Harness["persistence"] = [
    { format: "TOML", level: "official", note: "Configuration files." },
    { format: "JSONL", level: "official", note: "Conversation transcripts." },
    { format: "SQLite", level: "official", note: "Thread and agent state." },
  ];
  readonly instructions: Harness["instructions"] = [
    { path: "AGENTS.md", scope: "project", level: "official" },
    {
      path: "AGENTS.override.md",
      scope: "project",
      level: "official",
      note: "Local override, takes precedence over AGENTS.md.",
    },
    {
      path: "~/.codex/AGENTS.md",
      scope: "user",
      level: "official",
      note: "Global user-level instructions.",
    },
    {
      path: "~/.codex/AGENTS.override.md",
      scope: "user",
      level: "official",
      note: "Global override, takes precedence over global AGENTS.md.",
    },
  ];
  readonly skills: Harness["skills"] = [
    { path: ".codex/skills/", scope: "project", level: "official" },
    { path: ".agents/skills/", scope: "project", level: "official" },
    {
      path: "~/.codex/skills/",
      scope: "user",
      level: "official",
      note: "Deprecated, use ~/.agents/skills/ instead.",
    },
    { path: "~/.agents/skills/", scope: "user", level: "official" },
    {
      path: "/etc/codex/skills/",
      scope: "system",
      level: "official",
      platforms: ["linux", "darwin"],
    },
  ];
  override readonly skillsSyncTarget: Harness["skillsSyncTarget"] = {
    path: "~/.agents/skills/",
    scope: "user",
    level: "official",
  };
  /** Codex 0.117.0 stopped reading `~/.codex/prompts/`; skills took over its job. */
  readonly commands: Harness["commands"] = [];
  readonly hooks: Harness["hooks"] = [];
  readonly invocation: Harness["invocation"] = {
    args: ["exec", "--skip-git-repo-check", "{prompt}"],
    jsonArgs: ["exec", "--skip-git-repo-check", "--json", "{prompt}"],
    readOnlyArgs: ["exec", "--skip-git-repo-check", "--sandbox", "read-only", "{prompt}"],
    readOnlyJsonArgs: [
      "exec",
      "--skip-git-repo-check",
      "--sandbox",
      "read-only",
      "--json",
      "{prompt}",
    ],
    modelArgs: ["--model", "{model}"],
    effortArgs: ["-c", "model_reasoning_effort={effort}"],
    imageArgs: ["--image={image}"],
    resumeArgs: ["resume", "{session}"],
    streamArgs: ["--json"],
    level: "official",
    note: "Non-interactive exec subcommand; add --json for structured output. Plain text runs take --json too and fold the events back, since plain exec prints its answer only at exit and a timeout would lose it; --json sends finished messages, not deltas, checked on 0.172.0. A resume goes after the exec flags, so --sandbox read-only still holds: a shell write in a resumed read-only run hit a read-only file system on 0.167.0 and 0.171.0.",
  };
  override readonly modelListing: Harness["modelListing"] = {
    args: ["debug", "models"],
    level: "official",
    note: "Prints the model catalog as JSON, refreshed from OpenAI unless --bundled, with no filter of its own; only models Codex shows in its picker are kept. It lives under debug, so the shape can move between releases; verified with 0.160.0.",
  };
  override readonly mcpConfigs: Harness["mcpConfigs"] = [
    {
      path: "~/.codex/config.toml",
      scope: "user",
      level: "official",
      format: "toml",
      key: ["mcp_servers"],
      dialect: "codex",
    },
    {
      path: ".codex/config.toml",
      scope: "project",
      level: "official",
      format: "toml",
      key: ["mcp_servers"],
      dialect: "codex",
    },
  ];
  override readonly envOverrides: Harness["envOverrides"] = [
    {
      variable: "CODEX_HOME",
      path: "~/.codex",
      scope: "user",
      level: "official",
      relocates: ["config", "sessions", "instructions", "skills"],
    },
  ];
  override readonly agentsFile = "~/.codex/AGENTS.md";
  readonly detection = {
    envVars: [],
    projectMarkers: [".codex", "AGENTS.md", "AGENTS.override.md", ".agents/skills"],
  };

  /**
   * `codex --model` takes the bare slug, so the selector leaves `openai/` off.
   *
   * @param model - A model returned by {@link listModels}.
   * @returns {string} The model id.
   */
  override modelSelector(model: Readonly<AvailableModel>): string {
    return model.id;
  }

  protected override parseModelListingOutput(stdout: string): AvailableModel[] {
    return parseCodexModels(stdout);
  }

  protected override foldStreamOutput(stdout: string, complete: boolean): string {
    return foldCodexStream(stdout, complete);
  }

  protected override streamDiagnostics(stdout: string): string {
    return codexStreamDiagnostics(stdout);
  }
}
