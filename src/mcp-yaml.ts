/**
 * Hermes keeps its MCP servers in config.yaml, a file people edit by hand
 * and Hermes reads with PyYAML, so YAML 1.1. Edits go through the parsed
 * document, and everything outside the target server keeps its bytes.
 */
import { createRequire } from "node:module";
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
  return yaml().parse(raw, { logLevel: "error" }) ?? {};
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
    this.#doc = this.#lib.parseDocument(raw);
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
      map?.set(this.#node(edit.name), this.#node(edit.entry));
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
      return this.#lib.parse(text, { version: "1.1", logLevel: "silent" }) !== text;
    } catch {
      return true;
    }
  }
}
