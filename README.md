# @agntn/harnesses

[![npm version](https://npmx.dev/api/registry/badge/version/@agntn/harnesses)](https://npmx.dev/package/@agntn/harnesses)
[![npm downloads](https://npmx.dev/api/registry/badge/downloads/@agntn/harnesses)](https://npmx.dev/package/@agntn/harnesses)
[![license](https://npmx.dev/api/registry/badge/license/@agntn/harnesses)](https://npmx.dev/package/@agntn/harnesses)
[![Ask DeepWiki](https://deepwiki.com/badge.svg)](https://deepwiki.com/agntn/harnesses)

🧭 22 coding CLIs, one map. You ask where Claude keeps skills, you get the path.

> [!WARNING]
> **@agntn/harnesses is pre-1.0.** Paths follow upstream CLIs that still move. Building on it now means pinning the version.

## Why?

Claude stores transcripts under a mangled copy of your cwd. Codex keeps TOML with comments you wanted to keep. Ask a model where Codex lives and it invents `.claude/`. So this is one registry: 22 harnesses, same object, paths for your machine.

The rest of it sits on [harnesses.agntn.dev](https://harnesses.agntn.dev).

## ✨ Features

- 🧩 **22 harnesses, one class.** Same fields on Claude, Codex, Pi and the rest.
- 📂 **Every path has a receipt.** Scope, evidence level, and a platform tag when the OS actually differs.
- 🔎 **Detects which CLI you're inside.** Environment variables first. Two project markers in one directory is `null`, not a guess.
- ▶️ **Headless runs with real modes.** Advisor without tools, full agent, or a native read-only sandbox. A mode the CLI cannot enforce is rejected.
- 🔌 **MCP across the dialects.** One master list at `~/.config/agntn/mcp.jsonc`. TOML, JSONC and YAML edits keep the comments.
- 🔗 **One AGENTS.md behind the global files.** Symlinks, so an edit through Claude or Gemini is the same bytes.
- 🗂️ **One prompt folder, supported harnesses.** Markdown lives under XDG data; Gemini TOML is generated from it.
- 📜 **Session types when the format is stable.** JSONL, SQLite, JSON. Unstable shapes stay `unknown`.
- 🤖 **Eleven tools, four doors.** MCP, Pi, OMP and the AI SDK call the same executors.

## 📦 Install

```bash
pnpm add @agntn/harnesses
```

Node.js 26 or newer.

## 🚀 First call

```bash
npx @agntn/harnesses detect
```

```text
  System Scan

    ● antigravity     Google Antigravity CLI  v1.5.11   agent                       /usr/bin/agy
    ● claude          Anthropic Claude Code   v2.1.332  advisor · readOnly · agent  /usr/bin/claude
    ● codex           OpenAI Codex CLI        v0.171.0  readOnly · agent            /usr/bin/codex
    ○ cursor          Cursor
    ● freebuff        Freebuff                v0.2.36   no headless mode            /home/oritwoen/.local/bin/freebuff
    ○ gemini          Google Gemini CLI
    ○ github-copilot  GitHub Copilot
    ● grok            xAI Grok CLI            v1.0.70   readOnly · agent            /home/oritwoen/.grok/bin/grok
    ● kilo            Kilo Code CLI           v7.4.15   agent                       /home/oritwoen/.kilo/bin/kilo
      shadows /home/oritwoen/.local/bin/kilo
    ● mastracode      Mastra Code             v0.10.2   no headless mode            /usr/bin/mastracode
    ● omp             OMP (oh-my-pi)          v19.1.1   agent                       /home/oritwoen/.local/share/tern/omp/bin/omp
      shadows /home/oritwoen/.cache/.bun/bin/omp
    ● opencode        OpenCode CLI            v2.3.2    agent                       /usr/bin/opencode
    ● prime-agent     Prime Agent             v0.10.3   agent                       /home/oritwoen/.local/bin/prime-agent
    ● pi              Pi Coding Agent         v1.6.1    advisor · readOnly · agent  /home/oritwoen/.pi/agent/bin/pi
      shadows /usr/bin/pi
    ● vibe            Mistral Vibe            v3.1.3    readOnly · agent            /home/oritwoen/.local/bin/vibe
    ● hermes          Hermes Agent            v0.23.3   agent                       /home/oritwoen/.local/bin/hermes
    ○ openbot         OpenBot
```

No key, no config. No network either. `detect` looks at `PATH`. Filled dot is installed, hollow is not. The tail says how `run` can drive it: `advisor` without tools, `readOnly` behind the harness's own read-only lock, `agent` with everything. Codex has no advisor, and now you learn that here, not from a refused run. The last column shows what runs, with `shadows` underneath for later copies. On my machine, Pi shadows `/usr/bin/pi`, a calculator that's more interested in digits than code. After `pnpm add`, the same command is `pnpm exec harnesses`, or install it once with `pnpm add -g @agntn/harnesses`.

Same binary, more commands:

```bash
harnesses list
harnesses info claude
harnesses paths pi
harnesses models pi gpt-5.4 --json
harnesses run claude "review this design"
harnesses run codex --read-only "review this"
harnesses run codex --read-only --image before.png --image after.png "Which way did the button move?"
harnesses mcp-servers list
harnesses agents sync --check
harnesses prompts sync --check
harnesses skills sync --check
```

`run` without `--tools` is the advisor. `--tools` is the full agent. `--read-only` asks the CLI for a sandbox and implies tools, so pairing it with `--no-tools` is an error. Timeouts, `--cwd`, `--model`, `--effort` and `--no-extensions` sit in the [CLI guide](https://harnesses.agntn.dev/guide/cli).

### Commands

| Command        | What it does                                           | Example                                     |
| -------------- | ------------------------------------------------------ | ------------------------------------------- |
| `list`         | Every known harness, id and name                       | `harnesses list`                            |
| `detect`       | Which ones are installed, and how each one runs        | `harnesses detect`                          |
| `info`         | Registry entry: modes, capabilities, path templates    | `harnesses info claude`                     |
| `paths`        | Those templates expanded for this machine              | `harnesses paths pi`                        |
| `models`       | Models the harness can use, through its native listing | `harnesses models pi`                       |
| `run`          | One prompt through headless mode                       | `harnesses run claude "review this design"` |
| `mcp-servers`  | MCP servers across the config dialects                 | `harnesses mcp-servers list`                |
| `agents sync`  | Link global instructions files to one master           | `harnesses agents sync --check`             |
| `prompts sync` | Sync one Markdown prompt directory across harnesses    | `harnesses prompts sync --check`            |
| `skills sync`  | Link every skills directory to one shared folder       | `harnesses skills sync --check`             |
| `mcp`          | The MCP server on stdio                                | `harnesses mcp`                             |

`list`, `detect`, `info`, `paths` and `models` take `--json`. Use `run --structured` for the harness's own JSON output.

## 🧠 Library

```ts
import { getHarness, detectHarness } from "@agntn/harnesses";

const claude = getHarness("claude");
const paths = claude.resolve({ platform: "linux", homeDir: "/home/dev" });
console.log(paths.skills);
console.log(paths.temp, claude.envOverrides);

const active = detectHarness();
if (active) console.log(active.id);
await claude.probe(); // { installed, version }, without blocking on `claude --version`
claude.locate().probe?.path; // "/usr/bin/claude", read off PATH without spawning anything

await getHarness("codex").invoke("Review this patch", { readOnly: true, effort: "low" });
await getHarness("codex").invoke("What overlaps?", { readOnly: true, images: ["menu.png"] });
getHarness("grok").readOnlyNetwork(); // false on Linux, so no web for its MCP servers under readOnly
getHarness("pi").readOnlyTools(); // ["read", "grep", "find", "ls"], no extension or MCP tools
await getHarness("pi").invoke("Review this patch", { extensions: false }); // a broken extension can't stop this one
await getHarness("claude").invoke("And the tests?", { resume: sessionId }); // same conversation, no transcript to drag along
getHarness("claude").invocation?.modelHint; // what model takes, since Claude can't list them

const agy = getHarness("antigravity");
const [model] = (await agy.listModels({ search: "gemini" })).models;
if (model) await agy.invoke("Review this patch", { tools: true, model: agy.modelSelector(model) });
```

`temp` is where a harness drops its own temp files, and `envOverrides` names the variables that move its directories. `claude.resolve().temp` follows `CLAUDE_CODE_TMPDIR` when it's set, which is handy when `/tmp` is tmpfs and Claude's scratchpads are quietly eating RAM.

That's most of it, really. `getHarness` wants an exact id. `detectHarness` uses env vars first, then a single project marker. `invoke()` talks to the CLI, and `effort` decides how hard it thinks for that one run. `listModels()` asks it what it can run, and `modelSelector()` turns one of those into what `model` takes, since Pi wants `provider/id` while Antigravity, Codex and Grok want the bare id. A mode the CLI cannot run comes back as an error, not a quieter one. An advisor that writes a tool call as text anyway comes back with `toolCallsAsText: true`, because nothing ran it. The rest: [Registry](https://harnesses.agntn.dev/guide/registry), [Invoke](https://harnesses.agntn.dev/guide/invoke), [MCP servers](https://harnesses.agntn.dev/guide/mcp-servers), [Instructions files](https://harnesses.agntn.dev/guide/agents-sync).

### MCP servers

Sync writable user configs from `~/.config/agntn/mcp.jsonc`:

```jsonc
{
  "keep": { "codex": ["node_repl"] },
  "mcpServers": {
    "harnesses": { "command": "npx", "args": ["-y", "@agntn/harnesses", "mcp"] },
  },
}
```

```ts
import { getHarness, listMcpServers, syncMcpServers } from "@agntn/harnesses";

listMcpServers(getHarness("devin"))[0]?.readOnly; // true, leave edits to Devin CLI

syncMcpServers([getHarness("codex")]).targets[0]?.results;
// [{ name: "harnesses", action: "added" }, { name: "node_repl", action: "kept" }]
```

Anything not on the list gets removed. That's the point. So `--check` first: it shows the broom before sync swings it.

But what about a server only one harness can run? Name it under `keep` and it stays. And a server that has to get past the global `excludes`? Give it its own. The rest is in the [MCP servers guide](https://harnesses.agntn.dev/guide/mcp-servers).

### Prompt templates

Put canonical Markdown templates in `$XDG_DATA_HOME/agntn/prompts/`, or
`~/.local/share/agntn/prompts/` when `XDG_DATA_HOME` is unset. Then sync every
supported harness:

```bash
harnesses prompts sync --check
harnesses prompts sync
```

`harnesses prompts sync omp --check --json` lists clashes in `targets[0].warnings`. A perfectly linked `models.md` still opens OMP's model picker. Rename the prompt, not the link.

For a Markdown harness, the whole prompt directory becomes one symlink to that
directory, so a template added through any harness shows up in all of them.
Gemini gets generated TOML commands, with `$ARGUMENTS` translated to `{{args}}`,
and its commands directory keeps nothing else. Whatever was there before is
backed up under the same XDG data tree first.

`getHarness("pi").promptTemplates` still lists every verified reusable prompt
location. `promptTemplateSyncTarget` is the single stable user destination the
sync owns for that harness. Formats, frontmatter and CLI limits are in the
[registry guide](https://harnesses.agntn.dev/guide/registry#prompt-templates).

### Skills

Skills live in `$XDG_DATA_HOME/agntn/skills/`, next to the prompts, one folder
with a `SKILL.md` per skill:

```bash
harnesses skills sync --check
harnesses skills sync
```

```ts
import { getAllHarnesses, syncSkills } from "@agntn/harnesses";

const report = syncSkills(getAllHarnesses(), true);
console.log(report.skills, report.targets);
```

Every harness's user skills directory becomes one symlink to that folder. That
includes `~/.claude/skills/`, `~/.agents/skills/` for Codex,
`~/.pi/agent/skills/` and the rest. A skill written through Claude is already
there when Pi looks.

Old setups with a symlink per skill get replaced without ceremony. A directory
with real skills gets backed up to `diverged/skills/` first. Already keep skills
in a dotfiles repo? Make the XDG folder a symlink to it. The sync leaves a
harness directory alone if the source points into it. Your only copy stays put.

`skillsSyncTarget` names the linked directory for each harness. Each harness
gets its own target, never a shared one. It's `null` for Copilot and Freebuff.
Neither has a user skills directory in the registry. It's also `null` for
OpenBot, but for another reason. OpenBot reads only `~/.agents/skills/`, Codex's
target. Syncing Codex already links it.

Hermes would happily unpack its whole catalog into your shared folder. So sync
leaves an empty `.no-bundled-skills` beside `skills/`, even on Windows.
Use `getHarness("hermes").resolve({ platform: "win32" }).skillsSyncTarget`
to see where, or `null` if `LOCALAPPDATA` isn't an absolute path.

## 🗺️ Harnesses

| ID               | Name                   | Project skills         |
| ---------------- | ---------------------- | ---------------------- |
| `antigravity`    | Google Antigravity CLI | `.agents/skills/`      |
| `claude`         | Anthropic Claude Code  | `.claude/skills/`      |
| `codex`          | OpenAI Codex CLI       | `.codex/skills/`       |
| `cursor`         | Cursor                 | `.cursor/skills/`      |
| `devin`          | Devin CLI              | `.devin/skills/`       |
| `droid`          | Factory Droid          | `.factory/skills/`     |
| `dsh`            | DeepSeek Harness       | `.dsh/skills/`         |
| `freebuff`       | Freebuff               | `.agents/skills/`      |
| `gemini`         | Google Gemini CLI      | `.gemini/skills/`      |
| `github-copilot` | GitHub Copilot         | `.github/skills/`      |
| `grok`           | xAI Grok CLI           | `.grok/skills/`        |
| `hermes`         | Hermes Agent           | `.hermes/skills/`      |
| `kilo`           | Kilo Code CLI          | `.kilo/skills/`        |
| `mastracode`     | Mastra Code            | `.mastracode/skills/`  |
| `mimo`           | MiMoCode               | `.mimocode/skills/`    |
| `omp`            | OMP (oh-my-pi)         | `.omp/skills/`         |
| `openbot`        | OpenBot                | none                   |
| `opencode`       | OpenCode CLI           | `.opencode/skills/`    |
| `prime-agent`    | Prime Agent            | `.prime/agent/skills/` |
| `pi`             | Pi Coding Agent        | `.pi/skills/`          |
| `qoder`          | Qoder CLI              | `.qoder/skills/`       |
| `vibe`           | Mistral Vibe           | `.vibe/skills/`        |

That's the project directory. Most of them also keep a copy under your home directory, and a few read someone else's skills folder on purpose. Sessions, hooks, audio, video, the whole sheet: [Harnesses](https://harnesses.agntn.dev/harnesses).

## 🤖 Agents

```bash
harnesses mcp
pi install npm:@agntn/harnesses
omp install @agntn/harnesses
```

```json
{
  "mcpServers": {
    "harnesses": { "command": "npx", "args": ["-y", "@agntn/harnesses", "mcp"] }
  }
}
```

Eleven tools, the same eleven on MCP, Pi, OMP and the AI SDK. `harnesses_detect`, `harnesses_info` and `harnesses_mcp_list` only read. `harnesses_run` is the one that can spend tokens. `tools` is required, so the model has to pick advisor or agent. What each call returns is on the [Agents page](https://harnesses.agntn.dev/guide/agents).

### AI SDK

Your AI SDK app gets all eleven harness tools with one import.

```bash
pnpm add @agntn/harnesses ai @ai-sdk/anthropic
```

```ts
import { anthropic } from "@ai-sdk/anthropic";
import { harnessesAiTools } from "@agntn/harnesses/ai";
import { generateText, isStepCount } from "ai";

const { text } = await generateText({
  model: anthropic("claude-sonnet-5-5"),
  tools: harnessesAiTools,
  stopWhen: isStepCount(5),
  prompt: "Which coding agents are installed here?",
});
```

`harnesses_detect`, `harnesses_info` and `harnesses_mcp_list` run without approval. The other eight wait for one, since nobody's sitting at a bare `generateText` loop to click yes. That's the right default when a run can spend someone else's tokens. Your `toolApproval` overrides it.

## 🚫 What this does not do

It does not install skills, drive a browser, or run a sandbox of its own. `invoke()` is the harness CLI plus process cleanup. The wide, thin agent list is [unagent](https://github.com/onmax/unagent).

## 🧩 Adding a harness

Want another? One class extending `Harness`, then `registerHarness`. `getHarness`, the CLI and the tools pick it up. How to write that class: [Custom harnesses](https://harnesses.agntn.dev/guide/custom).

## 🛠️ Development

```bash
pnpm install     # docs/ too: one workspace, one lockfile
pnpm lint        # builds first, then vp lint and vp fmt --check
pnpm lint:fix
pnpm typecheck
pnpm test:run
pnpm build       # obuild
pnpm run docs    # the Docus site; plain `pnpm docs` is a pnpm 12 builtin
```

## 💛 Thanks

Anthropic and OpenAI both run programs this package was built with. [Claude for Open Source](https://claude.com/contact-sales/claude-for-oss) and [Codex for Open Source](https://developers.openai.com/community/codex-for-oss). Thank you <3

## 📄 License

[MIT](./LICENSE)
