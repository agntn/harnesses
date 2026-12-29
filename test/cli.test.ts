import { spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { once } from "node:events";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { getHarness, listHarnesses } from "../src/index.ts";

const root = resolve(import.meta.dirname, "..");
const cli = resolve(root, "src/cli.ts");
const hook = resolve(root, "test/record-loads.ts");

/**
 * Runs `src/cli.ts` under the load hook; citty exits the process itself, so the hook reports at exit.
 * @param args - CLI arguments after the bin name.
 * @param input - Text handed to the child's stdin before it closes.
 * @param environment - Environment entries for the child; `undefined` drops an inherited one.
 * @returns {SpawnSyncReturns<string> & { loaded: string[] }} The spawn result plus every module URL the child loaded.
 */
function runCli(
  args: readonly string[],
  input = "",
  environment: Readonly<Record<string, string | undefined>> = {},
): SpawnSyncReturns<string> & { loaded: string[] } {
  const result = spawnSync(process.execPath, ["--import", hook, cli, ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, ...environment },
    input,
    timeout: 20_000,
  });
  const report = /^@loaded (\[.*\])$/mu.exec(result.stderr)?.[1];
  expect(report, `the load hook reported nothing:\n${result.stderr}`).toBeDefined();
  const loaded: unknown = JSON.parse(report ?? "[]");
  expect(Array.isArray(loaded)).toBe(true);
  return { ...result, loaded: (loaded as unknown[]).map(String) };
}

/**
 * Module URLs under one package directory.
 * @param loaded - Every URL the child loaded.
 * @param directory - Path fragment that names the package directory itself, because pnpm's store paths carry peer hashes.
 * @returns {string[]} The URLs that fall under that directory.
 */
function loadedFrom(loaded: readonly string[], directory: string): string[] {
  return loaded.filter((url) => url.includes(directory));
}

describe("harnesses usage paths", () => {
  it.each([
    { args: ["--help"], status: 0, usage: /^\s+mcp\s+Run the harnesses MCP server/mu },
    { args: ["-h"], status: 0, usage: /^\s+mcp\s+Run the harnesses MCP server/mu },
    { args: ["mcp", "--help"], status: 0, usage: /USAGE harnesses mcp\b/u },
    { args: ["mcp-servers"], status: 1, usage: /USAGE harnesses mcp-servers <command>/u },
  ])("harnesses $args prints the usage without the server", ({ args, status, usage }) => {
    const result = runCli(args);

    expect(result.status).toBe(status);
    expect(`${result.stdout}${result.stderr}`).toMatch(usage);
    expect(result.loaded.filter((url) => url.endsWith("/src/commands/mcp.ts"))).toEqual([]);
    expect(loadedFrom(result.loaded, "/node_modules/@modelcontextprotocol/")).toEqual([]);
    expect(loadedFrom(result.loaded, "/node_modules/typebox/")).toEqual([]);
    expect(loadedFrom(result.loaded, "/node_modules/yaml/")).toEqual([]);
    expect(result.loaded.filter((url) => url.endsWith("/src/mcp.ts"))).toEqual([]);
  });

  it("harnesses prompts sync links the canonical Markdown source", () => {
    const temporaryRoot = mkdtempSync(join(tmpdir(), "harnesses-cli-prompts-"));
    const homeDir = join(temporaryRoot, "home");
    const xdgDataDir = join(temporaryRoot, "data");
    const source = join(xdgDataDir, "agntn", "prompts", "review.md");
    mkdirSync(resolve(source, ".."), { recursive: true });
    writeFileSync(source, "Review $ARGUMENTS.\n");

    try {
      const result = runCli(["prompts", "sync", "pi", "--json"], "", {
        HOME: homeDir,
        USERPROFILE: homeDir,
        XDG_DATA_HOME: xdgDataDir,
      });

      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        templates: ["review"],
        targets: [{ id: "pi", action: "linked", templates: [] }],
      });
      expect(readlinkSync(join(homeDir, ".pi", "agent", "prompts"))).toBe(resolve(source, ".."));
      expect(loadedFrom(result.loaded, "/node_modules/yaml/")).toEqual([]);
    } finally {
      rmSync(temporaryRoot, { recursive: true, force: true });
    }
  });

  it("harnesses skills sync links the canonical skills directory", () => {
    const temporaryRoot = mkdtempSync(join(tmpdir(), "harnesses-cli-skills-"));
    const homeDir = join(temporaryRoot, "home");
    const xdgDataDir = join(temporaryRoot, "data");
    const source = join(xdgDataDir, "agntn", "skills");
    mkdirSync(join(source, "review"), { recursive: true });
    writeFileSync(join(source, "review", "SKILL.md"), "# review\n");

    try {
      const result = runCli(["skills", "sync", "pi", "--json"], "", {
        HOME: homeDir,
        USERPROFILE: homeDir,
        XDG_DATA_HOME: xdgDataDir,
      });

      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        source,
        skills: ["review"],
        targets: [{ id: "pi", action: "linked" }],
      });
      expect(readlinkSync(join(homeDir, ".pi", "agent", "skills"))).toBe(source);
    } finally {
      rmSync(temporaryRoot, { recursive: true, force: true });
    }
  });

  it("harnesses prompts sync formats failures as JSON", () => {
    const result = runCli(["prompts", "sync", "unknown", "--json"]);
    const failure = result.stderr.replace(/\n@loaded .*$/su, "");

    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(JSON.parse(failure)).toMatchObject({ error: "Unknown harness: unknown" });
  });

  /** citty parked every word past the first id in `args._`, read the first and exited 0. */
  it.each([
    "mcp-servers sync kilo opencode --check",
    "mcp-servers list kilo opencode",
    "agents sync kilo opencode --check",
    "prompts sync kilo opencode --check",
    "skills sync kilo opencode --check",
    "info kilo opencode",
  ])("harnesses %s refuses the second id", (command) => {
    const result = runCli(command.split(" "));

    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Invalid arguments: 1 unexpected positional argument");
  });

  it("harnesses detect --json lists the run modes harnesses run takes", () => {
    const result = runCli(["detect", "--json"], "", { PATH: "" });

    expect(result.status).toBe(0);
    const modes = listHarnesses().map((id) => {
      const harness = getHarness(id);
      return {
        id,
        installed: false,
        advisor: harness.invocationError({ tools: false }) === null,
        readOnly: harness.invocationError({ tools: true, readOnly: true }) === null,
        agent: harness.invocationError({ tools: true }) === null,
      };
    });
    expect(JSON.parse(result.stdout)).toMatchObject(modes);
  });

  it.skipIf(process.platform === "win32")(
    "harnesses detect shows the file that runs and the copy it shadows",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "harnesses-detect-cli-"));
      try {
        const [first, second] = [join(dir, "first"), join(dir, "second")];
        for (const bin of [first, second]) {
          mkdirSync(bin);
          writeFileSync(join(bin, "claude"), "#!/bin/sh\necho 2.1.0\n", { mode: 0o755 });
        }
        const which = spawnSync("sh", ["-c", "command -v which"], { encoding: "utf8" });
        symlinkSync(which.stdout.trim(), join(first, "which"));

        const result = runCli(["detect"], "", { PATH: [first, second].join(delimiter) });

        expect(result.status).toBe(0);
        const lines = result.stdout.split("\n");
        const row = lines.findIndex((line) => line.includes("● claude"));
        expect(lines[row]).toContain("v2.1.0");
        expect(lines[row]?.trimEnd().endsWith(join(first, "claude"))).toBe(true);
        expect(lines[row + 1]?.trim()).toBe(`shadows ${join(second, "claude")}`);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "harnesses run passes each --image to Codex in order, relative to --cwd",
    () => {
      const cwd = mkdtempSync(join(tmpdir(), "harnesses-images-"));
      onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
      writeFileSync(join(cwd, "codex"), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
      for (const name of ["old view.png", "new.png"]) {
        copyFileSync(join(root, "docs/public/icon-192.png"), join(cwd, name));
      }
      const result = runCli(
        [
          "run",
          "codex",
          "--read-only",
          "--structured",
          "--cwd",
          cwd,
          "--image",
          "old view.png",
          "--image",
          "new.png",
          "Compare",
        ],
        "",
        { PATH: cwd },
      );

      expect(result.status).toBe(0);
      expect(result.stdout.trimEnd().split("\n")).toEqual([
        "exec",
        "--skip-git-repo-check",
        "--sandbox",
        "read-only",
        "--json",
        "Compare",
        "--image=old view.png",
        "--image=new.png",
      ]);
    },
  );

  it("harnesses run refuses --image on another harness before opening the file", () => {
    const result = runCli(["run", "claude", "--image", "absent.jpg", "x"], "", { PATH: "" });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Harness claude does not accept local images");
  });

  it("harnesses run refuses a resume that isn't a session UUID before spawning", () => {
    const result = runCli(["run", "codex", "--read-only", "--resume", "plum", "next"]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Session id must be a full UUID");
  });

  it("harnesses run rejects --read-only beside --no-tools", () => {
    const result = runCli(["run", "claude", "--no-tools", "--read-only", "review"]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Harness claude cannot run readOnly with tools: false");
  });

  it.each([
    { args: ["--name"], error: "Invalid arguments: --name needs a value" },
    {
      args: ["--name="],
      error: "Invalid arguments at --name: must not have fewer than 1 characters",
    },
  ])("harnesses mcp-servers list refuses $args without a server name", ({ args, error }) => {
    const result = runCli(["mcp-servers", "list", ...args]);

    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(error);
  });

  it("harnesses models and info tell what claude --model takes", () => {
    const hint = "Pass model as an alias for the latest model (fable, opus or sonnet)";
    const models = runCli(["models", "claude"]);
    const info: unknown = JSON.parse(runCli(["info", "claude", "--json"]).stdout);

    expect(models.status).toBe(1);
    expect(stripVTControlCharacters(models.stderr)).toContain(hint);
    expect(info).toMatchObject({ modelListing: false });
    expect(String((info as { modelHint?: unknown }).modelHint)).toContain(hint);
  });

  it("harnesses info names the only tools a read-only Pi run keeps", () => {
    const info: unknown = JSON.parse(runCli(["info", "pi", "--json"]).stdout);
    const text = runCli(["info", "pi"], "", { CONSOLA_LEVEL: "3" }).stdout;

    expect(info).toMatchObject({ readOnlyTools: ["read", "grep", "find", "ls"] });
    expect(text).toContain("readOnly tools: only read, grep, find, ls, no extension or MCP tools");
  });

  it("harnesses run --no-extensions starts Pi without them, and a run that died on one says so", () => {
    const binDir = mkdtempSync(join(tmpdir(), "harnesses-pi-ext-"));
    try {
      writeFileSync(
        join(binDir, "pi"),
        [
          "#!/bin/sh",
          'if [ "$1" = --version ]; then echo 1.5.2; exit 0; fi',
          'case "$*" in *--no-extensions*) echo "ARGS $*"; exit 0;; esac',
          "echo 'Hint: Start without extensions using \"pi -ne\".' >&2",
          "exit 1",
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      const env = { PATH: `${binDir}:${process.env.PATH ?? ""}`, CONSOLA_LEVEL: "3" };
      const skipped = runCli(["run", "pi", "--no-extensions", "x"], "", env);
      const failed = runCli(["run", "pi", "x"], "", env);

      expect(skipped.status).toBe(0);
      expect(skipped.stdout).toContain("ARGS -p --no-tools x --no-extensions");
      expect(skipped.stderr).not.toContain("--no-extensions skips");
      expect(failed.status).toBe(1);
      expect(failed.stdout).not.toContain("--no-extensions skips");
      expect(stripVTControlCharacters(failed.stderr)).toContain(
        "An extension stopped the run; --no-extensions skips them all",
      );
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  it("harnesses run --no-extensions refuses a harness without the flag", () => {
    const result = runCli(["run", "claude", "--no-extensions", "x"]);

    expect(result.status).toBe(1);
    expect(stripVTControlCharacters(result.stderr)).toContain(
      "Harness claude cannot start without extensions",
    );
  });

  it("harnesses info says where extensions are optional", () => {
    const pi: unknown = JSON.parse(runCli(["info", "pi", "--json"]).stdout);
    const claude: unknown = JSON.parse(runCli(["info", "claude", "--json"]).stdout);

    expect(pi).toMatchObject({ extensionsOptional: true });
    expect(claude).toMatchObject({ extensionsOptional: false });
    expect(runCli(["info", "pi"], "", { CONSOLA_LEVEL: "3" }).stdout).toContain(
      "extensions: optional, --no-extensions skips them",
    );
    expect(runCli(["info", "claude"], "", { CONSOLA_LEVEL: "3" }).stdout).not.toContain(
      "extensions: optional",
    );
  });

  it("harnesses models prints the ids agy --model accepts", () => {
    const binDir = mkdtempSync(join(tmpdir(), "harnesses-agy-"));
    try {
      writeFileSync(
        join(binDir, "agy"),
        [
          "#!/bin/sh",
          "echo 'Fetching available models...' >&2",
          "printf 'gemini-3.8-flash-high\\tGemini 3.8 Flash (High)\\n'",
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      // consola drops `log` under the inherited test environment, the level brings it back.
      const result = runCli(["models", "antigravity"], "", {
        CONSOLA_LEVEL: "3",
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
      });

      expect(result.status).toBe(0);
      expect(stripVTControlCharacters(result.stdout)).toMatch(/\sgemini-3\.8-flash-high\s/u);
      expect(result.stdout).not.toContain("google/");
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  it("harnesses models prints Codex slugs and keeps the catalog's names from steering the terminal", () => {
    const binDir = mkdtempSync(join(tmpdir(), "harnesses-codex-"));
    const catalog = JSON.stringify({
      models: [
        {
          slug: "gpt-5.5",
          visibility: "list",
          display_name: "GPT\u001B]0;owned\u0007-5.5\u202Eevil",
        },
      ],
    });
    try {
      writeFileSync(join(binDir, "codex"), `#!/bin/sh\nprintf '%s\\n' '${catalog}'\n`, {
        mode: 0o755,
      });
      const result = runCli(["models", "codex"], "", {
        CONSOLA_LEVEL: "3",
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
      });

      expect(result.status).toBe(0);
      expect(stripVTControlCharacters(result.stdout)).toMatch(/\sgpt-5\.5\s+GPT-5\.5 evil/u);
      expect(result.stdout).not.toContain("openai/");
      expect(result.stdout).not.toContain("owned");
      expect(result.stdout).not.toContain("\u202E");
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  it.each([
    { through: "a pipe", forceColor: undefined, escapes: false },
    { through: "a pipe with FORCE_COLOR=1", forceColor: "1", escapes: true },
  ])("harnesses info through $through writes ANSI escapes: $escapes", ({ forceColor, escapes }) => {
    const result = runCli(["info", "claude"], "", {
      CONSOLA_LEVEL: "3",
      FORCE_COLOR: forceColor,
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Anthropic Claude Code");
    expect(result.stdout.includes("\u001B[")).toBe(escapes);
  });

  /** Help and refusals stay plain, even where FORCE_COLOR paints the listings. */
  it.each(["--help", "info --help", "no-such-command"])(
    "harnesses %s writes no ANSI escapes under FORCE_COLOR=1",
    (command) => {
      const result = runCli(command.split(" "), "", {
        CI: undefined,
        TEST: undefined,
        NO_COLOR: undefined,
        FORCE_COLOR: "1",
        NODE_DISABLE_COLORS: undefined,
        TERM: "xterm-256color",
      });

      expect(`${result.stdout}${result.stderr}`).toMatch(/USAGE harnesses|Unknown command/u);
      expect(result.stdout).not.toContain("\u001B[");
      expect(result.stderr).not.toContain("\u001B[");
    },
  );

  it("harnesses run leaves NO_COLOR to the harness it starts", () => {
    const binDir = mkdtempSync(join(tmpdir(), "harnesses-grok-env-"));
    try {
      writeFileSync(
        join(binDir, "grok"),
        [
          "#!/bin/sh",
          'if [ "$1" = --version ]; then echo 1.0.41; exit 0; fi',
          'echo "NO_COLOR=${NO_COLOR-unset}"',
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      const result = runCli(["run", "grok", "--tools", "x"], "", {
        NO_COLOR: undefined,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
      });

      expect(result.status).toBe(0);
      expect(result.stdout).toContain("NO_COLOR=unset");
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  it("harnesses info sanitizes Unicode formatting in human errors", () => {
    const bidiOverride = String.fromCodePoint(0x202e);
    const result = runCli(["info", `bad${bidiOverride}id`]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Unknown harness: bad id");
    expect(result.stderr).not.toContain(bidiOverride);
  });

  it("harnesses mcp-servers add keeps spaces in --args and commas in --env", () => {
    const project = mkdtempSync(join(tmpdir(), "harnesses-mcp-add-"));
    onTestFinished(() => rmSync(project, { recursive: true, force: true }));
    mkdirSync(join(project, ".git"));
    const add = (...words: readonly string[]): SpawnSyncReturns<string> =>
      spawnSync(
        process.execPath,
        [cli, "mcp-servers", "add", "pi", "probe", "--scope", "project", ...words],
        { cwd: project, encoding: "utf8", env: { ...process.env, HOME: project }, timeout: 20_000 },
      );

    const written = add(
      "--command",
      "node",
      "--args",
      "srv.mjs",
      "--args",
      "--config",
      "--args",
      "/a b/x.json",
      "--env",
      "ALLOWED=a,b",
      "--env",
      "QUERY=x=y",
      "--env",
      "EMPTY=",
    );

    expect(written.status, written.stderr).toBe(0);
    const config: unknown = JSON.parse(readFileSync(join(project, ".pi/mcp.json"), "utf8"));
    expect(config).toEqual({
      mcpServers: {
        probe: {
          type: "stdio",
          command: "node",
          args: ["srv.mjs", "--config", "/a b/x.json"],
          env: { ALLOWED: "a,b", QUERY: "x=y", EMPTY: "" },
        },
      },
    });
    const keyless = add("--command", "node", "--env", "=a");
    expect(keyless.status).toBe(1);
    expect(keyless.stderr).toContain('--env takes KEY=VALUE, not "=a"');
  });

  it("harnesses mcp serves the server over stdio", () => {
    const initialize = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "harnesses-test", version: "1.0.0" },
      },
    };
    const result = runCli(["mcp"], `${JSON.stringify(initialize)}\n`);

    expect(result.status).toBe(0);
    const response: unknown = JSON.parse(result.stdout.trim().split("\n")[0] ?? "");
    expect(response).toMatchObject({ id: 1, result: { serverInfo: { name: "harnesses" } } });
    expect(loadedFrom(result.loaded, "/node_modules/@modelcontextprotocol/")).not.toEqual([]);
    expect(result.loaded.some((url) => url.endsWith("/src/mcp.ts"))).toBe(true);
  });

  /* The built bin serves `src/`, with the bundle's own pipe guard. */
  const entries = existsSync(resolve(root, "dist/cli.mjs"))
    ? [cli, resolve(root, "dist/cli.mjs")]
    : [cli];
  it.each(
    entries.flatMap((entry) =>
      ["closes stdin", "stops reading stdout"].map((how) => ({ how, entry })),
    ),
  )(
    "harnesses mcp stops an in-flight run when the client $how ($entry)",
    async ({ how, entry }) => {
      const binDir = mkdtempSync(join(tmpdir(), "harnesses-grok-"));
      const pidFile = join(binDir, "pid");
      writeFileSync(
        join(binDir, "grok"),
        [
          "#!/bin/sh",
          'if [ "$1" = --version ]; then echo 1.0.41; exit 0; fi',
          `echo $$ > '${pidFile}'`,
          "exec sleep 30",
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      const server = spawn(process.execPath, [entry, "mcp"], {
        cwd: root,
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stderr = "";
      server.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
      const send = (message: object) => server.stdin.write(`${JSON.stringify(message)}\n`);
      try {
        send({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "harnesses-test", version: "1.0.0" },
          },
        });
        send({ jsonrpc: "2.0", method: "notifications/initialized" });
        send({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "harnesses_run", arguments: { id: "grok", prompt: "x", tools: true } },
        });
        await expect.poll(() => existsSync(pidFile), { timeout: 10_000 }).toBe(true);
        const pid = Number(readFileSync(pidFile, "utf8"));

        if (how === "closes stdin") {
          server.stdin.end();
        } else {
          // The next frame the server writes then fails with EPIPE, as when the client is gone.
          server.stdout.destroy();
          send({ jsonrpc: "2.0", id: 3, method: "ping" });
        }

        await expect.poll(() => server.exitCode, { timeout: 5000 }).toBe(0);
        await expect
          .poll(
            () => {
              try {
                process.kill(pid, 0);
                return true;
              } catch {
                return false;
              }
            },
            { timeout: 2000 },
          )
          .toBe(false);
        expect(stderr).toBe("");
      } finally {
        server.kill("SIGKILL");
        if (existsSync(pidFile)) {
          try {
            process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
          } catch {
            // Already gone.
          }
        }
        rmSync(binDir, { recursive: true, force: true });
      }
    },
    15_000,
  );
});

describe("harnesses with a closed pipe", () => {
  it.each(["list", "info claude"])(
    "harnesses %s ends quietly when the reader goes away",
    async (command) => {
      // consola stays silent below warnings under a test runner, so the level is raised to make
      // the command write its listing through consola as it does in a terminal.
      const child = spawn(process.execPath, [cli, ...command.split(" ")], {
        cwd: root,
        env: { ...process.env, CONSOLA_LEVEL: "3" },
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 10_000,
      });
      // Closing the read end before the child writes makes its first write fail with EPIPE, as
      // after `| head -1`.
      child.stdout.destroy();
      let stderr = "";
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
      await once(child, "close");

      expect(stderr).toBe("");
      expect(child.exitCode).toBe(0);
    },
  );
});
