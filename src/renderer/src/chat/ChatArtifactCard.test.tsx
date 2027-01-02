// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatArtifact, ChatTurnDiff } from "./chat-feed";
import { ChatArtifactCard } from "./ChatArtifactCard";
import { ChatTurnDiffPanel } from "./ChatTurnDiffPanel";

afterEach(cleanup);

const plan: ChatArtifact = {
  id: "plan", revision: "1", kind: "markdown", title: "Test Plan", mimeType: "text/markdown",
  path: "/tmp/plan.md", summary: "Test changes", inlineContent: "# Steps", requestFeedback: true,
};

describe("ChatArtifactCard", () => {
  it("opens the file, previews the plan and submits once per revision", async () => {
    const onProceed = vi.fn();
    const onOpenFile = vi.fn();
    const props = { language: "zh-CN", canProceed: true, onProceed, onOpenFile } as const;
    const { rerender } = render(<ChatArtifactCard {...props} artifact={plan} />);
    expect(screen.getByText("Test Plan")).toBeVisible();
    expect(screen.getByText("Test changes")).toBeVisible();
    fireEvent.click(screen.getByText("plan.md"));
    expect(onOpenFile).toHaveBeenCalledWith(plan.path);
    fireEvent.click(screen.getByText("预览"));
    expect(screen.getByText("# Steps")).toBeVisible();
    fireEvent.click(screen.getByText("继续 ⌘↵"));
    expect(await screen.findByText("已继续")).toBeVisible();
    expect(onProceed).toHaveBeenCalledExactlyOnceWith(plan);
    expect(screen.queryByText("继续 ⌘↵")).toBeNull();
    rerender(<ChatArtifactCard {...props} artifact={{ ...plan, revision: "2" }} busy />);
    expect(screen.getByText("继续 ⌘↵")).toBeDisabled();
    rerender(<ChatArtifactCard {...props} artifact={{ ...plan, revision: "2", reviewState: "approved" }} />);
    expect(screen.queryByText("继续 ⌘↵")).toBeNull();
  });

  it("allows retry after a rejected submission", async () => {
    const onProceed = vi.fn().mockRejectedValueOnce(new Error());
    render(<ChatArtifactCard artifact={plan} language="en" canProceed onProceed={onProceed} />);
    fireEvent.click(screen.getByText("Proceed ⌘↵"));
    expect(await screen.findByRole("alert")).toBeVisible();
    fireEvent.click(screen.getByText("Proceed ⌘↵"));
    expect(await screen.findByText("Proceeded")).toBeVisible();
  });

  it("embeds interactive HTML only inside the sandbox", () => {
    const artifact: ChatArtifact = {
      ...plan, kind: "html", path: "/tmp/chart.html", mimeType: "text/html", inlineContent: "<button>Plot</button>",
    };
    const open = vi.fn();
    const { container } = render(<ChatArtifactCard artifact={artifact} language="en" onOpenFile={open} />);
    const frame = container.querySelector("iframe");
    expect(frame).toHaveAttribute("sandbox", "allow-scripts");
    expect(frame?.srcdoc).toContain("<button>Plot</button>");
    expect(screen.queryByText("Plot")).toBeNull();
    fireEvent.click(screen.getByText("chart.html"));
    expect(open).toHaveBeenCalledWith(artifact.path);
    expect(screen.queryByText("Proceed ⌘↵")).toBeNull();
  });

  it("names the decision in one string and draws its shortcut as decoration", () => {
    render(<ChatArtifactCard artifact={plan} language="zh-CN" canProceed onProceed={vi.fn()} />);
    const shortcut = screen.getByRole("button", { name: "继续 ⌘↵" }).querySelector("kbd");
    expect(shortcut).toHaveTextContent("⌘↵");
    expect(shortcut).toHaveAttribute("aria-hidden", "true");
  });

  it("keeps the button until the send returns, although the running turn withdraws canProceed", async () => {
    let sent!: () => void;
    const onProceed = vi.fn(() => new Promise<void>(resolve => { sent = resolve; }));
    const props = { artifact: plan, language: "zh-CN", onProceed } as const;
    const { rerender } = render(<ChatArtifactCard {...props} canProceed />);
    fireEvent.click(screen.getByText("继续 ⌘↵"));
    rerender(<ChatArtifactCard {...props} canProceed={false} />);
    expect(screen.getByRole("button", { name: "提交中…" })).toBeDisabled();
    await act(async () => sent());
    expect(screen.queryByRole("button", { name: "提交中…" })).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("已继续");
  });

  it("leaves the title and the frame to an embedded page", () => {
    const page: ChatArtifact = {
      ...plan, kind: "html", title: "Chart", path: "/tmp/chart.html", mimeType: "text/html", inlineContent: "<p>Plot</p>",
    };
    const { rerender } = render(<ChatArtifactCard artifact={page} language="en" />);
    expect(screen.getByRole("article")).toHaveClass("chat-artifact--embed");
    expect(screen.getAllByText("Chart")).toHaveLength(1);
    // Without inline HTML there is no page to carry them.
    rerender(<ChatArtifactCard artifact={{ ...page, inlineContent: undefined }} language="en" />);
    expect(screen.getByRole("article")).not.toHaveClass("chat-artifact--embed");
    expect(screen.getByText("Chart")).toBeVisible();
  });

  it("supports multi-comment review popup, edits/deletes comments, guards against revision drift, and sends structured feedback", async () => {
    const onSubmitArtifactFeedback = vi.fn().mockResolvedValue(undefined);
    const { rerender } = render(
      <ChatArtifactCard
        artifact={plan}
        language="zh-CN"
        canProceed
        onProceed={vi.fn()}
        onSubmitArtifactFeedback={onSubmitArtifactFeedback}
      />,
    );

    fireEvent.click(screen.getByTestId("artifact-review-btn"));
    expect(screen.getByTestId("artifact-review-popup")).toBeVisible();

    // Add two comments (one with quote).
    fireEvent.change(screen.getByLabelText("可选：引用段落 / 定位说明"), { target: { value: "# Steps" } });
    fireEvent.change(screen.getByLabelText("输入修改意见…"), { target: { value: "补充回滚步骤" } });
    fireEvent.click(screen.getByRole("button", { name: "添加批注" }));

    fireEvent.change(screen.getByLabelText("输入修改意见…"), { target: { value: "加上单测验收" } });
    fireEvent.click(screen.getByRole("button", { name: "添加批注" }));

    expect(screen.getByTestId("artifact-review-preview")).toHaveTextContent("补充回滚步骤");
    expect(screen.getByTestId("artifact-review-preview")).toHaveTextContent("加上单测验收");

    // Edit second comment and delete first comment.
    fireEvent.click(screen.getAllByRole("button", { name: "编辑" })[1]!);
    fireEvent.change(screen.getByLabelText("编辑"), { target: { value: "补充 Vitest 验收" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    fireEvent.click(screen.getAllByRole("button", { name: "删除" })[0]!);
    expect(screen.getByTestId("artifact-review-preview")).not.toHaveTextContent("补充回滚步骤");
    expect(screen.getByTestId("artifact-review-preview")).toHaveTextContent("补充 Vitest 验收");

    // Revision changes from "1" -> "2": must warn and block silent submission!
    const updatedPlan: ChatArtifact = { ...plan, revision: "2" };
    rerender(
      <ChatArtifactCard
        artifact={updatedPlan}
        language="zh-CN"
        canProceed
        onProceed={vi.fn()}
        onSubmitArtifactFeedback={onSubmitArtifactFeedback}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("1 → 2");
    expect(screen.getByTestId("artifact-review-submit")).toBeDisabled();

    // Explicitly adopt comments for revision 2, then submit.
    fireEvent.click(screen.getByRole("button", { name: "确认适用于新版" }));
    expect(screen.getByTestId("artifact-review-submit")).toBeEnabled();
    await act(async () => {
      fireEvent.click(screen.getByTestId("artifact-review-submit"));
    });
    expect(onSubmitArtifactFeedback).toHaveBeenCalledOnce();
    expect(onSubmitArtifactFeedback.mock.calls[0]?.[0]).toEqual(updatedPlan);
    expect(onSubmitArtifactFeedback.mock.calls[0]?.[1]).toContain("补充 Vitest 验收");
    expect(screen.queryByTestId("artifact-review-popup")).toBeNull();
  });

  it("displays long SHA-256 revisions as compact 8-char tags while keeping full-hash stale detection", () => {
    const revA = "9f562e297a87f9ab6bc7f901db91468a73739961bc8f4a2a4eb099bb3b2e6623";
    const revB = "9f562e297a87f9ab6bc7f901db91468a73739961bc8f4a2a4eb099bb3b2e6624";
    const plan: ChatArtifact = {
      id: "plan-sha",
      revision: revA,
      title: "SHA Plan",
      mimeType: "text/markdown",
      kind: "markdown",
      requestFeedback: true,
      reviewState: "pending",
    };
    const { rerender } = render(
      <ChatArtifactCard
        artifact={plan}
        language="zh-CN"
        canProceed
        onProceed={vi.fn()}
        onSubmitArtifactFeedback={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId("artifact-review-btn"));
    const popup = screen.getByTestId("artifact-review-popup");
    expect(popup).toHaveTextContent("版本 9f562e29");
    expect(popup).not.toHaveTextContent(revA);

    fireEvent.change(screen.getByLabelText("输入修改意见…"), { target: { value: "检查版本截短" } });
    fireEvent.click(screen.getByRole("button", { name: "添加批注" }));
    expect(screen.getByTestId("artifact-review-preview")).toHaveTextContent("版本 9f562e29");
    expect(screen.getByTestId("artifact-review-preview")).not.toHaveTextContent(revA);

    // Even when the first 8 hex chars match, changing the last hex char MUST still trigger stale-revision blocking!
    rerender(
      <ChatArtifactCard
        artifact={{ ...plan, revision: revB }}
        language="zh-CN"
        canProceed
        onProceed={vi.fn()}
        onSubmitArtifactFeedback={vi.fn()}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent(`${revA} → ${revB}`);
    expect(screen.getByTestId("artifact-review-submit")).toBeDisabled();
  });

  it("does not duplicate the filename badge when the artifact title is already the filename", () => {
    const onOpenFile = vi.fn();
    render(
      <ChatArtifactCard
        artifact={{
          ...plan,
          title: "elo-v4-demo-plan.md",
          fileName: "elo-v4-demo-plan.md",
          path: "/tmp/elo-v4-demo-plan.md",
        }}
        language="zh-CN"
        onOpenFile={onOpenFile}
      />,
    );
    const matches = screen.getAllByText("elo-v4-demo-plan.md");
    expect(matches).toHaveLength(1);
    fireEvent.click(matches[0]!);
    expect(onOpenFile).toHaveBeenCalledWith("/tmp/elo-v4-demo-plan.md");
  });

  it("triggers proceed on scoped Cmd/Ctrl+Enter when focused and ignores IME, repeat, nested inputs, and ineligible cards", async () => {
    const onProceed = vi.fn().mockResolvedValue(undefined);
    const { rerender } = render(<ChatArtifactCard artifact={plan} language="en" canProceed onProceed={onProceed} />);
    const card = screen.getByRole("article");
    act(() => card.focus());

    // Ignores IME composition and key repeat.
    fireEvent.keyDown(card, { key: "Enter", metaKey: true, isComposing: true });
    fireEvent.keyDown(card, { key: "Enter", metaKey: true, repeat: true });
    expect(onProceed).not.toHaveBeenCalled();

    // Ignores shortcut fired from a nested input inside the card.
    const nestedInput = document.createElement("input");
    card.appendChild(nestedInput);
    fireEvent.keyDown(nestedInput, { key: "Enter", ctrlKey: true });
    expect(onProceed).not.toHaveBeenCalled();
    nestedInput.remove();

    // Fires proceed on Ctrl+Enter when card is focused and eligible.
    fireEvent.keyDown(card, { key: "Enter", ctrlKey: true });
    expect(await screen.findByText("Proceeded")).toBeVisible();
    expect(onProceed).toHaveBeenCalledExactlyOnceWith(plan);

    // Does not trigger when canProceed is false on a fresh revision.
    const onProceedDisabled = vi.fn();
    rerender(<ChatArtifactCard artifact={{ ...plan, revision: "2" }} language="en" canProceed={false} onProceed={onProceedDisabled} />);
    fireEvent.keyDown(screen.getByRole("article"), { key: "Enter", metaKey: true });
    expect(onProceedDisabled).not.toHaveBeenCalled();
  });
});

describe("ChatTurnDiffPanel", () => {
  it("distinguishes plain file headers from changed lines that look like headers", () => {
    const turnDiff: ChatTurnDiff = {
      turnId: "plain", revision: 1, updatedAt: "2026-12-27",
      unifiedDiff: "--- a\n+++ b\n@@ -1 +1 @@\n--- old\n+++ new\n--- c\n+++ d\n@@ -0,0 +1 @@\n+line",
    };
    render(<ChatTurnDiffPanel language="en" turnDiff={turnDiff} compact />);
    expect(screen.getByRole("button")).toHaveTextContent(/2 files\s*\+2\s*-1/);
  });

  it("counts the complete patch and refreshes an expanded turn", () => {
    const turnDiff: ChatTurnDiff = {
      turnId: "t", revision: 1, updatedAt: "2026-12-27",
      unifiedDiff: "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new\ndiff --git a/b b/b\n--- /dev/null\n+++ b/b\n@@ -0,0 +1 @@\n+second",
    };
    const { rerender } = render(<ChatTurnDiffPanel language="en" turnDiff={undefined} />);
    expect(screen.queryByRole("button")).toBeNull();
    rerender(<ChatTurnDiffPanel language="en" turnDiff={turnDiff} />);
    const toggle = screen.getByRole("button");
    expect(toggle).toHaveTextContent("2 files");
    expect(toggle).toHaveTextContent("+2");
    expect(toggle).toHaveTextContent("-1");
    expect(screen.queryByLabelText("Diff")).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByLabelText("Diff")).toHaveTextContent("+second");
    rerender(<ChatTurnDiffPanel language="en" turnDiff={{ ...turnDiff, revision: 2, unifiedDiff: "@@ -0,0 +1 @@\n+fresh" }} />);
    expect(toggle).toHaveTextContent("1 file");
    expect(screen.getByLabelText("Diff")).toHaveTextContent("+fresh");
    fireEvent.click(toggle);
    expect(screen.queryByLabelText("Diff")).toBeNull();
  });

  it("announces whether the patch is open and keeps its icons out of the name", () => {
    const turnDiff: ChatTurnDiff = {
      turnId: "t", revision: 1, updatedAt: "2026-12-27", unifiedDiff: "--- a\n+++ b\n@@ -1 +1 @@\n-old\n+new",
    };
    render(<ChatTurnDiffPanel language="zh-CN" turnDiff={turnDiff} />);
    const toggle = screen.getByRole("button", { name: /^本轮变更\s*1 个文件\s*\+1\s*-1$/, expanded: false });
    for (const icon of toggle.querySelectorAll("svg")) expect(icon).toHaveAttribute("aria-hidden", "true");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
  });
});
