import { access, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  findDefaultConfigPath, listInstalledFontSuggestions, parseGhosttyConfig,
  parseKittyConfig, parseWarpYamlTheme, readWarpThemesFromDefaultDir,
} from "./config-import";

const { home } = vi.hoisted(() => ({ home: "/fixture-home" }));
vi.mock("node:os", () => ({ homedir: () => home }));
vi.mock("node:fs/promises", () => ({ access: vi.fn(), readdir: vi.fn(), readFile: vi.fn() }));

describe("terminal config importers", () => {
  it("parses Ghostty font, cursor, opacity, padding, and palette colors", () => {
    const config = parseGhosttyConfig(`
      # comment
      font-family = JetBrains Mono
      font-size = 15
      cursor-style = bar
      cursor-style-blink = false
      background-opacity = 0.85
      window-padding-x = 16
      window-padding-y = 10
      background = #1a1b26
      foreground = c0caf5
      cursor-color = #7aa2f7
      palette = 0=#15161e
      palette = 1=#f7768e
    `, "/tmp/ghostty/config");

    expect(config.fontFamily).toBe("JetBrains Mono");
    expect(config.fontSize).toBe(15);
    expect(config.cursorStyle).toBe("bar");
    expect(config.cursorBlink).toBe(false);
    expect(config.backgroundOpacity).toBe(0.85);
    expect(config.paddingX).toBe(16);
    expect(config.paddingY).toBe(10);
    expect(config.theme).toMatchObject({
      id: "custom-ghostty",
      mode: "dark",
      colors: {
        background: "#1a1b26",
        foreground: "#c0caf5",
        cursor: "#7aa2f7",
        black: "#15161e",
        red: "#f7768e",
      },
    });
  });

  it("parses Kitty typography, padding, and ANSI colors", () => {
    const config = parseKittyConfig(`
      font_family      Fira Code
      font_size        14.4
      cursor_shape     underline
      cursor_blink_interval 0
      window_padding_width 8 14
      background       #fdf6e3
      foreground       #5c6a72
      color2           #8da101
    `, "/tmp/kitty/kitty.conf");

    expect(config.fontFamily).toBe("Fira Code");
    expect(config.fontSize).toBe(14);
    expect(config.cursorStyle).toBe("underline");
    expect(config.cursorBlink).toBe(false);
    expect(config.paddingY).toBe(8);
    expect(config.paddingX).toBe(14);
    expect(config.theme).toMatchObject({
      id: "custom-kitty",
      mode: "light",
      colors: {
        background: "#fdf6e3",
        foreground: "#5c6a72",
        green: "#8da101",
      },
    });
  });

  it("parses Warp YAML themes including normal and bright palettes", () => {
    const theme = parseWarpYamlTheme(`
name: Midnight Ocean
details: darker
background: '#0f172a'
foreground: '#e2e8f0'
accent: '#38bdf8'
terminal_colors:
  normal:
    black: '#1e293b'
    red: '#f87171'
  bright:
    white: '#f8fafc'
    `, "midnight-ocean.yaml");

    expect(theme).toMatchObject({
      id: "custom-midnight-ocean",
      name: "Midnight Ocean",
      mode: "dark",
      colors: {
        background: "#0f172a",
        foreground: "#e2e8f0",
        cursor: "#38bdf8",
        black: "#1e293b",
        red: "#f87171",
        brightWhite: "#f8fafc",
      },
    });
  });
});

describe("terminal config discovery", () => {
  beforeEach(() => vi.resetAllMocks());

  it("prefers XDG Ghostty config, falls back to Application Support, and finds Kitty separately", async () => {
    const primary = join(home, ".config", "ghostty", "config");
    const fallback = join(home, "Library", "Application Support", "com.mitchellh.ghostty", "config");
    const kitty = join(home, ".config", "kitty", "kitty.conf");
    const probe = vi.mocked(access).mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("missing")).mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("missing"));
    await expect(findDefaultConfigPath("ghostty")).resolves.toBe(primary);
    await expect(findDefaultConfigPath("ghostty")).resolves.toBe(fallback);
    await expect(findDefaultConfigPath("kitty")).resolves.toBe(kitty);
    await expect(findDefaultConfigPath("kitty")).resolves.toBeUndefined();
    expect(probe.mock.calls.map(([path]) => path)).toEqual([primary, primary, fallback, kitty, kitty]);
  });

  it("loads both Warp directories, keeping the first copy of a theme and skipping broken entries", async () => {
    const first = join(home, ".warp", "themes");
    const second = join(home, ".local", "share", "warp-terminal", "themes");
    vi.mocked(readdir).mockImplementation(async (dir) => (dir === first
      ? ["notes.txt", "unreadable.yaml", "empty.yaml", "night.YAML"]
      : ["duplicate.yml", "Daylight.yml"]) as never);
    const read = vi.mocked(readFile).mockImplementation(async (path) => {
      switch (path) {
        case join(first, "unreadable.yaml"): throw new Error("permission denied");
        case join(first, "empty.yaml"): return "name: Empty";
        case join(first, "night.YAML"): return "name: Night\nbackground: '#111'";
        case join(second, "duplicate.yml"): return "name: Night\nbackground: '#222'";
        case join(second, "Daylight.yml"): return "details: lighter\nforeground: '0x010203'";
        default: throw new Error(`Unexpected file: ${String(path)}`);
      }
    });

    await expect(readWarpThemesFromDefaultDir()).resolves.toEqual([
      { id: "custom-night", name: "Night", mode: "dark", colors: { background: "#111111" } },
      { id: "custom-daylight", name: "Daylight", mode: "light", colors: { foreground: "#010203" } },
    ]);
    expect(read).not.toHaveBeenCalledWith(join(first, "notes.txt"), "utf8");
    vi.mocked(readdir).mockRejectedValueOnce(new Error("directory absent")).mockResolvedValueOnce([]);
    await expect(readWarpThemesFromDefaultDir()).resolves.toEqual([]);
  });

  it("normalizes and deduplicates installed fonts and limits monospace suggestions to suitable names", async () => {
    vi.mocked(readdir).mockRejectedValueOnce(new Error("no user fonts"))
      .mockResolvedValueOnce(["Fira Code-Bold.ttf", "Fira Code-Italic.otf",
        "AcmeMono-Regular.TTC", "DisplayFace-Regular.otf", "a.ttf", "unrelated.txt"] as never);
    const { ui, mono } = await listInstalledFontSuggestions();
    expect(ui).toEqual(expect.arrayContaining(["Geist", "Fira Code", "Acme Mono", "Display Face"]));
    expect(ui.filter((name) => name === "Fira Code")).toHaveLength(1);
    expect(ui).not.toContain("a");
    expect(ui).not.toContain("unrelated");
    expect(mono).toEqual(expect.arrayContaining(["Fira Code", "Acme Mono"]));
    expect(mono).not.toContain("Display Face");
    expect(readdir).toHaveBeenNthCalledWith(1, join(home, "Library", "Fonts"));
    expect(readdir).toHaveBeenNthCalledWith(2, "/Library/Fonts");
  });
});

it("keeps valid terminal preferences when later entries are out of range", () => {
  const ghostty = parseGhosttyConfig(`
    font-family = "First Font"
    font-family = fallback
    font-size = 36
    font-size = 37
    cursor-style = block
    cursor-style = invalid
    background-opacity = 0.1
    window-padding-x = 12.6,1
    window-padding-y = -1
    selection-background = #AbC
    foreground = 0x112233
    palette = 16=#AABBCC
  `, "/fixture/ghostty");
  expect(ghostty).toEqual({
    sourcePath: "/fixture/ghostty", fontFamily: "First Font", fontSize: 36,
    cursorStyle: "block", paddingX: 13,
    theme: { id: "custom-ghostty", name: "Ghostty Imported", mode: "dark",
      colors: { selectionBackground: "#aabbcc", foreground: "#112233" } },
    summary: ["Font: First Font", "Size: 36px", "Cursor: block", "Colors: 2"],
  });

  const kitty = parseKittyConfig(`
    font_family auto
    cursor_shape beam
    cursor_blink_interval -1
    background_opacity 0.83
    window_padding_width 200
    selection_background #123
    cursor #456
    color25 #abcdef
  `, "/fixture/kitty");
  expect(kitty).toMatchObject({
    cursorStyle: "bar", cursorBlink: true, backgroundOpacity: 0.85, paddingX: 128, paddingY: 128,
    theme: { colors: { selectionBackground: "#112233", cursor: "#445566" } },
  });
  expect(kitty).not.toHaveProperty("fontFamily");
  expect(Object.keys(kitty.theme!.colors)).toHaveLength(2);
});
