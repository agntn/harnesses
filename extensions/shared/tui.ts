import { stripVTControlCharacters } from "node:util";

export const HARNESS_TOOL_LABELS = {
  harnesses_detect: "Harnesses Detect",
  harnesses_info: "Harnesses Info",
  harnesses_models: "Harnesses Models",
  harnesses_run: "Harnesses Run",
  harnesses_mcp_list: "Harnesses MCP List",
  harnesses_mcp_add: "Harnesses MCP Add",
  harnesses_mcp_sync: "Harnesses MCP Sync",
  harnesses_agents_sync: "Harnesses Agents Sync",
  harnesses_prompts_sync: "Harnesses Prompts Sync",
  harnesses_skills_sync: "Harnesses Skills Sync",
  harnesses_mcp_remove: "Harnesses MCP Remove",
} as const;

export type HarnessToolName = keyof typeof HARNESS_TOOL_LABELS;

/** Every tool the extensions draw a status line for, in label order. */
export const harnessToolNames = Object.keys(HARNESS_TOOL_LABELS) as readonly HarnessToolName[];

/** Spawning a harness is `exec` even for a read-only run, since the child can do anything. */
export const HARNESS_TOOL_APPROVALS: Record<HarnessToolName, "read" | "exec" | "write"> = {
  harnesses_detect: "read",
  harnesses_info: "read",
  harnesses_models: "exec",
  harnesses_run: "exec",
  harnesses_mcp_list: "read",
  harnesses_mcp_add: "write",
  harnesses_mcp_sync: "write",
  harnesses_agents_sync: "write",
  harnesses_prompts_sync: "write",
  harnesses_skills_sync: "write",
  harnesses_mcp_remove: "write",
};

export interface StatusTheme {
  fg?(color: string, text: string): string;
  bold?(text: string): string;
}

export interface RenderOptions {
  expanded?: boolean;
  isPartial?: boolean;
  spinnerFrame?: number;
  executionStarted?: boolean;
  /** Cells per row; OMP cuts anything wider. */
  viewportWidth?: number;
}

export interface RenderedToolResult {
  content?: ReadonlyArray<unknown>;
  details?: unknown;
  isError?: boolean;
}

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const SUBJECT_WIDTH = 72;
const FIELD_SCAN_LIMIT = 2048;
const RESULT_BODY_LIMIT = 16_000;
const TERMINAL_UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const MALFORMED_SURROGATE = /\p{Cs}/gu;
/** Two-cell code points, the same table `@agntn/tools` wraps with. */
const WIDE =
  /^(?:\p{Extended_Pictographic}|[\u1100-\u115F\u231A\u231B\u2329\u232A\u2630-\u2637\u268A-\u268F\u2E80-\u303E\u3041-\u33FF\u3400-\u4DFF\u4E00-\u9FFF\uA000-\uA4CF\uA960-\uA97F\uAC00-\uD7A3\uF900-\uFAFF\uFE10-\uFE19\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6\u{16FE0}-\u{18DFF}\u{1AFF0}-\u{1B2FF}\u{1D15E}-\u{1D164}\u{1D1BB}-\u{1D1C0}\u{1D300}-\u{1D376}\u{1F000}-\u{1FAFF}\u{20000}-\u{3FFFD}])$/u;
const ZERO_WIDTH = /^[\p{Mn}\p{Me}]$/u;
const EMOJI = /^\p{RGI_Emoji}$/v;
/* oxlint-disable-next-line no-control-regex */
const SGR = /(\u001B\[[\d;]*m)/;
const SGR_RESET = "\u001B[0m";
let graphemes: Intl.Segmenter | undefined;

/**
 * Counts cells, never fewer than a terminal draws.
 *
 * @param grapheme - One grapheme.
 * @returns {number} Cells it takes.
 */
function graphemeCells(grapheme: string): number {
  if (EMOJI.test(grapheme)) return 2;
  let size = 0;
  for (const point of grapheme.normalize("NFC")) {
    if (WIDE.test(point)) size += 2;
    else if (!ZERO_WIDTH.test(point)) size += 1;
  }
  return Math.max(1, size);
}

function cutAt(text: string, end: number): string {
  const last = text.codePointAt(end - 1);
  const splitsSurrogatePair =
    last !== undefined && (last > 0xffff || (last >= 0xd800 && last <= 0xdbff));
  return text.slice(0, splitsSurrogatePair ? end - 1 : end);
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${cutAt(text, max - 1)}…`;
}

function cleanTerminalText(text: string): string {
  return stripVTControlCharacters(text.replaceAll(MALFORMED_SURROGATE, "�"))
    .replaceAll(TERMINAL_UNSAFE, " ")
    .replaceAll(/\p{Zs}+/gu, " ")
    .trim();
}

export function sanitizeTerminalText(value: unknown, max = SUBJECT_WIDTH): string {
  const text = String(value);
  const bounded = text.length > FIELD_SCAN_LIMIT ? `${cutAt(text, FIELD_SCAN_LIMIT - 1)}…` : text;
  return clip(cleanTerminalText(bounded), max);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function scalar(record: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = record[key];
  if (typeof value === "string" && value.length > 0) return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
}

function listLength(record: Readonly<Record<string, unknown>>, key: string): number | undefined {
  const value = record[key];
  return Array.isArray(value) ? value.length : undefined;
}

function resultText(result: RenderedToolResult): string {
  const parts: string[] = [];
  let length = 0;
  for (const part of result.content ?? []) {
    if (!isRecord(part) || typeof part.text !== "string") continue;
    const separator = parts.length === 0 ? 0 : 1;
    const remaining = RESULT_BODY_LIMIT + 1 - length - separator;
    if (remaining < 0) break;
    const text = part.text.slice(0, remaining);
    parts.push(text);
    length += separator + text.length;
    if (length > RESULT_BODY_LIMIT) break;
  }
  return parts.join("\n");
}

/** Wrapping state: rows so far, cells on the last one, colors to carry over. */
interface Wrap {
  readonly rows: string[];
  used: number;
  style: string;
}

/**
 * Adds one grapheme, opening a row in the carried colors when it doesn't fit.
 *
 * @param wrap - State to extend.
 * @param segment - One grapheme.
 * @param room - Cells per row.
 */
/* oxlint-disable-next-line typescript/prefer-readonly-parameter-types */
function wrapGrapheme(wrap: Wrap, segment: string, room: number): void {
  const cells = graphemeCells(segment);
  const tooWide = cells > room;
  const size = tooWide ? 1 : cells;
  if (wrap.used + size > room) {
    if (wrap.style) wrap.rows[wrap.rows.length - 1] += SGR_RESET;
    wrap.rows.push(wrap.style);
    wrap.used = 0;
  }
  wrap.rows[wrap.rows.length - 1] += tooWide ? "…" : segment;
  wrap.used += size;
}

/**
 * Wraps colored text at `room` cells. Only a grapheme wider than a whole row becomes `…`.
 *
 * @param text - Line whose only escapes are theme colors.
 * @param room - Cells per row.
 * @returns {string[]} The rows, at least one.
 */
export function wrapCells(text: string, room: number): string[] {
  const wrap: Wrap = { rows: [""], used: 0, style: "" };
  graphemes ??= new Intl.Segmenter();
  for (const [index, part] of text.split(SGR).entries()) {
    if (index % 2 === 0) {
      for (const { segment } of graphemes.segment(part)) wrapGrapheme(wrap, segment, room);
    } else {
      wrap.rows[wrap.rows.length - 1] += part;
      wrap.style = part === SGR_RESET || part === "\u001B[m" ? "" : wrap.style + part;
    }
  }
  return wrap.rows;
}

function expandedBody(result: RenderedToolResult, theme: StatusTheme, width?: number): string[] {
  const body = resultText(result);
  if (body.length === 0) return [];
  const truncated = body.length > RESULT_BODY_LIMIT;
  const bounded = truncated ? `${cutAt(body, RESULT_BODY_LIMIT - 1)}…` : body;
  const indent = width !== undefined && width < 3 ? "" : "  ";
  const room = width === undefined ? undefined : Math.max(1, Math.floor(width) - indent.length);
  return bounded
    .split(/\r?\n/)
    .map((line) => cleanTerminalText(line))
    .flatMap((line) => (room === undefined ? [line] : wrapCells(line, room)))
    .map((piece) => `${indent}${paint(theme, "toolOutput", piece)}`);
}

type CallDescriptionContext = Readonly<{
  record: Readonly<Record<string, unknown>>;
  id?: string;
  idCount?: number;
  name?: string;
}>;

type CallDescriptionRenderer = (context: CallDescriptionContext) => string | undefined;

function sanitizeJoined(parts: readonly (string | undefined)[]): string | undefined {
  const value = parts.filter((part) => part !== undefined).join(" ");
  return value.length > 0 ? sanitizeTerminalText(value) : undefined;
}

function idDescription({ id, idCount }: CallDescriptionContext): string | undefined {
  if (id) return sanitizeTerminalText(id);
  return idCount === undefined ? undefined : `${idCount} harnesses`;
}

function mcpListDescription(context: CallDescriptionContext): string | undefined {
  return sanitizeJoined([idDescription(context), context.name]);
}

function runDescription({ id, record }: CallDescriptionContext): string | undefined {
  return sanitizeJoined([id, scalar(record, "prompt")]);
}

function mutationDescription({ id, name }: CallDescriptionContext): string | undefined {
  return sanitizeJoined([id, name]);
}

function agentsDescription({ id, record }: CallDescriptionContext): string | undefined {
  if (record.check === true) return id ? `${sanitizeTerminalText(id)} check` : "check";
  return id ? sanitizeTerminalText(id) : undefined;
}

const CALL_DESCRIPTIONS: Record<HarnessToolName, CallDescriptionRenderer> = {
  harnesses_detect: () => undefined,
  harnesses_info: idDescription,
  harnesses_models: idDescription,
  harnesses_run: runDescription,
  harnesses_mcp_list: mcpListDescription,
  harnesses_mcp_add: mutationDescription,
  harnesses_mcp_sync: agentsDescription,
  harnesses_agents_sync: agentsDescription,
  harnesses_prompts_sync: agentsDescription,
  harnesses_skills_sync: agentsDescription,
  harnesses_mcp_remove: mutationDescription,
};

function callDescription(tool: HarnessToolName, args: unknown): string | undefined {
  const record = isRecord(args) ? args : {};
  return CALL_DESCRIPTIONS[tool]({
    record,
    id: scalar(record, "id"),
    idCount: listLength(record, "id"),
    name: scalar(record, "name"),
  });
}

function paint(theme: StatusTheme, color: string, text: string): string {
  return theme.fg ? theme.fg(color, text) : text;
}

function callIcon(options: RenderOptions | undefined): string {
  if (options?.isPartial === false) return "✓";
  if (options?.spinnerFrame !== undefined) {
    return SPINNER_FRAMES[options.spinnerFrame % SPINNER_FRAMES.length] ?? "⠋";
  }
  return options?.executionStarted === true ? "◌" : "·";
}

export function renderToolCall(
  call: Readonly<{ tool: HarnessToolName; args: unknown; options: RenderOptions | undefined }>,
  theme: StatusTheme,
): string {
  const { tool, args, options } = call;
  const icon = callIcon(options);
  const iconColor = options?.isPartial === false ? "success" : "accent";
  const label = HARNESS_TOOL_LABELS[tool];
  const title = theme.bold ? theme.bold(label) : label;
  const parts = [paint(theme, iconColor, icon), paint(theme, "toolTitle", title)];
  const description = callDescription(tool, args);
  if (description) parts.push(paint(theme, "dim", description));
  return parts.join(" ");
}

function failureDescription(details: Readonly<Record<string, unknown>>): string | undefined {
  const error = scalar(details, "error");
  return error ? sanitizeTerminalText(error) : undefined;
}

type ResultDetails = Readonly<Record<string, unknown>>;
type ResultMetaRenderer = (details: ResultDetails) => string[];

function compactStrings(values: readonly (string | undefined)[]): string[] {
  return values.filter((value): value is string => value !== undefined);
}

function detectMeta(details: ResultDetails): string[] {
  const harnesses = Array.isArray(details.harnesses) ? details.harnesses : [];
  const installed = harnesses.filter(
    (harness) => isRecord(harness) && harness.installed === true,
  ).length;
  return [`${installed}/${harnesses.length} installed`];
}

function infoMeta(details: ResultDetails): string[] {
  return compactStrings([scalar(details, "id"), scalar(details, "name")]).map((value) =>
    sanitizeTerminalText(value),
  );
}

function modelsMeta(details: ResultDetails): string[] {
  const id = scalar(details, "id");
  const models = listLength(details, "models");
  return compactStrings([
    id ? sanitizeTerminalText(id) : undefined,
    details.aborted === true ? "aborted" : models === undefined ? undefined : `${models} models`,
  ]);
}

function runMeta(details: ResultDetails): string[] {
  const meta: string[] = [];
  const id = scalar(details, "id");
  if (id) meta.push(sanitizeTerminalText(id));
  if (details.aborted === true) {
    meta.push("aborted");
  } else if (details.timedOut === true) {
    meta.push("timed out");
  } else if (typeof details.exitCode === "number") {
    meta.push(`exit ${details.exitCode}`);
  }
  if (typeof details.warning === "string") meta.push("tool call as text");
  return meta;
}

function mcpListMeta(details: ResultDetails): string[] {
  const count = listLength(details, "harnesses");
  return count === undefined ? [] : [`${count} harnesses`];
}

function mutationMeta(details: ResultDetails): string[] {
  const action = scalar(details, "action");
  return action ? [sanitizeTerminalText(action)] : [];
}

function mcpSyncMeta(details: ResultDetails): string[] {
  const servers = listLength(details, "servers");
  const targets = listLength(details, "targets");
  return compactStrings([
    servers === undefined ? undefined : `${servers} servers`,
    targets === undefined ? undefined : `${targets} harnesses`,
  ]);
}

function agentsSyncMeta(details: ResultDetails): string[] {
  const targets = Array.isArray(details.targets) ? details.targets : [];
  const changed = targets.filter(
    (target) => !isRecord(target) || target.action !== "skipped",
  ).length;
  return [`${changed} targets`];
}

function promptsSyncMeta(details: ResultDetails): string[] {
  const templates = listLength(details, "templates");
  const targets = listLength(details, "targets");
  return compactStrings([
    templates === undefined ? undefined : `${templates} templates`,
    targets === undefined ? undefined : `${targets} harnesses`,
  ]);
}

function skillsSyncMeta(details: ResultDetails): string[] {
  const skills = listLength(details, "skills");
  const targets = listLength(details, "targets");
  return compactStrings([
    skills === undefined ? undefined : `${skills} skills`,
    targets === undefined ? undefined : `${targets} harnesses`,
  ]);
}

const RESULT_META: Record<HarnessToolName, ResultMetaRenderer> = {
  harnesses_detect: detectMeta,
  harnesses_info: infoMeta,
  harnesses_models: modelsMeta,
  harnesses_run: runMeta,
  harnesses_mcp_list: mcpListMeta,
  harnesses_mcp_add: mutationMeta,
  harnesses_mcp_sync: mcpSyncMeta,
  harnesses_agents_sync: agentsSyncMeta,
  harnesses_prompts_sync: promptsSyncMeta,
  harnesses_skills_sync: skillsSyncMeta,
  harnesses_mcp_remove: mutationMeta,
};

function resultMeta(tool: HarnessToolName, details: ResultDetails): string[] {
  return RESULT_META[tool](details);
}

type ResultState = Readonly<{
  noop: boolean;
  failed: boolean;
  error?: string;
}>;

function resultState(
  result: RenderedToolResult,
  details: ResultDetails,
  isError: boolean,
): ResultState {
  const noop = scalar(details, "action") === "noop";
  const error = failureDescription(details);
  return {
    noop,
    failed: isError || result.isError === true || error !== undefined || noop,
    ...(error === undefined ? {} : { error }),
  };
}

function statusLabel(tool: HarnessToolName, state: ResultState): string {
  if (state.noop) return "noop";
  if (state.failed) return "failed";
  return HARNESS_TOOL_APPROVALS[tool];
}

function infoBatchSize(tool: HarnessToolName, details: unknown): number | undefined {
  if (tool !== "harnesses_info" || !Array.isArray(details)) return undefined;
  return details.length;
}

function resultSummary(
  shown: Readonly<{ tool: HarnessToolName; result: RenderedToolResult; details: ResultDetails }>,
  state: ResultState,
  theme: StatusTheme,
): string | undefined {
  const { tool, details } = shown;
  if (state.error) return paint(theme, "error", state.error);
  if (state.noop) return undefined;
  const batchSize = infoBatchSize(tool, shown.result.details);
  const meta = batchSize === undefined ? resultMeta(tool, details) : [`${batchSize} harnesses`];
  return meta.length > 0 ? paint(theme, "muted", meta.join(" · ")) : undefined;
}

export function renderToolResult(
  shown: Readonly<{
    tool: HarnessToolName;
    result: RenderedToolResult;
    isError: boolean;
    options: RenderOptions;
  }>,
  theme: StatusTheme,
): string {
  const { tool, result, options } = shown;
  const details = isRecord(result.details) ? result.details : {};
  const state = resultState(result, details, shown.isError);
  const icon = paint(theme, state.failed ? "error" : "success", state.failed ? "✗" : "✓");
  const parts = [icon, paint(theme, "accent", `(${statusLabel(tool, state)})`)];
  const summary = resultSummary({ tool, result, details }, state, theme);
  if (summary) parts.push(summary);

  const header = parts.join(" ");
  const body = options.expanded === true ? expandedBody(result, theme, options.viewportWidth) : [];
  return body.length > 0 ? [header, ...body].join("\n") : header;
}
