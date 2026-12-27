/**
 * Normalized MCP server management across harness config dialects.
 *
 * Reads and writes work for every declared config file. JSON writes are a
 * parse/serialize round trip. TOML (codex, grok, vibe), JSONC (kilo, opencode)
 * and YAML (hermes) configs carry user comments that a round trip would destroy,
 * so their writes are surgical edits: only the target server's entry changes, the
 * result is re-parsed and checked against the intended state before anything
 * is written, and every write lands atomically via a temp file rename. OpenBot
 * keeps its servers as rows of a SQLite table, which `mcp-sqlite.ts` edits
 * one row per server.
 */
import { chmodSync, existsSync, mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { applyEdits, format, modify, type Edit } from "jsonc-parser";
import { parse as parseToml } from "smol-toml";
import { readIfExists } from "./files.ts";
import type { Harness } from "./harness.ts";
import { parseJsonc } from "./jsonc.ts";
import {
  checkRoom,
  McpLimitError,
  openBotServer,
  readSqliteServers,
  removeSqliteServer,
  requireDatabase,
  upsertSqliteServer,
} from "./mcp-sqlite.ts";
import { editYamlServer, parseYamlConfig, yamlEditBlocker, yamlServerMap } from "./mcp-yaml.ts";
import { agntnConfigDir } from "./resolve.ts";
import type { EvidenceLevel, McpConfigFile, McpServerConfig, ResolveOptions } from "./types.ts";

/** One resolved config file together with the servers it declares. */
export interface McpConfigListing {
  path: string;
  scope: McpConfigFile["scope"];
  format: McpConfigFile["format"];
  level: EvidenceLevel;
  /** The registry won't edit this file through this harness, regardless of filesystem permissions. */
  readOnly?: true;
  note?: string;
  exists: boolean;
  servers: McpServerConfig[];
  /** Set when the file exists but could not be parsed. */
  error?: string;
}

/**
 * MCP config project paths are anchored to the project root, unlike the
 * plain candidate surface which leaves them relative for display.
 *
 * @param harness - Harness whose MCP config paths should be resolved.
 * @param options - Platform and path-resolution overrides.
 * @returns {Array<{ entry: McpConfigFile, path: string }>} Resolved config descriptors.
 */
function anchoredConfigs(
  harness: Harness,
  options: ResolveOptions,
): Array<{ entry: McpConfigFile; path: string }> {
  return harness.resolveCandidates(harness.mcpConfigs, options).map((entry) => ({
    entry,
    path: isAbsolute(entry.path)
      ? entry.path
      : join(options.projectRoot ?? process.cwd(), entry.path),
  }));
}

/**
 * Resolves the declared configs, dropping a project file that is the user file in disguise:
 * from the home directory `.codex/config.toml` lands on `~/.codex/config.toml`.
 *
 * @param harness - Harness whose MCP config paths should be resolved.
 * @param options - Platform and path-resolution overrides.
 * @returns {Array<{ entry: McpConfigFile, path: string }>} Each real file once.
 */
function resolveConfigs(
  harness: Harness,
  options: ResolveOptions,
): Array<{ entry: McpConfigFile; path: string }> {
  const configs = anchoredConfigs(harness, options);
  return configs.filter(({ entry, path }) => entry.scope === "user" || !isUserPath(configs, path));
}

/**
 * Tells whether a path is one of the user-scope config files.
 *
 * @param configs - Resolved configs of one harness.
 * @param path - Path to look up.
 * @returns {boolean} True when a user-scope config sits at that path.
 */
function isUserPath(
  configs: ReadonlyArray<{ readonly entry: McpConfigFile; readonly path: string }>,
  path: string,
): boolean {
  return configs.some(
    (config) => config.entry.scope === "user" && normalize(config.path) === normalize(path),
  );
}

function drill(
  /* oxlint-disable-next-line typescript/prefer-readonly-parameter-types */
  root: Record<string, unknown>,
  key: readonly string[],
  create?: "create",
): Record<string, unknown> | undefined {
  let node: unknown = root;
  for (const part of key) {
    if (typeof node !== "object" || node === null) return undefined;
    const record = node as Record<string, unknown>;
    if (create && (typeof record[part] !== "object" || record[part] === null)) {
      record[part] = {};
    }
    node = record[part];
  }
  return typeof node === "object" && node !== null ? (node as Record<string, unknown>) : undefined;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function asStringRecord(value: unknown): Record<string, string> | undefined {
  if (!isObjectRecord(value) || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string") out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string");
}

/**
 * Builds an object with the undefined-valued keys left out.
 *
 * @param source - Object whose undefined properties should be omitted.
 * @returns {T} The compacted object.
 */
function compact<T extends Record<string, unknown>>(source: T): T {
  return Object.fromEntries(Object.entries(source).filter(([, value]) => value !== undefined)) as T;
}

function stringField(record: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

function booleanField(record: Readonly<Record<string, unknown>>, key: string): boolean | undefined {
  const value = record[key];
  return typeof value === "boolean" ? value : undefined;
}

function negated(flag: boolean | undefined): boolean | undefined {
  return flag === undefined ? undefined : !flag;
}

/**
 * Stdio from `command`, Streamable HTTP from `serverUrl` or `url`. No SSE, ever.
 * The off switch is spelled `disabled`.
 *
 * @param name - Server name from the containing map.
 * @param raw - Raw Antigravity server entry.
 * @returns {McpServerConfig} The normalized server entry.
 */
function normalizeAntigravity(
  name: string,
  raw: Readonly<Record<string, unknown>>,
): McpServerConfig {
  const url = stringField(raw, "serverUrl") ?? stringField(raw, "url");
  return compact({
    name,
    transport: url ? ("http" as const) : ("stdio" as const),
    command: stringField(raw, "command"),
    args: asStringArray(raw.args),
    env: asStringRecord(raw.env),
    url,
    headers: asStringRecord(raw.headers),
    enabled: negated(booleanField(raw, "disabled")),
  });
}

function normalizeOpenCode(name: string, raw: Readonly<Record<string, unknown>>): McpServerConfig {
  const command = asStringArray(raw.command) ?? [];
  const url = stringField(raw, "url");
  return compact({
    name,
    transport: raw.type === "remote" || url ? ("http" as const) : ("stdio" as const),
    command: command[0],
    args: command.length > 1 ? command.slice(1) : undefined,
    env: asStringRecord(raw.environment),
    url,
    headers: asStringRecord(raw.headers),
    enabled: booleanField(raw, "enabled"),
  });
}

function standardUrl(raw: Readonly<Record<string, unknown>>): string | undefined {
  return stringField(raw, "httpUrl") ?? stringField(raw, "url");
}

function standardTransport(
  declared: string | undefined,
  url: string | undefined,
): McpServerConfig["transport"] {
  if (declared === "sse") return "sse";
  if (declared === "http" || url) return "http";
  return "stdio";
}

function normalizeStandard(
  name: string,
  raw: Readonly<Record<string, unknown>>,
  dialect: McpConfigFile["dialect"] = "standard",
): McpServerConfig {
  const url = standardUrl(raw);
  return compact({
    name,
    transport: standardTransport(stringField(raw, dialect === "devin" ? "transport" : "type"), url),
    command: stringField(raw, "command"),
    args: asStringArray(raw.args),
    env: asStringRecord(raw.env),
    url,
    headers: asStringRecord(raw.headers),
    enabled:
      dialect === "devin" ? negated(booleanField(raw, "disabled")) : booleanField(raw, "enabled"),
  });
}

/** An env value that is exactly `${NAME}` stands for the variable NAME of the harness environment. */
const ENV_REFERENCE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;

/** Thrown when a server's env cannot be written the way the target dialect requires. */
export class McpEnvError extends Error {
  override readonly name = "McpEnvError";
}

/** Thrown when the target dialect cannot carry a server's transport. */
export class McpTransportError extends Error {
  override readonly name = "McpTransportError";
}

export { McpLimitError };

function envReference(value: string): string | undefined {
  return ENV_REFERENCE.exec(value)?.[1];
}

/**
 * Reads a Prime Agent env map, where each value is a {"env": "NAME"}
 * reference, into the shared `${NAME}` spelling. Literal strings are kept
 * as found so the listing shows what the file holds.
 *
 * @param value - Raw `env` field of a Prime Agent server entry.
 * @returns {Record<string, string> | undefined} The env map, or undefined when empty.
 */
function primeEnv(value: unknown): Record<string, string> | undefined {
  if (!isObjectRecord(value) || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw === "string") out[key] = raw;
    else if (isObjectRecord(raw) && typeof raw.env === "string") out[key] = `\${${raw.env}}`;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Codex reads HTTP headers from `http_headers` only, so that is where they go.
 *
 * @param name - Server name from the containing map.
 * @param raw - Raw Codex server entry.
 * @returns {McpServerConfig} The normalized server entry.
 */
function normalizeCodex(name: string, raw: Readonly<Record<string, unknown>>): McpServerConfig {
  return compact({ ...normalizeStandard(name, raw), headers: asStringRecord(raw.http_headers) });
}

/** The words Hermes reads as a switch, the YAML 1.1 booleans and 0 and 1 among them. */
const HERMES_SWITCH: Readonly<Record<string, boolean>> = {
  true: true,
  yes: true,
  on: true,
  "1": true,
  false: false,
  no: false,
  off: false,
  "0": false,
};

function hermesSwitch(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value !== "string") return undefined;
  const word = value.trim().toLowerCase();
  return Object.hasOwn(HERMES_SWITCH, word) ? HERMES_SWITCH[word] : undefined;
}

/**
 * Off when `enabled` says no or a legacy `disabled` says yes, the way Hermes decides.
 *
 * @param raw - Raw Hermes server entry.
 * @returns {boolean | undefined} The state, or undefined when the entry has neither key.
 */
function hermesEnabled(raw: Readonly<Record<string, unknown>>): boolean | undefined {
  if (raw.enabled === undefined && raw.disabled === undefined) return undefined;
  return hermesSwitch(raw.enabled) !== false && hermesSwitch(raw.disabled) !== true;
}

/**
 * Stdio from `command`, HTTP from `url`, and `transport: sse` for the rest. No `type` key.
 *
 * @param name - Server name from the containing map.
 * @param raw - Raw Hermes server entry.
 * @returns {McpServerConfig} The normalized server entry.
 */
function normalizeHermes(name: string, raw: Readonly<Record<string, unknown>>): McpServerConfig {
  const url = stringField(raw, "url");
  if (url === undefined) {
    return compact({
      name,
      transport: "stdio" as const,
      command: stringField(raw, "command"),
      args: asStringArray(raw.args),
      env: asStringRecord(raw.env),
      enabled: hermesEnabled(raw),
    });
  }
  return compact({
    name,
    transport: raw.transport === "sse" ? ("sse" as const) : ("http" as const),
    url,
    headers: asStringRecord(raw.headers),
    enabled: hermesEnabled(raw),
  });
}

function normalizePrime(name: string, raw: Readonly<Record<string, unknown>>): McpServerConfig {
  return compact({ ...normalizeStandard(name, raw), env: primeEnv(raw.env) });
}

/**
 * Stdio from `command`, HTTP from `url`, SSE settled at connect time: `type` says nothing here.
 *
 * @param name - Server name from the containing map.
 * @param raw - Raw Mastra Code server entry.
 * @returns {McpServerConfig} The normalized server entry.
 */
function normalizeMastracode(
  name: string,
  raw: Readonly<Record<string, unknown>>,
): McpServerConfig {
  const url = stringField(raw, "url");
  return compact({
    name,
    transport: url ? ("http" as const) : ("stdio" as const),
    command: stringField(raw, "command"),
    args: asStringArray(raw.args),
    env: asStringRecord(raw.env),
    url,
    headers: asStringRecord(raw.headers),
  });
}

/**
 * A Vibe table: `command` may be a list, headers sit under `auth`, the off switch is `disabled`.
 *
 * @param name - Server name the table gives itself.
 * @param raw - Raw Vibe server table.
 * @returns {McpServerConfig} The normalized server entry.
 */
function normalizeVibe(name: string, raw: Readonly<Record<string, unknown>>): McpServerConfig {
  const list = asStringArray(raw.command) ?? [];
  const args = [...list.slice(1), ...(asStringArray(raw.args) ?? [])];
  const url = stringField(raw, "url");
  const auth = isObjectRecord(raw.auth) ? raw.auth : raw;
  return compact({
    name,
    transport: url ? ("http" as const) : ("stdio" as const),
    command: list[0] ?? stringField(raw, "command"),
    args: args.length > 0 ? args : undefined,
    env: asStringRecord(raw.env),
    url,
    headers: asStringRecord(auth.headers),
    enabled: negated(booleanField(raw, "disabled")),
  });
}

/**
 * Maps one raw config entry to the normalized shape, per dialect.
 *
 * @param name - Server name from the containing map.
 * @param raw - Raw dialect-specific server entry.
 * @param dialect - Harness config dialect.
 * @returns {McpServerConfig} The normalized server entry.
 */
function normalizeEntry(
  name: string,
  raw: Readonly<Record<string, unknown>>,
  dialect: McpConfigFile["dialect"],
): McpServerConfig {
  if (dialect === "antigravity") return normalizeAntigravity(name, raw);
  if (dialect === "hermes") return normalizeHermes(name, raw);
  if (dialect === "mastracode") return normalizeMastracode(name, raw);
  if (dialect === "opencode") return normalizeOpenCode(name, raw);
  if (dialect === "prime") return normalizePrime(name, raw);
  if (dialect === "codex") return normalizeCodex(name, raw);
  if (dialect === "vibe") return normalizeVibe(name, raw);
  return normalizeStandard(name, raw, dialect);
}

function denormalizeAntigravity(server: McpServerConfig): Record<string, unknown> {
  const disabled = negated(server.enabled);
  if (server.url) return compact({ serverUrl: server.url, headers: server.headers, disabled });
  return compact({
    command: server.command,
    args: server.args?.length ? server.args : undefined,
    env: server.env,
    disabled,
  });
}

function denormalizeOpenCode(server: McpServerConfig): Record<string, unknown> {
  if (server.url) {
    return compact({
      type: "remote",
      url: server.url,
      headers: server.headers,
      enabled: server.enabled,
    });
  }
  return compact({
    type: "local",
    command: [server.command ?? "", ...(server.args ?? [])],
    environment: server.env,
    enabled: server.enabled,
  });
}

function denormalizeHermes(server: McpServerConfig): Record<string, unknown> {
  if (server.url) {
    return compact({
      url: server.url,
      headers: server.headers,
      transport: server.transport === "sse" ? "sse" : undefined,
      enabled: server.enabled,
    });
  }
  return compact({
    command: server.command,
    args: server.args?.length ? server.args : undefined,
    env: server.env,
    enabled: server.enabled,
  });
}

function denormalizeMastracode(server: McpServerConfig): Record<string, unknown> {
  if (server.url) return compact({ url: server.url, headers: server.headers });
  return compact({
    command: server.command,
    args: server.args?.length ? server.args : undefined,
    env: server.env,
  });
}

function denormalizeStandard(server: McpServerConfig): Record<string, unknown> {
  return compact({
    type: server.transport,
    command: server.command,
    args: server.args?.length ? server.args : undefined,
    env: server.env,
    url: server.url,
    headers: server.headers,
    enabled: server.enabled,
  });
}

/**
 * Prime Agent's kernel hands stdio servers a trimmed environment plus the
 * variables the entry names, so its env map holds references only. A
 * literal has no way in and is refused rather than written as a server
 * that fails on its first connection.
 *
 * @param server - Normalized server whose env values are `${NAME}` references.
 * @returns {Record<string, unknown>} The Prime Agent entry.
 */
function denormalizePrime(server: McpServerConfig): Record<string, unknown> {
  const env = server.env
    ? Object.fromEntries(
        Object.entries(server.env).map(([key, value]) => [
          key,
          { env: requirePrimeReference(server, key, value) },
        ]),
      )
    : undefined;
  return compact({ ...denormalizeStandard(server), env });
}

function requirePrimeReference(server: McpServerConfig, key: string, value: string): string {
  const reference = envReference(value);
  if (reference === undefined) {
    throw new McpEnvError(
      `${server.name}: Prime Agent takes only environment references in env; write ${key} as "\${NAME}" and export NAME where prime-agent runs`,
    );
  }
  return reference;
}

/**
 * Shapes a server's env and headers for one dialect before it is compared or written:
 * Hermes resolves references from its active profile at connect time, so it gets them
 * unchanged. Prime Agent keeps `${NAME}` references in env and refuses literals there.
 * Other env and header references are resolved from this process before writing.
 *
 * @param server - Normalized server, possibly carrying references.
 * @param dialect - Target harness config dialect.
 * @returns {McpServerConfig} The server as the dialect can hold it.
 */
function resolveEnvReferences(
  server: McpServerConfig,
  dialect: McpConfigFile["dialect"],
): McpServerConfig {
  if (dialect === "hermes") return server;
  if (dialect === "prime") {
    for (const [key, value] of Object.entries(server.env ?? {}))
      requirePrimeReference(server, key, value);
  }
  const env = server.env && dialect !== "prime" ? resolvedEnv(server, server.env) : server.env;
  const headers = server.headers && resolvedHeaders(server, server.headers);
  return compact({ ...server, env, headers });
}

function resolvedEnv(
  server: McpServerConfig,
  env: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    const reference = envReference(value);
    out[key] = reference === undefined ? value : envValue(server, `env ${key}`, reference);
  }
  return out;
}

/**
 * Fills every reference inside header values; a header carries it inside a longer value, as in "Bearer ${TOKEN}".
 *
 * @param server - Server the headers belong to, for the error.
 * @param headers - Header values, possibly holding references.
 * @returns {Record<string, string>} The headers with values filled in.
 * @throws {McpEnvError} When a referenced variable is not set.
 */
function resolvedHeaders(
  server: McpServerConfig,
  headers: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    out[key] = value.replaceAll(ENV_REFERENCE_INSIDE, (_, reference: string) =>
      envValue(server, `header ${key}`, reference),
    );
  }
  return out;
}

/** Every `${NAME}` inside a header value. */
const ENV_REFERENCE_INSIDE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/**
 * Reads one referenced variable from the environment of this process.
 *
 * @param server - Server the reference belongs to, for the error.
 * @param field - Where the reference sits, e.g. "env TOKEN" or "header Authorization".
 * @param reference - Variable name.
 * @returns {string} The value.
 * @throws {McpEnvError} When the variable is not set.
 */
function envValue(server: McpServerConfig, field: string, reference: string): string {
  // process.env inherits Object.prototype, so a bare lookup would turn
  // ${constructor} into a function; only own string values count.
  const resolved = Object.hasOwn(process.env, reference) ? process.env[reference] : undefined;
  if (typeof resolved !== "string") {
    throw new McpEnvError(
      `${server.name}: ${field} references ${reference}, which is not set in this environment`,
    );
  }
  return resolved;
}

/** Dialects that take stdio and streamable HTTP only, by the name a refusal gives the harness. */
const WITHOUT_SSE: Readonly<Partial<Record<McpConfigFile["dialect"], string>>> = {
  antigravity: "Antigravity",
  openbot: "OpenBot",
  pi: "Pi",
  vibe: "Mistral Vibe",
};

/** Left raw by the yaml printer, even quoted, and lost on the way into PyYAML. */
const HERMES_UNREADABLE = /[\x7F-\x9F\u2028\u2029\uFFFE\uFFFF]/u;

function requireHermesText(server: McpServerConfig): void {
  const values = [
    server.name,
    server.command,
    server.url,
    ...(server.args ?? []),
    ...Object.entries(server.env ?? {}).flat(),
    ...Object.entries(server.headers ?? {}).flat(),
  ];
  if (values.some((value) => value !== undefined && HERMES_UNREADABLE.test(value))) {
    throw new McpLimitError(
      `${server.name}: Hermes can't read a DEL, C1 control or Unicode line separator back from config.yaml`,
    );
  }
}

/** Vibe rewrites any other name on load. */
const VIBE_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,254}[A-Za-z0-9])?$/;

function requireVibeName(name: string): void {
  if (VIBE_NAME.test(name)) return;
  throw new McpLimitError(
    `${name}: Mistral Vibe takes letters, digits, _ and - in a server name, with a letter or digit at both ends`,
  );
}

/**
 * Env references per {@link resolveEnvReferences}, minus `sse` and `enabled` for Mastra Code.
 * Pi, OpenBot and Antigravity reject `sse`, and an sse url is rarely the streamable HTTP
 * endpoint, so it's refused. OpenBot rows go through {@link openBotServer} for names and `enabled`.
 *
 * @param server - Normalized server from the master list or a caller.
 * @param dialect - Target harness config dialect.
 * @returns {McpServerConfig} The server as the dialect can hold it.
 */
function shapeForDialect(
  server: McpServerConfig,
  dialect: McpConfigFile["dialect"],
): McpServerConfig {
  const shaped = resolveEnvReferences(server, dialect);
  const withoutSse = WITHOUT_SSE[dialect];
  if (withoutSse && shaped.transport === "sse") {
    throw new McpTransportError(
      `${server.name}: ${withoutSse} takes stdio and streamable HTTP servers, not sse; point url at the server's streamable HTTP endpoint`,
    );
  }
  if (dialect === "openbot") return openBotServer(shaped);
  if (dialect === "vibe") requireVibeName(shaped.name);
  if (dialect === "hermes") requireHermesText(shaped);
  if (dialect !== "mastracode") return shaped;
  return compact({
    ...shaped,
    transport: shaped.url ? ("http" as const) : ("stdio" as const),
    enabled: undefined,
  });
}

/**
 * Converts a normalized server back to the raw shape one dialect expects.
 *
 * @param server - Normalized server configuration.
 * @param dialect - Target harness config dialect.
 * @returns {Record<string, unknown>} The dialect-specific entry.
 */
function denormalizeEntry(
  server: McpServerConfig,
  dialect: McpConfigFile["dialect"],
): Record<string, unknown> {
  if (dialect === "antigravity") return denormalizeAntigravity(server);
  if (dialect === "hermes") return denormalizeHermes(server);
  if (dialect === "mastracode") return denormalizeMastracode(server);
  if (dialect === "opencode") return denormalizeOpenCode(server);
  if (dialect === "prime") return denormalizePrime(server);
  return denormalizeStandard(server);
}

/** Entry fields a dialect reads or writes; Pi and Hermes keep the rest on a replace. */
const MANAGED_FIELDS: Readonly<Partial<Record<McpConfigFile["dialect"], readonly string[]>>> = {
  pi: ["type", "command", "args", "env", "url", "httpUrl", "headers", "enabled"],
  hermes: ["transport", "command", "args", "env", "url", "headers", "enabled", "disabled"],
};

/**
 * An entry that keeps its transport keeps the fields its harness added: Pi's `exposure`,
 * Hermes's `tools`, `timeout` and `trust`.
 *
 * @param previous - Raw entry stored under the server name, if any.
 * @param server - Normalized server being written.
 * @param dialect - Target harness config dialect.
 * @returns {Record<string, unknown>} The raw entry to store.
 */
function replacementEntry(
  previous: unknown,
  server: McpServerConfig,
  dialect: McpConfigFile["dialect"],
): Record<string, unknown> {
  const entry = denormalizeEntry(server, dialect);
  const managed = MANAGED_FIELDS[dialect];
  if (!managed || !isObjectRecord(previous)) return entry;
  if (normalizeEntry(server.name, previous, dialect).transport !== server.transport) return entry;
  const kept = Object.entries(previous).filter(([key]) => !managed.includes(key));
  return { ...entry, ...Object.fromEntries(kept) };
}

function listingBase(entry: McpConfigFile, path: string): McpConfigListing {
  return compact({
    path,
    scope: entry.scope,
    format: entry.format,
    level: entry.level,
    note: entry.note,
    readOnly: entry.readOnly,
    exists: false,
    servers: [],
  });
}

function hasJsoncValue(raw: string): boolean {
  return /\S/.test(raw.replaceAll(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, ""));
}

/**
 * A JSONC file that holds only comments reads as an empty object, like an empty one.
 *
 * @param raw - JSONC source text.
 * @returns {unknown} The parsed value.
 */
function parseJsoncObject(raw: string): unknown {
  return hasJsoncValue(raw) ? parseJsonc(raw) : {};
}

/**
 * Appends an empty root object below the comments of a file that has no value yet.
 *
 * @param raw - JSONC source text without a value.
 * @returns {string} The text with `{}` added.
 */
function withRoot(raw: string): string {
  if (!/\S/.test(raw)) return "{}\n";
  return `${raw.endsWith("\n") ? raw : `${raw}\n`}{}\n`;
}

function parseConfig(raw: string, kind: McpConfigFile["format"]): unknown {
  if (kind === "toml") return parseToml(raw);
  if (kind === "yaml") return parseYamlConfig(raw);
  return kind === "jsonc" ? parseJsoncObject(raw) : (JSON.parse(raw) as unknown);
}

/**
 * Reads the server map, or an array of tables keyed by the name each one gives itself.
 *
 * @param node - Value found at the config's server key.
 * @returns {Record<string, unknown>} Raw entries by server name.
 */
function serversByName(node: unknown): Record<string, unknown> {
  if (!Array.isArray(node)) return isObjectRecord(node) ? node : {};
  const tables: readonly unknown[] = node;
  return Object.fromEntries(
    tables.flatMap((table): Array<[string, unknown]> =>
      isObjectRecord(table) && typeof table.name === "string" ? [[table.name, table]] : [],
    ),
  );
}

function configServerMap(raw: string, entry: McpConfigFile): Record<string, unknown> {
  const parsed = parseConfig(raw, entry.format);
  return serversByName(drill(isObjectRecord(parsed) ? parsed : {}, entry.key));
}

function normalizeServerMap(
  map: Readonly<Record<string, unknown>>,
  dialect: McpConfigFile["dialect"],
): McpServerConfig[] {
  const servers: McpServerConfig[] = [];
  for (const [name, rawEntry] of Object.entries(map)) {
    if (isObjectRecord(rawEntry)) servers.push(normalizeEntry(name, rawEntry, dialect));
  }
  return servers;
}

function listMcpConfig(entry: McpConfigFile, path: string): McpConfigListing {
  const base = listingBase(entry, path);
  try {
    if (entry.format === "sqlite") {
      if (!existsSync(path)) return base;
      return { ...base, exists: true, servers: readSqliteServers(path, entry.key) };
    }
    const raw = readIfExists(path);
    if (raw === null) return base;
    const servers = normalizeServerMap(configServerMap(raw, entry), entry.dialect);
    return { ...base, exists: true, servers };
  } catch (error) {
    return {
      ...base,
      exists: true,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Lists the MCP servers a harness has configured, per declared config file.
 * Missing files come back with `exists: false`; unparsable ones carry `error`.
 * A project file that resolves onto the user file is listed once, as `user`.
 *
 * @param harness - Harness whose configs should be read.
 * @param options - Platform and path-resolution overrides.
 * @returns {McpConfigListing[]} One listing per real config file.
 */
export function listMcpServers(harness: Harness, options: ResolveOptions = {}): McpConfigListing[] {
  return resolveConfigs(harness, options).map(({ entry, path }) => listMcpConfig(entry, path));
}

/**
 * The first existing file of the scope, the one the harness itself writes to.
 *
 * @param harness - Target harness.
 * @param scope - User or project config scope.
 * @param options - Path-resolution overrides.
 * @returns {{ entry: McpConfigFile, path: string }} The config to edit.
 */
function writableConfig(
  harness: Harness,
  scope: "user" | "project",
  options: ResolveOptions,
): { entry: McpConfigFile; path: string } {
  const configs = anchoredConfigs(harness, options);
  const inScope = configs.filter(({ entry }) => entry.scope === scope && !entry.readOnly);
  const config = inScope.find(({ path }) => existsSync(path)) ?? inScope[0];
  if (!config) {
    if (configs.some(({ entry }) => entry.scope === scope)) {
      throw new Error(`Harness ${harness.id} has only read-only ${scope}-scope MCP configs`);
    }
    throw new Error(`Harness ${harness.id} has no ${scope}-scope MCP config`);
  }
  if (scope === "project" && isUserPath(configs, config.path)) {
    throw new Error(
      `Harness ${harness.id} project-scope MCP config is the user config ${config.path} from this project root; pass scope "user" to change it`,
    );
  }
  return config;
}

/**
 * Swaps the file in whole and keeps its old mode, so a 600 config full of tokens stays 600.
 *
 * @param path - Config file to replace.
 * @param content - Its new text.
 */
function writeAtomically(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = join(dirname(path), `.${Date.now()}-${process.pid}.mcp.tmp`);
  const old = statSync(path, { throwIfNoEntry: false });
  if (old === undefined) {
    writeFileSync(temp, content);
  } else {
    const mode = old.mode & 0o7777;
    writeFileSync(temp, content, { mode });
    chmodSync(temp, mode);
  }
  renameSync(temp, path);
}

/** Edits a check runs in memory: each file's text and each SQLite table's names. */
class DryRun {
  readonly #files = new Map<string, string | null>();
  readonly #tables = new Map<string, Set<string>>();

  read(path: string): string | null {
    if (!this.#files.has(path)) this.#files.set(path, readIfExists(path));
    return this.#files.get(path) ?? null;
  }

  write(path: string, content: string): void {
    this.#files.set(path, content);
  }

  upsertRow(path: string, key: readonly string[], name: string): boolean {
    const names = this.#names(path, key);
    const replaced = names.has(name);
    if (!replaced) checkRoom(names.size, name);
    names.add(name);
    return replaced;
  }

  removeRow(path: string, key: readonly string[], name: string): boolean {
    if (!existsSync(path)) return false;
    return this.#names(path, key).delete(name);
  }

  #names(path: string, key: readonly string[]): Set<string> {
    requireDatabase(path);
    let names = this.#tables.get(path);
    if (!names) {
      names = new Set(readSqliteServers(path, key).map((server) => server.name));
      this.#tables.set(path, names);
    }
    return names;
  }
}

/** Path overrides, plus the dry run a check passes down to every edit. */
type EditOptions = ResolveOptions & { dryRun?: DryRun };

function readConfig(path: string, options: Readonly<EditOptions>): string | null {
  return options.dryRun ? options.dryRun.read(path) : readIfExists(path);
}

function writeConfig(path: string, content: string, options: Readonly<EditOptions>): void {
  if (options.dryRun) options.dryRun.write(path, content);
  else writeAtomically(path, content);
}

function tomlValue(value: string): string {
  return JSON.stringify(value);
}

function tomlKeyPart(name: string): string {
  return /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);
}

/**
 * Renders one server as TOML sections, scalars before sub-tables.
 *
 * @param key - TOML path containing the server map.
 * @param server - Server to serialize.
 * @param headersKey - Sub-table that holds HTTP headers, `http_headers` for Codex.
 * @returns {string} The rendered TOML section block.
 */
function tomlSections(
  key: readonly string[],
  server: McpServerConfig,
  headersKey: "headers" | "http_headers" = "headers",
): string {
  const head = [...key, server.name].map(tomlKeyPart).join(".");
  const lines = [`[${head}]`];
  if (server.command) lines.push(`command = ${tomlValue(server.command)}`);
  if (server.args?.length) lines.push(`args = [${server.args.map(tomlValue).join(", ")}]`);
  if (server.url) lines.push(`url = ${tomlValue(server.url)}`);
  if (server.enabled !== undefined) lines.push(`enabled = ${server.enabled}`);
  lines.push(
    ...tomlTable(`${head}.env`, server.env),
    ...tomlTable(`${head}.${headersKey}`, server.headers),
  );
  return `${lines.join("\n")}\n`;
}

/**
 * Renders one string map as a TOML sub-table, after a blank line.
 *
 * @param head - Full table name.
 * @param record - Values to write, if any.
 * @returns {string[]} The lines, none for an absent map.
 */
function tomlTable(head: string, record: Readonly<Record<string, string>> | undefined): string[] {
  if (!record) return [];
  return [
    "",
    `[${head}]`,
    ...Object.entries(record).map(([k, v]) => `${tomlKeyPart(k)} = ${tomlValue(v)}`),
  ];
}

/**
 * Deletes the lines that define one server in a TOML config: its
 * `[key.name]` section (with sub-tables), matched by key path so spacing
 * and quotes don't matter, and any `name = {...}` inline assignment inside
 * the bare `[key]` table. Every other line survives
 * byte-for-byte, comments included.
 *
 * @param raw - Original TOML text.
 * @param key - TOML path containing the server map.
 * @param name - Server name to remove.
 * @returns {string} TOML text without the target server.
 */
function stripTomlServer(raw: string, key: readonly string[], name: string): string {
  const namePart = `(?:${RegExp.escape(tomlKeyPart(name))}|${RegExp.escape(JSON.stringify(name))})`;
  const inlineRe = new RegExp(`^\\s*${namePart}\\s*=`);
  const server = [...key, name];

  const kept: string[] = [];
  let inTargetSection = false;
  let inBareTable = false;
  for (const line of raw.split("\n")) {
    const header = tomlHeader(line);
    if (header) {
      inTargetSection = startsWithPath(header.path, server);
      inBareTable =
        !header.array && header.path.length === key.length && startsWithPath(header.path, key);
    } else if (inBareTable && inlineRe.test(line)) {
      continue;
    }
    if (inTargetSection) continue;
    kept.push(line);
  }
  return kept.join("\n");
}

function serverMapFromToml(raw: string, key: readonly string[]): Record<string, unknown> {
  const parsed = parseToml(raw);
  return serversByName(drill(parsed as Record<string, unknown>, key));
}

/**
 * Renders one server as a `[[key]]` table, `command` as a list Vibe won't split.
 *
 * @param key - TOML path of the array.
 * @param server - Server to serialize.
 * @returns {string} The rendered TOML block.
 */
function tomlTableBlock(key: readonly string[], server: McpServerConfig): string {
  const head = key.map(tomlKeyPart).join(".");
  const lines = [
    `[[${head}]]`,
    `name = ${tomlValue(server.name)}`,
    `transport = ${tomlValue(server.url ? "streamable-http" : "stdio")}`,
  ];
  if (server.command) lines.push(`command = [${tomlValue(server.command)}]`);
  if (server.args?.length) lines.push(`args = [${server.args.map(tomlValue).join(", ")}]`);
  if (server.url) lines.push(`url = ${tomlValue(server.url)}`);
  if (server.enabled !== undefined) lines.push(`disabled = ${!server.enabled}`);
  const auth = server.headers ? ["", `[${head}.auth]`, 'type = "static"'] : [];
  lines.push(
    ...tomlTable(`${head}.env`, server.env),
    ...auth,
    ...tomlTable(`${head}.auth.headers`, server.headers),
  );
  return `${lines.join("\n")}\n`;
}

/**
 * Reads the name a `[[key]]` block gives itself by parsing the block alone.
 *
 * @param block - Lines of one block, header first.
 * @param key - TOML path of the array.
 * @returns {unknown} The name, or undefined when the block doesn't parse.
 */
function tomlTableName(block: readonly string[], key: readonly string[]): unknown {
  try {
    return Object.keys(serverMapFromToml(block.join("\n"), key))[0];
  } catch {
    return undefined;
  }
}

/** The key path a TOML header names, and whether it opens an array of tables. */
type TomlHeader = Readonly<{ path: readonly string[]; array: boolean }>;

/**
 * Reads a header the way TOML does, so `[[ a ]]` and `[["a"]]` both name `a`.
 *
 * @param line - One line of TOML.
 * @returns {TomlHeader | undefined} The header, or undefined for any other line.
 */
function tomlHeader(line: string): TomlHeader | undefined {
  if (!/^\s*\[/.test(line)) return undefined;
  let node: unknown;
  try {
    node = parseToml(line);
  } catch {
    return undefined;
  }
  const path: string[] = [];
  while (isObjectRecord(node) && !Array.isArray(node)) {
    const [only, ...rest] = Object.keys(node);
    if (only === undefined) return { path, array: false };
    if (rest.length > 0) return undefined;
    path.push(only);
    node = node[only];
  }
  return Array.isArray(node) ? { path, array: true } : undefined;
}

function startsWithPath(path: readonly string[], key: readonly string[]): boolean {
  return key.every((part, index) => path[index] === part);
}

/**
 * Deletes one server from an array of tables, every other line kept as it was.
 *
 * @param raw - Original TOML text.
 * @param key - TOML path of the array.
 * @param name - Server name to remove.
 * @returns {string} TOML text without that server's blocks.
 */
function stripTomlTable(raw: string, key: readonly string[], name: string): string {
  const blocks: Array<{ header?: TomlHeader; lines: string[] }> = [{ lines: [] }];
  for (const line of raw.split("\n")) {
    const header = tomlHeader(line);
    const nested = header && header.path.length > key.length && startsWithPath(header.path, key);
    if (header && !nested) blocks.push({ header, lines: [] });
    blocks.at(-1)?.lines.push(line);
  }
  return blocks
    .flatMap(({ header, lines }) => {
      const server = header?.array === true && header.path.length === key.length;
      const own = server && startsWithPath(header.path, key);
      return own && tomlTableName(lines, key) === name ? tailNotes(lines) : lines;
    })
    .join("\n");
}

/**
 * Drops a top-level `key = []`, which `vibe mcp remove` leaves behind and no table may follow.
 *
 * @param raw - Original TOML text.
 * @param key - TOML path of the array.
 * @returns {string} The text without that assignment.
 */
function dropEmptyArray(raw: string, key: readonly string[]): string {
  const lines = raw.split("\n");
  const end = lines.findIndex((line) => tomlHeader(line) !== undefined);
  const top = end === -1 ? lines.length : end;
  const empty = lines.findIndex((line, index) => index < top && isEmptyArrayAt(line, key));
  return empty === -1 ? raw : lines.toSpliced(empty, 1).join("\n");
}

function isEmptyArrayAt(line: string, key: readonly string[]): boolean {
  if (!/^\s*[^\s#[]/.test(line)) return false;
  try {
    const value = drill(parseToml(line), key.slice(0, -1));
    const last = key.at(-1);
    const found = value && last !== undefined ? value[last] : undefined;
    return Array.isArray(found) && found.length === 0;
  } catch {
    return false;
  }
}

/**
 * The comments a block ends with, which belong to the next header.
 *
 * @param block - Lines of one block.
 * @returns {string[]} Those comments, with the blank lines between them.
 */
function tailNotes(block: readonly string[]): string[] {
  const body = block.findLastIndex((line) => !/^\s*(?:#.*)?$/.test(line));
  const tail = block.slice(body + 1);
  const first = tail.findIndex((line) => /\S/.test(line));
  return first === -1 ? [] : tail.slice(first);
}

/** How one TOML config lays its servers out: a map of sections, or Vibe's array of tables. */
type TomlLayout = Readonly<{
  strip: (raw: string, key: readonly string[], name: string) => string;
  render: (key: readonly string[], server: McpServerConfig) => string;
}>;

function tomlLayout(dialect: McpConfigFile["dialect"]): TomlLayout {
  if (dialect === "vibe") {
    return {
      strip: (raw, key, name) => stripTomlTable(dropEmptyArray(raw, key), key, name),
      render: tomlTableBlock,
    };
  }
  const headersKey = dialect === "codex" ? "http_headers" : "headers";
  return {
    strip: stripTomlServer,
    render: (key, server) => tomlSections(key, server, headersKey),
  };
}

/** The server a surgical edit targets, and whether it must exist afterwards. */
type EditTarget = Readonly<{ name: string; shouldExist: boolean }>;

/** A candidate edit: its format label and server map parser. */
type EditedText = Readonly<{ label: string; read: () => Record<string, unknown> }>;

/** One config file a write or removal goes through. */
type ConfigFile = Readonly<{ entry: McpConfigFile; path: string }>;

/**
 * Verifies a surgical edit before it is written: the result must still parse,
 * hold the expected state for the target server, and leave every other server
 * untouched.
 *
 * @param beforeMap - Server map before the edit.
 * @param edited - Format label and the candidate's parser.
 * @param target - Target server and whether it must remain.
 */
function assertServerEdit(
  beforeMap: Readonly<Record<string, unknown>>,
  edited: EditedText,
  target: EditTarget,
): void {
  const { name, shouldExist } = target;
  const { label } = edited;
  let afterMap: Record<string, unknown>;
  try {
    afterMap = edited.read();
  } catch (error) {
    throw new Error(
      `${label} edit produced an unparsable file, aborting: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (Object.hasOwn(afterMap, name) !== shouldExist) {
    throw new Error(
      `${label} edit did not leave server ${name} ${shouldExist ? "present" : "absent"}, aborting`,
    );
  }

  for (const other of new Set([...Object.keys(beforeMap), ...Object.keys(afterMap)])) {
    if (other === name) continue;
    if (JSON.stringify(beforeMap[other]) !== JSON.stringify(afterMap[other])) {
      throw new Error(`${label} edit touched servers other than ${name}, aborting`);
    }
  }
}

function tomlEdit(after: string, key: readonly string[]): EditedText {
  return { label: "TOML", read: () => serverMapFromToml(after, key) };
}

function addTomlServer(
  config: ConfigFile,
  server: McpServerConfig,
  options: Readonly<EditOptions>,
): boolean {
  const { entry, path } = config;
  const { key } = entry;
  const layout = tomlLayout(entry.dialect);
  const before = readConfig(path, options) ?? "";
  const beforeMap = serverMapFromToml(before, key);
  const replaced = Object.hasOwn(beforeMap, server.name);
  const stripped =
    replaced || entry.dialect === "vibe" ? layout.strip(before, key, server.name) : before;
  const body = stripped.replace(/\s+$/, "");
  const block = layout.render(key, server);
  const after = body ? `${body}\n\n${block}` : block;
  assertServerEdit(beforeMap, tomlEdit(after, key), { name: server.name, shouldExist: true });
  writeConfig(path, after, options);
  return replaced;
}

function removeTomlServer(
  config: ConfigFile,
  name: string,
  options: Readonly<EditOptions>,
): boolean {
  const { entry, path } = config;
  const { key } = entry;
  const before = readConfig(path, options);
  if (before === null) return false;
  const beforeMap = serverMapFromToml(before, key);
  if (!Object.hasOwn(beforeMap, name)) return false;
  const after = tomlLayout(entry.dialect).strip(before, key, name);
  assertServerEdit(beforeMap, tomlEdit(after, key), { name, shouldExist: false });
  writeConfig(path, after, options);
  return true;
}

const JSONC_FORMAT = { insertSpaces: true, tabSize: 2, eol: "\n" };

/**
 * The inserted text, widened to the braces of an object that held nothing else.
 *
 * @param text - JSONC text after the edit.
 * @param edit - The one insertion `modify` made.
 * @returns {{ offset: number, length: number }} The range to format.
 */
function insertedRange(text: string, edit: Readonly<Edit>): { offset: number; length: number } {
  let start = edit.offset;
  let end = edit.offset + edit.content.length;
  const before = /\{\s*$/.exec(text.slice(0, start));
  const after = /^\s*(?:\}|\n)/.exec(text.slice(end));
  if (before && after) {
    start = before.index;
    end += after[0].length;
  }
  return { offset: start, length: end - start };
}

/**
 * Sets or deletes one value in JSONC text. Only the inserted text gets
 * formatted: asking `modify` to format reflows the neighbouring entries too.
 *
 * @param raw - JSONC source text.
 * @param path - Object path of the value.
 * @param value - New value, `undefined` to delete it.
 * @returns {string} The edited text.
 */
function setJsonc(raw: string, path: readonly string[], value: unknown): string {
  const edits = modify(raw, [...path], value, {});
  const after = applyEdits(raw, edits);
  const [edit] = edits;
  if (value === undefined || edits.length !== 1 || !edit) return after;
  return applyEdits(after, format(after, insertedRange(after, edit), JSONC_FORMAT));
}

function serverMapFromJsonc(
  raw: string,
  key: readonly string[],
  path: string,
): Record<string, unknown> {
  let node: unknown = parseJsoncObject(raw);
  for (const part of key) {
    if (!isObjectRecord(node) || Array.isArray(node)) break;
    node = node[part];
  }
  if (node === undefined) return {};
  if (!isObjectRecord(node) || Array.isArray(node)) {
    throw new Error(`Config at ${path} has a non-object at ${key.join(".")}`);
  }
  return node;
}

/**
 * Sets or deletes one server in a JSONC config through a text edit, so the
 * comments and trailing commas around it survive.
 *
 * @param config - Declared config file and its path.
 * @param target - Server name and its new raw entry, `undefined` to delete it.
 * @param options - Path overrides and the dry run of a check.
 * @returns {boolean} Whether the server was there before the edit.
 */
function editJsoncServer(
  config: ConfigFile,
  target: Readonly<{ name: string; value: ((previous: unknown) => unknown) | undefined }>,
  options: Readonly<EditOptions>,
): boolean {
  const { entry, path } = config;
  const before = readConfig(path, options) ?? "";
  const beforeMap = serverMapFromJsonc(before, entry.key, path);
  const existed = Object.hasOwn(beforeMap, target.name);
  if (!existed && target.value === undefined) return false;
  const base =
    Object.keys(beforeMap).length > 0 || hasJsoncValue(before) ? before : withRoot(before);
  const value = target.value?.(beforeMap[target.name]);
  const after = setJsonc(base, [...entry.key, target.name], value);
  const edited = { label: "JSONC", read: () => serverMapFromJsonc(after, entry.key, path) };
  assertServerEdit(beforeMap, edited, { name: target.name, shouldExist: value !== undefined });
  writeConfig(path, after, options);
  return existed;
}

/**
 * Sets or deletes one server in a YAML config through its parsed document, so
 * everything else, comments included, keeps its bytes.
 *
 * @param config - Declared config file and its path.
 * @param target - Server name and its new raw entry, `undefined` to delete it.
 * @param options - Path overrides and the dry run of a check.
 * @returns {boolean} Whether the server was there before the edit.
 */
function editYamlConfig(
  config: ConfigFile,
  target: Readonly<{ name: string; value: ((previous: unknown) => unknown) | undefined }>,
  options: Readonly<EditOptions>,
): boolean {
  const { entry, path } = config;
  const before = readConfig(path, options) ?? "";
  const where = { path, key: entry.key };
  const beforeMap = yamlServerMap(before, where);
  const existed = Object.hasOwn(beforeMap, target.name);
  if (!existed && target.value === undefined) return false;
  const value = target.value?.(beforeMap[target.name]);
  const after = editYamlServer(before, {
    ...where,
    name: target.name,
    entry: isObjectRecord(value) ? value : undefined,
  });
  const edited = { label: "YAML", read: () => yamlServerMap(after, where) };
  assertServerEdit(beforeMap, edited, { name: target.name, shouldExist: value !== undefined });
  writeConfig(path, after, options);
  return existed;
}

/**
 * Routes a JSONC or YAML edit to its surgical editor.
 *
 * @param config - Declared config file and its path.
 * @param target - Server name and its new raw entry, `undefined` to delete it.
 * @param options - Path overrides and the dry run of a check.
 * @returns {boolean} Whether the server was there before the edit.
 */
function editTextConfig(
  config: ConfigFile,
  target: Readonly<{ name: string; value: ((previous: unknown) => unknown) | undefined }>,
  options: Readonly<EditOptions>,
): boolean {
  const edit = config.entry.format === "yaml" ? editYamlConfig : editJsoncServer;
  return edit(config, target, options);
}

/**
 * Adds (or replaces) one MCP server in a harness's config. The rest of the
 * file is preserved: JSON through a parse/serialize round trip (formatting
 * normalizes to two-space indentation), TOML, JSONC and YAML through a surgical edit.
 *
 * @param harness - Target harness.
 * @param server - Normalized server configuration to write.
 * @param options - Scope, `user` by default, and path overrides.
 * @returns {{ path: string, replaced: boolean }} The written path and replacement status.
 */
export function addMcpServer(
  harness: Harness,
  server: McpServerConfig,
  options: Readonly<McpEditOptions> = {},
): { path: string; replaced: boolean } {
  const config = writableConfig(harness, editScope(options, arguments.length), options);
  return writeShapedServer(config, shapeForDialect(server, config.entry.dialect), options);
}

/**
 * Writes a server already shaped for the harness dialect. Shaping it again would read a
 * value the first pass took from the environment as a reference of its own.
 *
 * @param config - The harness config file {@link writableConfig} picked.
 * @param resolved - Server as {@link shapeForDialect} returned it for this harness.
 * @param options - Path overrides and the dry run of a check.
 * @returns {{ path: string, replaced: boolean }} The written path and replacement status.
 */
function writeShapedServer(
  config: ConfigFile,
  resolved: McpServerConfig,
  options: Readonly<EditOptions>,
): { path: string; replaced: boolean } {
  const { entry, path } = config;

  if (entry.format === "sqlite") {
    const replaced = options.dryRun
      ? options.dryRun.upsertRow(path, entry.key, resolved.name)
      : upsertSqliteServer(path, entry.key, resolved);
    return { path, replaced };
  }

  if (entry.format === "toml") {
    return { path, replaced: addTomlServer(config, resolved, options) };
  }

  if (entry.format === "jsonc" || entry.format === "yaml") {
    const value = (previous: unknown) => replacementEntry(previous, resolved, entry.dialect);
    return { path, replaced: editTextConfig(config, { name: resolved.name, value }, options) };
  }

  const root = JSON.parse(readConfig(path, options) ?? "{}") as Record<string, unknown>;
  const map = drill(root, entry.key, "create");
  if (!map) throw new Error(`Config at ${path} has a non-object at ${entry.key.join(".")}`);

  const replaced = Object.hasOwn(map, resolved.name);
  map[resolved.name] = replacementEntry(map[resolved.name], resolved, entry.dialect);
  writeConfig(path, `${JSON.stringify(root, null, 2)}\n`, options);
  return { path, replaced };
}

/**
 * Removes one MCP server from a harness's config, and from every user file merged beside it.
 *
 * @param harness - Target harness.
 * @param name - Server name to remove.
 * @param options - Scope, `user` by default, and path overrides.
 * @returns {{ path: string, removed: boolean }} The targeted path and removal status.
 */
export function removeMcpServer(
  harness: Harness,
  name: string,
  options: Readonly<McpEditOptions> = {},
): { path: string; removed: boolean } {
  const scope = editScope(options, arguments.length);
  const result = removeFromConfig(writableConfig(harness, scope, options), name, options);
  if (scope !== "user") return result;
  const siblings = mergedUserConfigs(harness, result.path, options).filter(
    (config) => removeFromConfig(config, name, options).removed,
  );
  if (result.removed || siblings.length === 0) return result;
  return { path: siblings[0]?.path ?? result.path, removed: true };
}

function removeFromConfig(
  config: ConfigFile,
  name: string,
  options: Readonly<EditOptions>,
): { path: string; removed: boolean } {
  const { entry, path } = config;
  if (entry.format === "sqlite") {
    const removed = options.dryRun
      ? options.dryRun.removeRow(path, entry.key, name)
      : removeSqliteServer(path, entry.key, name);
    return { path, removed };
  }

  if (entry.format === "toml") {
    return { path, removed: removeTomlServer(config, name, options) };
  }

  if (entry.format === "jsonc" || entry.format === "yaml") {
    return { path, removed: editTextConfig(config, { name, value: undefined }, options) };
  }

  const raw = readConfig(path, options);
  if (raw === null) return { path, removed: false };

  const root = JSON.parse(raw) as Record<string, unknown>;
  const map = drill(root, entry.key);
  if (!map || !Object.hasOwn(map, name)) return { path, removed: false };

  delete map[name];
  writeConfig(path, `${JSON.stringify(root, null, 2)}\n`, options);
  return { path, removed: true };
}

/**
 * Resolves the master sync file path: $XDG_CONFIG_HOME or ~/.config.
 *
 * @param options - Path-resolution overrides.
 * @returns {string} The resolved master MCP config path.
 */
export function masterMcpPath(options: ResolveOptions = {}): string {
  return join(agntnConfigDir(options), "mcp.jsonc");
}

/** One harness's outcome of a sync run. */
export interface SyncTargetResult {
  id: string;
  path?: string;
  /** Reason this harness could not be targeted; `results` is empty then. */
  skipped?: string;
  /** The global `excludes` names this harness, so its own servers stay. */
  excluded?: true;
  results: Array<{
    name: string;
    action: "added" | "replaced" | "removed" | "kept" | "unchanged" | "skipped";
    /** Why a master server could not be written to this harness. */
    reason?: string;
    /** Another user file the harness merges, when the row happened there. */
    path?: string;
  }>;
}

/** Outcome of resetting the harness configs to the master list. */
export interface SyncReport {
  source: string;
  /** True when nothing was written. */
  check: boolean;
  servers: string[];
  targets: SyncTargetResult[];
}

/** Path overrides for a sync, and `check` to only report. */
export interface McpSyncOptions extends ResolveOptions {
  check?: boolean;
}

/**
 * Refuses the old positional form, which could otherwise edit the wrong file.
 *
 * @param options - Third argument of an add or remove.
 * @param argumentCount - Actual arguments, including an explicit undefined scope.
 * @returns {"user" | "project"} The scope to edit.
 */
function editScope(options: Readonly<McpEditOptions>, argumentCount: number): "user" | "project" {
  if (argumentCount > 3) {
    throw new TypeError("Pass scope and path overrides together in the third argument");
  }
  if (typeof options !== "object" || options === null) {
    throw new TypeError(
      `Expected options like { scope: "project" }, got ${JSON.stringify(options)}`,
    );
  }
  return options.scope ?? "user";
}

/** Options accepted by {@link addMcpServer} and {@link removeMcpServer}. */
export interface McpEditOptions extends ResolveOptions {
  /** The config file to edit; `user` when left out. */
  scope?: "user" | "project";
}

function canonical(server: McpServerConfig): string {
  return JSON.stringify(
    Object.fromEntries(Object.entries(server).sort(([a], [b]) => a.localeCompare(b))),
  );
}

/**
 * Expands a leading `~` and `${HOME}` in master-list values. Harnesses spawn
 * MCP commands without a shell, so the expansion has to happen here: the
 * synced configs always carry absolute paths.
 *
 * @param value - Master-list value to expand.
 * @param home - Home directory used for expansion.
 * @returns {string} The expanded value.
 */
function expandHome(value: string, home: string): string {
  return value.replaceAll(/^~(?=\/|$)|\$\{HOME\}/g, () => home);
}

function expandServerHome(server: McpServerConfig, home: string): McpServerConfig {
  return compact({
    ...server,
    command: server.command === undefined ? undefined : expandHome(server.command, home),
    args: server.args?.map((arg) => expandHome(arg, home)),
    env: server.env
      ? Object.fromEntries(Object.entries(server.env).map(([k, v]) => [k, expandHome(v, home)]))
      : undefined,
  });
}

function requiredMasterServerMap(
  root: Readonly<Record<string, unknown>>,
  path: string,
): Record<string, unknown> {
  const map = drill(root as Record<string, unknown>, ["mcpServers"]);
  if (!map || Array.isArray(map)) {
    throw new Error(`Master MCP list at ${path} has no mcpServers object`);
  }
  return map;
}

function normalizeMasterServers(
  map: Readonly<Record<string, unknown>>,
  home: string,
): McpServerConfig[] {
  const servers: McpServerConfig[] = [];
  for (const [name, rawEntry] of Object.entries(map)) {
    if (isObjectRecord(rawEntry)) {
      servers.push(expandServerHome(normalizeEntry(name, rawEntry, "standard"), home));
    }
  }
  return servers;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function masterExcludes(value: unknown, path: string): string[] {
  if (value === undefined) return [];
  if (!isStringArray(value)) {
    throw new Error(
      `Master MCP list at ${path} has an invalid excludes: expected an array of harness ids`,
    );
  }
  return value;
}

function masterServerExcludes(
  map: Readonly<Record<string, unknown>>,
  path: string,
): Record<string, string[]> {
  const overrides: Array<[string, string[]]> = [];
  for (const [name, rawEntry] of Object.entries(map)) {
    if (!isObjectRecord(rawEntry) || rawEntry.excludes === undefined) continue;
    if (!isStringArray(rawEntry.excludes)) {
      throw new Error(
        `Master MCP list at ${path} has an invalid excludes on ${name}: expected an array of harness ids`,
      );
    }
    overrides.push([name, rawEntry.excludes]);
  }
  return Object.fromEntries(overrides);
}

function masterKeep(value: unknown, path: string): Record<string, string[]> {
  if (value === undefined) return {};
  if (
    !isObjectRecord(value) ||
    Array.isArray(value) ||
    !Object.values(value).every(isStringArray)
  ) {
    throw new Error(
      `Master MCP list at ${path} has an invalid keep: expected harness ids mapped to arrays of server names`,
    );
  }
  return value as Record<string, string[]>;
}

/**
 * Reads and normalizes the master list; throws when the file is missing or invalid.
 *
 * @param options - Path-resolution overrides.
 * @returns {{ path: string, servers: McpServerConfig[], excludes: string[], serverExcludes: Record<string, string[]>, keep: Record<string, string[]> }} The master list.
 */
export function readMasterMcpServers(options: ResolveOptions = {}): {
  path: string;
  servers: McpServerConfig[];
  /** Harness ids the master list opts out of syncing. */
  excludes: string[];
  /** Per server name, its own `excludes`, which replaces the global one for that server. */
  serverExcludes: Record<string, string[]>;
  /** Per harness id, its own server names that sync leaves in place. */
  keep: Record<string, string[]>;
} {
  const path = masterMcpPath(options);
  const raw = readIfExists(path);
  if (raw === null) throw new Error(`No master MCP list at ${path}`);

  const parsed = parseJsonc(raw);
  const root = isObjectRecord(parsed) ? parsed : {};
  const map = requiredMasterServerMap(root, path);
  return {
    path,
    servers: normalizeMasterServers(map, options.homeDir ?? homedir()),
    excludes: masterExcludes(root.excludes, path),
    serverExcludes: masterServerExcludes(map, path),
    keep: masterKeep(root.keep, path),
  };
}

type MasterSyncInput = Readonly<{
  path: string;
  servers: readonly McpServerConfig[];
  excludes: readonly string[];
  serverExcludes: Readonly<Record<string, readonly string[]>>;
  keep: Readonly<Record<string, readonly string[]>>;
}>;

/** One harness in a sync, with the master list it syncs to. */
type SyncContext = Readonly<{
  harness: Harness;
  master: MasterSyncInput;
  masterNames: ReadonlySet<string>;
  options: Readonly<EditOptions>;
}>;

/** What one step of a harness sync changed, and in which file. */
type SyncStep = { path?: string; results: SyncTargetResult["results"] };

function optionalPath(path: string | undefined): {} | { path: string } {
  return path === undefined ? {} : { path };
}

function existingServers(listing: McpConfigListing | undefined): Map<string, string> {
  return new Map((listing?.servers ?? []).map((server) => [server.name, canonical(server)]));
}

/**
 * A server's own `excludes` wins over the global one, `[]` included.
 *
 * @param master - Master list with every exclusion it declares.
 * @param name - Master server name.
 * @param id - Target harness id.
 * @returns {boolean} Whether this server stays out of this harness.
 */
function excludedFrom(master: MasterSyncInput, name: string, id: string): boolean {
  const excludes = Object.hasOwn(master.serverExcludes, name)
    ? master.serverExcludes[name]
    : master.excludes;
  return excludes?.includes(id) === true;
}

function removeUserServer(sync: SyncContext, name: string): { path: string; removed: boolean } {
  return removeFromConfig(writableConfig(sync.harness, "user", sync.options), name, sync.options);
}

function withdrawMasterServers(
  sync: SyncContext,
  existing: ReadonlyMap<string, string>,
  withdrawn: ReadonlySet<string>,
): SyncStep {
  const results: SyncTargetResult["results"] = [];
  let path: string | undefined;
  for (const name of existing.keys()) {
    if (!withdrawn.has(name)) continue;
    const removed = removeUserServer(sync, name);
    if (removed.removed) {
      path = removed.path;
      results.push({ name, action: "removed" });
    }
  }
  return { ...optionalPath(path), results };
}

/**
 * A server the target dialect cannot hold, skipped in a sync instead of stopping it.
 *
 * @param error - Error thrown while shaping or writing one server.
 * @returns {boolean} Whether the error is one of the refusals a sync reports.
 */
function cannotHold(error: unknown): error is McpEnvError | McpLimitError | McpTransportError {
  return (
    error instanceof McpEnvError ||
    error instanceof McpLimitError ||
    error instanceof McpTransportError
  );
}

function removeExtraServers(sync: SyncContext, existing: ReadonlyMap<string, string>): SyncStep {
  const { keep } = sync.master;
  const { id } = sync.harness;
  const kept = (Object.hasOwn(keep, id) ? keep[id] : undefined) ?? [];
  const results: SyncTargetResult["results"] = [];
  let path: string | undefined;
  for (const name of existing.keys()) {
    if (sync.masterNames.has(name)) continue;
    if (kept.includes(name)) {
      results.push({ name, action: "kept" });
      continue;
    }
    const removed = removeUserServer(sync, name);
    if (removed.removed) {
      path = removed.path;
      results.push({ name, action: "removed" });
    }
  }
  return { ...optionalPath(path), results };
}

function writeMasterServers(
  sync: SyncContext,
  servers: readonly McpServerConfig[],
  existing: ReadonlyMap<string, string>,
): SyncStep {
  const results: SyncTargetResult["results"] = [];
  let path: string | undefined;
  if (servers.length === 0) return { results };
  const config = writableConfig(sync.harness, "user", sync.options);
  for (const server of servers) {
    try {
      const resolved = shapeForDialect(server, config.entry.dialect);
      if (existing.get(server.name) === canonical(resolved)) {
        results.push({ name: server.name, action: "unchanged" });
        continue;
      }
      const written = writeShapedServer(config, resolved, sync.options);
      path = written.path;
      results.push({ name: server.name, action: written.replaced ? "replaced" : "added" });
    } catch (error) {
      // One server the dialect cannot hold must not stop the rest of the list.
      if (!cannotHold(error)) throw error;
      results.push({ name: server.name, action: "skipped", reason: error.message });
    }
  }
  return { ...optionalPath(path), results };
}

/**
 * Writes the servers this harness may have and withdraws the other master names.
 *
 * Removals run first, so a harness with a capped list (OpenBot holds 32) has room for the master
 * servers before they arrive. The report still lists the writes first.
 *
 * @param sync - Target harness with a readable user-scope config, and the master list.
 * @param existing - Servers the harness config holds now, by name.
 * @returns {SyncStep[]} The outcome of each step, in report order.
 */
function syncMasterServers(sync: SyncContext, existing: ReadonlyMap<string, string>): SyncStep[] {
  const { harness, master } = sync;
  const allowed = master.servers.filter((server) => !excludedFrom(master, server.name, harness.id));
  const allowedNames = new Set(allowed.map((server) => server.name));
  const withdrawn = new Set([...sync.masterNames].filter((name) => !allowedNames.has(name)));
  const removals = [withdrawMasterServers(sync, existing, withdrawn)];
  if (!master.excludes.includes(harness.id)) {
    removals.push(removeExtraServers(sync, existing));
  }
  return [writeMasterServers(sync, allowed, existing), ...removals];
}

/**
 * Why a sync can't write to this config, if it can't. A SQLite config that isn't there yet stays
 * that way: only the app may create its database, schema and all.
 *
 * @param listing - The user-scope config as it reads now.
 * @returns {string | undefined} The reason to skip the harness, or undefined.
 */
function unwritableReason(
  listing: Readonly<Pick<McpConfigListing, "error" | "exists" | "format" | "path">>,
): string | undefined {
  if (listing.error) return `existing config is unreadable: ${listing.error}`;
  if (listing.format === "sqlite" && !listing.exists) {
    return "no database yet: the app creates it on its first start";
  }
  if (listing.format === "yaml" && listing.exists) {
    return yamlEditBlocker(readIfExists(listing.path) ?? "");
  }
  return undefined;
}

function listingAt(
  listings: readonly McpConfigListing[],
  path: string,
): McpConfigListing | undefined {
  return listings.find((item) => item.path === path);
}

/**
 * The first listing a sync can't write through, with the reason.
 *
 * @param listings - The target file first, then the files merged beside it.
 * @returns {{ path: string, skipped: string } | undefined} The blocking file, or undefined.
 */
function firstUnwritable(
  listings: ReadonlyArray<McpConfigListing | undefined>,
): { path: string; skipped: string } | undefined {
  for (const item of listings) {
    const skipped = item && unwritableReason(item);
    if (item && skipped) return { path: item.path, skipped };
  }
  return undefined;
}

/**
 * The other writable user files the harness merges beside the one sync writes, like `kilo.json`.
 *
 * @param harness - Target harness.
 * @param target - Path of the file sync writes.
 * @param options - Path-resolution overrides.
 * @returns {Array<{ entry: McpConfigFile, path: string }>} Files whose servers sync clears.
 */
function mergedUserConfigs(
  harness: Harness,
  target: string,
  options: ResolveOptions,
): Array<{ entry: McpConfigFile; path: string }> {
  return anchoredConfigs(harness, options).filter(
    ({ entry, path }) =>
      entry.scope === "user" && !entry.readOnly && entry.format !== "sqlite" && path !== target,
  );
}

/**
 * Empties a merged sibling file of what sync owns, since the harness would still load it.
 *
 * @param sync - Target harness and the master list.
 * @param sibling - The sibling file and its current listing.
 * @param own - Why a server stays: named in `keep`, or the harness is excluded.
 * @returns {SyncStep} Rows for this file, each carrying its path.
 */
function clearMergedConfig(
  sync: SyncContext,
  sibling: Readonly<{ config: ConfigFile; listing: McpConfigListing | undefined }>,
  own: (name: string) => "keep" | "excluded" | "skipped" | undefined,
): SyncStep {
  const { config, listing } = sibling;
  const results: SyncTargetResult["results"] = [];
  for (const { name } of listing?.servers ?? []) {
    const reason = own(name);
    if (reason === "keep") {
      results.push({ name, action: "kept", path: config.path });
    } else if (reason === undefined && removeFromConfig(config, name, sync.options).removed) {
      results.push({ name, action: "removed", path: config.path });
    }
  }
  return { results };
}

/**
 * Why a sibling-file server stays: named in `keep`, an excluded harness, or a skipped write.
 *
 * @param sync - Target harness and the master list.
 * @param skipped - Master servers the target could not take, left where they work.
 * @returns {(name: string) => "keep" | "excluded" | "skipped" | undefined} Why, or undefined.
 */
function ownServer(
  sync: SyncContext,
  skipped: ReadonlySet<string>,
): (name: string) => "keep" | "excluded" | "skipped" | undefined {
  const { master, masterNames } = sync;
  const { id } = sync.harness;
  return (name) => {
    if (skipped.has(name)) return "skipped";
    if (masterNames.has(name)) return undefined;
    if (master.keep[id]?.includes(name) === true) return "keep";
    return master.excludes.includes(id) ? "excluded" : undefined;
  };
}

function syncMcpTarget(sync: SyncContext): SyncTargetResult {
  const { harness, master, options } = sync;
  if (!harness.mcpConfigs.some((entry) => entry.scope === "user" && !entry.readOnly)) {
    const skipped = harness.mcpConfigs.some((entry) => entry.scope === "user")
      ? "user-scope MCP config is read-only"
      : "no user-scope MCP config";
    return { id: harness.id, skipped, results: [] };
  }

  const target = writableConfig(harness, "user", options);
  const userListings = listMcpServers(harness, options).filter((item) => item.scope === "user");
  const listing = listingAt(userListings, target.path);
  const merged = mergedUserConfigs(harness, target.path, options);
  const blocked = firstUnwritable([
    listing,
    ...merged.map(({ path }) => listingAt(userListings, path)),
  ]);
  if (blocked) return { id: harness.id, ...blocked, results: [] };

  const steps = syncMasterServers(sync, existingServers(listing));
  const skipped = new Set(
    steps.flatMap(({ results }) =>
      results.filter((r) => r.action === "skipped").map((r) => r.name),
    ),
  );
  const own = ownServer(sync, skipped);
  for (const config of merged) {
    steps.push(
      clearMergedConfig(sync, { config, listing: listingAt(userListings, config.path) }, own),
    );
  }
  const path = steps.findLast((step) => step.path !== undefined)?.path ?? listing?.path;
  return {
    id: harness.id,
    ...optionalPath(path),
    ...(master.excludes.includes(harness.id) ? { excluded: true as const } : {}),
    results: steps.flatMap((step) => step.results),
  };
}

/**
 * Syncs writable user configs and skips harnesses without one.
 * Missing servers are added, drifted ones replaced, and servers absent from
 * the master are removed unless its `keep` names them for that harness. A
 * server's own `excludes` replaces the global one for that server. The
 * master file is the single source of truth, exceptions included. `check`
 * runs every edit in memory and writes nothing.
 *
 * @param harnesses - Harnesses to synchronize.
 * @param options - Path overrides, and `check` to only report.
 * @returns {SyncReport} Per-harness synchronization outcomes.
 */
export function syncMcpServers(
  harnesses: readonly Harness[],
  options: Readonly<McpSyncOptions> = {},
): SyncReport {
  const master = readMasterMcpServers(options);
  const masterNames = new Set(master.servers.map((server) => server.name));
  const check = options.check === true;
  const edits: EditOptions = { ...options, dryRun: check ? new DryRun() : undefined };
  return {
    source: master.path,
    check,
    servers: master.servers.map((server) => server.name),
    targets: harnesses.map((harness) =>
      syncMcpTarget({ harness, master, masterNames, options: edits }),
    ),
  };
}
