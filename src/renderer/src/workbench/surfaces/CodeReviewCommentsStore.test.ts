// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addReviewComment,
  buildLocalReviewBatchPrompt,
  buildPrReviewChecklistMarkdown,
  detectChangedReviewComments,
  getReviewCommentsStorageKey,
  loadReviewComments,
  markReviewCommentsStatus,
  removeReviewComment,
  saveReviewComments,
  subscribeReviewComments,
  updateReviewComment,
  type LocalReviewComment,
} from "./CodeReviewCommentsStore";

describe("CodeReviewCommentsStore", () => {
  const hostId = "host-local";
  const repoPath = "/Users/dev/project/";
  const store = new Map<string, string>();

  beforeEach(() => {
    store.clear();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("normalizes storage keys and persists CRUD + status transitions", () => {
    const key = getReviewCommentsStorageKey(hostId, repoPath);
    expect(key).toBe("moshi-hub.code-review-comments.v1::host-local::/Users/dev/project");

    const listener = vi.fn();
    const unsub = subscribeReviewComments(hostId, repoPath, listener);

    const { created: first } = addReviewComment(hostId, repoPath, {
      relativePath: "src/app.ts",
      side: "modified",
      startLine: 18,
      endLine: 12, // reversed intentionally to verify normalization
      codeSnippet: "const x = compute();",
      body: "  Handle null result  ",
    });

    expect(first.startLine).toBe(12);
    expect(first.endLine).toBe(18);
    expect(first.body).toBe("Handle null result");
    expect(first.status).toBe("pending");
    expect(loadReviewComments(hostId, "/Users/dev/project")).toHaveLength(1);
    expect(listener).toHaveBeenCalledTimes(1);

    const { created: second } = addReviewComment(hostId, repoPath, {
      relativePath: "src/utils.ts",
      side: "original",
      startLine: 5,
      endLine: 5,
      codeSnippet: "return oldVal;",
      body: "Keep fallback behavior",
    });

    const edited = updateReviewComment(hostId, repoPath, first.id, {
      body: "Guard against null and empty arrays",
    });
    expect(edited.find((c) => c.id === first.id)?.body).toBe("Guard against null and empty arrays");

    const markedSent = markReviewCommentsStatus(hostId, repoPath, [first.id, second.id], "filled");
    expect(markedSent.every((c) => c.status === "filled")).toBe(true);
    expect(markedSent.every((c) => c.resolvedAt === undefined)).toBe(true);

    const markedResolved = markReviewCommentsStatus(hostId, repoPath, [first.id], "resolved");
    const resolvedItem = markedResolved.find((c) => c.id === first.id)!;
    expect(resolvedItem.status).toBe("resolved");
    expect(typeof resolvedItem.resolvedAt).toBe("number");

    const reopened = updateReviewComment(hostId, repoPath, first.id, { status: "pending" });
    expect(reopened.find((c) => c.id === first.id)?.resolvedAt).toBeUndefined();

    const afterDelete = removeReviewComment(hostId, repoPath, first.id);
    expect(afterDelete.map((c) => c.id)).toEqual([second.id]);

    removeReviewComment(hostId, repoPath, second.id);
    expect(store.has(key)).toBe(false);
    unsub();
  });

  it("does not falsely flag original-side comments as changed before working tree edits", () => {
    const { created: withBaseline } = addReviewComment(hostId, repoPath, {
      relativePath: "src/app.ts",
      side: "original",
      startLine: 2,
      endLine: 2,
      codeSnippet: "const oldName = 1;",
      baselineModifiedSnippet: "const newName = 1;",
      body: "Verify rename compatibility",
      status: "filled",
    });
    const { created: legacyNoBaseline } = addReviewComment(hostId, repoPath, {
      relativePath: "src/app.ts",
      side: "original",
      startLine: 3,
      endLine: 3,
      codeSnippet: "removedLine();",
      body: "Double check removal",
      status: "filled",
    });
    const list = [withBaseline, legacyNoBaseline];

    const unchangedModified = "line1\nconst newName = 1;\nkeptLine();\n";
    expect(detectChangedReviewComments(list, "src/app.ts", unchangedModified)).toEqual([]);

    const editedModified = "line1\nconst compatibilityName = 1;\nkeptLine();\n";
    expect(detectChangedReviewComments(list, "src/app.ts", editedModified).map((c) => c.id)).toEqual([
      withBaseline.id,
    ]);
  });

  it("syncs across windows on StorageEvent", () => {
    const key = getReviewCommentsStorageKey(hostId, repoPath);
    const listener = vi.fn();
    const unsub = subscribeReviewComments(hostId, repoPath, listener);

    const external: LocalReviewComment[] = [
      {
        id: "rc-ext-1",
        hostId,
        repositoryPath: "/Users/dev/project",
        relativePath: "src/index.ts",
        side: "modified",
        startLine: 3,
        endLine: 4,
        codeSnippet: "init();",
        body: "Await initialization",
        status: "pending",
        createdAt: 1000,
      },
    ];
    store.set(key, JSON.stringify(external));
    window.dispatchEvent(new StorageEvent("storage", { key }));
    expect(listener).toHaveBeenCalledWith(external);

    saveReviewComments(hostId, repoPath, []);
    unsub();
  });

  it("keeps an original-side deleted tail unchanged until text appears at its empty baseline", () => {
    const { created } = addReviewComment(hostId, repoPath, {
      relativePath: "a.ts", side: "original", startLine: 5, endLine: 6,
      codeSnippet: "removed();\nremovedAgain();", baselineModifiedSnippet: "",
      body: "Check the deletion", status: "filled",
    });
    expect(detectChangedReviewComments([created], "a.ts", "kept();\n")).toEqual([]);
    expect(detectChangedReviewComments([created], "a.ts", "kept();\n\n\n\nrestored();\n")).toEqual([created]);
    // Modified-side comments on empty lines still detect a subsequently removed line.
    expect(detectChangedReviewComments([{ ...created, side: "modified", codeSnippet: "" }], "a.ts", "kept();\n")).toHaveLength(1);
  });

  it("formats a structured multi-file batch prompt with safety rules", () => {
    const comments: LocalReviewComment[] = [
      {
        id: "c2",
        hostId,
        repositoryPath: "/repo",
        relativePath: "src/b.ts",
        side: "modified",
        startLine: 20,
        endLine: 22,
        codeSnippet: "if (ready) {\n  run();\n}",
        body: "Cancel pending timer before running",
        status: "pending",
        createdAt: 200,
      },
      {
        id: "c1",
        hostId,
        repositoryPath: "/repo",
        relativePath: "src/a.ts",
        side: "modified",
        startLine: 7,
        endLine: 7,
        codeSnippet: "const timeout = 100;",
        body: "Extract named constant",
        status: "pending",
        createdAt: 100,
      },
      {
        id: "c3",
        hostId,
        repositoryPath: "/repo",
        relativePath: "src/a.ts",
        side: "original",
        startLine: 42,
        endLine: 45,
        codeSnippet: "cleanup();",
        body: "Ensure cleanup still runs on error",
        status: "pending",
        createdAt: 300,
      },
    ];

    const prompt = buildLocalReviewBatchPrompt(comments, "/repo");
    expect(prompt).toContain("3 inline diff review comments across 2 files");
    expect(prompt).toContain("### src/a.ts (2)");
    expect(prompt).toContain("### src/b.ts (1)");
    expect(prompt).toContain("`src/a.ts:7`");
    expect(prompt).toContain("`src/a.ts:42-45`");
    expect(prompt).toContain("`src/b.ts:20-22`");
    expect(prompt).toContain("Cancel pending timer before running");
    expect(prompt).toContain("Do not commit, push, or rewrite git history.");
    expect(prompt).toContain("Preserve unrelated staged and unstaged edits.");
    expect(prompt).toContain('"kind": "local-diff-review"');

    // src/a.ts should appear before src/b.ts
    expect(prompt.indexOf("### src/a.ts")).toBeLessThan(prompt.indexOf("### src/b.ts"));
    expect(buildLocalReviewBatchPrompt([], "/repo")).toBe("");
  });

  it("detects sent comments whose target code snippet changed while ignoring unchanged or mildly shifted lines", () => {
    const comments: LocalReviewComment[] = [
      {
        id: "sent-changed",
        hostId,
        repositoryPath: "/repo",
        relativePath: "src/foo.ts",
        side: "modified",
        startLine: 2,
        endLine: 3,
        codeSnippet: "const limit = 10;\nreturn limit;",
        body: "Use configurable limit",
        status: "filled",
        createdAt: 1,
      },
      {
        id: "sent-unchanged-shifted",
        hostId,
        repositoryPath: "/repo",
        relativePath: "src/foo.ts",
        side: "modified",
        startLine: 5,
        endLine: 5,
        codeSnippet: "export const VERSION = 1;",
        body: "Bump version",
        status: "filled",
        createdAt: 2,
      },
      {
        id: "pending-ignored",
        hostId,
        repositoryPath: "/repo",
        relativePath: "src/foo.ts",
        side: "modified",
        startLine: 2,
        endLine: 2,
        codeSnippet: "const limit = 10;",
        body: "Still pending",
        status: "pending",
        createdAt: 3,
      },
      {
        id: "other-file-ignored",
        hostId,
        repositoryPath: "/repo",
        relativePath: "src/bar.ts",
        side: "modified",
        startLine: 1,
        endLine: 1,
        codeSnippet: "old();",
        body: "Other file",
        status: "filled",
        createdAt: 4,
      },
    ];

    const updatedFile = [
      "export function getLimit(max = 20) {",
      "  const limit = max;",
      "  return limit;",
      "}",
      "// shifted down by 2 lines",
      "",
      "export const VERSION = 1;",
    ].join("\n");

    const detected = detectChangedReviewComments(comments, "src/foo.ts", updatedFile);
    expect(detected.map((c) => c.id)).toEqual(["sent-changed"]);
  });

  it("builds PR review checklist markdown prioritizing resolved items", () => {
    const comments: LocalReviewComment[] = [
      {
        id: "1",
        hostId,
        repositoryPath: "/repo",
        relativePath: "src/a.ts",
        side: "modified",
        startLine: 10,
        endLine: 12,
        codeSnippet: "foo()",
        body: "Fix edge case",
        status: "resolved",
        createdAt: 1,
        resolvedAt: 2,
      },
      {
        id: "2",
        hostId,
        repositoryPath: "/repo",
        relativePath: "src/b.ts",
        side: "modified",
        startLine: 4,
        endLine: 4,
        codeSnippet: "bar()",
        body: "Pending note",
        status: "pending",
        createdAt: 3,
      },
    ];

    const zh = buildPrReviewChecklistMarkdown(comments, "zh-CN");
    expect(zh).toContain("## 本次审查批注解决清单");
    expect(zh).toContain("- [x] `src/a.ts:10-12` — Fix edge case");
    expect(zh).not.toContain("Pending note");

    const enFallback = buildPrReviewChecklistMarkdown([comments[1]], "en");
    expect(enFallback).toContain("## Review Comment Checklist");
    expect(enFallback).toContain("- [ ] `src/b.ts:4` — Pending note");
  });
});
