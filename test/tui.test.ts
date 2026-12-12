import { describe, expect, it } from "vite-plus/test";
import {
  renderToolCall,
  renderToolResult,
  sanitizeTerminalText,
  wrapCells,
} from "../extensions/shared/tui.ts";

const plainTheme = {};

describe("shared extension TUI", () => {
  it.each(["harnesses_run", "harnesses_models"] as const)("shows cancellation in %s", (name) => {
    const line = renderToolResult(
      {
        tool: name,
        result: {
          details: { id: "pi", aborted: true, timedOut: false, exitCode: null, models: [] },
        },
        isError: true,
        options: {},
      },
      plainTheme,
    );
    expect(line).toContain("aborted");
    expect(line).not.toContain("timed out");
  });

  it("marks an advisor answer with a tool call written as text", () => {
    const line = renderToolResult(
      {
        tool: "harnesses_run",
        result: { details: { id: "claude", exitCode: 0, timedOut: false, warning: "made up" } },
        isError: false,
        options: {},
      },
      plainTheme,
    );
    expect(line).toContain("exit 0");
    expect(line).toContain("tool call as text");
  });

  it("sanitizes external values before terminal rendering", () => {
    const escape = String.fromCodePoint(0x1b);
    const bell = String.fromCodePoint(0x07);
    const c1 = String.fromCodePoint(0x85);
    const lineSeparator = String.fromCodePoint(0x2028);
    const paragraphSeparator = String.fromCodePoint(0x2029);
    const bidiOverride = String.fromCodePoint(0x202e);
    const text = sanitizeTerminalText(
      `${escape}]8;;https://example.com${bell}open${escape}]8;;${bell} a${c1}b c${lineSeparator}d e${paragraphSeparator}f g${bidiOverride}h`,
    );

    expect(text).toBe("open a b c d e f g h");
    for (const control of [escape, bell, c1, lineSeparator, paragraphSeparator, bidiOverride]) {
      expect(text).not.toContain(control);
    }
  });

  it("keeps a harness prompt bounded in the call row", () => {
    const line = renderToolCall(
      {
        tool: "harnesses_run",
        args: { id: "pi", prompt: "x".repeat(500) },
        options: { executionStarted: true },
      },
      plainTheme,
    );

    expect(line).toContain("Harnesses Run pi");
    expect(line).toMatch(/…$/);
    expect(line.length).toBeLessThan(100);
  });

  it("summarizes detected harnesses without printing the full result", () => {
    const line = renderToolResult(
      {
        tool: "harnesses_detect",
        result: {
          details: {
            harnesses: [
              { id: "pi", installed: true },
              { id: "omp", installed: true },
              { id: "codex", installed: false },
            ],
          },
        },
        isError: false,
        options: {},
      },
      plainTheme,
    );

    expect(line).toBe("✓ (read) 2/3 installed");
  });

  it("summarizes harness info batches", () => {
    const call = renderToolCall(
      { tool: "harnesses_info", args: { id: ["pi", "omp"] }, options: { executionStarted: true } },
      plainTheme,
    );
    const result = renderToolResult(
      {
        tool: "harnesses_info",
        result: {
          details: [
            { id: "pi", name: "Pi" },
            { id: "omp", name: "OMP" },
          ],
        },
        isError: false,
        options: {},
      },
      plainTheme,
    );

    expect(call).toContain("Harnesses Info 2 harnesses");
    expect(result).toBe("✓ (read) 2 harnesses");
  });

  it("renders failures as terminal-safe status lines", () => {
    const line = renderToolResult(
      {
        tool: "harnesses_info",
        result: { details: { error: "Unknown\u001B[31m harness\nnope" } },
        isError: true,
        options: {},
      },
      plainTheme,
    );

    expect(line).toBe("✗ (failed) Unknown harness nope");
  });

  it("shows sanitized model-facing output only when expanded", () => {
    const result = {
      content: [{ type: "text", text: "first\u001B[31m line\nsecond line" }],
      details: { id: "pi", name: "Pi" },
    };
    const collapsed = renderToolResult(
      { tool: "harnesses_info", result: result, isError: false, options: {} },
      plainTheme,
    );
    const expanded = renderToolResult(
      { tool: "harnesses_info", result: result, isError: false, options: { expanded: true } },
      plainTheme,
    );

    expect(collapsed).toBe("✓ (read) pi · Pi");
    expect(expanded).toBe("✓ (read) pi · Pi\n  first line\n  second line");
  });

  it("keeps expanded single-line output up to the body limit", () => {
    const marker = "TAIL-MARKER";
    const expanded = renderToolResult(
      {
        tool: "harnesses_info",
        result: {
          content: [{ type: "text", text: `${"x".repeat(3000)}${marker}` }],
          details: { id: "pi", name: "Pi" },
        },
        isError: false,
        options: { expanded: true },
      },
      plainTheme,
    );

    expect(expanded).toContain(marker);
  });

  it("wraps expanded output to the viewport, keeping wide characters whole", () => {
    const expanded = renderToolResult(
      {
        tool: "harnesses_info",
        result: {
          content: [{ type: "text", text: "abcdef\n日本語x\n1\u{FE0F}\u{20E3}a\u{301}bc" }],
        },
        isError: false,
        options: { expanded: true, viewportWidth: 6 },
      },
      plainTheme,
    );

    expect(expanded).toBe(
      "✓ (read)\n  abcd\n  ef\n  日本\n  語x\n  1\u{FE0F}\u{20E3}a\u{301}b\n  c",
    );
  });

  it.each([
    [1, "a\n…\n…"],
    [2, "a\n日\n本"],
    [3, "  a\n  …\n  …"],
    [4, "  a\n  日\n  本"],
  ] as const)("fits expanded output in %i cells", (viewportWidth, body) => {
    const expanded = renderToolResult(
      {
        tool: "harnesses_info",
        result: { content: [{ type: "text", text: "a日本" }] },
        isError: false,
        options: { expanded: true, viewportWidth },
      },
      plainTheme,
    );

    expect(expanded).toBe(`✓ (read)\n${body}`);
  });

  it("counts an emoji with a skin tone as two cells", () => {
    expect(wrapCells("👍🏽👍🏽ab", 4)).toEqual(["👍🏽👍🏽", "ab"]);
  });

  it("carries colors over to the next row", () => {
    const red = "\u001B[31m";
    const reset = "\u001B[39m";
    expect(wrapCells(`${red}abcdef${reset}g`, 4)).toEqual([
      `${red}abcd\u001B[0m`,
      `${red}ef${reset}g`,
    ]);
  });

  it("stops reading content after the expanded body limit", () => {
    const content = [
      { text: "x".repeat(16001) },
      {
        get text(): string {
          throw new Error("Content beyond the limit was read");
        },
      },
    ];
    const expanded = renderToolResult(
      { tool: "harnesses_info", result: { content }, isError: false, options: { expanded: true } },
      plainTheme,
    );
    expect(expanded).toBe(`✓ (read)\n  ${"x".repeat(15999)}…`);
  });

  it.each([
    ["x".repeat(16000)],
    ["x".repeat(16000), ""],
    ["", "x".repeat(15999)],
    ["x".repeat(15998), "😀tail"],
    ["x".repeat(15998) + "😀tail"],
    ["", "", "first", "", "second"],
  ])("preserves joined preview boundaries for %#", (...texts) => {
    const joined = texts.join("\n");
    const whole = renderToolResult(
      {
        tool: "harnesses_info",
        result: { content: [{ text: joined }] },
        isError: false,
        options: { expanded: true },
      },
      plainTheme,
    );
    const split = renderToolResult(
      {
        tool: "harnesses_info",
        result: { content: texts.map((text) => ({ text })) },
        isError: false,
        options: { expanded: true },
      },
      plainTheme,
    );
    expect(split).toBe(whole);
    expect(split).not.toContain("�");
  });

  it("marks no-op mutations as unsuccessful", () => {
    const line = renderToolResult(
      {
        tool: "harnesses_mcp_remove",
        result: { details: { id: "pi", action: "noop" } },
        isError: false,
        options: {},
      },
      plainTheme,
    );

    expect(line).toBe("✗ (noop)");
  });
});
