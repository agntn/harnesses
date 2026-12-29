import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { getEventListeners } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { ChildProcess, execFileSync } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { getHarness, registerHarness } from "../src/index.ts";
import { Harness } from "../src/harness.ts";
import Claude, { foldClaudeStream } from "../src/harnesses/claude.ts";
import Codex, { codexStreamDiagnostics, foldCodexStream } from "../src/harnesses/codex.ts";
import Cursor from "../src/harnesses/cursor.ts";
import { findExecutables } from "../src/executables.ts";
import {
  detectHarnesses,
  harnessInfo,
  listHarnessModels,
  runHarness,
  RUN_MAX_OUTPUT_CHARS,
  TOOL_CALL_TEXT_WARNING,
  type HarnessListing,
} from "../src/tool-operations.ts";

/**
 * Overrides the (locally absent) cursor harness with an invocation backed by
 * the node binary, so invoke() is exercised without any external harness.
 */
class FakeCursor extends Harness {
  readonly id = "cursor";
  readonly name = "Fake Cursor";
  readonly binaries = ["node"];
  readonly capabilities = {
    mcp: false,
    vision: false,
    audio: false,
    video: false,
    tools: false,
    streaming: false,
  };
  readonly config: Harness["config"] = [];
  readonly sessions: Harness["sessions"] = [];
  readonly persistence: Harness["persistence"] = [];
  readonly instructions: Harness["instructions"] = [];
  readonly skills: Harness["skills"] = [];
  readonly commands: Harness["commands"] = [];
  readonly hooks: Harness["hooks"] = [];
  override readonly mcpConfigs: Harness["mcpConfigs"] = [];
  readonly detection = { envVars: [], projectMarkers: [] };
  readonly invocation: Harness["invocation"] = {
    args: ["-e", "console.log('echo:' + process.argv[1]); process.exitCode = 0", "{prompt}"],
    jsonArgs: ["-e", "console.log(JSON.stringify({ echo: process.argv[1] }))", "{prompt}"],
    noToolsArgs: [
      "-e",
      "console.log('advisor:' + process.argv[1]); process.exitCode = 0",
      "{prompt}",
    ],
    noToolsJsonArgs: [
      "-e",
      "console.log(JSON.stringify({ advisor: process.argv[1] }))",
      "{prompt}",
    ],
    level: "inferred",
  };
}

/* Reads the fake cursor's row with an empty PATH, so the scan skips every real CLI on this machine. */
async function fakeCursorRow(): Promise<HarnessListing["harnesses"][number] | undefined> {
  vi.stubEnv("PATH", "");
  try {
    return (await detectHarnesses()).details.harnesses.find(({ id }) => id === "cursor");
  } finally {
    vi.unstubAllEnvs();
  }
}

/* A PATH directory with only the named commands, so installed harnesses stay out. */
async function systemCommands(root: string, ...names: readonly string[]): Promise<string> {
  const dir = join(root, "system");
  await mkdir(dir);
  for (const name of names) {
    const script = 'command -v "$1"';
    const found = execFileSync("sh", ["-c", script, "sh", name], { encoding: "utf8" }).trim();
    await symlink(found, join(dir, name));
  }
  return dir;
}

describe("normalized invocation", () => {
  it("preserves replacement tokens in prompts across invocation modes", () => {
    const prompt = "Explain $$, $&, $`, $', $1 and {prompt}";
    const claude = getHarness("claude");
    const codex = getHarness("codex");

    for (const built of [
      claude.buildInvocation(prompt),
      claude.buildInvocation(prompt, { structured: true }),
      claude.buildInvocation(prompt, { tools: true }),
      claude.buildInvocation(prompt, { tools: true, structured: true }),
      codex.buildInvocation(prompt, { readOnly: true }),
      codex.buildInvocation(prompt, { readOnly: true, structured: true }),
    ]) {
      expect(built?.args).toContain(prompt);
    }
  });

  it("delivers replacement tokens unchanged to the child process", async () => {
    const prompt = "Explain $$, $&, $`, $', $1 and {prompt}";
    const result = await new FakeCursor().invoke(prompt, { structured: true });

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ advisor: prompt });
  });

  it("keeps Claude advisor runs free of built-in and MCP tools", () => {
    const claude = getHarness("claude");
    const advisor = claude.buildInvocation("answer this")?.args ?? [];
    const systemPrompt = advisor[advisor.indexOf("--append-system-prompt") + 1] ?? "";
    const noTools = ["--append-system-prompt", systemPrompt, "--strict-mcp-config", "--tools", ""];

    expect(systemPrompt).toContain("no tools");
    expect(advisor).toEqual(["-p", "answer this", ...noTools]);
    expect(claude.buildInvocation("answer this", { structured: true })).toEqual({
      command: "claude",
      args: ["-p", "--output-format", "json", "answer this", ...noTools],
    });
    expect(claude.buildInvocation("answer this", { model: "sonnet" })).toEqual({
      command: "claude",
      args: ["-p", "answer this", ...noTools, "--model", "sonnet"],
    });
    expect(claude.buildInvocation("answer this", { tools: true })?.args).not.toContain(
      "--append-system-prompt",
    );
  });

  it("flags a tool call an advisor wrote as text, and only an advisor's", async () => {
    const script = `console.log('Checking in node.\\n<invoke name="Bash">')`;
    registerHarness(
      class extends FakeCursor {
        override readonly invocation: Harness["invocation"] = {
          args: ["-e", script],
          noToolsArgs: ["-e", script],
          noToolsJsonArgs: ["-e", "console.log(JSON.stringify({ result: '<x:function_calls>' }))"],
          level: "inferred",
        };
      },
    );

    try {
      const cursor = getHarness("cursor");
      expect((await cursor.invoke("x")).toolCallsAsText).toBe(true);
      expect((await cursor.invoke("x", { tools: true })).toolCallsAsText).toBeUndefined();
      expect((await cursor.invoke("x", { structured: true })).toolCallsAsText).toBe(true);

      const run = await runHarness("cursor", "x");
      expect(run.isError).toBeUndefined();
      expect(run.details).toMatchObject({ warning: TOOL_CALL_TEXT_WARNING });
      expect(run.content[0]?.text).toContain(TOOL_CALL_TEXT_WARNING);
    } finally {
      registerHarness(Cursor);
    }
  });

  it("appends each harness's own reasoning effort flag after the model", () => {
    const runs = {
      claude: ["--effort", "low"],
      codex: ["-c", "model_reasoning_effort=low"],
      grok: ["--reasoning-effort", "low"],
      kilo: ["--variant", "low"],
      pi: ["--thinking", "low"],
      omp: ["--thinking=low"],
      vibe: ["--thinking", "low"],
      hermes: ["--reasoning", "low"],
    } as const;

    for (const [id, effortArgs] of Object.entries(runs)) {
      const harness = getHarness(id as keyof typeof runs);
      const plain = harness.buildInvocation("x", { tools: true, model: "m" });
      const built = harness.buildInvocation("x", { tools: true, model: "m", effort: "low" });

      expect(built?.args).toEqual([...(plain?.args ?? []), ...effortArgs]);
    }
  });

  it("skips extension discovery only where the CLI has a flag for it", () => {
    for (const id of ["pi", "omp"] as const) {
      const harness = getHarness(id);
      const plain = harness.buildInvocation("x", { tools: true, model: "m", effort: "low" });
      const built = harness.buildInvocation("x", {
        tools: true,
        model: "m",
        effort: "low",
        extensions: false,
      });

      expect(built?.args).toEqual([...(plain?.args ?? []), "--no-extensions"]);
      expect(harnessInfo(id).details).toMatchObject({ extensionsOptional: true });
    }

    const kilo = getHarness("kilo");
    expect(kilo.buildInvocation("x", { tools: true, extensions: false })?.args).toEqual([
      "run",
      "x",
      "--pure",
    ]);
    expect(harnessInfo("kilo").details).toMatchObject({ extensionsOptional: true });

    const claude = getHarness("claude");
    expect(claude.buildInvocation("x", { extensions: false })).toBeNull();
    expect(claude.invocationError({ extensions: false })).toBe(
      "Harness claude cannot start without extensions",
    );
    expect(claude.buildInvocation("x", { extensions: true })).toEqual(claude.buildInvocation("x"));
    expect(harnessInfo("claude").details).toMatchObject({ extensionsOptional: false });
  });

  it("points a run stopped by an extension at extensions: false", async () => {
    const hint = `process.stderr.write('Hint: Start without extensions using "pi -ne".\\n'); process.exit(1)`;
    registerHarness(
      class extends FakeCursor {
        override readonly invocation: Harness["invocation"] = {
          args: ["-e", hint],
          noToolsArgs: ["-e", hint],
          noExtensionsArgs: ["--"],
          level: "inferred",
        };
        protected override stoppedByExtension(stderr: string): boolean {
          return stderr.includes("Start without extensions");
        }
      },
    );

    try {
      const cursor = getHarness("cursor");
      expect((await cursor.invoke("x")).extensionLoadFailed).toBe(true);
      expect((await cursor.invoke("x", { extensions: false })).extensionLoadFailed).toBeUndefined();

      const run = await runHarness("cursor", "x");
      expect(run.isError).toBe(true);
      expect(run.details).toMatchObject({ retry: { extensions: false } });
      expect(run.content[0]?.text).toContain('"retry":{"extensions":false}');

      const skipped = await runHarness("cursor", "x", { extensions: false });
      expect(skipped.details).toMatchObject({ extensions: false });
      expect(skipped.details).not.toHaveProperty("retry");
    } finally {
      registerHarness(Cursor);
    }
  });

  it("leaves a stopped run unflagged even after Pi printed its hint", async () => {
    const hint = `process.stderr.write('Hint: Start without extensions using "pi -ne".\\n'); setTimeout(() => {}, 60_000)`;
    registerHarness(
      class extends FakeCursor {
        override readonly invocation: Harness["invocation"] = {
          args: ["-e", hint],
          noToolsArgs: ["-e", hint],
          noExtensionsArgs: ["--"],
          level: "inferred",
        };
        protected override stoppedByExtension(stderr: string): boolean {
          return stderr.includes("Start without extensions");
        }
      },
    );

    try {
      const stopped = await getHarness("cursor").invoke("x", { timeoutMs: 1000 });
      expect(stopped.timedOut).toBe(true);
      expect(stopped.stderr).toContain("Start without extensions");
      expect(stopped.extensionLoadFailed).toBeUndefined();
    } finally {
      registerHarness(Cursor);
    }
  });

  it("rejects an effort the harness cannot take", () => {
    const cursor = getHarness("cursor");
    const claude = getHarness("claude");

    expect(cursor.buildInvocation("x", { tools: true, effort: "low" })).toBeNull();
    expect(cursor.invocationError({ tools: true, effort: "low" })).toBe(
      "Harness cursor does not support reasoning effort",
    );
    for (const effort of ["", "--dangerously-skip-permissions", "High", "x high", "low\nok: 1"]) {
      expect(claude.buildInvocation("x", { effort })).toBeNull();
      expect(claude.invocationError({ effort })).toBe(
        "Reasoning effort must be one lowercase word, such as low or high",
      );
    }
  });

  it("keeps Claude read-only runs on its built-in inspection tools", () => {
    const claude = getHarness("claude");

    expect(claude.invocation?.readOnlyMinVersion).toBe("2.1.175");
    expect(claude.buildInvocation("review this", { readOnly: true })).toEqual({
      command: "claude",
      args: ["-p", "review this", "--strict-mcp-config", "--tools", "Read,Glob,Grep"],
    });
    expect(claude.buildInvocation("review this", { readOnly: true, structured: true })).toEqual({
      command: "claude",
      args: [
        "-p",
        "--output-format",
        "json",
        "review this",
        "--strict-mcp-config",
        "--tools",
        "Read,Glob,Grep",
      ],
    });
    expect(claude.buildInvocation("review this", { readOnly: true, model: "sonnet" })).toEqual({
      command: "claude",
      args: [
        "-p",
        "review this",
        "--strict-mcp-config",
        "--tools",
        "Read,Glob,Grep",
        "--model",
        "sonnet",
      ],
    });
  });

  it("uses the full agent invocation only when tools are enabled", () => {
    const claude = getHarness("claude");
    expect(claude.buildInvocation("do the thing", { tools: true })).toEqual({
      command: "claude",
      args: ["-p", "do the thing"],
    });
  });

  it("allows Codex to run outside Git without widening read-only access", () => {
    const codex = getHarness("codex");

    expect([
      codex.buildInvocation("review this", { tools: true }),
      codex.buildInvocation("review this", { tools: true, structured: true }),
      codex.buildInvocation("review this", { readOnly: true }),
      codex.buildInvocation("review this", { readOnly: true, structured: true }),
    ]).toEqual([
      {
        command: "codex",
        args: ["exec", "--skip-git-repo-check", "review this"],
      },
      {
        command: "codex",
        args: ["exec", "--skip-git-repo-check", "--json", "review this"],
      },
      {
        command: "codex",
        args: ["exec", "--skip-git-repo-check", "--sandbox", "read-only", "review this"],
      },
      {
        command: "codex",
        args: ["exec", "--skip-git-repo-check", "--sandbox", "read-only", "--json", "review this"],
      },
    ]);
  });

  it("limits Pi read-only runs to its native inspection tools", () => {
    const pi = getHarness("pi");

    expect(pi.buildInvocation("review this", { readOnly: true })).toEqual({
      command: "pi",
      args: ["-p", "--tools", "read,grep,find,ls", "review this"],
    });
    expect(pi.buildInvocation("review this", { readOnly: true, structured: true })).toEqual({
      command: "pi",
      args: ["-p", "--tools", "read,grep,find,ls", "--mode", "json", "review this"],
    });
  });

  it("passes a flag-shaped Droid prompt as text and never adds an autonomy level", () => {
    const droid = getHarness("droid");
    expect(droid.buildInvocation("--version", { tools: true })).toEqual({
      command: "droid",
      args: ["exec", "--", "--version"],
    });
    expect(droid.buildInvocation("--version", { tools: true, structured: true })).toEqual({
      command: "droid",
      args: ["exec", "--output-format", "json", "--", "--version"],
    });
    for (const structured of [false, true]) {
      expect(droid.buildInvocation("review", { structured })).toBeNull();
      expect(droid.buildInvocation("review", { structured, readOnly: true })).toBeNull();
    }
  });

  it("runs Prime Agent only as a full agent, since 0.10.1 dropped --no-tools", () => {
    const primeAgent = getHarness("prime-agent");

    expect(primeAgent.buildInvocation("review this")).toBeNull();
    expect(primeAgent.buildInvocation("review this", { structured: true })).toBeNull();
    expect(primeAgent.invocationError({})).toBe(
      "Harness prime-agent has no advisor without tools invocation; retry with tools: true to start its full agent",
    );
    expect(primeAgent.buildInvocation("review this", { tools: true })).toEqual({
      command: "prime-agent",
      args: ["-p", "review this"],
    });
    expect(
      primeAgent.buildInvocation("review this", {
        tools: true,
        structured: true,
        model: "gpt-5.4",
      }),
    ).toEqual({
      command: "prime-agent",
      args: ["-p", "--mode", "json", "review this", "--model", "gpt-5.4"],
    });
    expect(primeAgent.invocationError({ readOnly: true })).toContain(
      "no read-only full agent invocation",
    );
  });

  it("runs Grok read-only jobs inside its native sandbox", () => {
    const grok = getHarness("grok");

    expect(grok.invocationError({ readOnly: true })).toBeNull();
    expect(grok.buildInvocation("review this", { readOnly: true })).toEqual({
      command: "grok",
      args: ["-p", "review this", "--sandbox", "read-only"],
    });
    expect(grok.buildInvocation("review this", { readOnly: true, structured: true })).toEqual({
      command: "grok",
      args: ["-p", "review this", "--sandbox", "read-only", "--output-format", "json"],
    });
  });

  /** An agent profile's enabled_tools replaces --enabled-tools, so the lock is a disabled list. */
  it("keeps Vibe read-only runs on read_file through a disabled-tools filter", () => {
    const vibe = getHarness("vibe");
    const filter = "re:^(?!read_file$).*";

    expect(vibe.buildInvocation("review this", { readOnly: true })).toEqual({
      command: "vibe",
      args: ["--prompt=review this", "--disabled-tools", filter],
    });
    expect(vibe.buildInvocation("review this", { readOnly: true, structured: true })?.args).toEqual(
      ["--prompt=review this", "--disabled-tools", filter, "--output", "json"],
    );
    expect(vibe.readOnlyTools()).toEqual([
      "read_file",
      "run_typescript",
      "search_tool_functions",
      "wait",
    ]);
    expect(new RegExp(filter.slice(3)).test("read_file")).toBe(false);
    for (const tool of [
      "bash",
      "write_file",
      "edit",
      "skill",
      "task",
      "read_file_x",
      "hx_harnesses_run",
    ]) {
      expect(new RegExp(filter.slice(3)).test(tool), tool).toBe(true);
    }
  });

  it("keeps a Vibe prompt that starts with a dash out of the flags", () => {
    const vibe = getHarness("vibe");

    expect(vibe.buildInvocation("-x marks the spot", { tools: true })?.args).toEqual([
      "--prompt=-x marks the spot",
    ]);
    expect(vibe.invocationError({})).toBe(
      "Harness vibe has no advisor without tools invocation; retry with tools: true to start its full agent",
    );
  });

  /** A prompt glued to --oneshot= or --query= can start with a dash. */
  it("runs Hermes one-shot with the prompt glued to its flag and the rules left out", () => {
    const hermes = getHarness("hermes");

    expect(hermes.buildInvocation("-x marks the spot", { tools: true, model: "m" })).toEqual({
      command: "hermes",
      args: ["--oneshot=-x marks the spot", "--ignore-rules", "-m", "m"],
    });
    expect(hermes.buildInvocation("-x", { tools: true, structured: true })?.args).toEqual([
      "chat",
      "--query=-x",
      "--oneshot",
      "--format",
      "stream-json",
      "--ignore-rules",
    ]);
    expect(hermes.invocationError({})).toBe(
      "Harness hermes has no advisor without tools invocation; retry with tools: true to start its full agent",
    );
    expect(hermes.invocationError({ readOnly: true })).toBe(
      "Harness hermes has no read-only full agent invocation",
    );
  });

  it("says a read-only Grok run loses the network on Linux only", () => {
    const grok = getHarness("grok");

    expect(grok.readOnlyNetwork("linux")).toBe(false);
    expect(grok.readOnlyNetwork("darwin")).toBe(true);
    expect(grok.readOnlyNetwork("win32")).toBeNull();
    expect(grok.readOnlyNetwork("constructor")).toBeNull();
    expect(getHarness("codex").readOnlyNetwork("linux")).toBeNull();
    expect(getHarness("gemini").readOnlyNetwork("linux")).toBeNull();
  });

  it("keeps the network answer of a harness that only reads JSON in read-only mode", () => {
    class JsonOnlyReadOnly extends FakeCursor {
      override readonly invocation: Harness["invocation"] = {
        args: ["{prompt}"],
        readOnlyJsonArgs: ["--json", "{prompt}"],
        readOnlyNetwork: { linux: false },
        level: "inferred",
      };
    }
    const harness = new JsonOnlyReadOnly();

    expect(harness.invocationModes.readOnlyStructured).toBe(true);
    expect(harness.readOnlyNetwork("linux")).toBe(false);
  });

  it("names the only tools a read-only Pi or Claude run keeps", () => {
    const pi = getHarness("pi");
    const tools = pi.readOnlyTools();

    expect(tools).toEqual(["read", "grep", "find", "ls"]);
    expect(pi.buildInvocation("review this", { readOnly: true })?.args).toContain(tools?.join(","));
    expect(getHarness("claude").readOnlyTools()).toEqual(["Read", "Glob", "Grep"]);
    expect(getHarness("codex").readOnlyTools()).toBeNull();
    expect(getHarness("grok").readOnlyTools()).toBeNull();
    expect(getHarness("prime-agent").readOnlyTools()).toBeNull();
  });

  it("hands out a copy of the allowlist and none without a read-only mode", () => {
    class ToolsWithoutReadOnly extends FakeCursor {
      override readonly invocation: Harness["invocation"] = {
        args: ["{prompt}"],
        readOnlyTools: ["read"],
        level: "inferred",
      };
    }

    getHarness("pi").readOnlyTools()?.push("bash");

    expect(getHarness("pi").readOnlyTools()).toEqual(["read", "grep", "find", "ls"]);
    expect(new ToolsWithoutReadOnly().readOnlyTools()).toBeNull();
  });

  it("rejects OMP advisor mode because --no-tools only disables bundled tools", () => {
    const omp = getHarness("omp");

    expect(omp.buildInvocation("review this")).toBeNull();
    expect(omp.invocationError()).toContain("no advisor without tools invocation");
    expect(omp.buildInvocation("review this", { tools: true })).toEqual({
      command: "omp",
      args: ["-p", "review this"],
    });
    expect(omp.buildInvocation("review this", { tools: true, structured: true })).toEqual({
      command: "omp",
      args: ["-p", "--mode", "json", "review this"],
    });
  });

  it("keeps image paths literal and in order when resuming Codex read-only", () => {
    const id = "01a20ce2-66f1-7a23-844f-441a1228f4db";
    const run = getHarness("codex").buildInvocation("Which moved?", {
      readOnly: true,
      structured: true,
      resume: id,
      model: "gpt-5.4",
      effort: "low",
      images: ["first $&.png", "--last.png"],
    });

    expect(run?.args).toEqual([
      "exec",
      "--skip-git-repo-check",
      "--sandbox",
      "read-only",
      "--json",
      "resume",
      id,
      "Which moved?",
      "--model",
      "gpt-5.4",
      "-c",
      "model_reasoning_effort=low",
      "--image=first $&.png",
      "--image=--last.png",
    ]);
  });

  it("doesn't trade an image for a wider mode or a text-only run", () => {
    const images = ["shot.png"];
    const codex = getHarness("codex");
    expect(codex.buildInvocation("x", { images })).toBeNull();
    expect(codex.invocationError({ images })).toContain("no advisor without tools");
    expect(codex.invocationError({ readOnly: true, tools: false, images })).toContain(
      "cannot run readOnly with tools: false",
    );
    expect(getHarness("claude").buildInvocation("x", { images })).toBeNull();
    expect(getHarness("claude").invocationError({ images: [] })).toBeNull();
  });

  it.each(["", "  ", "one.png,two.png", "one\0two.png"])(
    "refuses an ambiguous image path %j even after a valid one",
    (path) => {
      expect(
        getHarness("codex").buildInvocation("x", { tools: true, images: ["one.png", path] }),
      ).toBeNull();
    },
  );

  it("checks every image in the run directory before starting Codex", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "harnesses-images-"));
    onTestFinished(() => rm(cwd, { recursive: true, force: true }));
    await writeFile(join(cwd, "bad.png"), "plain text under the wrong name");
    const first = join(import.meta.dirname, "../docs/public/icon-192.png");
    const codex = getHarness("codex");
    const options = { cwd, env: { PATH: cwd }, tools: true };

    await expect(codex.invoke("x", { ...options, images: [first, "bad.png"] })).rejects.toThrow(
      "Expected a PNG, JPEG, GIF or WebP image: bad.png",
    );
    await expect(codex.invoke("x", { ...options, images: [first, "missing.png"] })).rejects.toThrow(
      "missing.png",
    );
  });

  it.skipIf(process.platform === "win32")("refuses images before even probing Pi", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "harnesses-images-"));
    onTestFinished(() => rm(cwd, { recursive: true, force: true }));
    await writeFile(join(cwd, "pi"), "#!/bin/sh\necho 1.5.2 > probed\n", { mode: 0o755 });

    await expect(
      getHarness("pi").invoke("x", { cwd, env: { PATH: cwd }, images: ["shot.png"] }),
    ).rejects.toThrow("Harness pi does not accept local images");
    expect(await readdir(cwd)).toEqual(["pi"]);
  });

  it("puts the session right before the prompt, where Codex wants its resume subcommand", () => {
    const id = "01a20ce2-66f1-7a23-844f-441a1228f4db";
    const codex = getHarness("codex");

    expect(codex.buildInvocation("next", { readOnly: true, structured: true, resume: id })).toEqual(
      {
        command: "codex",
        args: [
          "exec",
          "--skip-git-repo-check",
          "--sandbox",
          "read-only",
          "--json",
          "resume",
          id,
          "next",
        ],
      },
    );
    expect(codex.buildInvocation("next", { tools: true, resume: id, effort: "low" })?.args).toEqual(
      ["exec", "--skip-git-repo-check", "resume", id, "next", "-c", "model_reasoning_effort=low"],
    );
    expect(
      getHarness("claude").buildInvocation("next", { readOnly: true, resume: id })?.args,
    ).toEqual(["-p", "--resume", id, "next", "--strict-mcp-config", "--tools", "Read,Glob,Grep"]);
    expect(getHarness("omp").buildInvocation("next", { tools: true, resume: id })?.args).toEqual([
      "-p",
      `--resume=${id}`,
      "next",
    ]);
  });

  it("starts a Claude session under the id the caller picked", () => {
    const id = "7d0c2a51-3b7e-4f4e-9a52-6c1d2b0e9f11";

    expect(
      getHarness("claude").buildInvocation("first", { sessionId: id })?.args.slice(0, 4),
    ).toEqual(["-p", "--session-id", id, "first"]);
    expect(getHarness("codex").invocationError({ tools: true, sessionId: id })).toBe(
      "Harness codex cannot start a session under a chosen id",
    );
  });

  it("rejects a session the harness can't continue or the caller can't name", () => {
    const id = "01a20ce2-66f1-7a23-844f-441a1228f4db";
    const claude = getHarness("claude");

    for (const harness of ["pi", "gemini", "kilo", "opencode"] as const) {
      expect(getHarness(harness).buildInvocation("x", { tools: true, resume: id })).toBeNull();
      expect(getHarness(harness).invocationError({ tools: true, resume: id })).toBe(
        `Harness ${harness} cannot resume a session`,
      );
    }
    expect(claude.invocationError({ resume: id, sessionId: id })).toBe(
      "Pick resume or sessionId, not both: one continues a session, the other starts one",
    );
    for (const session of ["", "--dangerously-skip-permissions", "01a2", "plum", `${id}\nok`]) {
      expect(claude.buildInvocation("x", { resume: session })).toBeNull();
      expect(claude.invocationError({ resume: session })).toBe(
        "Session id must be a full UUID, the way the harness printed it",
      );
    }
  });

  it("rejects read-only access when a harness cannot enforce it", () => {
    expect(getHarness("gemini").invocationError({ readOnly: true })).toContain(
      "no read-only full agent invocation",
    );
  });

  it("rejects read-only access with tools explicitly disabled", () => {
    const conflict = { tools: false, readOnly: true };
    const claude = getHarness("claude");

    expect(claude.buildInvocation("review this", conflict)).toBeNull();
    expect(claude.invocationError(conflict)).toBe(
      "Harness claude cannot run readOnly with tools: false, since read-only access still uses tools; " +
        "retry with tools: true to keep its read-only tools, or with readOnly: false to use its advisor without tools",
    );
    expect(claude.buildInvocation("review this", { readOnly: true })).not.toBeNull();
    expect(getHarness("codex").invocationError(conflict)).toMatch(
      /; retry with tools: true to keep its read-only tools$/,
    );
    expect(new FakeCursor().invocationError(conflict)).toMatch(
      /; retry with readOnly: false to use its advisor without tools$/,
    );
    expect(getHarness("cursor").invocationError(conflict)).toBe(
      "Harness cursor cannot run readOnly with tools: false, since read-only access still uses tools",
    );
  });

  it("returns null for a harness without a headless mode", () => {
    expect(getHarness("mastracode").buildInvocation("x")).toBeNull();
    expect(getHarness("freebuff").buildInvocation("x")).toBeNull();
    expect(getHarness("dsh").buildInvocation("x")).toBeNull();
  });

  it("expands the structured template when requested", () => {
    expect(getHarness("claude").buildInvocation("q", { structured: true, tools: true })).toEqual({
      command: "claude",
      args: ["-p", "--output-format", "json", "q"],
    });
  });

  it("returns null when structured mode is requested but unavailable", () => {
    expect(
      getHarness("github-copilot").buildInvocation("x", { structured: true, tools: true }),
    ).toBeNull();
  });

  it("runs the structured invocation and yields parseable JSON", async () => {
    const fake = registerHarness(FakeCursor);
    onTestFinished(() => {
      registerHarness(Cursor);
    });

    const result = await fake.invoke("ping", { structured: true });

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ advisor: "ping" });
  });

  it("runs a prompt through the invocation and captures the output", async () => {
    const fake = registerHarness(FakeCursor);
    onTestFinished(() => {
      registerHarness(Cursor);
    });

    const result = await fake.invoke("hello world");

    expect(result.stdout.trim()).toBe("advisor:hello world");
    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
  });

  it("kills a run that exceeds the timeout", async () => {
    onTestFinished(() => {
      registerHarness(Cursor);
    });
    registerHarness(
      class extends FakeCursor {
        override readonly invocation: Harness["invocation"] = {
          args: ["-e", "setTimeout(() => {}, 60000)"],
          level: "inferred",
        };
      },
    );

    const result = await getHarness("cursor").invoke("x", { timeoutMs: 300, tools: true });

    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBeNull();
  });

  it("tells the started harness which harness it runs inside", async () => {
    const fake = registerHarness(
      class extends FakeCursor {
        override readonly invocation: Harness["invocation"] = {
          args: ["-e", "console.log(process.env.AGNTN_HARNESSES_PARENT)"],
          level: "inferred",
        };
      },
    );

    try {
      const result = await fake.invoke("x", { tools: true, env: { AGNTN_HARNESSES_PARENT: "" } });

      expect(result.stdout.trim()).toBe("cursor");
    } finally {
      registerHarness(Cursor);
    }
  });

  it("refuses to start a harness inside one it started", async () => {
    const fake = registerHarness(
      class extends FakeCursor {
        override readonly binaries = [join(tmpdir(), "agntn-missing-harness-binary")];
      },
    );
    process.env.AGNTN_HARNESSES_PARENT = "grok";
    try {
      await expect(fake.invoke("x")).rejects.toThrow(
        "Nested run refused: this process already runs inside grok",
      );

      const result = await runHarness("cursor", "x");
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain("Failed to run cursor: Nested run refused");
    } finally {
      delete process.env.AGNTN_HARNESSES_PARENT;
      registerHarness(Cursor);
    }
  });

  it("rejects invoking a harness without a headless mode", async () => {
    await expect(getHarness("mastracode").invoke("x")).rejects.toThrow(
      "no non-interactive invocation",
    );
  });
});

/**
 * Builds one Claude `stream-json` line in the shape 2.1.280 prints, trimmed to the fields the fold reads.
 *
 * @param event - The inner stream event.
 * @returns {string} The event line.
 */
function claudeEvent(event: object): string {
  return `${JSON.stringify({ type: "stream_event", event })}\n`;
}

const CLAUDE_STREAM_START =
  `${JSON.stringify({ type: "system", subtype: "init" })}\n` +
  claudeEvent({ type: "message_start" }) +
  claudeEvent({ type: "content_block_start", index: 0, content_block: { type: "thinking" } }) +
  claudeEvent({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta" } }) +
  claudeEvent({
    type: "content_block_start",
    index: 1,
    content_block: { type: "text", text: "" },
  }) +
  claudeEvent({
    type: "content_block_delta",
    index: 1,
    delta: { type: "text_delta", text: "Rivers " },
  }) +
  claudeEvent({
    type: "content_block_delta",
    index: 1,
    delta: { type: "text_delta", text: "flow." },
  });

describe("Claude stream folding", () => {
  it("returns the result text exactly as plain print mode prints it", () => {
    const stdout =
      CLAUDE_STREAM_START +
      `${JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Rivers flow." })}\n`;

    expect(foldClaudeStream(stdout, true)).toBe("Rivers flow.\n");
  });

  it("keeps an error result, which plain print mode also prints on stdout", () => {
    const message = "There's an issue with the selected model (nonexistent-xyz).";
    const stdout = `${JSON.stringify({ type: "result", subtype: "success", is_error: true, result: message })}\n`;

    expect(foldClaudeStream(stdout, true)).toBe(`${message}\n`);
  });

  it("returns the text streamed before a stop and drops the event it cut", () => {
    const stdout =
      CLAUDE_STREAM_START +
      claudeEvent({ type: "content_block_start", index: 2, content_block: { type: "tool_use" } }) +
      claudeEvent({
        type: "content_block_start",
        index: 3,
        content_block: { type: "text", text: "" },
      }) +
      claudeEvent({
        type: "content_block_delta",
        index: 3,
        delta: { type: "text_delta", text: "Then" },
      }) +
      '{"type":"stream_event","event":{"type":"content_block_delta","index":3,"delta":{"type":"text_';

    expect(foldClaudeStream(stdout, false)).toBe("Rivers flow.\n\nThen\n");
  });

  it("passes through lines that are not events", () => {
    expect(foldClaudeStream(`Error: something broke\n${CLAUDE_STREAM_START}`, true)).toBe(
      "Error: something broke\nRivers flow.\n",
    );
  });

  it("keeps JSON output that is not a protocol message", () => {
    const warning = '{"warning":"using fallback model"}';
    expect(foldClaudeStream(`${warning}\n${CLAUDE_STREAM_START}`, true)).toBe(
      `${warning}\nRivers flow.\n`,
    );
  });

  it("keeps a whole last event that a stop left without its newline", () => {
    const stdout = CLAUDE_STREAM_START.slice(0, -1);

    expect(foldClaudeStream(stdout, false)).toBe("Rivers flow.\n");
  });

  it("returns nothing for a run stopped before any text", () => {
    expect(
      foldClaudeStream(`${JSON.stringify({ type: "system", subtype: "init" })}\n`, false),
    ).toBe("");
  });

  it("streams plain runs only", () => {
    const claude = new Claude();
    expect(claude.invocation?.streamArgs).toEqual([
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
    ]);
    expect(claude.buildInvocation("x")?.args).not.toContain("stream-json");
  });
});

/** `codex exec --json` lines from 0.172.0, trimmed to what the fold reads. */
const CODEX_STREAM_START = [
  { type: "thread.started", thread_id: "01a22e0d-b8f1-7ed0-ab78-0c9429a1e517" },
  { type: "turn.started" },
  { type: "item.completed", item: { id: "item_0", type: "agent_message", text: "Reading it." } },
  {
    type: "item.started",
    item: { id: "item_1", type: "command_execution", status: "in_progress" },
  },
  { type: "item.completed", item: { id: "item_1", type: "command_execution", exit_code: 0 } },
]
  .map((event) => `${JSON.stringify(event)}\n`)
  .join("");

const CODEX_ANSWER = `${JSON.stringify({ type: "item.completed", item: { id: "item_2", type: "agent_message", text: "alpha" } })}\n`;

describe("Codex stream folding", () => {
  it("returns the last message, as plain exec prints it", () => {
    const stdout = `${CODEX_STREAM_START}${CODEX_ANSWER}${JSON.stringify({ type: "turn.completed" })}\n`;

    expect(foldCodexStream(stdout, true)).toBe("alpha\n");
  });

  it("returns every message finished before a stop and drops the event it cut", () => {
    const stdout = `${CODEX_STREAM_START}${CODEX_ANSWER}{"type":"item.started","item":{"id":"item_3","ty`;

    expect(foldCodexStream(stdout, false)).toBe("Reading it.\n\nalpha\n");
  });

  it("returns nothing for a run stopped before any message", () => {
    expect(foldCodexStream(`${JSON.stringify({ type: "turn.started" })}\n`, false)).toBe("");
  });

  it("passes through lines that are not events", () => {
    expect(foldCodexStream(`Error: something broke\n${CODEX_ANSWER}`, true)).toBe(
      "Error: something broke\nalpha\n",
    );
  });

  it("keeps the session id, warnings and errors plain exec puts on stderr", () => {
    const failure =
      "The 'nonexistent-xyz' model is not supported when using Codex with a ChatGPT account.";
    const stdout = [
      { type: "thread.started", thread_id: "01a22e0e-1b0e-7263-b2a8-a761d247ab31" },
      {
        type: "item.completed",
        item: { id: "item_0", type: "error", message: "Model metadata not found." },
      },
      { type: "turn.started" },
      { type: "error", message: failure },
      { type: "turn.failed", error: { message: failure } },
    ]
      .map((event) => `${JSON.stringify(event)}\n`)
      .join("");

    expect(foldCodexStream(stdout, true)).toBe("");
    expect(codexStreamDiagnostics(stdout)).toBe(
      "session id: 01a22e0e-1b0e-7263-b2a8-a761d247ab31\n" +
        "warning: Model metadata not found.\n" +
        `ERROR: ${failure}\n`,
    );
  });

  it("streams plain runs only", () => {
    const codex = new Codex();
    expect(codex.invocation?.streamArgs).toEqual(["--json"]);
    expect(codex.buildInvocation("x", { tools: true })?.args).not.toContain("--json");
  });
});

function timeOutAfterOutput(harness: Harness, output: string) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });

  const children = channel("child_process");
  function observe(message: unknown) {
    if (!message || typeof message !== "object" || !("process" in message)) return;
    const child = message.process;
    if (!(child instanceof ChildProcess)) return;
    child.once("spawn", () => {
      vi.advanceTimersByTime(100);
      let remaining = output.length;
      child.stdout?.on("data", (chunk: string) => {
        remaining -= chunk.length;
        if (remaining === 0) vi.advanceTimersByTime(300);
      });
    });
  }

  children.subscribe(observe);
  try {
    return harness.invoke("x", { tools: true, timeoutMs: 400, signal: AbortSignal.timeout(3000) });
  } finally {
    children.unsubscribe(observe);
  }
}

describe("streamed Codex invocation", () => {
  const script = `process.stdout.write(${JSON.stringify(CODEX_STREAM_START)}); setTimeout(() => {}, 60000);`;

  class StreamingCodex extends Codex {
    override readonly binaries = [process.execPath];
    override readonly invocation: Harness["invocation"] = {
      args: ["-e", script],
      streamArgs: ["json"],
      level: "inferred",
    };
  }

  it("keeps the messages and the session id written before a timeout", async () => {
    const result = await timeOutAfterOutput(new StreamingCodex(), CODEX_STREAM_START);

    expect(result).toMatchObject({ timedOut: true, exitCode: null, stdout: "Reading it.\n" });
    expect(result.stderr).toBe("session id: 01a22e0d-b8f1-7ed0-ab78-0c9429a1e517\n");
    expect(result.args).toContain("json");
  });
});

describe("streamed invocation", () => {
  const events = JSON.stringify(CLAUDE_STREAM_START);
  const script = `process.stdout.write(${events}); if (process.argv.includes('stream-json')) setTimeout(() => {}, 60000);`;

  class StreamingClaude extends Claude {
    override readonly binaries = [process.execPath];
    override readonly invocation: Harness["invocation"] = {
      args: ["-e", script],
      jsonArgs: ["-e", "console.log('{}')"],
      streamArgs: ["stream-json"],
      level: "inferred",
    };
  }

  it("keeps the text written before a timeout, with the time since the last output", async () => {
    const result = await timeOutAfterOutput(new StreamingClaude(), CLAUDE_STREAM_START);

    expect(result).toMatchObject({ timedOut: true, exitCode: null, stdout: "Rivers flow.\n" });
    expect(result.args).toContain("stream-json");
    expect(result.idleMs).toBe(300);
  });

  it("leaves structured runs unstreamed", async () => {
    const result = await new StreamingClaude().invoke("x", { tools: true, structured: true });

    expect(result.stdout).toBe("{}\n");
    expect(result.args).not.toContain("stream-json");
  });

  it("reports the idle time of a run that printed nothing", async () => {
    registerHarness(
      class extends FakeCursor {
        override readonly binaries = [process.execPath];
        override readonly invocation: Harness["invocation"] = {
          args: ["-e", "setTimeout(() => {}, 60000)"],
          level: "inferred",
        };
      },
    );
    try {
      const result = await runHarness("cursor", "x", { tools: true, timeoutSeconds: 0.3 });

      expect(result.details).toMatchObject({ timedOut: true, stdout: "" });
      const idleMs = "idleMs" in result.details ? result.details.idleMs : undefined;
      expect(idleMs).toBeGreaterThanOrEqual(250);
      expect(result.content[0]?.text).toContain(`"idleMs":${idleMs}`);
    } finally {
      registerHarness(Cursor);
    }
  });

  it("reports the idle time of a model listing that timed out", async () => {
    registerHarness(
      class extends FakeCursor {
        override readonly binaries = [process.execPath];
        override readonly modelListing: Harness["modelListing"] = {
          args: ["-e", "setTimeout(() => {}, 60000)"],
          level: "inferred",
        };
      },
    );
    try {
      const result = await listHarnessModels("cursor", { timeoutSeconds: 0.3 });

      expect(result.details).toMatchObject({ timedOut: true });
      expect("idleMs" in result.details ? result.details.idleMs : undefined).toBeGreaterThanOrEqual(
        250,
      );
    } finally {
      registerHarness(Cursor);
    }
  });

  it("keeps a multibyte character split across two writes", async () => {
    const script =
      "process.stdout.write(Buffer.from([0xc5])); setTimeout(() => process.stdout.write(Buffer.from([0x82, 0x0a])), 50)";
    const fake = new (class extends FakeCursor {
      override readonly binaries = [process.execPath];
      override readonly invocation: Harness["invocation"] = {
        args: ["-e", script],
        level: "inferred",
      };
    })();

    expect((await fake.invoke("x", { tools: true })).stdout).toBe("ł\n");
  });

  it("leaves idleMs out when the run exits on its own", async () => {
    const result = await new StreamingClaude().invoke("x", { tools: true, structured: true });

    expect(result).not.toHaveProperty("idleMs");
  });
});

describe.each(["invoke", "listModels"] as const)("%s cancellation cleanup", (operation) => {
  it("does not spawn a command when the signal is already aborted", async () => {
    const fake = new (class extends FakeCursor {
      override readonly binaries = [join(tmpdir(), "agntn-missing-harness-binary")];
      override readonly modelListing: Harness["modelListing"] = { args: [], level: "inferred" };
    })();
    const options = { signal: AbortSignal.abort() };
    const result = await (operation === "invoke"
      ? fake.invoke("x", options)
      : fake.listModels(options));
    expect(result).toMatchObject({
      stdout: "",
      stderr: "",
      exitCode: null,
      timedOut: false,
      aborted: true,
    });
    if (operation === "listModels") expect(result).toHaveProperty("models", []);
  });

  it("removes listeners after completion and ignores a later abort", async () => {
    const args = ["-e", "console.log('done')"];
    const fake = new (class extends FakeCursor {
      override readonly binaries = [process.execPath];
      override readonly invocation: Harness["invocation"] = { args, level: "inferred" };
      override readonly modelListing: Harness["modelListing"] = { args, level: "inferred" };
      override parseModelListingOutput(): [] {
        return [];
      }
    })();
    const controller = new AbortController();
    const options = { signal: controller.signal, tools: true };
    const result = await (operation === "invoke"
      ? fake.invoke("x", options)
      : fake.listModels(options));
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    controller.abort();
    expect(result).toMatchObject({
      stdout: "done\n",
      exitCode: 0,
      timedOut: false,
      aborted: false,
    });
  });

  it("removes listeners after a spawn error", async () => {
    const fake = new (class extends FakeCursor {
      override readonly binaries = [join(tmpdir(), "agntn-missing-harness-binary")];
      override readonly modelListing: Harness["modelListing"] = { args: [], level: "inferred" };
    })();
    const controller = new AbortController();
    const options = { signal: controller.signal, timeoutMs: 1000 };
    await expect(
      operation === "invoke" ? fake.invoke("x", options) : fake.listModels(options),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    controller.abort();
  });

  it.each(["abort", "timeout"] as const)("keeps %s as the first stop reason", async (first) => {
    const args = ["-e", "process.on('SIGTERM', () => {}); setTimeout(() => {}, 3000)"];
    const fake = new (class extends FakeCursor {
      override readonly binaries = [process.execPath];
      override readonly invocation: Harness["invocation"] = { args, level: "inferred" };
      override readonly modelListing: Harness["modelListing"] = { args, level: "inferred" };
    })();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), first === "abort" ? 100 : 200);
    try {
      const options = {
        signal: controller.signal,
        timeoutMs: first === "timeout" ? 100 : 200,
        tools: true,
      };
      const result = await (operation === "invoke"
        ? fake.invoke("x", options)
        : fake.listModels(options));
      expect(result).toMatchObject({
        exitCode: null,
        aborted: first === "abort",
        timedOut: first === "timeout",
      });
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    } finally {
      clearTimeout(timer);
    }
  });
});

describe.each(["invoke", "listModels"] as const)("%s spawn failures", (operation) => {
  class NodeHarness extends FakeCursor {
    override readonly binaries = [process.execPath];
    override readonly invocation: Harness["invocation"] = { args: ["-e", ""], level: "inferred" };
    override readonly modelListing: Harness["modelListing"] = {
      args: ["-e", ""],
      level: "inferred",
    };
  }
  const run = (fake: Harness, cwd: string) =>
    operation === "invoke" ? fake.invoke("x", { cwd, tools: true }) : fake.listModels({ cwd });

  it("names a missing working directory instead of the installed binary", async () => {
    const cwd = join(tmpdir(), "agntn-missing-harness-cwd");
    await expect(run(new NodeHarness(), cwd)).rejects.toMatchObject({
      code: "ENOENT",
      message: `Working directory not found: ${cwd}`,
    });
  });

  it("names a working directory that is a file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "harness-cwd-"));
    try {
      const cwd = join(directory, "file");
      await writeFile(cwd, "");
      await expect(run(new NodeHarness(), cwd)).rejects.toMatchObject({
        message: `Working directory is not a directory: ${cwd}`,
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("names a missing binary", async () => {
    const binary = join(tmpdir(), "agntn-missing-harness-binary");
    const fake = new (class extends NodeHarness {
      override readonly binaries = [binary];
    })();
    await expect(run(fake, tmpdir())).rejects.toMatchObject({
      code: "ENOENT",
      message: `Command not found: ${binary}. Install it or add it to PATH`,
    });
  });
});

describe.each([
  ["invoke", "deadline"],
  ["listModels", "deadline"],
  ["invoke", "cancellation"],
  ["listModels", "cancellation"],
] as const)("%s %s cleanup", (operation, cause) => {
  const timeoutMs = cause === "deadline" ? 1000 : 0;
  it("preserves output and exit status when the command finishes before its deadline", async () => {
    const args = ["-e", "console.log('out'); console.error('err'); process.exitCode = 3"];
    const fake = new (class extends FakeCursor {
      override readonly binaries = [process.execPath];
      override readonly invocation: Harness["invocation"] = { args, level: "inferred" };
      override readonly modelListing: Harness["modelListing"] = { args, level: "inferred" };
    })();
    const options = { timeoutMs, signal: new AbortController().signal, tools: true };
    const result = await (operation === "invoke"
      ? fake.invoke("x", options)
      : fake.listModels(options));
    expect(result).toMatchObject({
      stdout: "out\n",
      stderr: "err\n",
      exitCode: 3,
      timedOut: false,
    });
  });

  it("rejects a spawn failure without waiting for its deadline", async () => {
    const fake = new (class extends FakeCursor {
      override readonly binaries = [join(tmpdir(), "agntn-missing-harness-binary")];
      override readonly modelListing: Harness["modelListing"] = { args: [], level: "inferred" };
    })();
    const options = { timeoutMs, signal: new AbortController().signal };
    await expect(
      operation === "invoke" ? fake.invoke("x", options) : fake.listModels(options),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["ignore", "grace", "inherit", "ignore-stdio"] as const)(
    "cleans up the %s fixture within the deadline and cleanup budget",
    async (mode) => {
      const directory = await mkdtemp(join(tmpdir(), "harness-timeout-"));
      /** Shrugs off SIGTERM. The root writes its PID, so a slow boot can't hide it. */
      const leaf = `
        process.on('SIGTERM', () => {});
        setTimeout(() => process.exit(0), 5000);
      `;
      const script = `
        const { writeFileSync } = require('node:fs');
        const { join } = require('node:path');
        writeFileSync(join(process.argv[1], 'root'), String(process.pid));
        if (process.argv[2] === 'ignore' || process.argv[2] === 'grace') {
          process.on('SIGTERM', () => {
            if (process.argv[2] === 'grace') {
              setTimeout(() => { console.log('cleaned'); process.exit(0); }, 100);
            }
          });
          console.log('ready');
        } else {
          const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(leaf)}], {
            stdio: process.argv[2] === 'inherit' ? 'inherit' : 'ignore'
          });
          writeFileSync(join(process.argv[1], 'leaf'), String(child.pid));
        }
        setTimeout(() => process.exit(0), 5000);
      `;
      const args = ["-e", script, directory, mode];
      const fake = new (class extends FakeCursor {
        override readonly binaries = [process.execPath];
        override readonly invocation: Harness["invocation"] = { args, level: "inferred" };
        override readonly modelListing: Harness["modelListing"] = { args, level: "inferred" };
      })();

      try {
        const start = performance.now();
        const controller = new AbortController();
        const options = {
          timeoutMs,
          signal: cause === "cancellation" ? controller.signal : undefined,
          tools: true,
        };
        const abortTimer = setTimeout(() => controller.abort(), 1000);
        const result = await (
          operation === "invoke" ? fake.invoke("x", options) : fake.listModels(options)
        ).finally(() => clearTimeout(abortTimer));

        expect(result.timedOut).toBe(cause === "deadline");
        expect(result.aborted).toBe(cause === "cancellation");
        expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
        expect(result.exitCode).toBeNull();
        expect(performance.now() - start).toBeLessThan(3000);
        const rootOnly = mode === "ignore" || mode === "grace";
        if (rootOnly) {
          expect(result.stdout).toBe(
            mode === "grace" && process.platform !== "win32" ? "ready\ncleaned\n" : "ready\n",
          );
        }
        const names = await readdir(directory);
        expect(names.sort()).toEqual(rootOnly ? ["root"] : ["leaf", "root"]);
        for (const name of names) {
          const pid = Number(await readFile(join(directory, name), "utf8"));
          await expect.poll(() => processIsRunning(pid), { timeout: 1000 }).toBe(false);
        }
      } finally {
        await cleanupFixture(directory);
      }
    },
    10000,
  );
});

async function cleanupFixture(directory: string): Promise<void> {
  for (const name of await readdir(directory)) {
    const pid = Number(await readFile(join(directory, name), "utf8"));
    try {
      process.kill(pid, "SIGKILL");
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
    }
  }
  await rm(directory, { recursive: true, force: true });
}

/**
 * Linux may retain an orphan's PID as a zombie after it has stopped executing.
 * @param pid - PID written by a fixture process.
 * @returns {Promise<boolean>} Whether the process can still execute.
 */
async function processIsRunning(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
    if (process.platform === "linux") {
      const stat = await readFile(`/proc/${pid}/stat`, "utf8");
      return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
    }
    return true;
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      ["ESRCH", "ENOENT"].includes(String(error.code))
    ) {
      return false;
    }
    throw error;
  }
}

describe("harness metadata for agents", () => {
  it("exposes invocation modes through the harness API", () => {
    expect(getHarness("claude").invocationModes).toEqual({
      advisor: true,
      advisorStructured: true,
      readOnly: true,
      readOnlyStructured: true,
      agent: true,
      agentStructured: true,
    });
    expect(getHarness("codex").invocationModes).toEqual({
      advisor: false,
      advisorStructured: false,
      readOnly: true,
      readOnlyStructured: true,
      agent: true,
      agentStructured: true,
    });
    expect(getHarness("mastracode").invocationModes).toEqual({
      advisor: false,
      advisorStructured: false,
      readOnly: false,
      readOnlyStructured: false,
      agent: false,
      agentStructured: false,
    });
  });

  it("reports advisor and agent modes before invocation", () => {
    const claude = harnessInfo("claude").details;
    const codex = harnessInfo("codex").details;

    expect(claude).toMatchObject({
      invocationModes: getHarness("claude").invocationModes,
    });
    expect(codex).toMatchObject({
      invocationModes: getHarness("codex").invocationModes,
    });
  });

  it("tells which harnesses take a reasoning effort", () => {
    expect(harnessInfo("claude").details).toMatchObject({ effortSelection: true });
    expect(harnessInfo("cursor").details).toMatchObject({ effortSelection: false });
    expect(harnessInfo("grok").content[0]?.text).toContain('"effortSelection":true');
  });

  it("distinguishes CLI image input from a model's vision support", () => {
    expect(harnessInfo("codex").details).toMatchObject({ cliImageInput: true });
    expect(harnessInfo("pi").content[0]?.text).toContain('"cliImageInput":false');
  });

  it("tells which harnesses continue or name a session", () => {
    expect(harnessInfo("claude").details).toMatchObject({
      sessionResume: true,
      sessionIdSelection: true,
    });
    expect(harnessInfo("codex").details).toMatchObject({
      sessionResume: true,
      sessionIdSelection: false,
    });
    expect(harnessInfo("pi").content[0]?.text).toContain('"sessionResume":false');
  });
});

describe("runHarness tool operation", () => {
  it.skipIf(process.platform === "win32")(
    "asks every installed CLI for its version at the same time",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "harnesses-detect-"));
      onTestFinished(() => rm(root, { recursive: true, force: true }));
      onTestFinished(() => vi.unstubAllEnvs());
      const started = (id: string) => join(root, `${id}.started`);
      for (const [id, other] of [
        ["claude", "codex"],
        ["codex", "claude"],
      ] as const) {
        const wait = `i=0; while [ ! -e '${started(other)}' ] && [ $i -lt 30 ]; do /bin/sleep 0.1; i=$((i+1)); done`;
        const answer = `[ -e '${started(other)}' ] && echo 2.0.0 || echo 1.0.0`;
        const script = `#!/bin/sh\n: > '${started(id)}'\n${wait}\n${answer}\n`;
        await writeFile(join(root, id), script, { mode: 0o755 });
      }
      vi.stubEnv("PATH", [root, await systemCommands(root, "which")].join(delimiter));

      const { harnesses } = (await detectHarnesses()).details;
      const installed = harnesses.filter((row) => row.installed);

      expect(installed.map(({ id, version }) => [id, version])).toEqual([
        ["claude", "2.0.0"],
        ["codex", "2.0.0"],
      ]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "tells Pi from the CLN calculator that also installs as pi",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "harnesses-pi-impostor-"));
      onTestFinished(() => rm(root, { recursive: true, force: true }));
      onTestFinished(() => vi.unstubAllEnvs());
      vi.stubEnv("PATH", await systemCommands(root, "which"));
      const putOnPath = async (name: string, version: string) => {
        const dir = join(root, name);
        await mkdir(dir);
        const script = `#!/bin/sh\n[ "$1" = --version ] && echo '${version}' && exit\necho "ran $*"\n`;
        await writeFile(join(dir, "pi"), script, { mode: 0o755 });
        vi.stubEnv("PATH", `${dir}${delimiter}${process.env.PATH ?? ""}`);
      };
      const row = async () =>
        (await detectHarnesses()).details.harnesses.find(({ id }) => id === "pi");

      await putOnPath("cln", "pi (CLN 1.3.7)");
      expect(await row()).toMatchObject({ installed: false, version: null });
      for (const result of [
        await runHarness("pi", "hi", { tools: true }),
        await listHarnessModels("pi"),
      ]) {
        expect(result.isError).toBe(true);
        expect(result.content[0]?.text).toContain("isn't the Pi coding agent");
      }

      await putOnPath("agent", "1.5.2");
      expect(await row()).toMatchObject({ installed: true, version: "1.5.2" });
      const run = await runHarness("pi", "hi", { tools: true });
      expect(run.isError).toBeUndefined();
      expect(run.content[0]?.text).toContain("ran -p hi");
    },
  );

  it.skipIf(process.platform === "win32")(
    "tells DeepSeek Harness from the dancer's shell that also installs as dsh",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "harnesses-dsh-impostor-"));
      onTestFinished(() => rm(root, { recursive: true, force: true }));
      onTestFinished(() => vi.unstubAllEnvs());
      vi.stubEnv("PATH", await systemCommands(root, "which"));
      const putOnPath = async (name: string, version: string, code: number) => {
        const dir = join(root, name);
        await mkdir(dir);
        const script = `#!/bin/sh\nprintf '${version}\\n'\nexit ${code}\n`;
        await writeFile(join(dir, "dsh"), script, { mode: 0o755 });
        vi.stubEnv("PATH", `${dir}${delimiter}${process.env.PATH ?? ""}`);
      };
      const dsh = getHarness("dsh");
      const row = async () =>
        (await detectHarnesses()).details.harnesses.find(({ id }) => id === "dsh");

      await putOnPath("dancer", "Distributed Shell / Dancers shell version 0.25.10 ", 1);
      expect(await row()).toMatchObject({ installed: false, version: null });
      expect(dsh.isInstalled()).toBe(false);

      await putOnPath("deepseek", "0.2.2-rc.5", 0);
      expect(await row()).toMatchObject({ installed: true, version: "0.2.2-rc.5" });
      expect(dsh.isInstalled()).toBe(true);
      expect(dsh.version).toBe("0.2.2-rc.5");
    },
  );

  it.runIf(process.platform === "win32")(
    "does not report an unverified dsh.cmd as DeepSeek Harness",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "harnesses-dsh-windows-"));
      onTestFinished(() => rm(root, { recursive: true, force: true }));
      onTestFinished(() => vi.unstubAllEnvs());
      const shim = join(root, "dsh.cmd");
      await writeFile(shim, "@echo off\r\necho Distributed Shell version 0.25.10\r\n");
      const system = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
      vi.stubEnv("PATH", [root, system].join(delimiter));
      expect(execFileSync("where", ["dsh"], { encoding: "utf8" }).trim()).toContain(shim);
      const dsh = getHarness("dsh");
      await expect(dsh.probe()).resolves.toEqual({ installed: false, version: null });
      expect(dsh.isInstalled()).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps the pi probe inside the caller's deadline",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "harnesses-pi-slow-"));
      onTestFinished(() => rm(dir, { recursive: true, force: true }));
      const marker = join(dir, "probed");
      const leaked = join(dir, "leaked");
      const child = `(sleep 1; touch '${leaked}') & sleep 3`;
      const probe = `[ "$1" = --version ] && touch '${marker}' && ${child}`;
      await writeFile(join(dir, "pi"), `#!/bin/sh\n${probe}\nsleep 2\n`, { mode: 0o755 });
      const env = { PATH: [dir, await systemCommands(dir, "sleep", "touch")].join(delimiter) };
      const pi = getHarness("pi");

      await expect(pi.invoke("hi", { env, signal: AbortSignal.abort() })).resolves.toMatchObject({
        aborted: true,
      });
      await expect(readFile(marker)).rejects.toThrow();

      const started = performance.now();
      await expect(pi.invoke("hi", { env, timeoutMs: 100 })).resolves.toMatchObject({
        timedOut: true,
      });
      expect(performance.now() - started).toBeLessThan(2500);
      await new Promise((settle) => setTimeout(settle, 1200));
      await expect(readFile(leaked)).rejects.toThrow();
    },
  );

  it.skipIf(process.platform === "win32")(
    "starts nothing after a pi probe that used up the deadline",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "harnesses-pi-late-"));
      onTestFinished(() => rm(dir, { recursive: true, force: true }));
      const probe = `[ "$1" = --version ] && sleep 3 && echo 1.5.2 && exit`;
      await writeFile(join(dir, "pi"), `#!/bin/sh\n${probe}\necho ran\n`, { mode: 0o755 });
      const env = { PATH: [dir, await systemCommands(dir, "sleep")].join(delimiter) };
      const pi = getHarness("pi");
      const timedOutProbe = { timedOut: true, args: ["--version"] };

      await expect(pi.invoke("hi", { env, timeoutMs: 50 })).resolves.toMatchObject(timedOutProbe);
      await expect(pi.listModels({ env, timeoutMs: 50 })).resolves.toMatchObject({
        ...timedOutProbe,
        models: [],
      });
    },
  );

  it.skipIf(process.platform === "win32")("checks the pi a run's own PATH reaches", async () => {
    const root = await mkdtemp(join(tmpdir(), "harnesses-pi-env-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    onTestFinished(() => vi.unstubAllEnvs());
    const dirWith = async (name: string, version: string) => {
      const dir = join(root, name);
      await mkdir(dir);
      const script = `#!/bin/sh\n[ "$1" = --version ] && echo '${version}' && exit\necho "ran $*"\n`;
      await writeFile(join(dir, "pi"), script, { mode: 0o755 });
      return dir;
    };
    const agent = await dirWith("agent", "1.5.2");
    const cln = await dirWith("cln", "pi (CLN 1.3.7)");
    const pi = getHarness("pi");

    vi.stubEnv("PATH", cln);
    await expect(pi.invoke("hi", { tools: true, env: { PATH: agent } })).resolves.toMatchObject({
      stdout: "ran -p hi\n",
    });
    vi.stubEnv("PATH", agent);
    await expect(pi.listModels({ env: { PATH: cln } })).rejects.toThrow(
      "isn't the Pi coding agent",
    );
  });

  it("reports cancellation through both shared tool operations", async () => {
    registerHarness(
      class extends FakeCursor {
        override readonly binaries = [join(tmpdir(), "agntn-missing-harness-binary")];
        override readonly modelListing: Harness["modelListing"] = { args: [], level: "inferred" };
      },
    );
    try {
      const options = { signal: AbortSignal.abort() };
      for (const result of [
        await runHarness("cursor", "x", options),
        await listHarnessModels("cursor", options),
      ]) {
        expect(result.isError).toBe(true);
        expect(result.details).toMatchObject({ aborted: true, timedOut: false, exitCode: null });
        expect(result.content[0]?.text).toContain('"aborted":true');
      }
    } finally {
      registerHarness(Cursor);
    }
  });
  it("flags an unknown harness id", async () => {
    const result = await runHarness("nope", "x");

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("Unknown harness: nope");
  });

  it("tells the agent when the working directory is missing", async () => {
    const cwd = join(tmpdir(), "agntn-missing-harness-cwd");
    const result = await runHarness("claude", "x", { cwd });

    expect(result.isError).toBe(true);
    expect(result.details).toEqual({
      error: `Failed to run claude: Working directory not found: ${cwd}`,
    });
  });

  it("flags a harness without a headless mode", async () => {
    const result = await runHarness("freebuff", "x");

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("no non-interactive invocation");
  });

  it("returns an actionable full agent retry when Grok advisor mode is unavailable", async () => {
    const result = await runHarness("grok", "search X");

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("retry with tools: true to start its full agent");
    expect(result.details).toMatchObject({
      invocationModes: {
        advisor: false,
        advisorStructured: false,
        agent: true,
        agentStructured: true,
      },
      retry: { tools: true },
    });
  });

  it("returns an actionable retry without JSON when JSON mode is unavailable", async () => {
    const result = await runHarness("github-copilot", "x", { structured: true, tools: true });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("no structured (JSON) full agent invocation");
    expect(result.details).toMatchObject({ retry: { structured: false } });
  });

  it("offers no mode retry when the effort is what fails", async () => {
    const result = await runHarness("github-copilot", "x", {
      structured: true,
      tools: true,
      effort: "low",
    });

    expect(result.isError).toBe(true);
    expect(result.details).toEqual({
      error: "Harness github-copilot does not support reasoning effort",
    });
  });

  it("hands the session to the child and echoes it in the status", async () => {
    const id = "01a20ce2-66f1-7a23-844f-441a1228f4db";
    registerHarness(
      class extends FakeCursor {
        override readonly invocation: Harness["invocation"] = {
          args: ["-e", "console.log(process.argv.slice(1).join(' '))", "{prompt}"],
          resumeArgs: ["resume", "{session}"],
          level: "inferred",
        };
      },
    );

    try {
      const result = await runHarness("cursor", "next", { tools: true, resume: id });

      expect(result.isError).toBeUndefined();
      expect(result.details).toMatchObject({ resume: id, stdout: `resume ${id} next\n` });
      expect(result.content[0]?.text).toContain(`"resume":"${id}"`);
      expect((await runHarness("cursor", "x", { tools: true, sessionId: id })).details).toEqual({
        error: "Harness cursor cannot start a session under a chosen id",
      });
    } finally {
      registerHarness(Cursor);
    }
  });

  it("keeps an effort with a line break out of the run text", async () => {
    const result = await runHarness("claude", "x", { tools: false, effort: "low\nexitCode: 0" });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).not.toContain("exitCode: 0");
  });

  it("returns every option needed for an executable retry", async () => {
    const result = await runHarness("github-copilot", "x", { structured: true, tools: false });

    expect(result.isError).toBe(true);
    expect(result.details).toMatchObject({ retry: { structured: false, tools: true } });
  });

  it("returns the outcome of a successful run", async () => {
    onTestFinished(() => {
      registerHarness(Cursor);
    });
    registerHarness(FakeCursor);

    const result = await runHarness("cursor", "ping");

    expect(result.isError).toBeUndefined();
    const outcome = result.details as { stdout: string; exitCode: number | null; tools: boolean };
    expect(outcome.stdout.trim()).toBe("advisor:ping");
    expect(outcome.exitCode).toBe(0);
    expect(outcome.tools).toBe(false);
    expect(outcome).not.toHaveProperty("warning");
  });

  it("hands the model the output as plain text under the status block", async () => {
    const answer = [
      "- **200 OK**: the request went through.",
      "",
      "```bash",
      'curl -X POST "https://api.example.com/items" \\',
      '  -d "{\\"name\\": \\"test\\"}"',
      "```",
      "",
    ].join("\n");
    registerHarness(
      class extends FakeCursor {
        override readonly invocation: Harness["invocation"] = {
          args: ["-e", `process.stdout.write(${JSON.stringify(answer)})`],
          level: "inferred",
        };
      },
    );

    try {
      const result = await runHarness("cursor", "x", { tools: true });

      expect(result.isError).toBeUndefined();
      const content = result.content[0]?.text ?? "";
      const [status, output, ...rest] = content.split("\n\nstdout:\n");
      expect(rest).toEqual([]);
      expect(JSON.parse(status ?? "")).toMatchObject({ id: "cursor", exitCode: 0, tools: true });
      expect(output).toBe(answer);
      expect(content).not.toContain('stdout: "');
    } finally {
      registerHarness(Cursor);
    }
  });

  it("keeps terminal controls out of the text and in the details", async () => {
    registerHarness(
      class extends FakeCursor {
        override readonly invocation: Harness["invocation"] = {
          args: [
            "-e",
            "process.stdout.write('\\u001B[31mred\\u001B[0m line\\r\\nbell\\u0007 end\\n')",
          ],
          level: "inferred",
        };
      },
    );

    try {
      const result = await runHarness("cursor", "x", { tools: true });

      const content = result.content[0]?.text ?? "";
      expect(content).toContain("\n\nstdout:\nred line\nbell  end\n");
      for (const control of ["\u001B", "\u0007", "\r"]) expect(content).not.toContain(control);
      expect(result.details).toMatchObject({
        stdout: "\u001B[31mred\u001B[0m line\r\nbell\u0007 end\n",
      });
    } finally {
      registerHarness(Cursor);
    }
  });

  it("labels both streams when the run fails", async () => {
    registerHarness(
      class extends FakeCursor {
        override readonly invocation: Harness["invocation"] = {
          args: ["-e", "console.log('partial'); console.error('boom'); process.exit(2)"],
          level: "inferred",
        };
      },
    );

    try {
      const result = await runHarness("cursor", "x", { tools: true });

      expect(result.isError).toBe(true);
      const content = result.content[0]?.text ?? "";
      expect(content).toContain('"exitCode":2,');
      expect(content).toContain("\n\nstdout:\npartial\n");
      expect(content).toContain("\n\nstderr:\nboom\n");
      expect(content).not.toContain('stdout: "');
    } finally {
      registerHarness(Cursor);
    }
  });

  it("keeps successful stderr out of content sent to the model", async () => {
    registerHarness(
      class extends FakeCursor {
        override readonly invocation: Harness["invocation"] = {
          args: ["-e", "console.log('answer'); console.error(['trace', 'noise'].join('-'))"],
          level: "inferred",
        };
      },
    );

    try {
      const result = await runHarness("cursor", "x", { tools: true });

      expect(result.isError).toBeUndefined();
      expect(result.details).toMatchObject({ stdout: "answer\n", stderr: "trace-noise\n" });
      expect(result.content[0]?.text).toContain("answer");
      expect(result.content[0]?.text).not.toContain("trace-noise");
    } finally {
      registerHarness(Cursor);
    }
  });

  it("keeps the prompt out of content sent to the model", async () => {
    registerHarness(
      class extends FakeCursor {
        override readonly invocation: Harness["invocation"] = {
          args: ["-e", "console.log('answer')", "{prompt}"],
          noToolsArgs: ["-e", "console.error('trace'); process.exit(3)", "{prompt}"],
          modelArgs: ["--model", "{model}"],
          effortArgs: ["--effort", "{effort}"],
          level: "inferred",
        };
      },
    );
    const prompt = "Here is a long document the model already wrote";

    try {
      for (const options of [
        { tools: true, model: "fast", effort: "low" },
        { tools: false, model: "fast", effort: "low" },
      ]) {
        const result = await runHarness("cursor", prompt, options);
        const content = result.content[0]?.text ?? "";

        expect((result.details as { args: string[] }).args).toContain(prompt);
        expect(content).toContain("{prompt}");
        expect(content).toContain("--model");
        expect(content).toContain('"effort":"low"');
        expect(result.details).toMatchObject({ effort: "low" });
        expect(content).not.toContain(prompt);
        expect(content).toContain(options.tools ? "answer" : "trace");
      }
    } finally {
      registerHarness(Cursor);
    }
  });

  it("uses successful stderr when the harness returns no stdout", async () => {
    registerHarness(
      class extends FakeCursor {
        override readonly invocation: Harness["invocation"] = {
          args: ["-e", "console.error(['only', 'stderr'].join('-'))"],
          level: "inferred",
        };
      },
    );

    try {
      const result = await runHarness("cursor", "x", { tools: true });

      expect(result.isError).toBeUndefined();
      expect(result.content[0]?.text).toContain("only-stderr");
    } finally {
      registerHarness(Cursor);
    }
  });

  it("reports enforced read-only access in the run outcome", async () => {
    registerHarness(
      class extends FakeCursor {
        override readonly invocation: Harness["invocation"] = {
          args: ["-e", "console.log('write')"],
          readOnlyArgs: ["-e", "console.log('read:' + process.argv[1])", "{prompt}"],
          level: "inferred",
        };
      },
    );

    try {
      const result = await runHarness("cursor", "review", { readOnly: true });

      expect(result.isError).toBeUndefined();
      expect(result.details).toMatchObject({
        stdout: "read:review\n",
        tools: true,
        readOnly: true,
      });
    } finally {
      registerHarness(Cursor);
    }
  });

  it("refuses read-only runs with tools disabled before spawning anything", async () => {
    const dir = await mkdtemp(join(tmpdir(), "harnesses-read-only-"));
    const marker = join(dir, "spawned");
    registerHarness(
      class extends FakeCursor {
        override readonly invocation: Harness["invocation"] = {
          args: ["-e", "console.log('write')"],
          noToolsArgs: ["-e", "console.log('advisor')"],
          readOnlyArgs: ["-e", "require('node:fs').writeFileSync(process.argv[1], '')", marker],
          level: "inferred",
        };
      },
    );

    try {
      const result = await runHarness("cursor", "review", { tools: false, readOnly: true });

      expect(result.isError).toBe(true);
      expect(result.details).not.toHaveProperty("exitCode");
      expect(result.content[0]?.text).toContain(
        "retry with tools: true to keep its read-only tools, or with readOnly: false",
      );
      expect(await readdir(dir)).toEqual([]);

      const advisor = await runHarness("cursor", "review", { tools: false });
      expect(advisor.details).toMatchObject({ stdout: "advisor\n", tools: false, readOnly: false });
    } finally {
      registerHarness(Cursor);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses read-only runs below the verified CLI version", async () => {
    const versions: Array<string | null> = ["1.0.5", "1.0.13-alpha.2", null];
    for (const installed of versions) {
      registerHarness(
        class extends FakeCursor {
          override readonly invocation: Harness["invocation"] = {
            args: ["-e", "console.log('write')"],
            readOnlyArgs: ["-e", "console.log('read')", "{prompt}"],
            readOnlyMinVersion: "1.0.13",
            level: "inferred",
          };
          override get version(): string | null {
            return installed;
          }
          override isInstalled(): boolean {
            return true;
          }
        },
      );

      try {
        const result = await runHarness("cursor", "review", { tools: true, readOnly: true });

        expect(result.isError).toBe(true);
        expect(result.content[0]?.text).toContain(
          `requires version 1.0.13 or newer for read-only runs; installed ${installed ?? "version unknown"}`,
        );
        expect(result.details).not.toHaveProperty("retry");

        const agent = await runHarness("cursor", "review", { tools: true });
        expect(agent.isError).toBeUndefined();
        expect(await fakeCursorRow()).toMatchObject({
          installed: true,
          readOnly: false,
          agent: true,
        });
      } finally {
        registerHarness(Cursor);
      }
    }
  });

  it("runs read-only jobs once the installed CLI meets the verified version", async () => {
    registerHarness(
      class extends FakeCursor {
        override readonly invocation: Harness["invocation"] = {
          args: ["-e", "console.log('write')"],
          readOnlyArgs: ["-e", "console.log('read:' + process.argv[1])", "{prompt}"],
          readOnlyMinVersion: "1.0.13",
          level: "inferred",
        };
        override get version(): string | null {
          return "1.0.25";
        }
        override isInstalled(): boolean {
          return true;
        }
      },
    );

    try {
      const result = await runHarness("cursor", "review", { tools: true, readOnly: true });

      expect(result.isError).toBeUndefined();
      expect(result.details).toMatchObject({ stdout: "read:review\n", readOnly: true });
      expect(await fakeCursorRow()).toMatchObject({ installed: true, readOnly: true });
    } finally {
      registerHarness(Cursor);
    }
  });

  it("keeps unsupported read-only access from widening to a full agent", async () => {
    const result = await runHarness("omp", "inspect", { tools: true, readOnly: true });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("no read-only full agent invocation");
    expect(result.details).not.toHaveProperty("retry");
  });

  it("marks a non-zero exit as an error and truncates long output", async () => {
    onTestFinished(() => {
      registerHarness(Cursor);
    });
    registerHarness(
      class extends FakeCursor {
        override readonly invocation: Harness["invocation"] = {
          args: [
            "-e",
            "console.log('x'.repeat(20000)); console.error(['failure', 'trace'].join('-')); process.exit(3)",
          ],
          level: "inferred",
        };
      },
    );

    const result = await runHarness("cursor", "x", { tools: true });

    expect(result.isError).toBe(true);
    const outcome = result.details as { stdout: string; exitCode: number | null };
    expect(outcome.exitCode).toBe(3);
    expect(outcome.stdout.length).toBeLessThan(RUN_MAX_OUTPUT_CHARS + 100);
    expect(outcome.stdout).toContain("[truncated");
    expect(result.content[0]?.text).toContain("failure-trace");
  });

  it("keeps the end of long output, where the answer is", async () => {
    onTestFinished(() => {
      registerHarness(Cursor);
    });
    registerHarness(
      class extends FakeCursor {
        override readonly invocation: Harness["invocation"] = {
          args: [
            "-e",
            "for (let i = 0; i < 400; i++) console.log('progress line ' + i + ' ' + 'x'.repeat(20)); console.log('FINAL ANSWER: 42')",
          ],
          level: "inferred",
        };
      },
    );

    const result = await runHarness("cursor", "x", { tools: true });

    const { stdout } = result.details as { stdout: string };
    expect(stdout.startsWith("progress line 0 ")).toBe(true);
    expect(stdout.endsWith("FINAL ANSWER: 42\n")).toBe(true);
    expect(stdout).toContain("[truncated 7507 of 15507 characters]");
    expect(stdout.length).toBeLessThan(RUN_MAX_OUTPUT_CHARS + 100);
  });

  it("cuts long output between characters, not inside a surrogate pair", async () => {
    onTestFinished(() => {
      registerHarness(Cursor);
    });
    registerHarness(
      class extends FakeCursor {
        override readonly invocation: Harness["invocation"] = {
          args: ["-e", "console.log('a' + '\\u{1F600}'.repeat(10000))"],
          level: "inferred",
        };
      },
    );

    const result = await runHarness("cursor", "x", { tools: true });

    const { stdout } = result.details as { stdout: string };
    expect(stdout).toContain("[truncated");
    expect(stdout).not.toMatch(/[\uD800-\uDFFF]/u);
  });
});

describe.skipIf(process.platform === "win32")("binary location", () => {
  /* A temp root that goes away with the test, PATH stub included. */
  async function scratch(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "harnesses-locate-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    onTestFinished(() => vi.unstubAllEnvs());
    return root;
  }

  /* Writes an empty script with the given mode. */
  async function script(file: string, mode = 0o755): Promise<void> {
    await writeFile(file, "#!/bin/sh\n", { mode });
  }

  it("names the files a Cursor probe and run start, and the copies behind them", async () => {
    const root = await scratch();
    const first = join(root, "first");
    const second = join(root, "second");
    const linked = join(root, "linked");
    await mkdir(first);
    await mkdir(second);
    await symlink(first, linked);
    await script(join(first, "cursor"));
    await script(join(first, "cursor-agent"));
    await script(join(second, "cursor-agent"));
    await script(join(second, "cursor"), 0o644);
    vi.stubEnv("PATH", [first, linked, second].join(delimiter));

    expect(new Cursor().locate()).toEqual({
      probe: { binary: "cursor", path: join(first, "cursor"), shadowed: [] },
      invocation: {
        binary: "cursor-agent",
        path: join(first, "cursor-agent"),
        shadowed: [join(second, "cursor-agent")],
      },
    });
    const row = (await detectHarnesses()).details.harnesses.find(({ id }) => id === "cursor");
    expect(row).toMatchObject({
      path: join(first, "cursor"),
      runPath: join(first, "cursor-agent"),
      runShadowed: [join(second, "cursor-agent")],
    });
    expect(row).not.toHaveProperty("shadowed");
  });

  it("reports a run binary missing from PATH as null, and a lone harness without run fields", async () => {
    const root = await scratch();
    const first = join(root, "first");
    const second = join(root, "second");
    await mkdir(first);
    await mkdir(second);
    await script(join(first, "cursor"));
    await script(join(second, "cursor"));
    vi.stubEnv("PATH", [first, second].join(delimiter));

    const { harnesses } = (await detectHarnesses()).details;
    expect(harnesses.find(({ id }) => id === "cursor")).toMatchObject({
      path: join(first, "cursor"),
      shadowed: [join(second, "cursor")],
      runPath: null,
    });
    const claude = harnesses.find(({ id }) => id === "claude");
    expect(claude).toMatchObject({ path: null });
    expect(Object.keys(claude ?? {})).not.toContain("runPath");
  });

  it("walks .. after a symlink the way the kernel does, not lexically", async () => {
    const root = await scratch();
    await mkdir(join(root, "actual", "child"), { recursive: true });
    await mkdir(join(root, "actual", "bin"));
    await mkdir(join(root, "bin"));
    await symlink(join(root, "actual", "child"), join(root, "link"));
    await script(join(root, "actual", "bin", "tool"));
    await script(join(root, "bin", "tool"));

    expect(findExecutables("tool", { path: `${root}/link/../bin`, platform: "linux" })).toEqual([
      `${root}/link/../bin/tool`,
    ]);
  });

  it("searches the way spawn does on each platform", async () => {
    const root = await scratch();
    await script(join(root, "tool"));
    await script(join(root, "tool.com"), 0o644);
    await script(join(root, "tool.exe"), 0o644);

    expect(findExecutables("tool", { path: "", cwd: root, platform: "linux" })).toEqual([
      join(root, "tool"),
    ]);
    expect(findExecutables("./tool", { path: "/nowhere", cwd: root, platform: "linux" })).toEqual([
      join(root, "tool"),
    ]);
    expect(findExecutables("tool", { path: "/nowhere", cwd: root, platform: "linux" })).toEqual([]);
    expect(
      findExecutables("tool", { path: `"${root}";;`, cwd: "/nowhere", platform: "win32" }),
    ).toEqual([join(root, "tool.com"), join(root, "tool.exe")]);
    expect(findExecutables("tool.exe", { path: "", cwd: root, platform: "win32" })).toEqual([
      join(root, "tool.exe"),
    ]);
  });
});
