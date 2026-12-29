import pkg from "../package.json" with { type: "json" };

export const version: string = pkg.version;

export type HarnessId =
  | "antigravity"
  | "codex"
  | "gemini"
  | "grok"
  | "claude"
  | "hermes"
  | "kilo"
  | "opencode"
  | "cursor"
  | "devin"
  | "droid"
  | "dsh"
  | "freebuff"
  | "github-copilot"
  | "mastracode"
  | "mimo"
  | "omp"
  | "openbot"
  | "pi"
  | "prime-agent"
  | "qoder"
  | "vibe";
export type EvidenceLevel = "official" | "community" | "inferred";
export type Platform = "linux" | "darwin" | "win32";

export interface PathCandidate {
  path: string;
  scope: "user" | "project" | "system" | "data";
  level: EvidenceLevel;
  platforms?: Platform[];
  note?: string;
}

/** The path lists of a harness descriptor, as named in {@link ResolvedPaths}. */
export type PathCategory =
  | "config"
  | "sessions"
  | "instructions"
  | "skills"
  | "commands"
  | "promptTemplates"
  | "hooks"
  | "temp";

/**
 * An environment variable the harness reads to move one of its roots. `path`
 * is the default root, used while the variable is unset or empty.
 */
export interface EnvOverride extends PathCandidate {
  variable: string;
  /** Categories with entries under this root, which move with it. */
  relocates: PathCategory[];
}

/** The user-scope skills directory that skill synchronization links to the source. */
export interface SkillsSyncTarget extends PathCandidate {
  scope: "user";
  /** Opt-out file sync writes, so the harness seeds nothing into the source. */
  marker?: string;
}

/** One stable user-scope destination used by prompt template synchronization. */
export interface PromptTemplateSyncTarget extends PathCandidate {
  scope: "user";
  format: "markdown" | "gemini-toml";
}

export interface StorageDescriptor {
  format: string;
  level: EvidenceLevel;
  note?: string;
}

export interface HarnessCapabilities {
  mcp: boolean;
  vision: boolean;
  /** Audio reaches the model without conversion or MCP. */
  audio: boolean;
  /** Video reaches the model without conversion or MCP. */
  video: boolean;
  tools: boolean;
  streaming: boolean;
}

/** How to run one prompt through the harness non-interactively. */
export interface HarnessInvocation {
  /** Binary to spawn; defaults to the harness's first `binaries` entry. */
  binary?: string;
  /** Full agent argument template; every "{prompt}" is replaced with the prompt text. */
  args: string[];
  /** Structured full agent argument template. */
  jsonArgs?: string[];
  /** Advisor argument template without tools; absent when the CLI cannot disable tools. */
  noToolsArgs?: string[];
  /** Structured advisor argument template without tools. */
  noToolsJsonArgs?: string[];
  /** Agent argument template whose native sandbox enforces read-only tool access. */
  readOnlyArgs?: string[];
  /** Structured agent argument template with read-only tool access. */
  readOnlyJsonArgs?: string[];
  /** Every tool a read-only run keeps, no extension or MCP ones. Absent when a sandbox decides. */
  readOnlyTools?: string[];
  /** Lowest CLI version whose read-only enforcement was verified; older or unknown versions reject read-only runs. */
  readOnlyMinVersion?: string;
  /** Per platform, whether read-only child processes reach the network; unlisted is unchecked. */
  readOnlyNetwork?: Partial<Record<Platform, boolean>>;
  /** Arguments appended when a model is selected; every "{model}" is replaced. */
  modelArgs?: string[];
  /** What `{model}` takes, said in one sentence, for a harness that can't list its models. */
  modelHint?: string;
  /** Arguments appended when a reasoning effort is selected; every "{effort}" is replaced. */
  effortArgs?: string[];
  /** Repeated once per file, with its path in `{image}`. */
  imageArgs?: string[];
  /** Arguments appended when a run skips extension discovery; absent when the CLI can't. */
  noExtensionsArgs?: string[];
  /** Arguments put right before the prompt to continue a session; every "{session}" is replaced. */
  resumeArgs?: string[];
  /** Arguments put right before the prompt to start a session under a chosen id. */
  sessionIdArgs?: string[];
  /**
   * Arguments appended to a plain text run so a CLI that holds its answer until
   * the end reports it as events instead; `invoke` folds them back into that text,
   * so a stopped run keeps what the model had already written.
   */
  streamArgs?: string[];
  level: EvidenceLevel;
  note?: string;
}

/** Invocation modes a harness supports without fallback or prompt-only restrictions. */
export interface HarnessInvocationModes {
  advisor: boolean;
  advisorStructured: boolean;
  readOnly: boolean;
  readOnlyStructured: boolean;
  agent: boolean;
  agentStructured: boolean;
}

/** How to ask one harness CLI for the models currently available to it. */
export interface HarnessModelListing {
  /** Arguments used when no search filter is supplied. */
  args: string[];
  /**
   * Optional argument template for a native search filter; every "{search}" is replaced.
   * Without it, a search runs `args` and keeps the ids containing the filter, ignoring case.
   */
  searchArgs?: string[];
  level: EvidenceLevel;
  note?: string;
}

/** One model normalized from a harness's native model-listing output. */
export interface AvailableModel {
  provider: string;
  id: string;
  /** Display name, where the adapter reads one from the listing; Codex so far. */
  name?: string;
  /** Absent when the native listing prints only ids, like Grok's. */
  contextWindow?: number;
  maxOutputTokens?: number;
  thinking?: boolean;
  images?: boolean;
  /** Set on the model the harness picks when no model is given, when the listing marks one. */
  default?: boolean;
}

/** Options for querying the models available to one harness. */
export interface ListModelsOptions {
  search?: string;
  cwd?: string;
  env?: Record<string, string>;
  /** Milliseconds before cleanup starts. Unset or 0 disables the deadline. */
  timeoutMs?: number;
  /** Cancel with the same process cleanup as a timeout. */
  signal?: AbortSignal;
}

export interface InvokeOptions {
  cwd?: string;
  env?: Record<string, string>;
  /** Harness-native model id or selector. */
  model?: string;
  /** Reasoning effort in the harness's own words (`low`, `high`, `max`), passed through as is. */
  effort?: string;
  /** Local images in prompt order. Relative paths start at `cwd`. */
  images?: readonly string[];
  /** Load extensions, the default; `false` skips discovery so a broken one can't stop the run. Rejected where `noExtensionsArgs` is missing. */
  extensions?: boolean;
  /** Enable the spawned harness's tools; defaults to advisor without tools mode. */
  tools?: boolean;
  /** Require native enforcement of read-only tool access. Implies `tools: true` when `tools` is omitted; `tools: false` rejects the run. */
  readOnly?: boolean;
  /** Milliseconds before cleanup starts. Unset or 0 disables the deadline. */
  timeoutMs?: number;
  /** Cancel with the same process cleanup as a timeout. */
  signal?: AbortSignal;
  /** Use the harness's structured (JSON) output mode instead of plain text. */
  structured?: boolean;
  /** Session id to continue. Rejected where `resumeArgs` is missing. */
  resume?: string;
  /** Id for a new session. Rejected where `sessionIdArgs` is missing. */
  sessionId?: string;
}

export interface InvokeResult {
  command: string;
  args: string[];
  stdout: string;
  stderr: string;
  /** Process exit code; null when terminated by a signal, timeout, or cancellation. */
  exitCode: number | null;
  timedOut: boolean;
  /** True when caller cancellation wins over the deadline or completion. */
  aborted: boolean;
  /** Milliseconds without output on either stream before a deadline or cancellation stopped the process. */
  idleMs?: number;
  /** Set when an advisor wrote a tool call as text. Nothing ran it, so its output is made up. */
  toolCallsAsText?: true;
  /** Set when a failed run blamed an extension that `extensions: false` would have skipped. */
  extensionLoadFailed?: true;
}

/** Result of one native model-listing command. */
export interface ListModelsResult extends InvokeResult {
  /** Empty on a successful no-match response or when the command itself failed. */
  models: AvailableModel[];
}

/** Normalized MCP server entry, shared across every harness dialect. */
export interface McpServerConfig {
  name: string;
  transport: "stdio" | "http" | "sse";
  command?: string;
  args?: string[];
  /**
   * Environment for stdio servers. A value that is exactly "${NAME}" refers to
   * the variable NAME of the harness environment: dialects with native
   * references keep it, the others resolve it when the entry is written.
   */
  env?: Record<string, string>;
  url?: string;
  /**
   * HTTP headers. A `${NAME}` anywhere in a value, as in "Bearer ${TOKEN}", is resolved
   * from the environment when the entry is written, for every harness.
   */
  headers?: Record<string, string>;
  /** Present only when the harness tracks an on/off state per server. */
  enabled?: boolean;
}

/** How one harness config file stores its MCP servers. */
export interface McpConfigFile extends PathCandidate {
  /** `jsonc`, `toml` and `yaml` edits keep the comments; `jsonc` takes trailing commas. */
  format: "json" | "jsonc" | "toml" | "yaml" | "sqlite";
  /** Listed and read, never written: another tool owns the file. */
  readOnly?: true;
  /**
   * Object path to the server map inside the file, e.g. ["mcpServers"].
   * For SQLite, the one table that holds the servers.
   */
  key: string[];
  /**
   * Shape of individual entries; "standard" is the {command, args, env, url}
   * family, "prime" is that family with env values as {"env": "NAME"} references,
   * "mastracode" is that family read by its keys alone, type ignored, "pi"
   * is that family without sse that keeps the entry fields it doesn't manage,
   * "openbot" is one table row per server, stdio or streamable HTTP, "codex"
   * is the standard family with HTTP headers under `http_headers`, "vibe" is an
   * array of tables that name themselves, headers under `auth`, no sse, and
   * "hermes" is the family without `type`, sse spelled `transport: sse`.
   * Devin CLI writes `transport` and `disabled` in all three files.
   */
  dialect:
    | "standard"
    | "codex"
    | "devin"
    | "hermes"
    | "antigravity"
    | "mastracode"
    | "opencode"
    | "openbot"
    | "pi"
    | "prime"
    | "vibe"
    | "vscode";
}

export interface HarnessDetection {
  /** Environment variables that indicate running inside this agent. */
  envVars: string[];
  /** Project-level files or directories whose presence indicates this agent. */
  projectMarkers: string[];
}

export interface ResolveOptions {
  homeDir?: string;
  projectRoot?: string;
  platform?: Platform;
  /** Replaces `os.tmpdir()` as the value of `${TMPDIR}`. */
  tempDir?: string;
}

export interface ResolvedPaths {
  config: PathCandidate[];
  sessions: PathCandidate[];
  instructions: PathCandidate[];
  skills: PathCandidate[];
  skillsSyncTarget: SkillsSyncTarget | null;
  commands: PathCandidate[];
  promptTemplates: PathCandidate[];
  promptTemplateSyncTarget: PromptTemplateSyncTarget | null;
  hooks: PathCandidate[];
  /** Temp roots, moved by a set `temp` override from {@link EnvOverride}. */
  temp: PathCandidate[];
}
