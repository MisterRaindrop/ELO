// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { InlineReviewComment, RunDiffSnapshot } from "../../../shared/autopilot-contracts";
import { DiffReviewPane, parseUnifiedDiff } from "./DiffReviewPane";

afterEach(() => {
  cleanup();
});

const SAMPLE_PATCH = [
  "diff --git a/src/app.ts b/src/app.ts",
  "index 1234567..89abcdef 100644",
  "--- a/src/app.ts",
  "+++ b/src/app.ts",
  "@@ -10,4 +10,5 @@ export function greet() {",
  " const greeting = 'hi';",
  "-return greeting;",
  "+const trimmed = greeting.trim();",
  "+return trimmed.toUpperCase();",
  " }",
  "\\ No newline at end of file",
].join("\n");

const SAMPLE_DIFF: RunDiffSnapshot = {
  runId: "run-1",
  branch: "moshi/ap-abc123",
  files: [
    { path: "src/app.ts", status: "modified", additions: 2, deletions: 1 },
    { path: "src/new.ts", status: "added", additions: 1, deletions: 0 },
    { path: "src/old.ts", status: "deleted", additions: 0, deletions: 1 },
    { path: "src/moved.ts", oldPath: "src/prev.ts", status: "renamed", additions: 0, deletions: 0 },
    { path: "src/untracked.ts", status: "untracked", additions: 1, deletions: 0 },
  ],
  patches: {
    "src/app.ts": SAMPLE_PATCH,
    "src/new.ts": "@@ -0,0 +1,1 @@\n+export const added = true;\n",
    "src/old.ts": "@@ -1,1 +0,0 @@\n-export const removed = true;\n",
    "src/moved.ts": "",
    "src/untracked.ts": "@@ -0,0 +1,1 @@\n+export const raw = 1;\n",
  },
};

const SAMPLE_COMMENTS: InlineReviewComment[] = [
  {
    id: "c-draft",
    runId: "run-1",
    filePath: "src/app.ts",
    line: 11,
    side: "new",
    body: "请保留原始大小写",
    status: "draft",
    createdAt: "2026-11-25T10:00:00Z",
  },
  {
    id: "c-sent",
    runId: "run-1",
    filePath: "src/app.ts",
    line: 10,
    side: "old",
    body: "已发送历史批注",
    status: "sent",
    createdAt: "2026-11-25T09:50:00Z",
  },
  {
    id: "c-resolved",
    runId: "run-1",
    filePath: "src/new.ts",
    line: 1,
    side: "new",
    body: "已修复",
    status: "resolved",
    createdAt: "2026-11-25T09:40:00Z",
  },
];

describe("parseUnifiedDiff", () => {
  it("returns empty array for empty input", () => {
    expect(parseUnifiedDiff("")).toEqual([]);
    expect(parseUnifiedDiff("   \n  ")).toEqual([]);
  });

  it("parses hunks, pairs deletions/additions with empty padding, and skips no-newline marker", () => {
    const rows = parseUnifiedDiff(SAMPLE_PATCH);
    expect(rows).toHaveLength(5);
    expect(rows[0]).toMatchObject({ kind: "hunk" });
    expect(rows[1]).toMatchObject({
      kind: "pair",
      oldCell: { kind: "context", line: 10, text: "const greeting = 'hi';" },
      newCell: { kind: "context", line: 10, text: "const greeting = 'hi';" },
    });
    expect(rows[2]).toMatchObject({
      kind: "pair",
      oldCell: { kind: "del", line: 11, text: "return greeting;" },
      newCell: { kind: "add", line: 11, text: "const trimmed = greeting.trim();" },
    });
    expect(rows[3]).toMatchObject({
      kind: "pair",
      oldCell: { kind: "empty", text: "" },
      newCell: { kind: "add", line: 12, text: "return trimmed.toUpperCase();" },
    });
    expect(rows[4]).toMatchObject({
      kind: "pair",
      oldCell: { kind: "context", line: 12, text: "}" },
      newCell: { kind: "context", line: 13, text: "}" },
    });
  });

  it("handles binary file markers gracefully", () => {
    const rows = parseUnifiedDiff("Binary files a/logo.png and b/logo.png differ");
    expect(rows).toHaveLength(1);
    expect(rows[0].hunkHeader).toContain("Binary files");
  });
});

describe("DiffReviewPane", () => {
  it("renders status badges, file counts, inline comments, and supports adding/deleting/sending batch", async () => {
    const onRefresh = vi.fn();
    const onAddComment = vi.fn().mockResolvedValue(undefined);
    const onDeleteComment = vi.fn().mockResolvedValue(undefined);
    const onSendBatch = vi.fn().mockResolvedValue(undefined);

    render(
      <DiffReviewPane
        diff={SAMPLE_DIFF}
        comments={SAMPLE_COMMENTS}
        onRefresh={onRefresh}
        onAddComment={onAddComment}
        onDeleteComment={onDeleteComment}
        onSendBatch={onSendBatch}
      />,
    );

    // Status badges A/M/D/R/? all present
    expect(screen.getAllByText("M").length).toBeGreaterThan(0);
    expect(screen.getByText("A")).toBeInTheDocument();
    expect(screen.getByText("D")).toBeInTheDocument();
    expect(screen.getByText("R")).toBeInTheDocument();
    expect(screen.getByText("?")).toBeInTheDocument();

    // Existing inline comments shown under src/app.ts
    expect(screen.getByText("请保留原始大小写")).toBeInTheDocument();
    expect(screen.getByText("已发送历史批注")).toBeInTheDocument();
    expect(screen.getByText("草稿")).toBeInTheDocument();
    expect(screen.getByText("已发送")).toBeInTheDocument();

    // Only draft comment renders a delete button
    const deleteButtons = screen.getAllByRole("button", { name: "删除" });
    expect(deleteButtons).toHaveLength(1);
    fireEvent.click(deleteButtons[0]);
    expect(onDeleteComment).toHaveBeenCalledWith("c-draft");

    // Batch send button shows draft count (1)
    const sendBatchBtn = screen.getByRole("button", { name: "发送 1 条批注给 Agent 重修" });
    expect(sendBatchBtn).toBeEnabled();
    fireEvent.click(sendBatchBtn);
    expect(onSendBatch).toHaveBeenCalledTimes(1);

    // Click line 12 on the new side to open inline composer
    const line12Code = screen.getByText("return trimmed.toUpperCase();");
    fireEvent.click(line12Code);

    const textarea = screen.getByLabelText("行内批注内容");
    fireEvent.change(textarea, { target: { value: "这里改用 toLowerCase()" } });
    fireEvent.click(screen.getByRole("button", { name: "添加批注" }));

    await waitFor(() => {
      expect(onAddComment).toHaveBeenCalledWith({
        filePath: "src/app.ts",
        line: 12,
        side: "new",
        body: "这里改用 toLowerCase()",
      });
    });

    // Switch to another file and verify its patch + resolved comment
    fireEvent.click(screen.getByRole("button", { name: /src\/new\.ts/ }));
    expect(screen.getByText("export const added = true;")).toBeInTheDocument();
    expect(screen.getByText("已修复")).toBeInTheDocument();
    expect(screen.getByText("已解决")).toBeInTheDocument();

    // Refresh button triggers callback
    fireEvent.click(screen.getByRole("button", { name: "刷新 Diff" }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("disables send batch button when there are no draft comments and shows empty state", () => {
    render(
      <DiffReviewPane
        diff={{ runId: "run-empty", files: [], patches: {} }}
        comments={[]}
        onRefresh={vi.fn()}
        onAddComment={vi.fn()}
        onDeleteComment={vi.fn()}
        onSendBatch={vi.fn()}
      />,
    );

    expect(screen.getByText("暂无代码变更")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "发送 0 条批注给 Agent 重修" }),
    ).toBeDisabled();
  });
});
