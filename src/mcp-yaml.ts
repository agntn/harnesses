/**
 * Hermes keeps its MCP servers in config.yaml, a file people edit by hand
 * and Hermes reads with PyYAML. Reads here resolve scalars the same way, and
 * edits go through the parsed document, so everything else keeps its bytes.
 */
import { createRequire } from "node:module";
import { isDeepStrictEqual } from "node:util";
import type { Document, Node as YamlNode, YAMLMap } from "yaml";

type Yaml = typeof import("yaml");

/** One server edit: the map at key gets name set to entry, or loses it when entry is undefined. */
export type YamlServerEdit = Readonly<{
  path: string;
  key: readonly string[];
  name: string;
  entry: Readonly<Record<string, unknown>> | undefined;
}>;

/** Printable ASCII without edge spaces, the only plain scalars PyYAML reads back. */
const PLAIN_ASCII = /^[!-~](?:[ -~]*[!-~])?$/;

/** Print options that give a file back unchanged. */
type PrintOptions = Readonly<{ indentSeq: boolean; lineWidth: number }>;

/**
 * Prints a scalar from its source text while that still means the same value.
 *
 * @param fallback - Printer for a value with no source text.
 * @returns {(item: Readonly<{ source?: unknown; value: unknown }>) => string} The printer.
 */
function source(fallback: (value: unknown) => string) {
  return (item: Readonly<{ source?: unknown; value: unknown }>): string =>
    typeof item.source === "string" && reads(item.source, item.value)
      ? item.source
      : fallback(item.value);
}

/**
 * Whether plain text still reads back as this value, so keeping it can't change what Hermes sees.
 *
 * @param text - Source text of a scalar.
 * @param value - The value it was read as.
 * @returns {boolean} Whether the text means that value.
 */
function reads(text: string, value: unknown): boolean {
  const tag = PYYAML_TAGS.find((candidate) => candidate.test.test(text));
  if (tag === undefined) return false;
  return isDeepStrictEqual(tag.resolve(text), value);
}

function sexagesimal(digits: string): number {
  return digits.split(":").reduce((total, part) => total * 60 + Number(part), 0);
}

/**
 * Applies a leading sign to a number read without it, underscores dropped.
 *
 * @param text - Scalar text as written.
 * @param read - Reader for the unsigned digits.
 * @returns {number} The value.
 */
function signed(text: string, read: (digits: string) => number): number {
  const digits = text.replaceAll("_", "");
  const value = read(digits.replace(/^[-+]/u, ""));
  return digits.startsWith("-") ? -value : value;
}

function pyInt(digits: string): number {
  if (digits.startsWith("0b")) return Number.parseInt(digits.slice(2), 2);
  if (digits.startsWith("0x")) return Number.parseInt(digits.slice(2), 16);
  if (digits.includes(":")) return sexagesimal(digits);
  return /^0[0-7]+$/u.test(digits) ? Number.parseInt(digits, 8) : Number(digits);
}

function pyFloat(digits: string): number {
  const lower = digits.toLowerCase();
  if (lower === ".nan") return Number.NaN;
  if (lower === ".inf") return Number.POSITIVE_INFINITY;
  return digits.includes(":") ? sexagesimal(digits) : Number(digits);
}

/**
 * A float PyYAML reads back as one: it wants a dot and a signed exponent.
 *
 * @param value - Number to write.
 * @returns {string} Its YAML 1.1 text.
 */
function floatText(value: unknown): string {
  if (typeof value !== "number") return String(value);
  if (Number.isNaN(value)) return ".nan";
  if (!Number.isFinite(value)) return value > 0 ? ".inf" : "-.inf";
  const text = String(value);
  return text.includes("e") && !text.includes(".") ? text.replace("e", ".0e") : text;
}

/** PyYAML's timestamp parts: date, optional time, fraction and zone. */
const TIMESTAMP_PARTS =
  /^([0-9]{4})-([0-9]{1,2})-([0-9]{1,2})(?:(?:[Tt]|[ \t]+)([0-9]{1,2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]*))?(?:[ \t]*(Z|([-+])([0-9]{1,2})(?::([0-9]{2}))?))?)?$/u;

/**
 * Reads a YAML timestamp the way PyYAML does, one without a zone as UTC, years below 100 too.
 *
 * @param text - Timestamp as written.
 * @returns {Date} The instant, invalid when the text isn't one.
 */
function utcDate(text: string): Date {
  const parts = TIMESTAMP_PARTS.exec(text);
  if (!parts) return new Date(Number.NaN);
  const [, year, month, day, hour, minute, second, fraction, , sign, zoneHour, zoneMinute] =
    parts.map((part) => part ?? "");
  const date = new Date(0);
  date.setUTCFullYear(Number(year), Number(month) - 1, Number(day));
  date.setUTCHours(
    Number(hour),
    Number(minute),
    Number(second),
    Number((fraction ?? "").slice(0, 3).padEnd(3, "0")),
  );
  const local = date.getTime();
  const offset = (Number(zoneHour) * 60 + Number(zoneMinute)) * 60_000;
  return new Date(sign === "-" ? local + offset : local - offset);
}

function dateText(value: unknown): string {
  return value instanceof Date && !Number.isNaN(value.getTime())
    ? value.toISOString()
    : String(value);
}

/* PyYAML's implicit resolver patterns, from yaml/resolver.py. */
const NULL_TEXT = /^(?:~|null|Null|NULL|)$/u;
const BOOL_TEXT =
  /^(?:yes|Yes|YES|no|No|NO|true|True|TRUE|false|False|FALSE|on|On|ON|off|Off|OFF)$/u;
const INT_TEXT =
  /^(?:[-+]?0b[01_]+|[-+]?0[0-7_]+|[-+]?(?:0|[1-9][0-9_]*)|[-+]?0x[0-9a-fA-F_]+|[-+]?[1-9][0-9_]*(?::[0-5]?[0-9])+)$/u;
const FLOAT_TEXT =
  /^(?:[-+]?[0-9][0-9_]*\.[0-9_]*(?:[eE][-+][0-9]+)?|\.[0-9][0-9_]*(?:[eE][-+][0-9]+)?|[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+\.[0-9_]*|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/u;
const TIMESTAMP_TEXT =
  /^(?:[0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]{4}-[0-9]{1,2}-[0-9]{1,2}(?:[Tt]|[ \t]+)[0-9]{1,2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]*)?(?:[ \t]*(?:Z|[-+][0-9]{1,2}(?::[0-9]{2})?))?)$/u;

/** PyYAML's implicit resolvers, so a value reads here the way Hermes reads it. */
const PYYAML_TAGS = [
  {
    tag: "tag:yaml.org,2002:null",
    default: true,
    identify: (value: unknown) => value === null,
    test: NULL_TEXT,
    resolve: () => null,
    stringify: source(() => "null"),
  },
  {
    tag: "tag:yaml.org,2002:bool",
    default: true,
    identify: (value: unknown) => typeof value === "boolean",
    test: BOOL_TEXT,
    resolve: (text: string) => /^(?:yes|true|on)$/iu.test(text),
    stringify: source(String),
  },
  {
    tag: "tag:yaml.org,2002:int",
    default: true,
    identify: (value: unknown) => Number.isInteger(value),
    test: INT_TEXT,
    resolve: (text: string) => signed(text, pyInt),
    stringify: source(String),
  },
  {
    tag: "tag:yaml.org,2002:float",
    default: true,
    identify: (value: unknown) => typeof value === "number",
    test: FLOAT_TEXT,
    resolve: (text: string) => signed(text, pyFloat),
    stringify: source(floatText),
  },
  {
    tag: "tag:yaml.org,2002:timestamp",
    default: true,
    identify: (value: unknown) => value instanceof Date,
    test: TIMESTAMP_TEXT,
    resolve: utcDate,
    stringify: source(dateText),
  },
];

/** Plain strings by default, PyYAML's resolvers on top. */
const PYYAML = { schema: "failsafe", customTags: PYYAML_TAGS, merge: true } as const;

/* yaml is most of the modules a package import loads, and only Hermes needs it here. */
function yaml(): Yaml {
  return createRequire(import.meta.url)("yaml") as Yaml;
}

/**
 * Parses YAML into plain values; an empty file reads as an empty object.
 *
 * @param raw - YAML source text.
 * @returns {unknown} The parsed value.
 */
export function parseYamlConfig(raw: string): unknown {
  return yaml().parse(raw, { ...PYYAML, logLevel: "error" }) ?? {};
}

/**
 * Reads the server map at key, treating a missing or empty one as empty.
 *
 * @param raw - YAML source text.
 * @param edit - The config path, for the error, and the key of the map.
 * @returns {Record<string, unknown>} Raw entries by server name.
 * @throws {Error} When something other than a mapping sits at key.
 */
export function yamlServerMap(
  raw: string,
  edit: Pick<YamlServerEdit, "path" | "key">,
): Record<string, unknown> {
  let node = parseYamlConfig(raw);
  for (const part of edit.key) {
    if (!isRecord(node)) break;
    node = node[part];
  }
  if (node === undefined || node === null) return {};
  if (!isRecord(node)) {
    throw new Error(`Config at ${edit.path} has a non-object at ${edit.key.join(".")}`);
  }
  return node;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Why a sync can't edit this YAML, if it can't.
 *
 * @param raw - YAML source text.
 * @returns {string | undefined} The reason, or undefined when the file is safe to edit.
 */
export function yamlEditBlocker(raw: string): string | undefined {
  return new YamlConfig(raw).blocker;
}

/**
 * Sets or deletes one server and prints the document back.
 *
 * @param raw - YAML source text.
 * @param edit - Where the map sits, the server name and its new entry.
 * @returns {string} The edited text.
 * @throws {Error} When {@link yamlEditBlocker} has a reason to leave the file alone.
 */
export function editYamlServer(raw: string, edit: YamlServerEdit): string {
  return new YamlConfig(raw).edit(edit);
}

/** One parsed config.yaml and the print options that reproduce it. */
class YamlConfig {
  readonly #lib = yaml();
  readonly #doc: Document;
  readonly #options: PrintOptions | undefined;

  constructor(raw: string) {
    this.#doc = this.#lib.parseDocument(raw, PYYAML);
    this.#options = this.#printOptions(raw);
  }

  /**
   * A parse error, or a file the printer would reflow, since the edit would reflow it too.
   *
   * @returns {string | undefined} The reason, or undefined when the file is safe to edit.
   */
  get blocker(): string | undefined {
    if (this.#options !== undefined) return undefined;
    const [error] = this.#doc.errors;
    if (error) return `not valid YAML: ${error.message}`;
    return "the YAML printer would reflow it, so it is left alone; hermes mcp add can still edit it";
  }

  /**
   * Sets or deletes one server.
   *
   * @param edit - Where the map sits, the server name and its new entry.
   * @returns {string} The edited text.
   * @throws {Error} When {@link blocker} has a reason.
   */
  edit(edit: YamlServerEdit): string {
    if (this.#options === undefined) throw new Error(`Config at ${edit.path}: ${this.blocker}`);
    const map = this.#serverMap(edit);
    if (edit.entry === undefined) {
      map?.delete(edit.name);
    } else {
      map?.set(this.#node(edit.name), this.#kept(map.get(edit.name, true), edit.entry));
    }
    return this.#doc.toString(this.#options);
  }

  /**
   * PyYAML writes "- x" flush with its key, people indent it; whichever reprints raw wins.
   *
   * @param raw - The text the document was parsed from.
   * @returns {PrintOptions | undefined} The options, or undefined when none do.
   */
  #printOptions(raw: string): PrintOptions | undefined {
    if (this.#doc.errors.length > 0) return undefined;
    if (this.#doc.contents === null) return { indentSeq: false, lineWidth: 0 };
    return [false, true]
      .map((indentSeq) => ({ indentSeq, lineWidth: 0 }))
      .find((options) => this.#doc.toString(options) === raw);
  }

  /**
   * The map at key, created when an add finds nothing or an empty value there.
   * An empty {} turns into a block map, or the new server would land inline.
   *
   * @param edit - Config path, key and whether an entry is being written.
   * @returns {YAMLMap | undefined} The map, or undefined for a delete with nothing to delete.
   * @throws {Error} When something other than a mapping sits at key.
   */
  #serverMap(edit: YamlServerEdit): YAMLMap | undefined {
    const node: unknown = this.#doc.getIn(edit.key, true);
    if (this.#lib.isMap(node)) {
      if (node.items.length === 0) node.flow = false;
      return node;
    }
    const empty = node === undefined || (this.#lib.isScalar(node) && node.value === null);
    if (!empty) {
      throw new Error(`Config at ${edit.path} has a non-object at ${edit.key.join(".")}`);
    }
    if (edit.entry === undefined) return undefined;
    const map = new this.#lib.YAMLMap();
    this.#doc.setIn(edit.key, map);
    return map;
  }

  /**
   * The new entry as a node, each unchanged old value put back as written.
   *
   * @param old - Entry node the server had, if any.
   * @param entry - Plain entry about to replace it.
   * @returns {YamlNode} The node to store.
   */
  #kept(old: unknown, entry: Readonly<Record<string, unknown>>): YamlNode {
    const node = this.#node(entry);
    if (!this.#lib.isMap(old) || !this.#lib.isMap(node)) return node;
    for (const pair of node.items) {
      const before = old.get(pair.key, true);
      if (isDeepStrictEqual(this.#plain(before), this.#plain(pair.value))) pair.value = before;
    }
    return node;
  }

  #plain(node: unknown): unknown {
    return this.#lib.isNode(node) ? node.toJS(this.#doc) : node;
  }

  /**
   * A new node with quotes on each string {@link misread} would lose.
   *
   * @param value - Plain value to turn into a node.
   * @returns {YamlNode} The node.
   */
  #node(value: unknown): YamlNode {
    const node = this.#doc.createNode(value);
    this.#lib.visit(node, {
      Scalar: (_, scalar) => {
        if (typeof scalar.value === "string" && this.#misread(scalar.value)) {
          scalar.type = "QUOTE_DOUBLE";
        }
      },
    });
    return node;
  }

  /**
   * Whether a string can't go out plain: PyYAML refuses tabs and most non-ASCII
   * there, YAML 1.1 turns no into false and 1:20 into 80, and = or << into tags.
   *
   * @param text - String about to be written.
   * @returns {boolean} Whether it needs quotes.
   */
  #misread(text: string): boolean {
    if (!PLAIN_ASCII.test(text) || text === "=" || text === "<<") return true;
    try {
      return this.#lib.parse(text, { ...PYYAML, logLevel: "silent" }) !== text;
    } catch {
      return true;
    }
  }
}
