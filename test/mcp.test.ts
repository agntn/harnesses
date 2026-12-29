import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createMcpServer } from "../src/mcp.ts";
import { getHarness, listHarnesses, registerHarness } from "../src/index.ts";
import type { InvokeOptions, InvokeResult, ListModelsOptions } from "../src/index.ts";
import Cursor from "../src/harnesses/cursor.ts";

const openConnections: Array<{ close(): Promise<void> }> = [];

async function connectTestClient(): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer();
  const client = new Client({ name: "harnesses-test", version: "1.0.0" });
  openConnections.push(client, server);
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

type TextContent = Readonly<{ type: "text"; text: string }>;

function isTextContent(value: unknown): value is TextContent {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    value.type === "text" &&
    "text" in value &&
    typeof value.text === "string"
  );
}

function onlyTextContent(content: unknown): string {
  if (!Array.isArray(content) || content.length !== 1) {
    throw new TypeError("Expected exactly one MCP content block");
  }
  const [part] = content as unknown[];
  if (!isTextContent(part)) throw new TypeError("Expected an MCP text content block");
  if (Object.keys(part).sort().join(",") !== "text,type") {
    throw new TypeError("Expected only MCP text content fields");
  }
  return part.text;
}

const CANCEL_ARGUMENTS = {
  harnesses_run: { id: "cursor", prompt: "x", tools: true },
  harnesses_models: { id: "cursor" },
};

afterEach(async () => {
  await Promise.all(openConnections.splice(0).map((connection) => connection.close()));
});

describe("harnesses MCP server", () => {
  it.each(["harnesses_run", "harnesses_models"] as const)(
    "cancels the owned command for %s",
    async (name) => {
      let execution: Promise<InvokeResult> | undefined;
      registerHarness(
        class extends Cursor {
          override readonly binaries = [process.execPath];
          override readonly invocation = {
            args: ["-e", "setTimeout(() => {}, 5000)"],
            level: "inferred" as const,
          };
          override readonly modelListing = this.invocation;
          override invoke(prompt: string, options: InvokeOptions = {}) {
            const pending = super.invoke(prompt, options);
            execution = pending;
            return pending;
          }
          override listModels(options: ListModelsOptions = {}) {
            const pending = super.listModels(options);
            execution = pending;
            return pending;
          }
        },
      );
      const controller = new AbortController();
      try {
        const client = await connectTestClient();
        const request = client
          .callTool({ name, arguments: CANCEL_ARGUMENTS[name] }, { signal: controller.signal })
          .then(
            () => "completed",
            (error: unknown) => String(error),
          );
        await expect.poll(() => execution !== undefined, { timeout: 1000 }).toBe(true);
        controller.abort(new Error("cancel fixture"));
        await expect(request).resolves.toContain("cancel fixture");
        await expect(execution).resolves.toMatchObject({
          aborted: true,
          timedOut: false,
          exitCode: null,
        });
      } finally {
        controller.abort();
        registerHarness(Cursor);
        await execution;
      }
    },
  );

  it("distinguishes metadata reads, executable reads, and mutations", async () => {
    const client = await connectTestClient();

    const response = await client.listTools();

    expect(response.tools.map((tool) => tool.name)).toEqual([
      "harnesses_detect",
      "harnesses_info",
      "harnesses_models",
      "harnesses_run",
      "harnesses_mcp_list",
      "harnesses_mcp_add",
      "harnesses_mcp_sync",
      "harnesses_agents_sync",
      "harnesses_prompts_sync",
      "harnesses_skills_sync",
      "harnesses_mcp_remove",
    ]);
    const runTool = response.tools.find((tool) => tool.name === "harnesses_run");
    expect(runTool?.inputSchema.required).toContain("tools");
    expect(runTool?.inputSchema.properties).toHaveProperty("readOnly");

    const readOnlyTools = new Set(["harnesses_detect", "harnesses_info", "harnesses_mcp_list"]);
    for (const tool of response.tools) {
      const readOnly = readOnlyTools.has(tool.name);
      expect(tool.annotations).toMatchObject({
        readOnlyHint: readOnly,
        destructiveHint: !readOnly,
        openWorldHint: tool.name === "harnesses_run" || tool.name === "harnesses_models",
      });
    }
  });

  it("warns about removals from excluded harnesses before the sync preview cuts off", async () => {
    const client = await connectTestClient();
    const { tools } = await client.listTools();
    const sync = tools.find((tool) => tool.name === "harnesses_mcp_sync");
    const line = sync?.description?.split("\n", 1)[0] ?? "";
    expect(line).toMatch(/remov\w* .*excluded harnesses/);
    expect(line).toContain("check: true");
    expect(Buffer.byteLength(line)).toBeLessThanOrEqual(200);
  });

  it("lists the run modes harnesses_run takes for each harness", async () => {
    const client = await connectTestClient();

    vi.stubEnv("PATH", "");
    const response = await client
      .callTool({ name: "harnesses_detect", arguments: {} })
      .finally(() => vi.unstubAllEnvs());

    expect(response.isError).not.toBe(true);
    const harnesses = listHarnesses().map((id) => {
      const harness = getHarness(id);
      return {
        id,
        advisor: harness.invocationError({ tools: false }) === null,
        readOnly: harness.invocationError({ tools: true, readOnly: true }) === null,
        agent: harness.invocationError({ tools: true }) === null,
      };
    });
    expect(harnesses).toContainEqual({ id: "codex", advisor: false, readOnly: true, agent: true });
    expect(harnesses).toContainEqual({ id: "claude", advisor: true, readOnly: true, agent: true });
    expect(JSON.parse(onlyTextContent(response.content))).toMatchObject({ harnesses });
  });

  it("returns full metadata for a known harness id", async () => {
    const client = await connectTestClient();

    const response = await client.callTool({
      name: "harnesses_info",
      arguments: { id: "claude" },
    });

    expect(response.isError).not.toBe(true);
    const [part] = response.content as Array<{ text: string }>;
    expect(part?.text).toContain("Anthropic Claude Code");
    expect(part?.text).toContain(".claude/skills/");
    expect(part?.text).toContain("invocationModes");
    expect(part?.text).toContain('"advisor":true');
    expect(part?.text).toContain("resolved");
  });

  it("returns metadata batches in input order", async () => {
    const client = await connectTestClient();

    const response = await client.callTool({
      name: "harnesses_info",
      arguments: { id: ["codex", "claude"] },
    });

    expect(response.isError).not.toBe(true);
    const [part] = response.content as Array<{ text: string }>;
    const codexIndex = part?.text.indexOf("OpenAI Codex CLI") ?? -1;
    const claudeIndex = part?.text.indexOf("Anthropic Claude Code") ?? -1;
    expect(codexIndex).toBeGreaterThanOrEqual(0);
    expect(claudeIndex).toBeGreaterThan(codexIndex);
  });

  it("flags an unknown harness id and lists the known ones", async () => {
    const client = await connectTestClient();

    const response = await client.callTool({
      name: "harnesses_info",
      arguments: { id: "nope" },
    });

    expect(response.isError).toBe(true);
    const [part] = response.content as Array<{ text: string }>;
    expect(part?.text).toContain("Unknown harness: nope");
    for (const id of listHarnesses()) {
      expect(part?.text).toContain(id);
    }
  });

  it("returns executable retry guidance for unsupported run modes", async () => {
    const client = await connectTestClient();

    const response = await client.callTool({
      name: "harnesses_run",
      arguments: { id: "github-copilot", prompt: "inspect", structured: true, tools: false },
    });

    expect(response.isError).toBe(true);
    const content = onlyTextContent(response.content);
    expect(content).toContain("structured: false");
    expect(content).toContain("tools: true");
  });

  it("rejects empty metadata batches", async () => {
    const client = await connectTestClient();

    const response = await client.callTool({
      name: "harnesses_info",
      arguments: { id: [] },
    });

    expect(response.isError).toBe(true);
    expect(onlyTextContent(response.content)).toContain("Invalid arguments at /id");
  });

  it("rejects an id the pattern forbids", async () => {
    const client = await connectTestClient();

    const response = await client.callTool({
      name: "harnesses_info",
      arguments: { id: "Nope!" },
    });

    expect(response.isError).toBe(true);
    expect(onlyTextContent(response.content)).toContain("Invalid arguments at /id");
  });

  it("rejects arguments that miss the schema", async () => {
    const client = await connectTestClient();

    const response = await client.callTool({
      name: "harnesses_info",
      arguments: {},
    });

    expect(response.isError).toBe(true);
    expect(onlyTextContent(response.content)).toContain("Invalid arguments");
  });

  it("rejects an effort that could pass for a flag", async () => {
    const client = await connectTestClient();

    const response = await client.callTool({
      name: "harnesses_run",
      arguments: { id: "claude", prompt: "x", tools: false, effort: "--yolo" },
    });

    expect(response.isError).toBe(true);
    expect(onlyTextContent(response.content)).toContain("Invalid arguments at /effort");
  });

  it("refuses extensions: false on a harness that can't skip them", async () => {
    const client = await connectTestClient();

    const response = await client.callTool({
      name: "harnesses_run",
      arguments: { id: "claude", prompt: "x", tools: false, extensions: false },
    });

    expect(response.isError).toBe(true);
    expect(onlyTextContent(response.content)).toBe(
      '{"error":"Harness claude cannot start without extensions"}',
    );
  });

  it("keeps local image paths out of harnesses_run", async () => {
    const client = await connectTestClient();
    const response = await client.callTool({
      name: "harnesses_run",
      arguments: { id: "codex", prompt: "compare", tools: true, images: ["shot.png"] },
    });

    expect(response.isError).toBe(true);
    expect(onlyTextContent(response.content)).toContain('unknown property "images"');
  });

  it("names an argument the schema does not know instead of dropping it", async () => {
    const client = await connectTestClient();

    const response = await client.callTool({
      name: "harnesses_run",
      arguments: { id: "missing", prompt: "inspect", tools: true, read_only: true },
    });

    expect(response.isError).toBe(true);
    expect(onlyTextContent(response.content)).toBe(
      'Invalid arguments: unknown property "read_only"; takes id, prompt, cwd, model, effort, extensions, resume, sessionId, timeoutSeconds, structured, tools, readOnly',
    );
  });
});
