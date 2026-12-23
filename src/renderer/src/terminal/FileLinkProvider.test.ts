import { describe, expect, it, vi } from "vitest";
import headless from "@xterm/headless";
import type { ILink, Terminal } from "@xterm/xterm";
import { FileLinkProvider } from "./FileLinkProvider";
import { modernUnicodeWidths } from "../../../shared/unicode-widths";

async function terminalWith(text: string, columns = 60): Promise<Terminal> {
  const terminal = new headless.Terminal({ cols: columns, rows: 6, allowProposedApi: true });
  terminal.unicode.register(modernUnicodeWidths);
  terminal.unicode.activeVersion = modernUnicodeWidths.version;
  await new Promise<void>((resolve) => terminal.write(text, resolve));
  return terminal as unknown as Terminal;
}

function links(provider: FileLinkProvider, line: number): Promise<ILink[] | undefined> {
  return new Promise((resolve) => provider.provideLinks(line, resolve));
}

const click = (meta: boolean): MouseEvent => ({ button: 0, metaKey: meta, preventDefault: vi.fn() }) as unknown as MouseEvent;

describe("terminal file links", () => {
  it("links a path with its line and column once the host finds the file, and opens it with plain click or ⌘", async () => {
    const terminal = await terminalWith("error at src/app.ts:42:7 and src/gone.ts:1\r\n");
    const resolve = vi.fn(async (paths: string[]) =>
      Object.fromEntries(paths.filter((path) => path === "src/app.ts").map((path) => [path, "/repo/src/app.ts"])));
    const open = vi.fn();
    const provider = new FileLinkProvider(terminal, resolve, () => "/repo", open);
    const found = await links(provider, 1);
    expect(resolve).toHaveBeenCalledWith(expect.arrayContaining(["src/app.ts", "src/gone.ts"]), "/repo");
    expect(found).toHaveLength(1);
    expect(found![0].text).toBe("src/app.ts:42:7");
    expect(found![0].range).toEqual({ start: { x: 10, y: 1 }, end: { x: 24, y: 1 } });
    found![0].activate(click(false), found![0].text);
    expect(open).toHaveBeenCalledTimes(1);
    found![0].activate(click(true), found![0].text);
    expect(open).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenCalledWith({ absolutePath: "/repo/src/app.ts", line: 42, column: 7 });
    terminal.hasSelection = () => true;
    found![0].activate(click(false), found![0].text);
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("follows a path wrapped onto the next row", async () => {
    const terminal = await terminalWith("see packages/core/src/deeply/nested/file.ts:9 now", 30);
    const provider = new FileLinkProvider(terminal, async (paths) =>
      Object.fromEntries(paths.map((path) => [path, `/r/${path}`])), () => "/r", vi.fn());
    const second = await links(provider, 2);
    expect(second?.[0]?.text).toBe("packages/core/src/deeply/nested/file.ts:9");
    expect(second?.[0]?.range.start.y).toBe(1);
    expect(second?.[0]?.range.end.y).toBe(2);
  });

  it.each([
    ["态写入， 并在 ", "src/renderer/src/session/sidebar-view.css", "", 14],
    ["中文，。」「：", "src/session/SidebarViewSettingsPopover.tsx", "。", 14],
    ["中文，。」「：", "src/renderer/src/session/sidebar-view.css", "，", 14],
    ["打开「", "src/session/SidebarViewSettingsPopover.tsx", "」。", 6],
  ])("maps CJK cells to the exact path range: %s%s%s", async (prefix, path, suffix, startColumn) => {
    const terminal = await terminalWith(`${prefix}${path}${suffix}`, 100);
    const provider = new FileLinkProvider(terminal, async () => ({ [path]: `/repo/${path}` }), () => "/repo", vi.fn());
    try {
      const found = await links(provider, 1);
      expect(found).toHaveLength(1);
      expect(found![0].text).toBe(path);
      expect(found![0].range).toEqual({
        start: { x: startColumn + 1, y: 1 },
        end: { x: startColumn + path.length, y: 1 },
      });
      const line = terminal.buffer.active.getLine(0)!;
      const { start, end } = found![0].range;
      expect(line.getCell(start.x - 1)?.getChars()).toBe("s");
      expect(line.translateToString(true, start.x - 1, end.x)).toBe(path);
    } finally {
      terminal.dispose();
    }
  });

  it("asks the host once for the same path within a while", async () => {
    const terminal = await terminalWith("a/b.ts\r\na/b.ts\r\n");
    const resolve = vi.fn(async () => ({ "a/b.ts": "/x/a/b.ts" }));
    const provider = new FileLinkProvider(terminal, resolve, () => "/x", vi.fn());
    await links(provider, 1);
    await links(provider, 2);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("gives nothing for a line without paths, without asking the host", async () => {
    const terminal = await terminalWith("just words here\r\n");
    const resolve = vi.fn(async () => ({}));
    const provider = new FileLinkProvider(terminal, resolve, () => "/x", vi.fn());
    expect(await links(provider, 1)).toBeUndefined();
    expect(resolve).not.toHaveBeenCalled();
  });
  it("retries unresolved paths after three seconds, expires relative paths after two, and retains rooted paths for thirty", async () => {
    const terminal = await terminalWith("docs/new.html docs/old.md /repo/abs.md", 80);
    vi.useFakeTimers();
    try {
      let exists = false;
      const resolve = vi.fn(async (paths: string[]) => {
        const result: Record<string, string> = {};
        if (paths.includes("docs/old.md")) result["docs/old.md"] = "/repo/docs/old.md";
        if (paths.includes("/repo/abs.md")) result["/repo/abs.md"] = "/repo/abs.md";
        if (exists && paths.includes("docs/new.html")) result["docs/new.html"] = "/repo/docs/new.html";
        return result;
      });
      const provider = new FileLinkProvider(terminal, resolve, () => "/repo", vi.fn());
      expect(await links(provider, 1)).toHaveLength(2);
      exists = true;

      // Relative path expires after 2s so `cd` without OSC 7 re-probes promptly.
      vi.advanceTimersByTime(1_999);
      expect(await links(provider, 1)).toHaveLength(2);
      expect(resolve).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(1);
      expect(await links(provider, 1)).toHaveLength(2);
      expect(resolve).toHaveBeenLastCalledWith(["docs/old.md"], "/repo");

      // Unresolved negative entry expires at 3s.
      vi.advanceTimersByTime(1_000);
      expect(await links(provider, 1)).toHaveLength(3);
      expect(resolve).toHaveBeenLastCalledWith(["docs/new.html"], "/repo");

      // Absolute path remains cached until 30s.
      vi.advanceTimersByTime(26_999);
      await links(provider, 1);
      expect(resolve.mock.calls.at(-1)?.[0]).not.toContain("/repo/abs.md");

      vi.advanceTimersByTime(1);
      await links(provider, 1);
      expect(resolve.mock.calls.at(-1)?.[0]).toContain("/repo/abs.md");
    } finally {
      vi.useRealTimers();
    }
  });

  it("joins TUI hard-wrapped file paths with continuation indent and excludes indent from clickable ranges", async () => {
    const line1 =
      "  已将前面两轮调研与渐进式重构规划整合成文档：~/.gemini/antigravity-cli/brain/00000000-0000-4000-8000-000000000001/sample-mig";
    const line2 = "  ration-plan.md。现在启动 Codex";
    const fullPath =
      "~/.gemini/antigravity-cli/brain/00000000-0000-4000-8000-000000000001/sample-migration-plan.md";
    const absPath =
      "/Users/tester/.gemini/antigravity-cli/brain/00000000-0000-4000-8000-000000000001/sample-migration-plan.md";
    // Line 1 display width is 2 + 44 + 79 = 125 columns.
    const terminal = await terminalWith(`${line1}\r\n${line2}`, 125);
    const open = vi.fn();
    const provider = new FileLinkProvider(
      terminal,
      async (paths): Promise<Record<string, string>> => (paths.includes(fullPath) ? { [fullPath]: absPath } : {}),
      () => "/repo",
      open,
    );
    try {
      const row1 = await links(provider, 1);
      const row2 = await links(provider, 2);

      expect(row1).toHaveLength(1);
      expect(row1![0].text).toBe(fullPath);
      expect(row1![0].range).toEqual({
        start: { x: 47, y: 1 },
        end: { x: 125, y: 1 },
      });

      expect(row2).toHaveLength(1);
      expect(row2![0].text).toBe(fullPath);
      // Columns 1..2 are the 2-space indent; path continuation is columns 3..16.
      expect(row2![0].range).toEqual({
        start: { x: 3, y: 2 },
        end: { x: 16, y: 2 },
      });

      row2![0].activate(click(false), row2![0].text);
      expect(open).toHaveBeenCalledWith({ absolutePath: absPath });
    } finally {
      terminal.dispose();
    }
  });

  it("keeps unjoined file paths working when followed by unrelated text on the next line", async () => {
    const terminal = await terminalWith("see src/app.ts\r\nNext", 14);
    const provider = new FileLinkProvider(
      terminal,
      async (paths): Promise<Record<string, string>> => (paths.includes("src/app.ts") ? { "src/app.ts": "/repo/src/app.ts" } : {}),
      () => "/repo",
      vi.fn(),
    );
    try {
      const row1 = await links(provider, 1);
      const row2 = await links(provider, 2);
      expect(row1).toHaveLength(1);
      expect(row1![0].text).toBe("src/app.ts");
      expect(row2).toBeUndefined();
    } finally {
      terminal.dispose();
    }
  });

  it("handles hard-wrapped paths broken at parentheses, backslashes, or CJK characters", async () => {
    const terminal = await terminalWith("app/(\r\nshop)/[id]/page.tsx", 5);
    const provider = new FileLinkProvider(
      terminal,
      async (paths): Promise<Record<string, string>> =>
        paths.includes("app/(shop)/[id]/page.tsx")
          ? { "app/(shop)/[id]/page.tsx": "/repo/app/(shop)/[id]/page.tsx" }
          : {},
      () => "/repo",
      vi.fn(),
    );
    try {
      const row1 = await links(provider, 1);
      const row2 = await links(provider, 2);
      expect(row1?.[0]?.text).toBe("app/(shop)/[id]/page.tsx");
      expect(row2?.[0]?.text).toBe("app/(shop)/[id]/page.tsx");
    } finally {
      terminal.dispose();
    }
  });

  it("discards stale async results when the terminal resizes or repaints before resolution", async () => {
    const terminal = await terminalWith("open src/a.ts:42", 40);
    let resolveLookup!: (value: Record<string, string>) => void;
    const provider = new FileLinkProvider(
      terminal,
      () => new Promise<Record<string, string>>((resolve) => {
        resolveLookup = resolve;
      }),
      () => "/repo",
      vi.fn(),
    );
    try {
      const pending = links(provider, 1);
      // Narrow and overwrite the line before the async host probe finishes.
      terminal.resize(12, 6);
      await new Promise<void>((resolve) => terminal.write("\r\x1b[2Knew", resolve));
      resolveLookup({ "src/a.ts": "/repo/src/a.ts" });
      expect(await pending).toBeUndefined();
    } finally {
      terminal.dispose();
    }
  });

  it("clamps alternate-buffer reads to visible terminal.cols after narrowing", async () => {
    const terminal = await terminalWith("\x1b[?1049hopen src/very-long-file.ts", 40);
    const provider = new FileLinkProvider(
      terminal,
      async (paths) => Object.fromEntries(paths.map((p) => [p, `/repo/${p}`])),
      () => "/repo",
      vi.fn(),
    );
    try {
      terminal.resize(14, 6);
      const found = await links(provider, 1);
      if (found) {
        for (const link of found) {
          expect(link.range.end.x).toBeLessThanOrEqual(14);
        }
      }
      expect(found?.[0]?.text).not.toContain("file.ts");
    } finally {
      terminal.dispose();
    }
  });

  it("prioritizes explicit and spaced paths before capping dense lines", async () => {
    const noise = Array.from({ length: 30 }, (_, i) => `word${i}.tmp`).join(" ");
    const terminal = await terminalWith(`${noise} "/tmp/My Folder/target.ts"`, 400);
    const provider = new FileLinkProvider(
      terminal,
      async (paths): Promise<Record<string, string>> =>
        paths.includes("/tmp/My Folder/target.ts")
          ? { "/tmp/My Folder/target.ts": "/tmp/My Folder/target.ts" }
          : {},
      () => "/repo",
      vi.fn(),
    );
    try {
      const found = await links(provider, 1);
      expect(found).toHaveLength(1);
      expect(found![0].text).toBe("/tmp/My Folder/target.ts");
    } finally {
      terminal.dispose();
    }
  });

});
