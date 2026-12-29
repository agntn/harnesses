/**
 * Tool executors behind the agent extensions.
 *
 * Each executor returns the text a caller reads plus the structured details a
 * harness can attach to the call. The text is compact JSON. A run's output is
 * the exception: it follows the status block as plain text, not as one JSON string.
 */
import { stripVTControlCharacters } from "node:util";
import { getAllHarnesses, getHarness, isHarnessId, listHarnesses } from "./registry.ts";
import {
  addMcpServer,
  listMcpServers,
  readMasterMcpServers,
  removeMcpServer,
  syncMcpServers,
} from "./mcp-servers.ts";
import type { McpConfigListing, SyncReport } from "./mcp-servers.ts";
import { readAgentsConfig, syncAgentsFiles } from "./agents-sync.ts";
import type { AgentsSyncReport } from "./agents-sync.ts";
export type { AgentsSyncReport } from "./agents-sync.ts";
export type { SyncReport } from "./mcp-servers.ts";
export type { PromptSyncReport } from "./prompt-sync.ts";
export type { HarnessInvocationModes } from "./types.ts";
import { syncPromptTemplates } from "./prompt-sync.ts";
import type { PromptSyncReport } from "./prompt-sync.ts";
export type { SkillsSyncReport } from "./skills-sync.ts";
import { syncSkills } from "./skills-sync.ts";
import type { SkillsSyncReport } from "./skills-sync.ts";
import { modelListingError, readOnlyVersionError, selectionError } from "./harness.ts";
import type { Harness, HarnessLocation } from "./harness.ts";
import { acceptsImages } from "./image-args.ts";
import type {
  AvailableModel,
  EnvOverride,
  HarnessCapabilities,
  HarnessDetection,
  HarnessId,
  HarnessInvocationModes,
  InvokeResult,
  ListModelsResult,
  McpServerConfig,
  PathCandidate,
  PromptTemplateSyncTarget,
  ResolvedPaths,
  SkillsSyncTarget,
  StorageDescriptor,
} from "./types.ts";

/** Text for the model plus details for the harness, shared by every tool surface. */
export interface ToolResult<Details> {
  content: Array<{ type: "text"; text: string }>;
  details: Details;
  /** Set when the tool could not answer. */
  isError?: boolean;
}

/** Install state of one harness on this machine, plus the runs harnesses_run takes for it. */
export interface HarnessStatus {
  id: HarnessId;
  name: string;
  installed: boolean;
  version: string | null;
  /** Takes `tools: false`, an advisor without tools. */
  advisor: boolean;
  /** Takes `tools: true` with `readOnly: true`; false while the installed CLI is too old for it. */
  readOnly: boolean;
  /** Takes `tools: true`, the full agent. */
  agent: boolean;
  /** The probe binary, first on `PATH`; null when nothing there answers to it. */
  path: string | null;
  /** Later copies on `PATH` that `path` hides; absent when there are none. */
  shadowed?: string[];
  /** File `harnesses run` starts, only when it's another binary; null if missing. */
  runPath?: string | null;
  /** Later copies of the run binary; absent when there are none. */
  runShadowed?: string[];
}

/** The {@link HarnessStatus} fields that say which files run. */
type BinaryPaths = Pick<HarnessStatus, "path" | "shadowed" | "runPath" | "runShadowed">;

/**
 * Status fields of one location, without repeats or empty lists.
 *
 * @param location - What {@link Harness.locate} found.
 * @returns {BinaryPaths} The path fields for one status row.
 */
function binaryPaths(location: HarnessLocation): BinaryPaths {
  const { probe, invocation } = location;
  const paths: BinaryPaths = { path: probe?.path ?? null };
  if (probe !== null && probe.shadowed.length > 0) paths.shadowed = probe.shadowed;
  if (invocation === null || invocation.binary === probe?.binary) return paths;
  paths.runPath = invocation.path;
  if (invocation.shadowed.length > 0) paths.runShadowed = invocation.shadowed;
  return paths;
}

/** Every registered harness with its install state, as scanned by {@link detectHarnesses}. */
export interface HarnessListing {
  harnesses: HarnessStatus[];
}

/** Full metadata for one harness, including paths resolved for this platform. */
export interface HarnessMetadata {
  id: HarnessId;
  name: string;
  binaries: string[];
  capabilities: HarnessCapabilities;
  invocationModes: HarnessInvocationModes;
  /** Network for what a read-only run starts here, MCP servers included; null when unknown. */
  readOnlyNetwork: boolean | null;
  /** Every tool a read-only run keeps, no extension or MCP ones. Null when a sandbox decides. */
  readOnlyTools: string[] | null;
  modelListing: boolean;
  /** What `model` takes when the harness can't list its models; null when no hint is recorded. */
  modelHint: string | null;
  modelSelection: boolean;
  effortSelection: boolean;
  /** Whether `harnesses run` accepts `--image`. `harnesses_run` doesn't. */
  cliImageInput: boolean;
  /** Whether `extensions: false` works here, starting the run without extension discovery. */
  extensionsOptional: boolean;
  /** Whether `resume` continues a session here. */
  sessionResume: boolean;
  /** Whether `sessionId` names a new session here. */
  sessionIdSelection: boolean;
  config: PathCandidate[];
  sessions: PathCandidate[];
  instructions: PathCandidate[];
  skills: PathCandidate[];
  skillsSyncTarget: SkillsSyncTarget | null;
  commands: PathCandidate[];
  promptTemplates: PathCandidate[];
  promptTemplateSyncTarget: PromptTemplateSyncTarget | null;
  hooks: PathCandidate[];
  temp: PathCandidate[];
  envOverrides: EnvOverride[];
  persistence: StorageDescriptor[];
  detection: HarnessDetection;
  resolved: ResolvedPaths;
}

/** Returned when the requested harness id is not registered. */
export interface UnknownHarness {
  error: string;
  known: HarnessId[];
}

/** Returned when a direct batch call bypasses the tool schema limits. */
export interface HarnessInfoInputError {
  error: string;
}

/** One harness lookup result. */
export type HarnessInfoResult = HarnessMetadata | UnknownHarness;

/** Scalar, batch, or rejected batch details from {@link harnessInfo}. */
export type HarnessInfoDetails = HarnessInfoResult | HarnessInfoResult[] | HarnessInfoInputError;

import { HARNESS_INFO_MAX_ITEMS, RUN_TIMEOUT_DEFAULT_SECONDS } from "./tool-schemas.ts";
export { HARNESS_INFO_MAX_ITEMS } from "./tool-schemas.ts";

/** Default wall-clock budget for one harness run, in seconds. */
export const RUN_DEFAULT_TIMEOUT_SECONDS = RUN_TIMEOUT_DEFAULT_SECONDS;

/** The run tool's per-stream cap: harness output is unbounded, model context is not. */
export const RUN_MAX_OUTPUT_CHARS = 8000;

/** What `harnesses run` adds when an extension stopped the run before the prompt. */
export const EXTENSION_RETRY_HINT = "An extension stopped the run; --no-extensions skips them all";

/** What the run tool and the CLI say about an advisor answer with a tool call written as text. */
export const TOOL_CALL_TEXT_WARNING =
  "The advisor wrote a tool call as text. Nothing ran it, so any result it reports from that call is unverified";

function text(data: unknown): Array<{ type: "text"; text: string }> {
  return [{ type: "text", text: JSON.stringify(data) }];
}

function unknownHarness(id: string): ToolResult<UnknownHarness> {
  const details: UnknownHarness = { error: `Unknown harness: ${id}`, known: listHarnesses() };
  return { content: text(details), details, isError: true };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The head a capped stream keeps; the rest is its tail, where answers live. */
const RUN_OUTPUT_HEAD_CHARS = RUN_MAX_OUTPUT_CHARS / 4;

/**
 * Steps a cut off the low half of a surrogate pair.
 *
 * @param output - The stream being cut.
 * @param index - Where the cut would land.
 * @returns {number} A cut that splits no character.
 */
function codePointBoundary(output: string, index: number): number {
  const code = output.codePointAt(index) ?? 0;
  return code >= 0xdc00 && code <= 0xdfff ? index - 1 : index;
}

function truncate(output: string): string {
  if (output.length <= RUN_MAX_OUTPUT_CHARS) return output;
  const headEnd = codePointBoundary(output, RUN_OUTPUT_HEAD_CHARS);
  const tailStart = codePointBoundary(
    output,
    output.length - (RUN_MAX_OUTPUT_CHARS - RUN_OUTPUT_HEAD_CHARS),
  );
  return `${output.slice(0, headEnd)}\n[truncated ${tailStart - headEnd} of ${output.length} characters]\n${output.slice(tailStart)}`;
}

type RunInvocationOptions = Readonly<{
  model?: string;
  effort?: string;
  extensions?: boolean;
  resume?: string;
  sessionId?: string;
  structured: boolean;
  tools: boolean;
  readOnly: boolean;
}>;

type InvocationMode = keyof HarnessInvocationModes;

const ALTERNATE_INVOCATION_MODE: Partial<Record<InvocationMode, InvocationMode>> = {
  advisor: "agent",
  advisorStructured: "agentStructured",
  agent: "advisor",
  agentStructured: "advisorStructured",
};

function selectedInvocationMode(
  structured: boolean,
  tools: boolean,
  readOnly: boolean,
): InvocationMode {
  if (readOnly) return structured ? "readOnlyStructured" : "readOnly";
  if (tools) return structured ? "agentStructured" : "agent";
  return structured ? "advisorStructured" : "advisor";
}

function invocationRetry(
  invocationModes: Readonly<HarnessInvocationModes>,
  mode: InvocationMode,
  options: RunInvocationOptions,
): RunFailure["retry"] {
  const withoutStructured = selectedInvocationMode(false, options.tools, options.readOnly);
  if (options.structured) {
    if (invocationModes[withoutStructured]) return { structured: false };
    const alternateWithoutStructured = ALTERNATE_INVOCATION_MODE[withoutStructured];
    if (alternateWithoutStructured && invocationModes[alternateWithoutStructured]) {
      return { structured: false, tools: !options.tools };
    }
  }

  const alternateMode = ALTERNATE_INVOCATION_MODE[mode];
  return alternateMode !== undefined && invocationModes[alternateMode]
    ? { tools: !options.tools }
    : undefined;
}

/** The run as its status block shows it: everything but the two streams. */
type RunStatus = Readonly<Omit<RunOutcome, "args" | "stdout" | "stderr">> & {
  readonly args: readonly string[];
};

type ListingStatus = Readonly<Omit<ModelsOutcome, "args" | "models" | "stderr">> & {
  readonly args: readonly string[];
  readonly models: readonly Readonly<ListedModel>[];
};

type RunStreams = Readonly<Partial<Pick<RunOutcome, "stdout" | "stderr">>>;

// oxlint-disable-next-line no-control-regex -- Terminal control bytes are precisely what this boundary removes.
const OUTPUT_CONTROLS = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;

/**
 * Strips what JSON quoting would escape: terminal sequences and control bytes; CRLF becomes LF.
 *
 * @param output - One capped stream.
 * @returns {string} The stream as plain text.
 */
function plainOutput(output: string): string {
  return stripVTControlCharacters(output).replaceAll("\r\n", "\n").replaceAll(OUTPUT_CONTROLS, " ");
}

/**
 * Lays a run or listing out as a JSON status block, then each stream as plain text:
 * a markdown answer quoted into a string escapes every code block and costs more tokens.
 *
 * @param outcome - The run or listing without its output.
 * @param streams - The capped streams; empty ones are left out.
 * @returns {Array<{ type: "text"; text: string }>} The text handed to the model.
 */
function runText(
  outcome: RunStatus | ListingStatus,
  streams: RunStreams,
): Array<{ type: "text"; text: string }> {
  const blocks = [JSON.stringify(outcome)];
  for (const name of ["stdout", "stderr"] as const) {
    const output = streams[name];
    if (output !== undefined && output.length > 0) blocks.push(`${name}:\n${plainOutput(output)}`);
  }
  return [{ type: "text", text: blocks.join("\n\n") }];
}

/**
 * The model, effort, extension skip and session a run asked for, each only when set.
 *
 * @param options - The run's invocation options.
 * @returns {RunSelections} The selections to echo.
 */
function runSelections(options: RunInvocationOptions): RunSelections {
  return {
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(options.effort === undefined ? {} : { effort: options.effort }),
    ...(options.extensions === false ? { extensions: false } : {}),
    ...(options.resume === undefined ? {} : { resume: options.resume }),
    ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
  };
}

/** What a run picked besides its mode, echoed back in its status. */
type RunSelections = Pick<RunOutcome, "model" | "effort" | "extensions" | "resume" | "sessionId">;

function completedRun(
  run: Readonly<{ id: HarnessId; templateArgs: readonly string[] }>,
  result: InvokeResult,
  options: RunInvocationOptions,
): ToolResult<RunOutcome> {
  const contentOutcome: Omit<RunOutcome, "stdout" | "stderr"> = {
    id: run.id,
    command: result.command,
    args: [...run.templateArgs],
    ...runSelections(options),
    structured: options.structured,
    tools: options.tools,
    readOnly: options.readOnly,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    aborted: result.aborted,
    ...(result.idleMs === undefined ? {} : { idleMs: result.idleMs }),
    ...(result.toolCallsAsText ? { warning: TOOL_CALL_TEXT_WARNING } : {}),
    ...(result.extensionLoadFailed ? { retry: { extensions: false } } : {}),
  };
  const stdout = truncate(result.stdout);
  const stderr = truncate(result.stderr);
  const details: RunOutcome = { ...contentOutcome, args: result.args, stdout, stderr };
  if (result.timedOut || result.exitCode !== 0) {
    return { content: runText(contentOutcome, { stdout, stderr }), details, isError: true };
  }
  return {
    content: runText(contentOutcome, stdout.length > 0 ? { stdout } : { stderr }),
    details,
  };
}

function unsupportedInvocation(
  harness: Harness,
  id: string,
  options: RunInvocationOptions,
): ToolResult<RunFailure> {
  const error = harness.invocationError(options) ?? `Invalid ${id} invocation`;
  const invocationModes = harness.invocationModes;
  const mode = selectedInvocationMode(options.structured, options.tools, options.readOnly);
  if (
    invocationModes[mode] ||
    harness.invocation === null ||
    selectionError(harness.id, harness.invocation, options) !== null
  ) {
    const details: RunFailure = { error };
    return { content: text(details), details, isError: true };
  }

  const retry = invocationRetry(invocationModes, mode, options);
  const details: RunFailure = {
    error,
    invocationModes,
    ...(retry === undefined ? {} : { retry }),
  };
  return { content: text(details), details, isError: true };
}

/**
 * Scans every registered harness for its binaries, paths and version, next to its run modes.
 * Probes run side by side, so the slowest CLI sets the pace.
 *
 * @returns {Promise<ToolResult<HarnessListing>>} The complete installation listing.
 */
export async function detectHarnesses(): Promise<ToolResult<HarnessListing>> {
  const scans = await Promise.all(
    getAllHarnesses().map(async (harness) => ({ harness, ...(await harness.probe()) })),
  );
  const details: HarnessListing = {
    harnesses: scans.map(({ harness, installed, version }) => {
      const { advisor, readOnly, agent } = harness.invocationModes;
      const belowFloor =
        installed && readOnlyVersionError(harness.id, harness.invocation, version) !== null;
      return {
        id: harness.id,
        name: harness.name,
        installed,
        version,
        advisor,
        readOnly: readOnly && !belowFloor,
        agent,
        ...binaryPaths(harness.locate()),
      };
    }),
  };

  return { content: text(details), details };
}

function harnessInfoResult(id: string): HarnessInfoResult {
  if (!isHarnessId(id)) return unknownHarness(id).details;

  const harness = getHarness(id);
  return {
    id: harness.id,
    name: harness.name,
    binaries: harness.binaries,
    capabilities: harness.capabilities,
    invocationModes: harness.invocationModes,
    readOnlyNetwork: harness.readOnlyNetwork(),
    readOnlyTools: harness.readOnlyTools(),
    modelListing: harness.modelListing !== null,
    modelHint: harness.invocation?.modelHint ?? null,
    modelSelection: harness.invocation?.modelArgs !== undefined,
    effortSelection: harness.invocation?.effortArgs !== undefined,
    cliImageInput: acceptsImages(harness.invocation),
    extensionsOptional: harness.invocation?.noExtensionsArgs !== undefined,
    sessionResume: harness.invocation?.resumeArgs !== undefined,
    sessionIdSelection: harness.invocation?.sessionIdArgs !== undefined,
    config: harness.config,
    sessions: harness.sessions,
    instructions: harness.instructions,
    skills: harness.skills,
    skillsSyncTarget: harness.skillsSyncTarget,
    commands: harness.commands,
    promptTemplates: harness.promptTemplates,
    promptTemplateSyncTarget: harness.promptTemplateSyncTarget,
    hooks: harness.hooks,
    temp: harness.temp,
    envOverrides: harness.envOverrides,
    persistence: harness.persistence,
    detection: harness.detection,
    resolved: harness.resolve(),
  };
}

/**
 * One lookup as the model reads it: every path list once, in
 * {@link HarnessMetadata.resolved}, and the env overrides with their default
 * roots resolved the same way.
 */
type HarnessInfoText =
  | Omit<
      HarnessMetadata,
      | "config"
      | "sessions"
      | "instructions"
      | "skills"
      | "skillsSyncTarget"
      | "commands"
      | "promptTemplates"
      | "promptTemplateSyncTarget"
      | "hooks"
      | "temp"
    >
  | UnknownHarness;

/**
 * Leaves the path templates out of the text: `resolved` already carries each
 * of them for this machine, so they only doubled every answer. Env overrides
 * have no resolved copy, so their own roots are resolved in place.
 *
 * @param result - One lookup result.
 * @returns {HarnessInfoText} The lookup with its path lists shown once.
 */
function harnessInfoText(result: HarnessInfoResult): HarnessInfoText {
  if ("error" in result) return result;
  const {
    id,
    name,
    binaries,
    capabilities,
    invocationModes,
    readOnlyNetwork,
    readOnlyTools,
    modelListing,
    modelHint,
    modelSelection,
    effortSelection,
    cliImageInput,
    extensionsOptional,
    sessionResume,
    sessionIdSelection,
    envOverrides,
    persistence,
    detection,
    resolved,
  } = result;
  return {
    id,
    name,
    binaries,
    capabilities,
    invocationModes,
    readOnlyNetwork,
    readOnlyTools,
    modelListing,
    modelHint,
    modelSelection,
    effortSelection,
    cliImageInput,
    extensionsOptional,
    sessionResume,
    sessionIdSelection,
    envOverrides: getHarness(id).resolveCandidates(envOverrides),
    persistence,
    detection,
    resolved,
  };
}

/** Full metadata for one harness, with paths resolved for the current platform. */
export function harnessInfo(id: string): ToolResult<HarnessInfoResult>;
/** Full metadata for several harnesses, preserving input order and errors for each item. */
export function harnessInfo(
  ids: readonly string[],
): ToolResult<HarnessInfoResult[] | HarnessInfoInputError>;
export function harnessInfo(input: string | readonly string[]): ToolResult<HarnessInfoDetails>;
export function harnessInfo(input: string | readonly string[]): ToolResult<HarnessInfoDetails> {
  if (typeof input === "string") {
    const details = harnessInfoResult(input);
    return {
      content: text(harnessInfoText(details)),
      details,
      ...("error" in details ? { isError: true } : {}),
    };
  }

  if (input.length < 1 || input.length > HARNESS_INFO_MAX_ITEMS) {
    const details: HarnessInfoInputError = {
      error: `harnesses_info accepts between 1 and ${HARNESS_INFO_MAX_ITEMS} ids`,
    };
    return { content: text(details), details, isError: true };
  }

  const details = input.map(harnessInfoResult);
  return {
    content: text(details.map(harnessInfoText)),
    details,
    ...(details.some((result) => "error" in result) ? { isError: true } : {}),
  };
}

/** Options accepted by {@link listHarnessModels}. */
export interface ModelsOptions {
  search?: string;
  cwd?: string;
  /** Wall-clock budget in seconds; defaults to {@link RUN_DEFAULT_TIMEOUT_SECONDS}. */
  timeoutSeconds?: number;
  /** Cancel the owned command through the host request signal. */
  signal?: AbortSignal;
}

/** A listed model with the `model` value {@link runHarness} takes for it. */
export interface ListedModel extends AvailableModel {
  selector: string;
}

/** One completed native model-listing query. */
export interface ModelsOutcome {
  id: HarnessId;
  command: string;
  args: string[];
  search?: string;
  models: ListedModel[];
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  /** Milliseconds without output before the listing was stopped; absent when it exited on its own. */
  idleMs?: number;
  stderr: string;
}

/**
 * Lists the models currently available to one harness through its native CLI.
 *
 * @param id - Harness id to query.
 * @param options - Search, working-directory, and timeout options.
 * @returns {Promise<ToolResult<ModelsOutcome | RunFailure>>} The model listing or failure.
 */
export async function listHarnessModels(
  id: string,
  options: ModelsOptions = {},
): Promise<ToolResult<ModelsOutcome | RunFailure>> {
  if (!isHarnessId(id)) return unknownHarness(id);

  const harness = getHarness(id);
  const built = harness.buildModelListInvocation(options.search);
  if (!built) {
    const details: RunFailure = { error: modelListingError(id, harness.invocation) };
    return { content: text(details), details, isError: true };
  }

  const timeoutSeconds = options.timeoutSeconds ?? RUN_DEFAULT_TIMEOUT_SECONDS;
  let result: ListModelsResult;
  try {
    result = await harness.listModels({
      search: options.search,
      cwd: options.cwd,
      timeoutMs: timeoutSeconds * 1000,
      signal: options.signal,
    });
  } catch (error) {
    const details: RunFailure = { error: `Failed to list ${id} models: ${errorMessage(error)}` };
    return { content: text(details), details, isError: true };
  }

  const models = result.models.map((model) => ({
    ...model,
    selector: harness.modelSelector(model),
  }));
  return completedListing(result, models, { id: harness.id, search: options.search });
}

function completedListing(
  result: InvokeResult,
  models: readonly Readonly<ListedModel>[],
  listing: Readonly<{ id: HarnessId; search: string | undefined }>,
): ToolResult<ModelsOutcome> {
  const { id, search } = listing;
  const contentOutcome: Omit<ModelsOutcome, "stderr"> = {
    id,
    command: result.command,
    args: [...result.args],
    ...(search === undefined ? {} : { search }),
    models: [...models],
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    aborted: result.aborted,
    ...(result.idleMs === undefined ? {} : { idleMs: result.idleMs }),
  };
  const stderr = truncate(result.stderr);
  const details: ModelsOutcome = { ...contentOutcome, stderr };
  if (result.timedOut || result.exitCode !== 0) {
    return { content: runText(contentOutcome, { stderr }), details, isError: true };
  }
  return { content: runText(contentOutcome, {}), details };
}

/** Options accepted by {@link runHarness}. */
export interface RunOptions {
  cwd?: string;
  /** Harness-native model id or selector. */
  model?: string;
  /** Reasoning effort in the harness's own words; rejected where `effortArgs` is missing. */
  effort?: string;
  /** Load extensions, the default; `false` skips discovery and is rejected where `noExtensionsArgs` is missing. */
  extensions?: boolean;
  /** Session id to continue; rejected where `resumeArgs` is missing. */
  resume?: string;
  /** Id for a new session; rejected where `sessionIdArgs` is missing. */
  sessionId?: string;
  /** Wall-clock budget in seconds; defaults to {@link RUN_DEFAULT_TIMEOUT_SECONDS}. */
  timeoutSeconds?: number;
  /** Cancel the owned command through the host request signal. */
  signal?: AbortSignal;
  /** Use the harness's structured (JSON) output mode instead of plain text. */
  structured?: boolean;
  /** Enable tools; defaults to a native advisor without tools invocation. */
  tools?: boolean;
  /** Require native enforcement of read-only tool access. Implies tools when `tools` is omitted; `tools: false` rejects the run. */
  readOnly?: boolean;
}

/** One completed (or failed) harness run, with output capped for the model. */
export interface RunOutcome {
  id: HarnessId;
  command: string;
  /** Expanded arguments; the model's text keeps "{prompt}" instead, it wrote the prompt itself. */
  args: string[];
  model?: string;
  effort?: string;
  /** Present when the run skipped extension discovery. */
  extensions?: false;
  /** Present when the run continued a session. */
  resume?: string;
  /** Present when the run started a session under this id. */
  sessionId?: string;
  structured: boolean;
  tools: boolean;
  readOnly: boolean;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  /** Milliseconds without output before the run was stopped; absent when it exited on its own. */
  idleMs?: number;
  /** Present when an advisor answer holds a tool call written as text. */
  warning?: string;
  /** Present when the run failed on an extension that `extensions: false` would have skipped. */
  retry?: { readonly extensions: false };
  stdout: string;
  stderr: string;
}

/** Returned when the harness cannot be run at all. */
export interface RunFailure {
  error: string;
  known?: HarnessId[];
  /** Modes accepted by the selected harness when invocation mode caused the failure. */
  invocationModes?: HarnessInvocationModes;
  /** Explicit mode change that makes the same invocation shape executable. */
  retry?: { structured: false; tools?: boolean } | { tools: boolean };
}

function normalizedRunAccess(options: Readonly<RunOptions>): {
  tools: boolean;
  readOnly: boolean;
} {
  const readOnly = options.readOnly ?? false;
  return { readOnly, tools: options.tools ?? readOnly };
}

/**
 * Runs one prompt through a harness's normalized non-interactive invocation.
 *
 * Tool use defaults to a native advisor without tools invocation. Harnesses that
 * cannot disable tools reject that mode; setting `tools` selects their full
 * agent invocation. `model` and `effort` are translated through the harness-specific recipe.
 * This layer also closes stdin, enforces the timeout, caps the echoed output,
 * and leaves the prompt out of the echoed invocation.
 *
 * @param id - Harness id to run.
 * @param prompt - Prompt sent to the selected harness.
 * @param options - Model, mode, working-directory, and timeout options.
 * @returns {Promise<ToolResult<RunOutcome | RunFailure>>} The capped run outcome or failure.
 */
export async function runHarness(
  id: string,
  prompt: string,
  options: RunOptions = {},
): Promise<ToolResult<RunOutcome | RunFailure>> {
  if (!isHarnessId(id)) return unknownHarness(id);

  const harness = getHarness(id);
  const structured = options.structured ?? false;
  const { tools, readOnly } = normalizedRunAccess(options);
  const invocationOptions = {
    model: options.model,
    effort: options.effort,
    extensions: options.extensions,
    resume: options.resume,
    sessionId: options.sessionId,
    structured,
    tools,
    readOnly,
  };
  const template = harness.buildInvocation("{prompt}", invocationOptions);
  if (!template) {
    return unsupportedInvocation(harness, id, invocationOptions);
  }

  const timeoutSeconds = options.timeoutSeconds ?? RUN_DEFAULT_TIMEOUT_SECONDS;

  let result: InvokeResult;
  try {
    result = await harness.invoke(prompt, {
      cwd: options.cwd,
      model: options.model,
      effort: options.effort,
      extensions: options.extensions,
      resume: options.resume,
      sessionId: options.sessionId,
      timeoutMs: timeoutSeconds * 1000,
      signal: options.signal,
      structured,
      tools,
      readOnly,
    });
  } catch (error) {
    const details: RunFailure = { error: `Failed to run ${id}: ${errorMessage(error)}` };
    return { content: text(details), details, isError: true };
  }

  return completedRun({ id: harness.id, templateArgs: template.args }, result, invocationOptions);
}

/** MCP server listings for one harness or all of them. */
export interface McpListing {
  harnesses: Array<{ id: HarnessId; configs: McpConfigListing[] }>;
}

/** Marker used only at the tool and CLI boundary, leaving config reads lossless for edits. */
const MCP_REDACTED_VALUE = "<redacted>";
const MCP_CONFIG_ERROR = "Unable to read or parse MCP config";

function redactMcpValues(values: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.keys(values).map((key) => [key, MCP_REDACTED_VALUE]));
}

/** Flag and variable names that smell like a credential. Overmasking beats a leak. */
const MCP_SECRET_NAME = /key|token|secret|pass|auth|credential|cookie|header|session|signature/i;
/** A URL by scheme, by `user:pass@` or by a query, so package specs like `pkg@1.2` stay. */
const MCP_URL_LIKE = /^[a-z][\d+.a-z-]*:\/\/|^[^\s/:@]+:[^\s/]*@|\?/i;
const MCP_FLAG_ASSIGNMENT = /^(-{1,2}[^=]+)=(.*)$/s;
const MCP_ENV_ASSIGNMENT = /^([a-z_]\w*)=(.*)$/is;
const MCP_HEADER_NAME = /^([\w-]+):/;
/** Only an `Authorization: Bearer …` line keeps its name; `sk-abc:def` shows nothing. */
const MCP_HEADER_LINE = /^([a-z][\w-]*):\s/i;
const MCP_PARAM_NAME = /^[\w%.[\]-]+$/;
/** A path segment that reads like a key: long, no dots, letters and digits mixed. */
const MCP_PATH_TOKEN = /^(?=.*\d)(?=.*[a-z])[\w-]{20,}$/i;

/**
 * Hides a secret value, keeping the header name of an `Authorization: Bearer …` line.
 *
 * @param value - The secret value.
 * @returns {string} The masked value.
 */
function redactSecret(value: string): string {
  const header = MCP_HEADER_LINE.exec(value)?.[1];
  return header === undefined ? MCP_REDACTED_VALUE : `${header}: ${MCP_REDACTED_VALUE}`;
}

/**
 * Masks every value of an `&` list, keeping names that are plain words.
 *
 * @param params - Query or fragment text without its leading `?` or `#`.
 * @returns {string} The masked list.
 */
function redactParams(params: string): string {
  return params
    .split("&")
    .map((param) => {
      const name = param.slice(0, Math.max(param.indexOf("="), 0));
      if (MCP_PARAM_NAME.test(name)) return `${name}=${MCP_REDACTED_VALUE}`;
      return param === "" ? "" : MCP_REDACTED_VALUE;
    })
    .join("&");
}

/**
 * Masks the query and the fragment, where only the first `?` and `#` split anything.
 *
 * @param tail - URL part from the first `?` or `#` on.
 * @returns {string} The masked tail.
 */
function redactUrlParams(tail: string): string {
  const hash = tail.indexOf("#");
  const query = hash < 0 ? tail : tail.slice(0, hash);
  const fragment = hash < 0 ? "" : `#${redactParams(tail.slice(hash + 1))}`;
  return (query === "" ? "" : `?${redactParams(query.slice(1))}`) + fragment;
}

/**
 * Masks user info, key-like path segments and parameter values of a URL.
 *
 * @param value - The URL.
 * @returns {string} The masked URL.
 */
function redactUrl(value: string): string {
  const cut = value.search(/[#?]/);
  const head = (cut < 0 ? value : value.slice(0, cut))
    .replace(/^((?:[a-z][\d+.a-z-]*:(?=\/))?\/*)[^/]*@/i, `$1${MCP_REDACTED_VALUE}@`)
    .split("/")
    .map((segment) => (MCP_PATH_TOKEN.test(segment) ? MCP_REDACTED_VALUE : segment))
    .join("/");
  return cut < 0 ? head : head + redactUrlParams(value.slice(cut));
}

/**
 * Masks an argument only when it looks like a URL, so plain paths stay readable.
 *
 * @param value - The argument or its assigned value.
 * @returns {string} The masked URL, or the untouched value.
 */
function redactArgUrl(value: string): string {
  return MCP_URL_LIKE.test(value) ? redactUrl(value) : value;
}

/**
 * Tells whether an argument is a credential flag waiting for its value.
 *
 * @param arg - The argument.
 * @returns {boolean} True for `--api-key` and friends.
 */
function isSecretFlag(arg: string): boolean {
  return arg.startsWith("-") && !arg.includes("=") && MCP_SECRET_NAME.test(arg);
}

/**
 * Masks a `NAME=value` or `--flag=value` pair, judging the value by its name.
 *
 * @param name - Variable or flag name.
 * @param value - The assigned value.
 * @returns {string} The masked pair.
 */
function redactAssignment(name: string, value: string): string {
  return `${name}=${MCP_SECRET_NAME.test(name) ? redactSecret(value) : redactArgUrl(value)}`;
}

/**
 * Masks one command argument by its own shape and the flag before it.
 *
 * @param arg - The argument.
 * @param afterSecretFlag - Whether a credential flag came right before it.
 * @returns {string} The masked argument.
 */
function redactArg(arg: string, afterSecretFlag: boolean): string {
  const header = MCP_HEADER_NAME.exec(arg)?.[1] ?? "";
  if (afterSecretFlag || MCP_SECRET_NAME.test(header)) return redactSecret(arg);
  const [, name, value] = MCP_FLAG_ASSIGNMENT.exec(arg) ?? MCP_ENV_ASSIGNMENT.exec(arg) ?? [];
  if (name === undefined || value === undefined) return redactArgUrl(arg);
  return redactAssignment(name, value);
}

/**
 * Masks credentials in stdio args: flag values, `NAME=value` pairs and URLs.
 *
 * @param args - The server's command arguments.
 * @returns {string[]} The masked arguments.
 */
function redactMcpArgs(args: readonly string[]): string[] {
  let afterSecretFlag = false;
  return args.map((arg) => {
    const masked = redactArg(arg, afterSecretFlag);
    afterSecretFlag = !afterSecretFlag && isSecretFlag(arg);
    return masked;
  });
}

/**
 * Tells whether the name filter keeps a config: it holds the server, or failed to parse and might.
 *
 * @param listing - One config, already filtered by name.
 * @returns {boolean} True when the config stays in the listing.
 */
function mayHoldServer(listing: McpConfigListing): boolean {
  return listing.servers.length > 0 || listing.error !== undefined;
}

/** Result of one MCP config mutation. */
export interface McpMutation {
  id: HarnessId;
  path: string;
  action: "added" | "replaced" | "removed" | "noop";
}

/** Flat tool parameters describing one MCP server, shared by every surface. */
export interface McpServerParams {
  name: string;
  transport?: McpServerConfig["transport"];
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

/**
 * Builds the normalized server shape from flat tool parameters.
 *
 * @param params - Flat MCP server parameters.
 * @returns {McpServerConfig} The normalized server configuration.
 */
export function toMcpServerConfig(params: McpServerParams): McpServerConfig {
  const server: McpServerConfig = {
    name: params.name,
    transport: params.transport ?? (params.url ? "http" : "stdio"),
  };
  if (params.command !== undefined) server.command = params.command;
  if (params.args !== undefined) server.args = params.args;
  if (params.env !== undefined) server.env = params.env;
  if (params.url !== undefined) server.url = params.url;
  if (params.headers !== undefined) server.headers = params.headers;
  return server;
}

/**
 * Lists configured MCP servers, normalized across harness config dialects.
 *
 * @param id - Optional harness id; omission lists every harness.
 * @param name - Optional server name; only servers with exactly this name stay.
 * @returns {ToolResult<McpListing | UnknownHarness>} The normalized listing or id error.
 */
export function mcpList(id?: string, name?: string): ToolResult<McpListing | UnknownHarness> {
  if (id !== undefined && !isHarnessId(id)) return unknownHarness(id);

  const targets = id !== undefined && isHarnessId(id) ? [getHarness(id)] : getAllHarnesses();
  const details: McpListing = {
    harnesses: targets
      .map((harness) => ({
        id: harness.id,
        configs: listMcpServers(harness)
          .map((listing) => ({
            ...listing,
            ...(listing.error === undefined ? {} : { error: MCP_CONFIG_ERROR }),
            servers: listing.servers
              .filter((server) => name === undefined || server.name === name)
              .map((server) => ({
                ...server,
                ...(server.args === undefined ? {} : { args: redactMcpArgs(server.args) }),
                ...(server.url === undefined ? {} : { url: redactUrl(server.url) }),
                ...(server.env === undefined ? {} : { env: redactMcpValues(server.env) }),
                ...(server.headers === undefined
                  ? {}
                  : { headers: redactMcpValues(server.headers) }),
              })),
          }))
          .filter((listing) => name === undefined || mayHoldServer(listing)),
      }))
      .filter((entry) => entry.configs.length > 0),
  };

  return { content: text(details), details };
}

function mcpMutate(
  id: string,
  mutate: (harness: Harness) => { path: string; action: McpMutation["action"] },
): ToolResult<McpMutation | RunFailure> {
  if (!isHarnessId(id)) return unknownHarness(id);

  try {
    const { path, action } = mutate(getHarness(id));
    const details: McpMutation = { id, path, action };
    return { content: text(details), details, ...(action === "noop" ? { isError: true } : {}) };
  } catch (error) {
    const details: RunFailure = { error: errorMessage(error) };
    return { content: text(details), details, isError: true };
  }
}

/**
 * Adds or replaces one MCP server in a harness's config.
 *
 * @param id - Target harness id.
 * @param params - Server parameters to normalize and write.
 * @param scope - User or project config scope.
 * @returns {ToolResult<McpMutation | RunFailure>} The mutation outcome or failure.
 */
export function mcpAdd(
  id: string,
  params: McpServerParams,
  scope: "user" | "project" = "user",
): ToolResult<McpMutation | RunFailure> {
  return mcpMutate(id, (harness) => {
    const { path, replaced } = addMcpServer(harness, toMcpServerConfig(params), { scope });
    return { path, action: replaced ? "replaced" : "added" };
  });
}

/**
 * Removes one MCP server from a harness's config.
 *
 * @param id - Target harness id.
 * @param name - Server name to remove.
 * @param scope - User or project config scope.
 * @returns {ToolResult<McpMutation | RunFailure>} The mutation outcome or failure.
 */
export function mcpRemove(
  id: string,
  name: string,
  scope: "user" | "project" = "user",
): ToolResult<McpMutation | RunFailure> {
  return mcpMutate(id, (harness) => {
    const { path, removed } = removeMcpServer(harness, name, { scope });
    return { path, action: removed ? "removed" : "noop" };
  });
}

/**
 * Pushes the master MCP list from ~/.config/agntn/mcp.jsonc into harness configs.
 * A misspelled id in excludes or keep fails the run before the first write.
 *
 * @param id - Optional harness id; omission targets every harness.
 * @param check - Report intended changes without writing them.
 * @returns {ToolResult<SyncReport | RunFailure>} The sync report or failure.
 */
export function mcpSync(id?: string, check = false): ToolResult<SyncReport | RunFailure> {
  if (id !== undefined && !isHarnessId(id)) return unknownHarness(id);

  try {
    const master = readMasterMcpServers();
    const unknown = [
      ...master.excludes
        .filter((entry) => !isHarnessId(entry))
        .map((entry) => `${entry} (excludes)`),
      ...Object.entries(master.serverExcludes).flatMap(([name, excludes]) =>
        excludes
          .filter((entry) => !isHarnessId(entry))
          .map((entry) => `${entry} (excludes of ${name})`),
      ),
      ...Object.keys(master.keep)
        .filter((entry) => !isHarnessId(entry))
        .map((entry) => `${entry} (keep)`),
    ];
    if (unknown.length > 0) {
      const details: RunFailure = {
        error: `Master MCP list names unknown harnesses: ${unknown.join(", ")}`,
        known: listHarnesses(),
      };
      return { content: text(details), details, isError: true };
    }
    const details = syncMcpServers(
      id !== undefined && isHarnessId(id) ? [getHarness(id)] : getAllHarnesses(),
      { check },
    );
    return { content: text(details), details };
  } catch (error) {
    const details: RunFailure = { error: errorMessage(error) };
    return { content: text(details), details, isError: true };
  }
}

/**
 * Links every harness's global instructions file to the master AGENTS.md.
 *
 * @param id - Optional harness id; omission targets every harness.
 * @param check - Report intended changes without writing them.
 * @returns {ToolResult<AgentsSyncReport | RunFailure>} The sync report or failure.
 */
export function agentsSync(id?: string, check = false): ToolResult<AgentsSyncReport | RunFailure> {
  if (id !== undefined && !isHarnessId(id)) return unknownHarness(id);

  try {
    // Preflight before any write: a typo in excludes must fail the whole run,
    // not silently adopt the harness it was meant to protect.
    const unknown = readAgentsConfig().excludes.filter((entry) => !isHarnessId(entry));
    if (unknown.length > 0) {
      const details: RunFailure = {
        error: `Agents config excludes unknown harnesses: ${unknown.join(", ")}`,
        known: listHarnesses(),
      };
      return { content: text(details), details, isError: true };
    }
    const details = syncAgentsFiles(
      id !== undefined && isHarnessId(id) ? [getHarness(id)] : getAllHarnesses(),
      check,
    );
    return { content: text(details), details };
  } catch (error) {
    const details: RunFailure = { error: errorMessage(error) };
    return { content: text(details), details, isError: true };
  }
}

/**
 * Synchronizes canonical Markdown prompt templates into harness destinations.
 *
 * @param id - Optional harness id; omission targets every harness.
 * @param check - Report intended changes without writing them.
 * @returns {ToolResult<PromptSyncReport | RunFailure>} The sync report or failure.
 */
export function promptsSync(id?: string, check = false): ToolResult<PromptSyncReport | RunFailure> {
  if (id !== undefined && !isHarnessId(id)) return unknownHarness(id);

  try {
    const details = syncPromptTemplates(
      id !== undefined && isHarnessId(id) ? [getHarness(id)] : getAllHarnesses(),
      check,
    );
    return { content: text(details), details };
  } catch (error) {
    const details: RunFailure = { error: errorMessage(error) };
    return { content: text(details), details, isError: true };
  }
}

/**
 * Links harness skills directories to the canonical skills directory.
 *
 * @param id - Optional harness id; omission targets every harness.
 * @param check - Report intended changes without writing them.
 * @returns {ToolResult<SkillsSyncReport | RunFailure>} The sync report or failure.
 */
export function skillsSync(id?: string, check = false): ToolResult<SkillsSyncReport | RunFailure> {
  if (id !== undefined && !isHarnessId(id)) return unknownHarness(id);

  try {
    const details = syncSkills(
      id !== undefined && isHarnessId(id) ? [getHarness(id)] : getAllHarnesses(),
      check,
    );
    return { content: text(details), details };
  } catch (error) {
    const details: RunFailure = { error: errorMessage(error) };
    return { content: text(details), details, isError: true };
  }
}
