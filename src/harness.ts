import { addAbortListener } from "node:events";
import { existsSync, statSync } from "node:fs";
import { execFile, execFileSync, spawn } from "node:child_process";
import type { ChildProcessByStdio } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";
import type {
  HarnessDetection,
  HarnessId,
  HarnessInvocation,
  HarnessInvocationModes,
  HarnessModelListing,
  InvokeOptions,
  EnvOverride,
  InvokeResult,
  ListModelsOptions,
  ListModelsResult,
  AvailableModel,
  McpConfigFile,
  PathCandidate,
  PromptTemplateSyncTarget,
  SkillsSyncTarget,
  StorageDescriptor,
  HarnessCapabilities,
  ResolveOptions,
  ResolvedPaths,
  Platform,
} from "./types.ts";
import { resolvePathTemplate } from "./resolve.ts";
import { locateBinary, type BinaryLocation } from "./executables.ts";
import { imageArgs, imageInputError } from "./image-args.ts";
import { checkImageFiles } from "./image-files.ts";

/**
 * Swaps the default root at the start of a resolved path for the value the
 * harness reads instead; a path outside that root comes back unchanged.
 *
 * @param path - Resolved path.
 * @param root - Resolved default root.
 * @param value - Value of the override variable.
 * @returns {string} The path under the moved root.
 */
function moveRoot(path: string, root: string, value: string): string {
  if (path === root) return value;
  const rest = path.slice(root.length);
  return path.startsWith(root) && (rest.startsWith("/") || rest.startsWith("\\"))
    ? value + rest
    : path;
}

const SUPPORTED_PLATFORMS: Record<Platform, true> = {
  linux: true,
  darwin: true,
  win32: true,
};

export type CommandOptions = Readonly<{
  cwd?: string;
  env?: Readonly<Record<string, string>>;
  timeoutMs?: number;
  signal?: AbortSignal;
}>;

/** Set on every harness {@link Harness.invoke} starts, so a nested `harnesses` can refuse. */
const PARENT_ENV = "AGNTN_HARNESSES_PARENT";

type InvocationOptions = Readonly<Omit<InvokeOptions, keyof CommandOptions>>;

type InvocationMode = keyof HarnessInvocationModes;

const ALTERNATE_INVOCATION_MODE: Partial<Record<InvocationMode, InvocationMode>> = {
  advisor: "agent",
  advisorStructured: "agentStructured",
  agent: "advisor",
  agentStructured: "advisorStructured",
};

const INVOCATION_MODE_DESCRIPTION: Record<InvocationMode, string> = {
  advisor: "advisor without tools",
  advisorStructured: "structured (JSON) advisor without tools",
  readOnly: "read-only full agent",
  readOnlyStructured: "structured (JSON) read-only full agent",
  agent: "full agent",
  agentStructured: "structured (JSON) full agent",
};

const INVOCATION_RETRY_HINT: Partial<Record<InvocationMode, string>> = {
  advisor: "; retry with tools: true to start its full agent",
  advisorStructured: "; retry with tools: true to start its full agent",
  agent: "; retry with tools: false to use its advisor without tools",
  agentStructured: "; retry with tools: false to use its advisor without tools",
};

function requestedInvocationMode(options: InvocationOptions): InvocationMode {
  if (options.readOnly === true) {
    return options.structured === true ? "readOnlyStructured" : "readOnly";
  }
  if (options.tools === true) return options.structured === true ? "agentStructured" : "agent";
  return options.structured === true ? "advisorStructured" : "advisor";
}

/** One lowercase word, so an effort can never turn into a flag of its own. */
const EFFORT_PATTERN = /^[a-z]+$/u;

/** A full UUID: to Codex a name is a new session, to OMP a prefix matches anything. */
const SESSION_PATTERN = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/iu;

/**
 * Rejects a session option the harness can't take, or an id that isn't a UUID.
 *
 * @param id - Harness id for the message.
 * @param invocation - Templates that decide which session options exist.
 * @param options - Requested resume and session id.
 * @returns {string | null} The rejection, or null when both are accepted.
 */
function sessionError(
  id: string,
  invocation: HarnessInvocation,
  options: InvocationOptions,
): string | null {
  const unsupported = sessionSupportError(id, invocation, options);
  if (unsupported !== null) return unsupported;
  const session = options.resume ?? options.sessionId;
  return session === undefined || SESSION_PATTERN.test(session)
    ? null
    : "Session id must be a full UUID, the way the harness printed it";
}

/**
 * Rejects both session options together, or one the recipe lacks.
 *
 * @param id - Harness id for the message.
 * @param invocation - Templates that decide which session options exist.
 * @param options - Requested resume and session id.
 * @returns {string | null} The rejection, or null when the recipe takes them.
 */
function sessionSupportError(
  id: string,
  invocation: HarnessInvocation,
  options: InvocationOptions,
): string | null {
  const { resume, sessionId } = options;
  if (resume !== undefined && sessionId !== undefined) {
    return "Pick resume or sessionId, not both: one continues a session, the other starts one";
  }
  if (resume !== undefined && !invocation.resumeArgs) {
    return `Harness ${id} cannot resume a session`;
  }
  if (sessionId !== undefined && !invocation.sessionIdArgs) {
    return `Harness ${id} cannot start a session under a chosen id`;
  }
  return null;
}

/**
 * Rejects choices a mode switch can't fix.
 *
 * @param id - Harness id for the message.
 * @param invocation - Templates that decide which selections exist.
 * @param options - Requested run options.
 * @returns {string | null} The rejection, or null when all are accepted.
 */
export function selectionError(
  id: string,
  invocation: HarnessInvocation,
  options: InvocationOptions,
): string | null {
  if (options.model !== undefined && !invocation.modelArgs) {
    return `Harness ${id} does not support model selection`;
  }
  if (options.extensions === false && !invocation.noExtensionsArgs) {
    return `Harness ${id} cannot start without extensions`;
  }
  const session = sessionError(id, invocation, options);
  if (session !== null) return session;
  if (options.effort !== undefined) {
    if (!invocation.effortArgs) return `Harness ${id} does not support reasoning effort`;
    if (!EFFORT_PATTERN.test(options.effort)) {
      return "Reasoning effort must be one lowercase word, such as low or high";
    }
  }
  return imageInputError(id, invocation, options.images);
}

/**
 * Explains an explicit `tools: false` beside `readOnly: true`, or returns null.
 * Read-only access still hands the harness tools, so the pair is rejected
 * instead of one flag silently overriding the other.
 *
 * @param id - Harness id for the message.
 * @param invocation - Templates that decide which retries are offered.
 * @param options - Requested execution mode.
 * @returns {string | null} The conflict with its executable retries, or null.
 */
function accessConflictError(
  id: string,
  invocation: HarnessInvocation,
  options: InvocationOptions,
): string | null {
  if (options.readOnly !== true || options.tools !== false) return null;

  const retries: string[] = [];
  if (invocationTemplate(invocation, requestedInvocationMode(options))) {
    retries.push("tools: true to keep its read-only tools");
  }
  if (invocationTemplate(invocation, requestedInvocationMode({ ...options, readOnly: false }))) {
    retries.push("readOnly: false to use its advisor without tools");
  }
  const error = `Harness ${id} cannot run readOnly with tools: false, since read-only access still uses tools`;
  return retries.length === 0 ? error : `${error}; retry with ${retries.join(", or with ")}`;
}

function invocationTemplate(
  invocation: HarnessInvocation,
  mode: InvocationMode,
): readonly string[] | undefined {
  switch (mode) {
    case "advisor":
      return invocation.noToolsArgs;
    case "advisorStructured":
      return invocation.noToolsJsonArgs;
    case "readOnly":
      return invocation.readOnlyArgs;
    case "readOnlyStructured":
      return invocation.readOnlyJsonArgs;
    case "agent":
      return invocation.args;
    case "agentStructured":
      return invocation.jsonArgs;
  }
}

function invocationRetryHint(
  invocation: HarnessInvocation,
  mode: InvocationMode,
  options: InvocationOptions,
): string {
  const withoutStructured = requestedInvocationMode({ ...options, structured: false });
  if (options.structured === true) {
    if (invocationTemplate(invocation, withoutStructured)) {
      return "; retry with structured: false";
    }
    const alternateWithoutStructured = ALTERNATE_INVOCATION_MODE[withoutStructured];
    if (
      alternateWithoutStructured !== undefined &&
      invocationTemplate(invocation, alternateWithoutStructured)
    ) {
      return `; retry with structured: false and tools: ${!options.tools}`;
    }
  }

  const alternateMode = ALTERNATE_INVOCATION_MODE[mode];
  const alternateAvailable =
    alternateMode === undefined ? undefined : invocationTemplate(invocation, alternateMode);
  return alternateAvailable ? (INVOCATION_RETRY_HINT[mode] ?? "") : "";
}

/**
 * Orders two dotted versions numerically; a pre-release tag sorts below its release.
 *
 * @param a - Left version.
 * @param b - Right version.
 * @returns {number} Negative when a is older, positive when newer, zero when equal.
 */
function compareVersions(a: string, b: string): number {
  const [aBase = "", aPre] = a.split("-", 2);
  const [bBase = "", bPre] = b.split("-", 2);
  const left = aBase.split(".").map(Number);
  const right = bBase.split(".").map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return Number(aPre === undefined) - Number(bPre === undefined);
}

/**
 * Refuses model listing and says what `model` takes, so the next call can be a run instead.
 *
 * @param id - Harness id for the message.
 * @param invocation - Recipe that may carry `modelHint`.
 * @returns {string} The refusal, with the hint appended when there is one.
 */
export function modelListingError(id: string, invocation: HarnessInvocation | null): string {
  const error = `Harness ${id} does not support model listing`;
  const hint = invocation?.modelHint;
  return hint === undefined ? error : `${error}. ${hint}`;
}

/**
 * Refuses read-only runs on a CLI older than the recipe's version floor. An unknown version fails closed.
 *
 * @param id - Harness id for the message.
 * @param invocation - Recipe that may carry `readOnlyMinVersion`.
 * @param installed - Version the installed CLI reports, or null when it can't tell.
 * @returns {string | null} The incompatibility, or null when no floor applies or the version meets it.
 */
export function readOnlyVersionError(
  id: string,
  invocation: HarnessInvocation | null,
  installed: string | null,
): string | null {
  const floor = invocation?.readOnlyMinVersion;
  if (floor === undefined) return null;
  const error = `Harness ${id} requires version ${floor} or newer for read-only runs`;
  if (installed === null) return `${error}; installed version unknown`;
  if (compareVersions(installed, floor) < 0) return `${error}; installed ${installed}`;
  return null;
}

function fillArgs(
  args: readonly string[] | undefined,
  placeholder: string,
  value: string | undefined,
): string[] {
  if (value === undefined || !args) return [];
  return args.map((arg) => arg.replaceAll(placeholder, () => value));
}

/**
 * Puts the session arguments just before the prompt, where Codex wants `resume`.
 *
 * @param template - Mode template.
 * @param invocation - Recipe with the session templates.
 * @param options - Requested resume or session id.
 * @returns {string[]} The template with the session arguments in.
 */
function withSession(
  template: readonly string[],
  invocation: HarnessInvocation,
  options: InvocationOptions,
): string[] {
  const session = [
    ...fillArgs(invocation.resumeArgs, "{session}", options.resume),
    ...fillArgs(invocation.sessionIdArgs, "{session}", options.sessionId),
  ];
  const slot = template.findIndex((arg) => arg.includes("{prompt}"));
  return template.toSpliced(slot === -1 ? template.length : slot, 0, ...session);
}

function buildInvocationArgs(
  request: Readonly<{ template: readonly string[]; prompt: string }>,
  invocation: HarnessInvocation,
  options: InvocationOptions,
): string[] {
  const { template, prompt } = request;
  return [
    ...fillArgs(withSession(template, invocation, options), "{prompt}", prompt),
    ...fillArgs(invocation.modelArgs, "{model}", options.model),
    ...fillArgs(invocation.effortArgs, "{effort}", options.effort),
    ...(options.extensions === false ? (invocation.noExtensionsArgs ?? []) : []),
    ...imageArgs(invocation.imageArgs, options.images),
  ];
}

function requireInvocation(harness: Harness, prompt: string, options: InvocationOptions) {
  const built = harness.buildInvocation(prompt, options);
  if (!built) throw new Error(harness.invocationError(options) ?? "Invalid invocation");
  return built;
}

function signalProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
  }
}

/**
 * Keep escalation alive even when the root exits before its descendants.
 * @param pid - Root of the command's process group or Windows tree.
 */
async function terminateCommand(pid: number): Promise<void> {
  if (process.platform === "win32") {
    await new Promise<void>((resolve, reject) => {
      execFile(
        join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"),
        ["/PID", String(pid), "/T", "/F"],
        { windowsHide: true, timeout: 2000, killSignal: "SIGKILL" },
        (error) => (error ? reject(error) : resolve()),
      );
    });
    return;
  }

  signalProcessGroup(pid, "SIGTERM");
  await delay(500);
  signalProcessGroup(pid, "SIGKILL");
}

/**
 * Tells a missing cwd from a missing binary, both `spawn <command> ENOENT` from Node.
 *
 * @param command - Command that was spawned.
 * @param cwd - Working directory passed to the spawn, if any.
 * @param error - Error thrown by `spawn` or emitted by the child.
 * @returns {unknown} The error with a message that names the cause, keeping its `code`.
 */
function spawnError(command: string, cwd: string | undefined, error: unknown): unknown {
  if (!(error instanceof Error && "code" in error)) return error;
  if (error.code !== "ENOENT" && error.code !== "ENOTDIR") return error;
  let message: string;
  if (cwd !== undefined && !isDirectory(cwd)) {
    message = existsSync(cwd)
      ? `Working directory is not a directory: ${cwd}`
      : `Working directory not found: ${cwd}`;
  } else if (error.code === "ENOENT") {
    message = `Command not found: ${command}. Install it or add it to PATH`;
  } else {
    return error;
  }
  return Object.assign(new Error(message, { cause: error }), { code: error.code });
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** An `<invoke>` or `<function_calls>` tag, with or without a namespace prefix. */
const TOOL_CALL_TEXT = /<(?:[\w-]+:)?(?:invoke|function_calls)\b/u;

/**
 * Flags what the exit code alone doesn't tell: a tool call an advisor only
 * wrote down, and an extension that stopped a run `extensions: false` could rescue.
 *
 * @param result - The finished run's streams and exit code.
 * @param options - The run's invocation options.
 * @param extensionStopped - Whether the harness read its stderr as an extension that stopped it.
 * @returns {Pick<InvokeResult, "toolCallsAsText" | "extensionLoadFailed">} The flags that apply.
 */
function runFlags(
  result: Readonly<Pick<InvokeResult, "stdout" | "exitCode">>,
  options: InvocationOptions,
  extensionStopped: boolean,
): Pick<InvokeResult, "toolCallsAsText" | "extensionLoadFailed"> {
  const advisor = requestedInvocationMode(options).startsWith("advisor");
  const failed = result.exitCode !== null && result.exitCode !== 0;
  const retryable = options.extensions !== false && failed;
  return {
    ...(advisor && TOOL_CALL_TEXT.test(result.stdout) ? { toolCallsAsText: true as const } : {}),
    ...(retryable && extensionStopped ? { extensionLoadFailed: true as const } : {}),
  };
}

/**
 * Spawns one command with the deadline, cancellation and tree cleanup every run gets.
 *
 * @param command - Binary to spawn.
 * @param args - Its arguments.
 * @param options - Working directory, env overrides, deadline and signal.
 * @returns {Promise<InvokeResult>} The collected output and how the process ended.
 */
export function executeCommand(
  command: string,
  args: readonly string[],
  options: CommandOptions,
): Promise<InvokeResult> {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let stopped: "timeout" | "abort" | undefined;
    let lastOutputAt = performance.now();
    let idleMs: number | undefined;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abortListener: ReturnType<typeof addAbortListener> | undefined;

    if (options.signal?.aborted) {
      stopped = "abort";
      finish(null);
      return;
    }

    let child: ChildProcessByStdio<null, Readable, Readable>;
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env: options.env ? { ...process.env, ...options.env } : process.env,
        stdio: ["ignore", "pipe", "pipe"],
        detached:
          process.platform !== "win32" &&
          (Boolean(options.timeoutMs) || options.signal !== undefined),
      });
    } catch (error) {
      fail(spawnError(command, options.cwd, error));
      return;
    }

    if (options.timeoutMs) timer = setTimeout(() => stop("timeout"), options.timeoutMs);
    if (options.signal) abortListener = addAbortListener(options.signal, () => stop("abort"));

    // A stream decoder keeps a multibyte character split across two chunks whole.
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      lastOutputAt = performance.now();
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
      lastOutputAt = performance.now();
    });
    child.on("error", (error) => fail(spawnError(command, options.cwd, error)));
    child.on("close", (code) => {
      if (stopped === undefined) finish(code);
    });

    function cleanup(): void {
      if (timer) clearTimeout(timer);
      abortListener?.[Symbol.dispose]();
    }

    function fail(error: unknown): void {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    }

    function stop(reason: "timeout" | "abort"): void {
      if (settled || stopped !== undefined) return;
      stopped = reason;
      idleMs = Math.round(performance.now() - lastOutputAt);
      cleanup();
      if (child.pid === undefined) return;
      void terminateCommand(child.pid).then(
        () => {
          child.stdout.destroy();
          child.stderr.destroy();
          finish(null);
        },
        (error: unknown) => {
          child.stdout.destroy();
          child.stderr.destroy();
          fail(error);
        },
      );
    }

    function finish(code: number | null): void {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        command,
        args: [...args],
        stdout,
        stderr,
        exitCode: stopped === undefined ? code : null,
        timedOut: stopped === "timeout",
        aborted: stopped === "abort",
        ...(idleMs === undefined ? {} : { idleMs }),
      });
    }
  });
}

/** What {@link Harness.probe} found. */
export interface HarnessProbe {
  installed: boolean;
  version: string | null;
}

/** What {@link Harness.locate} found on `PATH`. */
export interface HarnessLocation {
  /** The binary `probe()` asks; null when the harness names none. */
  probe: BinaryLocation | null;
  /** The binary a headless run starts; null without a headless mode. */
  invocation: BinaryLocation | null;
}

/** Cap on one `--version` probe. */
const VERSION_TIMEOUT_MS = 5000;

/**
 * @param binaries - Executable names to look up.
 * @returns {Promise<boolean>} Whether the locator finds any of them.
 */
export async function anyOnPath(binaries: readonly string[]): Promise<boolean> {
  const locator = process.platform === "win32" ? "where" : "which";
  for (const binary of binaries) {
    try {
      if ((await executeCommand(locator, [binary], {})).exitCode === 0) return true;
    } catch {
      continue;
    }
  }
  return false;
}

/**
 * @param binary - Executable to ask.
 * @returns {Promise<string | null>} Its `--version` stdout, or null.
 */
export async function versionOutput(binary: string): Promise<string | null> {
  try {
    const result = await executeCommand(binary, ["--version"], { timeoutMs: VERSION_TIMEOUT_MS });
    return result.exitCode === 0 ? result.stdout : null;
  } catch {
    return null;
  }
}

/**
 * Whether a subclass brought its own sync probe.
 *
 * @param harness - Harness to check.
 * @param key - The sync probe.
 * @returns {boolean} Whether anything below `Harness` defines it.
 */
function replaces(harness: Harness, key: "isInstalled" | "version"): boolean {
  let owner: object | null = harness;
  while (owner !== null && owner !== Harness.prototype) {
    if (Object.hasOwn(owner, key)) return true;
    owner = Object.getPrototypeOf(owner) as object | null;
  }
  return false;
}

/**
 * @param output - Output of `<binary> --version`.
 * @returns {string | null} The first semver in it.
 */
function semver(output: string): string | null {
  return /(\d+\.\d+\.\d+(?:-[\w.]+)?)/.exec(output)?.[1] ?? null;
}

/**
 * @param binaries - Executables to ask, in order.
 * @returns {Promise<string | null>} First semver from `--version`.
 */
async function askVersion(binaries: readonly string[]): Promise<string | null> {
  for (const binary of binaries) {
    const output = await versionOutput(binary);
    const version = output === null ? null : semver(output);
    if (version !== null) return version;
  }
  return null;
}

export abstract class Harness {
  abstract readonly id: HarnessId;
  abstract readonly name: string;
  abstract readonly binaries: string[];
  abstract readonly config: PathCandidate[];
  abstract readonly sessions: PathCandidate[];
  abstract readonly persistence: StorageDescriptor[];
  abstract readonly instructions: PathCandidate[];
  abstract readonly skills: PathCandidate[];
  /** User-scope skills directory that skill synchronization links; null when none is verified. */
  readonly skillsSyncTarget: SkillsSyncTarget | null = null;
  /** @returns {readonly SkillsSyncTarget[]} Templates to choose from before linking a directory. */
  get skillsSyncTargets(): readonly SkillsSyncTarget[] {
    return this.skillsSyncTarget === null ? [] : [this.skillsSyncTarget];
  }
  abstract readonly commands: PathCandidate[];
  /** Reusable prompt files; empty when no CLI template location is verified. */
  readonly promptTemplates: PathCandidate[] = [];
  /** Stable user-scope destination used by prompt template synchronization. */
  readonly promptTemplateSyncTarget: PromptTemplateSyncTarget | null = null;
  abstract readonly hooks: PathCandidate[];
  /** Where the harness keeps its temp files; empty when not verified. */
  readonly temp: PathCandidate[] = [];
  /** Environment variables that move a root of this harness; empty when none is verified. */
  readonly envOverrides: EnvOverride[] = [];
  abstract readonly capabilities: HarnessCapabilities;
  abstract readonly detection: HarnessDetection;
  /** Non-interactive invocation recipe; null when the harness has no headless mode. */
  abstract readonly invocation: HarnessInvocation | null;
  /** Native model-listing recipe; null when the harness cannot enumerate available models. */
  readonly modelListing: HarnessModelListing | null = null;
  /** Config files that hold MCP server definitions; empty when unknown or unsupported. */
  readonly mcpConfigs: McpConfigFile[] = [];
  /**
   * The user-scope global instructions file this harness reads, as a path
   * template; null when there is no stable file (or another harness's file
   * covers it via vendor compatibility).
   */
  readonly agentsFile: string | null = null;

  isInstalled(): boolean {
    const cmd = process.platform === "win32" ? "where" : "which";
    return this.binaries.some((binary) => {
      try {
        execFileSync(cmd, [binary], { stdio: "pipe" });
        return true;
      } catch {
        return false;
      }
    });
  }

  detectEnv(): boolean {
    return this.detection.envVars.some((v) => !!process.env[v]);
  }

  detectProject(cwd?: string): boolean {
    const dir = cwd ?? process.cwd();
    return this.detection.projectMarkers.some((marker) => existsSync(join(dir, marker)));
  }

  get version(): string | null {
    for (const binary of this.binaries) {
      try {
        const output = execFileSync(binary, ["--version"], {
          encoding: "utf8",
          stdio: ["pipe", "pipe", "pipe"],
          timeout: VERSION_TIMEOUT_MS,
        });
        const version = semver(output);
        if (version !== null) return version;
      } catch {
        continue;
      }
    }
    return null;
  }

  /**
   * `isInstalled()` and `version` off the event loop, unless a subclass overrides them sync.
   *
   * @returns {Promise<HarnessProbe>} Install state and version.
   */
  async probe(): Promise<HarnessProbe> {
    const installed = replaces(this, "isInstalled")
      ? this.isInstalled()
      : await anyOnPath(this.binaries);
    if (!installed) return { installed, version: null };
    const version = replaces(this, "version") ? this.version : await askVersion(this.binaries);
    return { installed, version };
  }

  /**
   * Which files a probe and a run would start, read off `PATH` without spawning either.
   *
   * @returns {HarnessLocation} Probe and run binary, each with the copies it hides.
   */
  locate(): HarnessLocation {
    const located = this.binaries.map((binary) => locateBinary(binary));
    const probe = located.find(({ path }) => path !== null) ?? located[0] ?? null;
    const run = this.invocation === null ? undefined : (this.invocation.binary ?? this.binaries[0]);
    return { probe, invocation: run === undefined ? null : locateBinary(run) };
  }

  /**
   * Invocation modes available without fallback or prompt-only restrictions.
   *
   * @returns {HarnessInvocationModes} The exact supported invocation modes.
   */
  get invocationModes(): HarnessInvocationModes {
    return {
      advisor: this.invocation?.noToolsArgs !== undefined,
      advisorStructured: this.invocation?.noToolsJsonArgs !== undefined,
      readOnly: this.invocation?.readOnlyArgs !== undefined,
      readOnlyStructured: this.invocation?.readOnlyJsonArgs !== undefined,
      agent: this.invocation?.args !== undefined,
      agentStructured: this.invocation?.jsonArgs !== undefined,
    };
  }

  /**
   * Whether a read-only run still has network for what it starts, MCP servers included.
   *
   * @param platform - Platform to answer for; defaults to this one.
   * @returns {boolean | null} The checked answer, or null when nobody checked.
   */
  readOnlyNetwork(platform: string = process.platform): boolean | null {
    const { readOnly, readOnlyStructured } = this.invocationModes;
    const network = readOnly || readOnlyStructured ? this.invocation?.readOnlyNetwork : undefined;
    if (network === undefined || !Object.hasOwn(network, platform)) return null;
    return network[platform as Platform] ?? null;
  }

  /**
   * Every tool a read-only run keeps, named as the CLI names them. No extension or MCP tool.
   *
   * @returns {string[] | null} The list, or null under a sandbox or without a read-only mode.
   */
  readOnlyTools(): string[] | null {
    const { readOnly, readOnlyStructured } = this.invocationModes;
    const tools = readOnly || readOnlyStructured ? this.invocation?.readOnlyTools : undefined;
    return tools === undefined ? null : [...tools];
  }

  /**
   * Expands the invocation template for one prompt, without spawning anything.
   * Returns null when the harness has no headless mode, or no structured mode
   * when `structured` is requested.
   *
   * @param prompt - Prompt inserted into the invocation template.
   * @param options - Requested model and execution mode.
   * @returns {{ command: string, args: string[] } | null} The executable invocation, or null.
   */
  buildInvocation(
    prompt: string,
    options: InvocationOptions = {},
  ): { command: string; args: string[] } | null {
    if (!this.invocation) return null;
    const command = this.invocation.binary ?? this.binaries[0];
    if (!command) return null;
    if (selectionError(this.id, this.invocation, options) !== null) return null;
    if (accessConflictError(this.id, this.invocation, options) !== null) return null;
    const template = invocationTemplate(this.invocation, requestedInvocationMode(options));
    if (!template) return null;
    return {
      command,
      args: buildInvocationArgs({ template, prompt }, this.invocation, options),
    };
  }

  /**
   * Explains why an invocation option set cannot be built, or returns null when supported.
   *
   * @param options - Requested model and execution mode.
   * @returns {string | null} The incompatibility reason, or null when supported.
   */
  invocationError(options: InvocationOptions = {}): string | null {
    if (!this.invocation) return `Harness ${this.id} has no non-interactive invocation`;
    const unsupported = selectionError(this.id, this.invocation, options);
    if (unsupported !== null) return unsupported;
    const conflict = accessConflictError(this.id, this.invocation, options);
    if (conflict !== null) return conflict;
    const mode = requestedInvocationMode(options);
    if (invocationTemplate(this.invocation, mode)) return null;

    const error = `Harness ${this.id} has no ${INVOCATION_MODE_DESCRIPTION[mode]} invocation`;
    return `${error}${invocationRetryHint(this.invocation, mode, options)}`;
  }

  /**
   * Runs one prompt through the harness non-interactively and collects the
   * output. stdin is closed so a harness that falls back to interactive mode
   * exits instead of waiting forever. Inside a harness that `invoke` started, it rejects.
   *
   * @param prompt - Prompt sent to the harness.
   * @param options - Invocation, environment, timeout, and cancellation options.
   * @returns {Promise<InvokeResult>} The completed process result.
   */
  async invoke(prompt: string, options: InvokeOptions = {}): Promise<InvokeResult> {
    const parent = process.env[PARENT_ENV];
    if (parent) {
      throw new Error(
        `Nested run refused: this process already runs inside ${parent}, started by harnesses. ` +
          `${this.id} under it would stack agents, and in a read-only sandbox it gets no network ` +
          `and hangs until the deadline. Answer without it`,
      );
    }

    const invocationOptions = {
      model: options.model,
      effort: options.effort,
      images: options.images,
      extensions: options.extensions,
      structured: options.structured,
      tools: options.tools,
      readOnly: options.readOnly,
      resume: options.resume,
      sessionId: options.sessionId,
    };
    const built = requireInvocation(this, prompt, invocationOptions);
    checkImageFiles(options);
    const versionError = this.readOnlyVersionError(invocationOptions);
    if (versionError) throw new Error(versionError);

    const command = { ...options, env: { ...options.env, [PARENT_ENV]: this.id } };
    const streamArgs = options.structured ? undefined : this.invocation?.streamArgs;
    const run = streamArgs
      ? executeCommand(built.command, [...built.args, ...streamArgs], command).then((result) => ({
          ...result,
          stdout: this.foldStreamOutput(result.stdout, !result.timedOut && !result.aborted),
          stderr: result.stderr + this.streamDiagnostics(result.stdout),
        }))
      : executeCommand(built.command, built.args, command);
    const result = await run;
    return {
      ...result,
      ...runFlags(
        result,
        invocationOptions,
        this.invocation?.noExtensionsArgs !== undefined && this.stoppedByExtension(result.stderr),
      ),
    };
  }

  /**
   * Reads a failed run's stderr for an extension that stopped it before the prompt.
   * Only asked when the recipe has `noExtensionsArgs`; the base knows no CLI's wording.
   *
   * @param _stderr - The failed run's stderr.
   * @returns {boolean} True when skipping extensions would let the run through.
   */
  protected stoppedByExtension(_stderr: string): boolean {
    return false;
  }

  /**
   * Turns the events a `streamArgs` run printed back into the text the plain
   * run would have printed.
   *
   * @param _stdout - Event output as captured, possibly cut short.
   * @param _complete - False when a deadline or cancellation stopped the run.
   * @returns {string} The answer text, or what the model had written so far.
   */
  protected foldStreamOutput(_stdout: string, _complete: boolean): string {
    throw new Error(`Harness ${this.id} does not implement stream output folding`);
  }

  /**
   * What the plain run would have put on stderr, read from a `streamArgs` run's events.
   *
   * @param _stdout - Event output as captured, possibly cut short.
   * @returns {string} The extra stderr text; none by default.
   */
  protected streamDiagnostics(_stdout: string): string {
    return "";
  }

  /**
   * Explains why the installed CLI cannot run a read-only recipe that carries a
   * version floor, or returns null when no floor applies or the installed
   * version meets it. An unknown version fails closed, like a missing recipe.
   *
   * @param options - Requested execution mode.
   * @returns {string | null} The version incompatibility, or null when the run may proceed.
   */
  private readOnlyVersionError(options: InvocationOptions): string | null {
    if (this.invocation?.readOnlyMinVersion === undefined || options.readOnly !== true) return null;
    return readOnlyVersionError(this.id, this.invocation, this.version);
  }

  /**
   * Expands the native model-listing recipe without spawning anything.
   *
   * @param search - Optional model search filter; without native `searchArgs` it is applied
   *   to the parsed output instead, so the command is the unfiltered one.
   * @returns {{ command: string, args: string[] } | null} The command, or null when unsupported.
   */
  buildModelListInvocation(search?: string): { command: string; args: string[] } | null {
    if (!this.modelListing) return null;
    const command = this.binaries[0];
    if (!command) return null;
    const template =
      search === undefined
        ? this.modelListing.args
        : (this.modelListing.searchArgs ?? this.modelListing.args);
    return {
      command,
      args: template.map((arg) => arg.replaceAll("{search}", () => search ?? "")),
    };
  }

  /**
   * Runs the harness's native model-listing command and normalizes its output.
   * stdin is closed for the same reason as {@link invoke}.
   *
   * @param options - Search, environment, timeout, and cancellation options.
   * @returns {Promise<ListModelsResult>} The normalized command and model result.
   */
  async listModels(options: ListModelsOptions = {}): Promise<ListModelsResult> {
    const built = this.buildModelListInvocation(options.search);
    if (!built) throw new Error(modelListingError(this.id, this.invocation));

    const result = await executeCommand(built.command, built.args, options);
    if (result.timedOut || result.aborted || result.exitCode !== 0)
      return { ...result, models: [] };

    const models = this.parseModelListingOutput(result.stdout);
    if (options.search === undefined || this.modelListing?.searchArgs) return { ...result, models };
    const search = options.search.toLowerCase();
    return { ...result, models: models.filter((model) => model.id.toLowerCase().includes(search)) };
  }

  /**
   * The value `model` takes for one listed model: `provider/id` unless the
   * harness overrides it.
   *
   * @param model - A model returned by {@link listModels}.
   * @returns {string} The selector this harness's `modelArgs` accept.
   */
  modelSelector(model: Readonly<AvailableModel>): string {
    return `${model.provider}/${model.id}`;
  }

  /**
   * Converts a successful native model-listing response to the shared shape.
   *
   * @param _stdout - Native command output to parse.
   */
  protected parseModelListingOutput(_stdout: string): AvailableModel[] {
    throw new Error(`Harness ${this.id} does not implement model-list output parsing`);
  }

  /**
   * Filters one candidate list to the platform and expands its path
   * templates: the shared pipeline behind {@link resolve} and the MCP
   * config surface.
   *
   * @param entries - Candidate paths to filter and resolve.
   * @param options - Platform and path-resolution overrides.
   * @returns {T[]} Resolved candidates supported on the selected platform.
   */
  resolveCandidates<T extends PathCandidate>(
    entries: readonly T[],
    options: ResolveOptions = {},
  ): T[] {
    const raw = options.platform ?? process.platform;

    if (!Object.hasOwn(SUPPORTED_PLATFORMS, raw)) {
      throw new Error(`Unsupported platform: ${raw}. Expected one of: linux, darwin, win32`);
    }

    const platform = raw as Platform;

    return entries
      .filter((entry) => !entry.platforms || entry.platforms.includes(platform))
      .map((entry) => ({ ...entry, path: resolvePathTemplate(entry.path, options) }));
  }

  resolve(options: ResolveOptions = {}): ResolvedPaths {
    return {
      config: this.resolveCandidates(this.config, options),
      sessions: this.resolveCandidates(this.sessions, options),
      instructions: this.resolveCandidates(this.instructions, options),
      skills: this.resolveCandidates(this.skills, options),
      skillsSyncTarget: this.resolveCandidates(this.skillsSyncTargets, options)[0] ?? null,
      commands: this.resolveCandidates(this.commands, options),
      promptTemplates: this.resolveCandidates(this.promptTemplates, options),
      promptTemplateSyncTarget:
        this.promptTemplateSyncTarget === null
          ? null
          : (this.resolveCandidates([this.promptTemplateSyncTarget], options)[0] ?? null),
      hooks: this.resolveCandidates(this.hooks, options),
      temp: this.resolveTemp(options),
    };
  }

  /**
   * Temp roots for the platform. A `temp` override set in the environment
   * replaces its default root, the same move the harness makes itself.
   *
   * @param options - Platform and path-resolution overrides.
   * @returns {PathCandidate[]} Resolved temp roots.
   */
  private resolveTemp(options: ResolveOptions): PathCandidate[] {
    const temp = this.resolveCandidates(this.temp, options);
    const override = this.resolveCandidates(this.envOverrides, options).find((entry) =>
      entry.relocates.includes("temp"),
    );
    const value = override ? process.env[override.variable] : undefined;
    if (!override || !value) return temp;
    return temp.map((entry) => ({ ...entry, path: moveRoot(entry.path, override.path, value) }));
  }
}

export type HarnessConstructor = new () => Harness;
