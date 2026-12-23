import { describe, expect, it } from "vitest";
import { expandHome, globToRegExp, normalizeRequestedPath, pathAllowed } from "./plugin-remote-paths";

const globs = ["~/.claude/projects/**", "~/.codex/sessions/**"];

describe("remote path scoping", () => {
  it("expands ~ and resolves ..", () => {
    expect(expandHome("~", "/home/u")).toBe("/home/u");
    expect(expandHome("~/a", "/home/u")).toBe("/home/u/a");
    expect(expandHome("~other/a", "/home/u")).toBe("~other/a");
    expect(normalizeRequestedPath("~/.claude/projects/../../.ssh/id_rsa", "/home/u")).toBe("/home/u/.ssh/id_rsa");
    expect(normalizeRequestedPath("~/.claude/projects/", "/home/u")).toBe("/home/u/.claude/projects");
  });

  it("refuses relative paths and control characters", () => {
    expect(normalizeRequestedPath("relative/x", "/home/u")).toBeNull();
    expect(normalizeRequestedPath("/a\nb", "/home/u")).toBeNull();
    expect(normalizeRequestedPath("", "/home/u")).toBeNull();
  });

  it("matches the declared globs after ~ expansion", () => {
    expect(pathAllowed("/home/u/.claude/projects", globs, ["/home/u"])).toBe(true);
    expect(pathAllowed("/home/u/.claude/projects/p/s.jsonl", globs, ["/home/u"])).toBe(true);
    expect(pathAllowed("/home/u/.codex/sessions/2026/11/19/r.jsonl", globs, ["/home/u"])).toBe(true);
    expect(pathAllowed("/home/u/.claude/projects-evil/x", globs, ["/home/u"])).toBe(false);
    expect(pathAllowed("/home/u/.claude/settings.json", globs, ["/home/u"])).toBe(false);
    expect(pathAllowed("/home/u/.ssh/id_rsa", globs, ["/home/u"])).toBe(false);
    expect(pathAllowed("/home/other/.claude/projects/x", globs, ["/home/u"])).toBe(false);
    // A home directory reached through a link is judged by either name.
    expect(pathAllowed("/private/home/u/.claude/projects/x", globs, ["/home/u", "/private/home/u"])).toBe(true);
  });

  it("keeps * and ? inside one segment and escapes everything else", () => {
    expect(globToRegExp("/a/*.jsonl").test("/a/b.jsonl")).toBe(true);
    expect(globToRegExp("/a/*.jsonl").test("/a/b/c.jsonl")).toBe(false);
    expect(globToRegExp("/a/?.md").test("/a/x.md")).toBe(true);
    expect(globToRegExp("/a.b/x").test("/aXb/x")).toBe(false);
    expect(globToRegExp("/a/**/z").test("/a/b/c/z")).toBe(true);
  });
});
