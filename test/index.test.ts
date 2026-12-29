import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, it, expect, vi, afterEach } from "vite-plus/test";
import {
  getAllHarnesses,
  getHarness,
  listHarnesses,
  resolvePathTemplate,
  detectHarness,
  detectHarnessFromEnv,
  detectProjectHarnesses,
  harnessIds,
  version,
  Harness,
} from "../src/index";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("@agntn/harnesses", () => {
  it("should export version", () => {
    expect(version).toBeDefined();
    expect(version).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("should expose stable harness ids", () => {
    expect([...harnessIds].sort()).toEqual([
      "antigravity",
      "claude",
      "codex",
      "cursor",
      "devin",
      "droid",
      "dsh",
      "freebuff",
      "gemini",
      "github-copilot",
      "grok",
      "hermes",
      "kilo",
      "mastracode",
      "mimo",
      "omp",
      "openbot",
      "opencode",
      "pi",
      "prime-agent",
      "qoder",
      "vibe",
    ]);
    expect(listHarnesses().sort()).toEqual([...harnessIds].sort());
  });

  it("should expose Antigravity CLI metadata", () => {
    const antigravity = getHarness("antigravity");

    expect(antigravity.binaries).toEqual(["agy"]);
    expect(antigravity.invocation?.args).toEqual(["--print", "{prompt}"]);
    expect(antigravity.invocation?.jsonArgs).toEqual([
      "--print",
      "--output-format",
      "json",
      "{prompt}",
    ]);
    expect(
      antigravity.mcpConfigs.some((entry) => entry.path === "~/.gemini/config/mcp_config.json"),
    ).toBe(true);
  });

  it("should return a Harness instance for a known harness", () => {
    const codex = getHarness("codex");

    expect(codex).toBeInstanceOf(Harness);
    expect(codex.binaries).toContain("codex");
    expect(codex.config.some((entry) => entry.level === "official")).toBe(true);
    expect(codex.sessions.length).toBeGreaterThan(0);
  });

  it("should return all supported harnesses", () => {
    const all = getAllHarnesses();

    expect(all).toHaveLength(harnessIds.length);
    expect(all.every((harness) => harness instanceof Harness)).toBe(true);
    expect(all.every((harness) => harness.binaries.length > 0)).toBe(true);
  });

  it("should instantiate a concrete subclass for every harness", () => {
    expect(getAllHarnesses().every((harness) => harness.constructor !== Harness)).toBe(true);
  });

  it("should resolve template placeholders", () => {
    const resolved = resolvePathTemplate("${HOME}/x/${PROJECT_ROOT}", {
      homeDir: "/tmp/home",
      projectRoot: "/repo/project",
    });

    expect(resolved).toBe("/tmp/home/x//repo/project");
  });

  it("should substitute home and project roots verbatim", () => {
    const homeDir = "/home/$$ $& $` $' $1";
    const projectRoot = "/srv/$$ $& $` $' $1";

    expect(resolvePathTemplate("~/x", { homeDir })).toBe(`${homeDir}/x`);
    expect(resolvePathTemplate("${HOME}/x", { homeDir })).toBe(`${homeDir}/x`);
    expect(resolvePathTemplate("${PROJECT_ROOT}/x", { projectRoot })).toBe(`${projectRoot}/x`);
  });

  it("should not expand markers inside substituted roots", () => {
    const previous = process.env.HARNESSES_TEST_DIR;
    process.env.HARNESSES_TEST_DIR = "/test/appdata";
    try {
      const homeDir = "/users/${HOME}/${PROJECT_ROOT}/%HARNESSES_TEST_DIR%";
      const projectRoot = "/repos/%HARNESSES_TEST_DIR%";

      expect(resolvePathTemplate("~/x", { homeDir, projectRoot })).toBe(`${homeDir}/x`);
      expect(resolvePathTemplate("${HOME}/x", { homeDir, projectRoot })).toBe(`${homeDir}/x`);
      expect(resolvePathTemplate("${PROJECT_ROOT}/x", { projectRoot })).toBe(`${projectRoot}/x`);
      expect(resolvePathTemplate("%HARNESSES_TEST_DIR%/${HOME}", { homeDir })).toBe(
        `/test/appdata/${homeDir}`,
      );
    } finally {
      if (previous === undefined) delete process.env.HARNESSES_TEST_DIR;
      else process.env.HARNESSES_TEST_DIR = previous;
    }
  });

  it("should resolve harness config and session paths", () => {
    const claude = getHarness("claude");
    const resolved = claude.resolve({
      homeDir: "/home/test",
      projectRoot: "/work/repo",
      platform: "linux",
    });

    expect(resolved.config.some((entry) => entry.path.startsWith("/home/test"))).toBe(true);
    expect(resolved.sessions.length).toBeGreaterThan(0);
  });

  it("should resolve Claude transcripts under encoded project directories", () => {
    const claude = getHarness("claude");
    const resolved = claude.resolve({ homeDir: "/home/test", platform: "linux" });

    expect(resolved.sessions[0]?.path).toBe(
      "/home/test/.claude/projects/<dash-encoded-cwd>/*.jsonl",
    );
  });

  it("should resolve ${TMPDIR} to the system temp dir or the given one", () => {
    expect(resolvePathTemplate("${TMPDIR}/x")).toBe(`${tmpdir()}/x`);
    expect(resolvePathTemplate("${TMPDIR}/x", { tempDir: "/scratch" })).toBe("/scratch/x");
  });

  it("should resolve the Claude temp root per platform", () => {
    vi.stubEnv("CLAUDE_CODE_TMPDIR", "");
    const claude = getHarness("claude");

    expect(claude.resolve({ platform: "linux", tempDir: "/tmp" }).temp.map((e) => e.path)).toEqual([
      "/tmp/claude-<uid>/",
    ]);
    expect(claude.resolve({ platform: "darwin", tempDir: "/var/folders/x" }).temp[0]?.path).toBe(
      "/tmp/claude-<uid>/",
    );
    expect(
      claude.resolve({ platform: "win32", tempDir: "C:\\Temp" }).temp.map((e) => e.path),
    ).toEqual(["C:\\Temp/claude/"]);
  });

  it("should move the Claude temp root to a set CLAUDE_CODE_TMPDIR", () => {
    vi.stubEnv("CLAUDE_CODE_TMPDIR", "/var/tmp");
    const claude = getHarness("claude");

    expect(claude.resolve({ platform: "linux", tempDir: "/tmp" }).temp[0]?.path).toBe(
      "/var/tmp/claude-<uid>/",
    );
    expect(claude.resolve({ platform: "darwin" }).temp[0]?.path).toBe("/var/tmp/claude-<uid>/");
    expect(claude.resolve({ platform: "linux" }).config[0]?.path).not.toContain("/var/tmp");
  });

  it("should leave harnesses without a verified temp root empty", () => {
    expect(getHarness("gemini").resolve({ platform: "linux" }).temp).toEqual([]);
    expect(getHarness("gemini").envOverrides).toEqual([]);
  });

  it("should list each env override against the categories under its root", () => {
    const categories = [
      "config",
      "sessions",
      "instructions",
      "skills",
      "commands",
      "promptTemplates",
      "hooks",
      "temp",
    ] as const;
    const under = (path: string, root: string) =>
      path === root || path.startsWith(`${root}/`) || path.startsWith(`${root}\\`);

    for (const harness of getAllHarnesses()) {
      for (const override of harness.envOverrides) {
        const moved = categories.filter((category) =>
          harness[category].some(
            (entry) =>
              under(entry.path, override.path) &&
              (!entry.platforms ||
                !override.platforms ||
                entry.platforms.some((platform) => override.platforms?.includes(platform))),
          ),
        );
        expect([...override.relocates].sort(), `${harness.id} ${override.variable}`).toEqual(
          moved.sort(),
        );
      }
    }
  });

  it("should resolve %ENVVAR% placeholders", () => {
    vi.stubEnv("HARNESSES_TEST_DIR", "/test/appdata");

    const resolved = resolvePathTemplate("%HARNESSES_TEST_DIR%/opencode/config.json");
    expect(resolved).toBe("/test/appdata/opencode/config.json");
  });

  it("should leave unresolvable %ENVVAR% as-is", () => {
    const resolved = resolvePathTemplate("%HARNESSES_NONEXISTENT_VAR%/config.json");
    expect(resolved).toBe("%HARNESSES_NONEXISTENT_VAR%/config.json");
  });

  it.each([
    [undefined, "/data"],
    ["/config/", undefined],
    ["/config/", "/data"],
    ["", ""],
  ])("resolves OpenCode with XDG config %s and data %s", (config, data) => {
    vi.stubEnv("XDG_CONFIG_HOME", config);
    vi.stubEnv("XDG_DATA_HOME", data);
    const paths = getHarness("opencode").resolve({ homeDir: "/home/test" });
    const base = config ? join(config, "opencode") : "/home/test/.config/opencode";
    expect(paths.config.map((entry) => entry.path)).toEqual([
      config ? join(base, "opencode.jsonc") : `${base}/opencode.jsonc`,
      config ? join(base, "opencode.json") : `${base}/opencode.json`,
      "opencode.jsonc",
      "opencode.json",
      ".opencode/opencode.jsonc",
      ".opencode/opencode.json",
    ]);
    expect(paths.sessions[0]?.path).toBe(
      data ? join(data, "opencode", "opencode.db") : "/home/test/.local/share/opencode/opencode.db",
    );
    expect(paths.skills.map((entry) => entry.path)).toContain("/home/test/.agents/skills/");
  });

  it("keeps Droid's local overrides beside their settings and its transcripts under sessions", () => {
    const droid = getHarness("droid");
    const paths = droid.resolve({ homeDir: "/home/test", platform: "linux" });
    expect(paths.config.map(({ path }) => path)).toEqual([
      join("/home/test", ".factory/settings.json"),
      join("/home/test", ".factory/settings.local.json"),
      ".factory/settings.json",
      ".factory/settings.local.json",
    ]);
    expect(paths.sessions[0]?.path).toBe(
      join("/home/test", ".factory/sessions/<dash-encoded-cwd>/*.jsonl"),
    );
    expect(paths.skills.map(({ path }) => path)).toContain(".factory/skills/");
    expect(paths.instructions.map(({ path }) => path)).toContain("AGENTS.md");
    expect(droid.resolve({ platform: "win32" }).sessions).toEqual([]);
  });

  it("keeps MiMoCode's project and shared skills outside its private home", () => {
    vi.stubEnv("XDG_CONFIG_HOME", "/config");
    vi.stubEnv("XDG_DATA_HOME", "/data");
    vi.stubEnv("MIMOCODE_HOME", "");
    const mimo = getHarness("mimo");
    const options = { homeDir: "/home/test", platform: "linux" } as const;
    const xdg = mimo.resolve(options);
    expect(xdg.config[0]?.path).toBe(join("/config", "mimocode/mimocode.jsonc"));
    expect(xdg.sessions[0]?.path).toBe(join("/data", "mimocode/mimocode.db"));

    vi.stubEnv("MIMOCODE_HOME", "/private");
    const paths = mimo.resolve(options);
    expect(paths.skillsSyncTarget?.path).toBe(join("/private", "config/skills/"));
    expect(paths.sessions[0]?.path).toBe(join("/private", "data/mimocode.db"));
    expect(paths.skills.map(({ path }) => path)).toEqual(
      expect.arrayContaining([".mimocode/skills/", "/home/test/.agents/skills/"]),
    );
    vi.stubEnv("MIMOCODE_HOME", "relative");
    expect(() => mimo.resolve(options)).toThrow(/MIMOCODE_HOME/u);
  });

  it("moves Devin's Linux database and config without moving shared skills", () => {
    vi.stubEnv("XDG_CONFIG_HOME", "/config");
    vi.stubEnv("XDG_DATA_HOME", "/data");
    const devin = getHarness("devin");
    const paths = devin.resolve({ homeDir: "/home/test", platform: "linux" });
    expect(paths.config[0]?.path).toBe(join("/config", "devin", "config.json"));
    expect(paths.sessions[0]?.path).toBe(join("/data", "devin", "cli", "sessions.db"));
    expect(paths.skills.map(({ path }) => path)).toEqual([
      join("/config", "devin", "skills/"),
      join("/config", "cognition", "skills/"),
      "/home/test/.agents/skills/",
      ".devin/skills/",
      ".cognition/skills/",
      ".agents/skills/",
    ]);
    expect(devin.resolve({ platform: "win32" }).sessions).toEqual([]);
    expect(devin.buildInvocation("x")).toBeNull();
  });

  it("distinguishes Qoder sessions from diagnostic logs and shared skills from project markers", () => {
    const root = mkdtempSync(join(tmpdir(), "harnesses-qoder-"));
    try {
      const qoder = getHarness("qoder");
      const paths = qoder.resolve({ homeDir: root, platform: "linux" });
      expect(qoder.binaries).toEqual(["qodercli"]);
      expect(paths.sessions.map(({ path }) => path)).toEqual([
        join(root, ".qoder/projects/<dash-encoded-cwd>/*.jsonl"),
      ]);
      expect(paths.config.map(({ path }) => path)).toEqual([
        join(root, ".qoder/settings.json"),
        ".qoder/settings.json",
        ".qoder/settings.local.json",
      ]);
      expect(paths.skills.map(({ path }) => path)).toContain(".agents/skills/");
      mkdirSync(join(root, ".agents", "skills"), { recursive: true });
      writeFileSync(join(root, "AGENTS.md"), "Shared instructions");
      expect(qoder.detectProject(root)).toBe(false);
      mkdirSync(join(root, ".qoder", "skills"), { recursive: true });
      expect(qoder.detectProject(root)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not mistake shared agent skills for a Devin project", () => {
    const root = mkdtempSync(join(tmpdir(), "harnesses-devin-"));
    try {
      mkdirSync(join(root, ".agents", "skills"), { recursive: true });
      const devin = getHarness("devin");
      expect(devin.detectProject(root)).toBe(false);
      mkdirSync(join(root, ".devin", "skills"), { recursive: true });
      expect(devin.detectProject(root)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("should use uniform xdg paths for opencode across platforms", () => {
    vi.stubEnv("XDG_CONFIG_HOME", undefined);
    vi.stubEnv("XDG_DATA_HOME", undefined);
    const opencode = getHarness("opencode");
    const darwin = opencode.resolve({
      homeDir: "/Users/test",
      platform: "darwin",
    });

    expect(darwin.config.some((e) => e.path.includes(".config/opencode"))).toBe(true);
    expect(darwin.sessions.some((e) => e.path.includes(".local/share/opencode"))).toBe(true);

    const win = opencode.resolve({
      homeDir: "C:\\Users\\test",
      platform: "win32",
    });

    expect(win.config.some((e) => e.path.includes(".config/opencode"))).toBe(true);
    expect(win.sessions.some((e) => e.path.includes(".local/share/opencode"))).toBe(true);
  });

  it("should include cross-platform paths regardless of platform filter", () => {
    const claude = getHarness("claude");
    const resolved = claude.resolve({
      homeDir: "C:\\Users\\test",
      platform: "win32",
    });

    expect(resolved.config.length).toBeGreaterThan(0);
    expect(resolved.sessions.length).toBeGreaterThan(0);
  });

  it("should filter codex system paths to linux and darwin only", () => {
    const codex = getHarness("codex");
    const win = codex.resolve({
      homeDir: "C:\\Users\\test",
      platform: "win32",
    });
    const linux = codex.resolve({
      homeDir: "/home/test",
      platform: "linux",
    });

    expect(win.config.every((e) => !e.path.startsWith("/etc/"))).toBe(true);
    expect(linux.config.some((e) => e.path.startsWith("/etc/"))).toBe(true);
  });

  it("should reject inherited property names as platforms", () => {
    const codex = getHarness("codex");

    expect(() => codex.resolve({ platform: "toString" as never })).toThrow(
      "Unsupported platform: toString",
    );
  });

  it("should return platform-specific gemini system paths", () => {
    const gemini = getHarness("gemini");
    const linux = gemini.resolve({ homeDir: "/home/test", platform: "linux" });
    const darwin = gemini.resolve({ homeDir: "/Users/test", platform: "darwin" });

    expect(linux.config.some((e) => e.path.startsWith("/etc/gemini-cli/"))).toBe(true);
    expect(linux.config.every((e) => !e.path.includes("Library"))).toBe(true);

    expect(
      darwin.config.some((e) => e.path.includes("Library/Application Support/GeminiCli")),
    ).toBe(true);
    expect(darwin.config.every((e) => !e.path.startsWith("/etc/"))).toBe(true);
  });

  it("should expose platforms field in raw metadata", () => {
    const codex = getHarness("codex");

    const unixOnly = codex.config.filter(
      (e) => e.platforms?.includes("linux") && e.platforms?.includes("darwin"),
    );
    const crossPlatform = codex.config.filter((e) => !e.platforms);

    expect(unixOnly.length).toBeGreaterThan(0);
    expect(crossPlatform.length).toBeGreaterThan(0);
  });

  it("should have instructions for each harness", () => {
    const all = getAllHarnesses();
    for (const harness of all) {
      expect(harness.instructions.length).toBeGreaterThan(0);
      expect(harness.instructions.every((i) => i.level !== undefined)).toBe(true);
    }
  });

  it("should have skills or commands for each harness", () => {
    const all = getAllHarnesses();
    for (const harness of all) {
      const hasSkillsOrCommands = harness.skills.length > 0 || harness.commands.length > 0;
      expect(hasSkillsOrCommands).toBe(true);
    }
  });

  it("should resolve skills paths", () => {
    const claude = getHarness("claude");
    const resolved = claude.resolve({
      homeDir: "/home/test",
      platform: "linux",
    });

    expect(resolved.skills.length).toBeGreaterThan(0);
    expect(resolved.skills.some((sk) => sk.path.includes(".claude/skills/"))).toBe(true);
  });

  it("should have capabilities for each harness", () => {
    const all = getAllHarnesses();
    for (const harness of all) {
      expect(typeof harness.capabilities.mcp).toBe("boolean");
      expect(typeof harness.capabilities.vision).toBe("boolean");
      expect(typeof harness.capabilities.audio).toBe("boolean");
      expect(typeof harness.capabilities.video).toBe("boolean");
      expect(typeof harness.capabilities.tools).toBe("boolean");
      expect(typeof harness.capabilities.streaming).toBe("boolean");
    }
  });

  it("should expose verified native audio and video support", () => {
    const mediaCapabilities = Object.fromEntries(
      getAllHarnesses().map((harness) => [
        harness.id,
        { audio: harness.capabilities.audio, video: harness.capabilities.video },
      ]),
    );

    expect(mediaCapabilities).toEqual({
      antigravity: { audio: true, video: true },
      claude: { audio: false, video: false },
      codex: { audio: false, video: false },
      cursor: { audio: false, video: false },
      devin: { audio: false, video: false },
      droid: { audio: false, video: false },
      dsh: { audio: false, video: false },
      freebuff: { audio: false, video: false },
      gemini: { audio: true, video: false },
      "github-copilot": { audio: false, video: false },
      grok: { audio: false, video: false },
      hermes: { audio: false, video: false },
      kilo: { audio: false, video: false },
      mastracode: { audio: false, video: false },
      mimo: { audio: false, video: false },
      omp: { audio: false, video: false },
      openbot: { audio: false, video: false },
      opencode: { audio: false, video: false },
      pi: { audio: false, video: false },
      qoder: { audio: false, video: false },
      vibe: { audio: false, video: false },
      "prime-agent": { audio: false, video: false },
    });
  });

  it("should resolve instructions alongside config and sessions", () => {
    const codex = getHarness("codex");
    const resolved = codex.resolve({
      homeDir: "/home/test",
      platform: "linux",
    });

    expect(resolved.instructions.length).toBeGreaterThan(0);
    expect(resolved.instructions.some((i) => i.path === "AGENTS.md")).toBe(true);
  });

  it("should put OpenBot's database in Electron's userData and its skills beside Codex's", () => {
    const openbot = getHarness("openbot");
    const sessions = (platform: "linux" | "darwin") =>
      openbot.resolve({ homeDir: "/home/test", platform }).sessions.map((entry) => entry.path);

    expect(sessions("linux")).toEqual(["/home/test/.config/OpenBot/openbot.db"]);
    expect(sessions("darwin")).toEqual([
      "/home/test/Library/Application Support/OpenBot/openbot.db",
    ]);
    expect(openbot.skillsSyncTarget).toBeNull();
    expect(openbot.skills.map((entry) => entry.path)).toContain(
      getHarness("codex").skillsSyncTarget?.path,
    );
    expect(
      (["linux", "darwin", "win32"] as const).map((platform) =>
        openbot
          .resolveCandidates(openbot.mcpConfigs, { homeDir: "/home/test", platform })
          .map((entry) => [entry.path, entry.format, entry.dialect]),
      ),
    ).toEqual([
      [["/home/test/.config/OpenBot/openbot.db", "sqlite", "openbot"]],
      [["/home/test/Library/Application Support/OpenBot/openbot.db", "sqlite", "openbot"]],
      [[expect.stringMatching(/OpenBot[\\/]openbot\.db$/), "sqlite", "openbot"]],
    ]);
    expect(openbot.invocation).toBeNull();
  });

  it("should list every config file Kilo merges, the OpenCode leftovers included", () => {
    const paths = getHarness("kilo").config.map((entry) => entry.path);

    expect(paths).toEqual(
      expect.arrayContaining([
        "~/.config/kilo/kilo.jsonc",
        "~/.config/kilo/kilo.json",
        "~/.config/kilo/config.json",
        "~/.config/kilo/opencode.jsonc",
        "~/.config/kilo/opencode.json",
        "opencode.json",
        ".kilo/kilo.jsonc",
      ]),
    );
    expect(paths.some((path) => path.startsWith("~/.config/opencode/"))).toBe(false);
  });

  it("should check harness installation without throwing", () => {
    const harness = getHarness("codex");
    expect(typeof harness.isInstalled()).toBe("boolean");
  });

  it.skipIf(process.platform === "win32")(
    "should read the version off the codex on PATH, and null without one",
    () => {
      const root = mkdtempSync(join(tmpdir(), "harnesses-codex-version-"));

      try {
        writeFileSync(join(root, "codex"), "#!/bin/sh\necho 'codex-cli 1.2.3'\n");
        chmodSync(join(root, "codex"), 0o755);
        vi.stubEnv("PATH", root);
        expect(getHarness("codex").version).toBe("1.2.3");

        rmSync(join(root, "codex"));
        expect(getHarness("codex").version).toBeNull();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "reads Devin's version before the build hash",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "harnesses-devin-version-"));
      try {
        writeFileSync(
          join(root, "devin"),
          "#!/bin/sh\n[ \"$1\" = --version ] && echo 'devin 3000.11.234 (92c83011d113)'\n",
          { mode: 0o755 },
        );
        vi.stubEnv("PATH", `${root}${delimiter}${process.env.PATH}`);
        expect(await getHarness("devin").probe()).toEqual({
          installed: true,
          version: "3000.11.234",
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("should read the Freebuff version without starting its updater wrapper", () => {
    const root = mkdtempSync(join(tmpdir(), "harnesses-freebuff-"));
    const binDir = join(root, "bin");
    const configDir = join(root, ".config", "manicode");
    const wrapperMarker = join(root, "wrapper-ran");

    try {
      mkdirSync(binDir, { recursive: true });
      mkdirSync(configDir, { recursive: true });
      writeFileSync(
        join(binDir, "freebuff"),
        `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(${JSON.stringify(wrapperMarker)}, "");\nconsole.log("9.9.9");\n`,
      );
      chmodSync(join(binDir, "freebuff"), 0o755);
      writeFileSync(
        join(configDir, "freebuff-metadata.json"),
        JSON.stringify({ version: "0.0.172", target: "linux-x64" }),
      );
      vi.stubEnv("HOME", root);
      vi.stubEnv("PATH", `${binDir}:${process.env.PATH ?? ""}`);

      const freebuff = getHarness("freebuff");
      expect(freebuff.version).toBeNull();

      writeFileSync(join(configDir, "freebuff"), "");
      expect(freebuff.version).toBe("0.0.172");
      expect(existsSync(wrapperMarker)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("should read the Mastra Code package version without starting its TUI", async () => {
    const root = mkdtempSync(join(tmpdir(), "harnesses-mastracode-"));
    const binDir = join(root, "bin");
    const packageDir = join(root, "lib", "node_modules", "mastracode");
    const cliPath = join(packageDir, "dist", "cli.js");
    const tuiMarker = join(root, "tui-ran");

    try {
      mkdirSync(binDir, { recursive: true });
      mkdirSync(join(packageDir, "dist"), { recursive: true });
      writeFileSync(
        cliPath,
        `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(${JSON.stringify(tuiMarker)}, "");\n`,
      );
      chmodSync(cliPath, 0o755);
      writeFileSync(
        join(packageDir, "package.json"),
        JSON.stringify({ name: "mastracode", version: "0.40.0" }),
      );
      symlinkSync(cliPath, join(binDir, "mastracode"));
      vi.stubEnv("PATH", `${binDir}:${process.env.PATH ?? ""}`);

      expect(getHarness("mastracode").version).toBe("0.40.0");
      expect(await getHarness("mastracode").probe()).toEqual({
        installed: true,
        version: "0.40.0",
      });
      expect(existsSync(tuiMarker)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("should not open the OpenBot app to read a version", () => {
    const root = mkdtempSync(join(tmpdir(), "harnesses-openbot-"));
    const appMarker = join(root, "app-ran");

    try {
      writeFileSync(
        join(root, "openbot"),
        `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(${JSON.stringify(appMarker)}, "");\nconsole.log("0.57.0");\n`,
      );
      chmodSync(join(root, "openbot"), 0o755);
      vi.stubEnv("PATH", `${root}:${process.env.PATH ?? ""}`);

      const openbot = getHarness("openbot");
      expect(openbot.isInstalled()).toBe(true);
      expect(openbot.version).toBeNull();
      expect(existsSync(appMarker)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("should detect a harness from env vars", () => {
    vi.stubEnv("CLAUDE_CODE", "1");
    const harness = detectHarnessFromEnv();
    expect(harness).toBeInstanceOf(Harness);
    expect(harness!.id).toBe("claude");
  });

  it("should return null when no env vars match", () => {
    // Clear all known detection env vars to ensure clean state
    for (const harness of getAllHarnesses()) {
      for (const v of harness.detection.envVars) {
        vi.stubEnv(v, "");
      }
    }
    expect(detectHarnessFromEnv()).toBeNull();
  });

  it("should have detection config for all harnesses", () => {
    const all = getAllHarnesses();
    for (const harness of all) {
      expect(harness.detection).toBeDefined();
      expect(Array.isArray(harness.detection.envVars)).toBe(true);
      expect(Array.isArray(harness.detection.projectMarkers)).toBe(true);
    }
  });

  it("should detect Prime Agent ahead of Pi inside its kernel shell", () => {
    for (const harness of getAllHarnesses()) {
      for (const v of harness.detection.envVars) {
        vi.stubEnv(v, "");
      }
    }
    // Prime Agent exports PI_CODING_AGENT like its Pi upstream.
    vi.stubEnv("PI_CODING_AGENT", "true");
    vi.stubEnv("PRIME_AGENT_KERNEL_OWNER_PID", "4242");
    expect(detectHarnessFromEnv()?.id).toBe("prime-agent");

    vi.stubEnv("PRIME_AGENT_KERNEL_OWNER_PID", "");
    expect(detectHarnessFromEnv()?.id).toBe("pi");
  });

  it("should detect OpenCode from its shell env, and Kilo despite its own OPENCODE=1", () => {
    for (const harness of getAllHarnesses()) {
      for (const v of harness.detection.envVars) {
        vi.stubEnv(v, "");
      }
    }
    vi.stubEnv("OPENCODE", "1");
    vi.stubEnv("OPENCODE_SESSION_ID", "ses_test");
    expect(detectHarnessFromEnv()?.id).toBe("opencode");

    vi.stubEnv("OPENCODE_SESSION_ID", "");
    expect(detectHarnessFromEnv()?.id).toBe("opencode");

    vi.stubEnv("KILO_PID", "4242");
    expect(detectHarnessFromEnv()?.id).toBe("kilo");
  });

  it("should name the CLI OpenBot hosts ahead of OpenBot itself", () => {
    for (const harness of getAllHarnesses()) {
      for (const v of harness.detection.envVars) {
        vi.stubEnv(v, "");
      }
    }
    vi.stubEnv("OPENBOT_AGENT_PROCESS", "1");
    expect(detectHarnessFromEnv()?.id).toBe("openbot");

    vi.stubEnv("PI_CODING_AGENT", "true");
    expect(detectHarnessFromEnv()?.id).toBe("pi");
  });

  /** DSH sets DSH_SHELL in every shell call, so a CLI it starts is still that CLI. */
  it("should name the CLI DeepSeek Harness runs ahead of DSH itself", () => {
    for (const harness of getAllHarnesses()) {
      for (const v of harness.detection.envVars) {
        vi.stubEnv(v, "");
      }
    }
    vi.stubEnv("DSH_SHELL", "1");
    expect(detectHarnessFromEnv()?.id).toBe("dsh");

    vi.stubEnv("CLAUDECODE", "1");
    expect(detectHarnessFromEnv()?.id).toBe("claude");
  });

  it("should detect cursor from env vars", () => {
    // Clear Claude env vars first (we might be running inside Claude Code)
    for (const v of getHarness("claude").detection.envVars) {
      vi.stubEnv(v, "");
    }
    vi.stubEnv("CURSOR_SESSION", "abc123");
    const harness = detectHarnessFromEnv();
    expect(harness).toBeInstanceOf(Harness);
    expect(harness!.id).toBe("cursor");
  });

  it("should have skills for cursor and github-copilot", () => {
    const cursor = getHarness("cursor");
    expect(cursor.skills.length).toBeGreaterThan(0);
    expect(cursor.skills.some((s) => s.path.includes(".cursor/skills/"))).toBe(true);

    const copilot = getHarness("github-copilot");
    expect(copilot.skills.length).toBeGreaterThan(0);
    expect(copilot.skills.some((s) => s.path.includes(".github/skills/"))).toBe(true);
  });

  it("should have cross-compat skill dirs for cursor", () => {
    const cursor = getHarness("cursor");
    expect(cursor.skills.some((s) => s.path.includes(".claude/skills/"))).toBe(true);
    expect(cursor.skills.some((s) => s.path.includes(".codex/skills/"))).toBe(true);
  });

  it("should detect project harnesses from markers", () => {
    const results = detectProjectHarnesses("/nonexistent/path/that/has/no/markers");
    expect(Array.isArray(results)).toBe(true);
  });

  it("should detect Prime Agent projects by their nested agent directory", () => {
    const root = mkdtempSync(join(tmpdir(), "harnesses-prime-"));
    try {
      mkdirSync(join(root, ".prime"));
      expect(detectProjectHarnesses(root).map((h) => h.id)).not.toContain("prime-agent");
      mkdirSync(join(root, ".prime", "agent"));
      expect(detectProjectHarnesses(root).map((h) => h.id)).toEqual(["prime-agent"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("should return null from detectHarness when no agent matches", () => {
    // Clear all detection env vars
    for (const harness of getAllHarnesses()) {
      for (const v of harness.detection.envVars) {
        vi.stubEnv(v, "");
      }
    }
    const result = detectHarness("/nonexistent/path/that/has/no/markers");
    expect(result).toBeNull();
  });
});
