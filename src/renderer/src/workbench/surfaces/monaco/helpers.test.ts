// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../monaco-setup", () => ({
  monaco: {
    languages: { CompletionItemKind: {} },
    MarkerSeverity: { Error: 8, Warning: 4, Info: 2, Hint: 1 },
    Range: class {},
    editor: { setModelMarkers: vi.fn() },
  },
}));

import { commitReviewTitle, outlineKindTag } from "./copy";
import {
  buildGitChangeTree,
  fuzzyScore,
  getBaseName,
  getGitBadge,
  getRelativePath,
  isPathWithinWorkspaceRoot,
  joinPosix,
  loadPersistedWorkspaceSession,
  makeTabId,
  normalizePath,
  savePersistedWorkspaceSession,
  serverLanguageFor,
  sortDirectoryEntries,
  sortGitChanges,
  splitGlobs,
} from "./helpers";
import type { OpenTab } from "./types";

let storageMap: Map<string, string>;

beforeEach(() => {
  storageMap = new Map<string, string>();
  const mockStorage: Storage = {
    get length() {
      return storageMap.size;
    },
    clear() {
      storageMap.clear();
    },
    getItem(key: string) {
      return storageMap.has(key) ? storageMap.get(key)! : null;
    },
    key(index: number) {
      return [...storageMap.keys()][index] ?? null;
    },
    removeItem(key: string) {
      storageMap.delete(key);
    },
    setItem(key: string, value: string) {
      storageMap.set(key, String(value));
    },
  };
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: mockStorage,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("monaco/helpers", () => {
  it("normalizes and joins POSIX paths and computes relative paths safely", () => {
    expect(normalizePath("/repo/src///")).toBe("/repo/src");
    expect(normalizePath("/")).toBe("/");
    expect(getBaseName("/repo/src/index.ts")).toBe("index.ts");
    expect(getRelativePath("/repo/src/a.ts", "/repo")).toBe("src/a.ts");
    expect(getRelativePath("/other/b.ts", "/repo")).toBe("/other/b.ts");
    expect(joinPosix("/repo/", "/src/index.ts")).toBe("/src/index.ts");
    expect(joinPosix("/repo/", "src/index.ts")).toBe("/repo/src/index.ts");
    expect(isPathWithinWorkspaceRoot("/repo/src", "/repo")).toBe(true);
    expect(isPathWithinWorkspaceRoot("/repo-other/src", "/repo")).toBe(false);
  });

  it("constructs stable tab ids across source, working-tree diff, and revision diff modes", () => {
    expect(makeTabId("/repo/a.ts", "source", undefined, undefined, "host-1")).toBe("host-1::/repo/a.ts");
    expect(makeTabId("/repo/a.ts", "diff", undefined, undefined, "host-1")).toBe("host-1::/repo/a.ts::working-tree");
    expect(makeTabId("/repo/a.ts", "diff", "1234567890abcdef", undefined, "host-1")).toBe("host-1::/repo/a.ts@1234567890");
    expect(makeTabId("/repo/a.ts", "diff", "abcdef1234567890", "1111222233334444", "host-1")).toBe(
      "host-1::/repo/a.ts@11112222..abcdef12",
    );
  });

  it("sorts directory entries with folders first, filtering .DS_Store and placing dotfiles last", () => {
    const entries = sortDirectoryEntries([
      { name: ".DS_Store", path: "/repo/.DS_Store", kind: "file", symbolicLink: false, size: 0 },
      { name: "b.ts", path: "/repo/b.ts", kind: "file", symbolicLink: false, size: 10 },
      { name: ".env", path: "/repo/.env", kind: "file", symbolicLink: false, size: 4 },
      { name: "src", path: "/repo/src", kind: "directory", symbolicLink: false, size: 0 },
      { name: ".git", path: "/repo/.git", kind: "directory", symbolicLink: false, size: 0 },
    ]);
    expect(entries.map((entry) => entry.name)).toEqual(["src", ".git", "b.ts", ".env"]);
  });

  it("builds compacted git change trees and sorts by status", () => {
    const changes = [
      { path: "src/deep/nested/fileB.ts", indexStatus: "?", worktreeStatus: "?", staged: false },
      { path: "src/deep/nested/fileA.ts", indexStatus: " ", worktreeStatus: "M", staged: false },
      { path: "README.md", indexStatus: " ", worktreeStatus: "D", staged: false },
    ];
    expect(getGitBadge(changes[0], "unstaged")).toEqual({ code: "?", tone: "untracked" });
    expect(getGitBadge(changes[1], "unstaged")).toEqual({ code: "M", tone: "mod" });
    expect(getGitBadge(changes[2], "unstaged")).toEqual({ code: "D", tone: "del" });

    expect(sortGitChanges(changes, "status", "unstaged").map((c) => c.path)).toEqual([
      "src/deep/nested/fileA.ts",
      "README.md",
      "src/deep/nested/fileB.ts",
    ]);

    const tree = buildGitChangeTree(changes, "name", "unstaged");
    expect(tree[0]).toMatchObject({
      kind: "dir",
      name: "src/deep/nested",
      fileCount: 2,
    });
    expect(tree[1]).toMatchObject({ kind: "file", name: "README.md" });
  });

  it("scores fuzzy matches and maps server languages and globs", () => {
    expect(fuzzyScore("index.ts", "src/index.ts")).toBeGreaterThan(fuzzyScore("index.ts", "src/index-test.ts"));
    expect(fuzzyScore("xyz", "src/index.ts")).toBe(-1);
    expect(serverLanguageFor("typescriptreact")).toBe("typescript");
    expect(serverLanguageFor("objective-cpp")).toBe("cpp");
    expect(splitGlobs("*.ts, src/ , ")).toEqual(["*.ts", "src/"]);
    expect(commitReviewTitle("en", "1234567890", "abcdef0123")).toBe("Review abcdef0..1234567");
    expect(commitReviewTitle("zh-CN", "1234567890")).toBe("审阅 12345678");
    expect(outlineKindTag("function")).toBe("fn");
  });

  it("persists and reloads scoped workspace sessions cleanly", () => {
    const tabs: OpenTab[] = [
      {
        id: "local::/repo/src/app.ts",
        kind: "file",
        hostId: "local",
        path: "/repo/src/app.ts",
        name: "app.ts",
        language: "typescript",
        mode: "source",
        content: "",
        savedContent: "",
        originalContent: "",
        dirty: false,
        loading: false,
        sourceLoaded: true,
        diffLoaded: false,
      },
    ];
    const views = new Map([["local::/repo/src/app.ts", { lineNumber: 12, column: 4, scrollTop: 180 }]]);
    savePersistedWorkspaceSession("local", "/repo", tabs, "local::/repo/src/app.ts", { "/repo/src": true, "/outside": true }, "git", views);

    const restored = loadPersistedWorkspaceSession("local", "/repo");
    expect(restored).toEqual({
      tabs: [
        {
          kind: "file",
          path: "/repo/src/app.ts",
          mode: "source",
          repositoryPath: undefined,
          originalRelativePath: undefined,
          viewState: { lineNumber: 12, column: 4, scrollTop: 180 },
        },
      ],
      activeIndex: 0,
      expandedDirs: ["/repo/src"],
      sidebarView: "git",
    });
  });
});
