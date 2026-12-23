import { describe, expect, it } from "vitest";
import {
  branchFromTask,
  checkBranchName,
  normalizeSharedDirectory,
  resolveWorktreeLaunchMode,
  sanitizeWorktreeRepoSettings,
  summarizeInitialPrompt,
  worktreeLeafFromTask,
} from "./worktrees";

describe("branch names from a task name", () => {
  it("keeps letters and digits of any language, and turns other runs into one dash, as Orca does", () => {
    expect(branchFromTask("Fix login bug")).toBe("moshi/Fix-login-bug");
    expect(branchFromTask("  修复 登录：问题  ")).toBe("moshi/修复-登录-问题");
    expect(branchFromTask("feat/new  sidebar")).toBe("moshi/feat/new-sidebar");
    expect(branchFromTask("..hidden..name..")).toBe("moshi/hidden.name");
    expect(branchFromTask("release.lock")).toBe("moshi/release");
    expect(branchFromTask("a//b///c")).toBe("moshi/a/b/c");
  });

  it("gives nothing when no usable character is left", () => {
    expect(branchFromTask("")).toBeUndefined();
    expect(branchFromTask("!!! ///  ")).toBeUndefined();
    expect(branchFromTask("...")).toBeUndefined();
  });

  it("caps the task part at 48 characters without a trailing dash", () => {
    const branch = branchFromTask(`${"a".repeat(47)} tail`)!;
    expect(branch).toBe(`moshi/${"a".repeat(47)}`);
    expect([...branchFromTask("长".repeat(60))!.slice("moshi/".length)]).toHaveLength(48);
  });

  it("names the worktree folder with one safe segment", () => {
    expect(worktreeLeafFromTask("feat/new sidebar")).toBe("feat-new-sidebar");
    expect(worktreeLeafFromTask("登录 bug")).toBe("登录-bug");
    expect(worktreeLeafFromTask("///")).toBeUndefined();
  });
});

describe("checkBranchName", () => {
  it("follows git check-ref-format's rules for a branch", () => {
    expect(checkBranchName("feature/login")).toBeUndefined();
    expect(checkBranchName("修复/登录")).toBeUndefined();
    for (const bad of ["", "has space", "a..b", "-lead", "trail.", "a/.hidden", "x.lock", "a//b", "/a", "a/", "a@{1}", "@", "q?", "c:d", "t~1", "s^2", "a*b", "a[b", "a\\b"]) {
      expect(checkBranchName(bad), bad).toBeDefined();
    }
  });
});

describe("shared directories", () => {
  it("are repository-relative, normalized, and never leave the checkout", () => {
    expect(normalizeSharedDirectory("./node_modules/")).toBe("node_modules");
    expect(normalizeSharedDirectory("packages\\app\\.cache")).toBe("packages/app/.cache");
    for (const bad of ["/abs", "C:/x", "../up", "a/../b", "a/./b", ".git", "sub/.GIT/x", "", "  ", "a\nb"]) {
      expect(normalizeSharedDirectory(bad), JSON.stringify(bad)).toBeUndefined();
    }
  });

  it("settings keep each directory once and a bounded script", () => {
    expect(sanitizeWorktreeRepoSettings({ sharedDirectories: ["node_modules", "./node_modules", "../x", 3], setupScript: "pnpm install\r\n" }))
      .toEqual({ sharedDirectories: ["node_modules"], setupScript: "pnpm install\n" });
    expect(sanitizeWorktreeRepoSettings({ setupScript: "   " })).toEqual({ sharedDirectories: [] });
    expect(() => sanitizeWorktreeRepoSettings({ setupScript: "x".repeat(70_000) })).toThrow("太长");
  });

  it("normalizes launchMode to only explicit overrides and resolves against the global toggle", () => {
    expect(sanitizeWorktreeRepoSettings({ launchMode: "worktree" })).toEqual({ sharedDirectories: [], launchMode: "worktree" });
    expect(sanitizeWorktreeRepoSettings({ launchMode: "direct" })).toEqual({ sharedDirectories: [], launchMode: "direct" });
    for (const ignored of ["inherit", "other", "", 1, null, undefined]) {
      expect(sanitizeWorktreeRepoSettings({ launchMode: ignored })).toEqual({ sharedDirectories: [] });
    }
    expect(resolveWorktreeLaunchMode(false)).toBe(false);
    expect(resolveWorktreeLaunchMode(true)).toBe(true);
    expect(resolveWorktreeLaunchMode(false, "inherit")).toBe(false);
    expect(resolveWorktreeLaunchMode(true, "inherit")).toBe(true);
    expect(resolveWorktreeLaunchMode(false, "worktree")).toBe(true);
    expect(resolveWorktreeLaunchMode(true, "worktree")).toBe(true);
    expect(resolveWorktreeLaunchMode(false, "direct")).toBe(false);
    expect(resolveWorktreeLaunchMode(true, "direct")).toBe(false);
  });
});

describe("summarizeInitialPrompt", () => {
  it("strips image paths, collapses whitespace, prefers first-sentence cutoff, and falls back when empty", () => {
    expect(summarizeInitialPrompt("修复登录超时问题\n/var/folders/v1/moshi-hub-images-501/img.png")).toBe("修复登录超时问题");
    expect(summarizeInitialPrompt("   ", "task fallback")).toBe("task fallback");
    expect(summarizeInitialPrompt("   ")).toBeUndefined();
    const firstSentence = "把侧边栏长期没有会话的空工作树在视图设置里折叠起来。";
    const longPrompt = `${firstSentence}${"这里是一段非常长的补充说明内容，用来触发首句截断规则。".repeat(6)}`;
    expect(summarizeInitialPrompt(longPrompt)).toBe(firstSentence);
    const noPunctuation = "a".repeat(150);
    const truncated = summarizeInitialPrompt(noPunctuation)!;
    expect([...truncated]).toHaveLength(120);
    expect(truncated.endsWith("…")).toBe(true);
  });
});
