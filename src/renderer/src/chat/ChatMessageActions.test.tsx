// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CheckpointDiffResult, CheckpointRestoreResult } from "../../../shared/checkpoints";
import { ipcChannels } from "../../../shared/contracts";
import type { ChatEvent, ChatFeed, ChatSnapshot } from "./chat-feed";
import { ChatMessageActions } from "./ChatMessageActions";
import { ChatView, parseSideChatCommand } from "./ChatView";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("hides pending and streaming actions, then copies the completed reply without a fork handler", async () => {
  vi.useFakeTimers();
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const event: ChatEvent = { id: "a", kind: "assistant", text: "**Done**", at: new Date(Date.now() - 180_000).toISOString() };
  const { rerender, container } = render(<ChatMessageActions event={event} language="en" streaming />);
  expect(container).toBeEmptyDOMElement();
  rerender(<ChatMessageActions event={{ ...event, pending: true }} language="en" />);
  expect(container).toBeEmptyDOMElement();
  rerender(<ChatMessageActions event={event} language="en" />);
  expect(screen.getByText("3m ago")).toBeVisible();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Copy reply" })); });
  expect(writeText).toHaveBeenCalledWith(event.text);
  expect(screen.getByRole("button", { name: "Copied" })).toBeVisible();
  act(() => vi.advanceTimersByTime(1500));
  expect(screen.getByRole("button", { name: "Copy reply" })).toBeVisible();
  rerender(<ChatMessageActions event={{ ...event, at: "bad" }} language="zh-CN" />);
  expect(screen.getByRole("button", { name: "复制回复" })).toBeVisible();
  expect(container.querySelector(".chat-row-actions__time")).toBeNull();
});

const sampleCheckpoint = {
  id: "cp-123",
  sessionId: "chat-1",
  hostId: "local",
  directory: "/repo",
  repositoryRoot: "/repo",
  label: "Fix auth",
  createdAt: 1_700_000_000_000,
  treeHash: "a".repeat(40),
  branch: "main",
  summary: "2 files modified",
};

describe("ChatMessageActions", () => {
  it("keeps copy and fork on inline replies and shows the timestamp only at turn end", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const event: ChatEvent = { id: "a", kind: "assistant", text: "Checking", at: new Date(Date.now() - 7_200_000).toISOString() };
    const onForkFromHere = vi.fn();
    const { rerender, container } = render(
      <ChatMessageActions event={event} language="en" variant="inline" onForkFromHere={onForkFromHere} />,
    );
    expect(container.querySelector(".chat-row-actions__time")).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Copy reply" })); });
    expect(writeText).toHaveBeenCalledWith(event.text);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Fork side chat" })); });
    expect(onForkFromHere).toHaveBeenCalledWith(event);

    rerender(<ChatMessageActions event={event} language="en" variant="turn-end" onForkFromHere={onForkFromHere} />);
    expect(screen.getByText("2h ago")).toBeVisible();
    expect(screen.getByRole("button", { name: "Fork side chat" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Copied" })).toBeVisible();
  });

  it("copies user messages and omits fork on user rows, while exposing undo-to-here icon action", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const event: ChatEvent = { id: "u1", kind: "user", text: "Explain the parser" };
    const onEditFromHere = vi.fn();
    const onForkFromHere = vi.fn();
    render(<ChatMessageActions event={event} language="en" onEditFromHere={onEditFromHere} onForkFromHere={onForkFromHere} />);

    expect(screen.queryByRole("button", { name: "Fork side chat" })).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Copy message" })); });
    expect(writeText).toHaveBeenCalledWith("Explain the parser");
    fireEvent.click(screen.getByRole("button", { name: "Undo to here" }));
    expect(onEditFromHere).toHaveBeenCalledWith(event, { restoredFiles: false });
  });

  it("loads checkpoint diff preview, toggles workspace restore, restores with safety backup feedback, and edits", async () => {
    const event: ChatEvent = { id: "u1", kind: "user", text: "Refactor auth", checkpointId: "cp-123" };
    const diffResult: CheckpointDiffResult = {
      checkpoint: sampleCheckpoint,
      filesChanged: 2,
      insertions: 10,
      deletions: 4,
      diff: "diff --git a/auth.ts b/auth.ts\n+fixed",
      truncated: false,
    };
    const restoreResult: CheckpointRestoreResult = {
      restored: sampleCheckpoint,
      safetyBackup: { ...sampleCheckpoint, id: "cp-backup", label: "回滚前自动备份" },
    };
    const fetchCheckpointDiff = vi.fn(async () => diffResult);
    const restoreCheckpoint = vi.fn(async () => restoreResult);
    const onEditFromHere = vi.fn();

    render(
      <ChatMessageActions
        event={event}
        language="en"
        onEditFromHere={onEditFromHere}
        fetchCheckpointDiff={fetchCheckpointDiff}
        restoreCheckpoint={restoreCheckpoint}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Undo to here" }));
    await waitFor(() => expect(fetchCheckpointDiff).toHaveBeenCalledWith("cp-123"));
    expect(await screen.findByText("2 files changed since then (+10 / -4)")).toBeTruthy();

    // Expand diff preview
    fireEvent.click(screen.getByRole("button", { name: "Show diff preview" }));
    expect(screen.getByText(/\+fixed/u)).toBeTruthy();

    // Checkbox defaults to checked when filesChanged > 0
    const checkbox = screen.getByRole("checkbox");
    expect(checkbox).toBeChecked();

    // Confirm restore & edit
    fireEvent.click(screen.getByRole("button", { name: "Restore & edit" }));
    await waitFor(() => expect(restoreCheckpoint).toHaveBeenCalledWith("cp-123"));
    expect(onEditFromHere).toHaveBeenCalledWith(event, {
      restoredFiles: true,
      safetyBackupId: "cp-backup",
      safetyBackupLabel: "回滚前自动备份",
    });
    expect(await screen.findByText(/Workspace restored \(safety backup: 回滚前自动备份\)/u)).toBeTruthy();
  });

  it("allows editing without restoring workspace files when toggle is unchecked", async () => {
    const event: ChatEvent = { id: "u1", kind: "user", text: "Try again", checkpointId: "cp-123" };
    const fetchCheckpointDiff = vi.fn(async () => ({
      checkpoint: sampleCheckpoint,
      filesChanged: 1,
      insertions: 2,
      deletions: 0,
      diff: "+line",
      truncated: false,
    }));
    const restoreCheckpoint = vi.fn();
    const onEditFromHere = vi.fn();

    render(
      <ChatMessageActions
        event={event}
        language="en"
        onEditFromHere={onEditFromHere}
        fetchCheckpointDiff={fetchCheckpointDiff}
        restoreCheckpoint={restoreCheckpoint}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Undo to here" }));
    await screen.findByText("1 file changed since then (+2 / -0)");
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Put in composer" }));

    expect(restoreCheckpoint).not.toHaveBeenCalled();
    expect(onEditFromHere).toHaveBeenCalledWith(event, { restoredFiles: false });
  });

  it("exposes Fork side chat on assistant rows and supports /side & /btw in ChatView without stopping working parent", async () => {
    expect(parseSideChatCommand("/side what about tests?")).toEqual({ question: "what about tests?" });
    expect(parseSideChatCommand("/btw check docs")).toEqual({ question: "check docs" });
    expect(parseSideChatCommand("normal message")).toBeUndefined();

    const onForkSideChat = vi.fn(async () => undefined);
    const snapshot: ChatSnapshot = {
      agent: "codex",
      status: "working",
      hasEarlier: false,
      events: [
        { id: "a1", kind: "assistant", text: "Refactor plan" },
        { id: "u2", kind: "user", text: "Go ahead" },
        { id: "a2", kind: "assistant", text: "Working on refactor" },
      ],
    };
    const feed: ChatFeed = {
      subscribe: (listener) => {
        listener(snapshot);
        return () => undefined;
      },
      loadEarlier: vi.fn(async () => undefined),
      send: vi.fn(async () => undefined),
      answer: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
      dispose: vi.fn(),
    };

    render(<ChatView feed={feed} language="en" onForkSideChat={onForkSideChat} />);

    expect(screen.getAllByRole("button", { name: "Copy reply" })).toHaveLength(1);
    // Fork from the completed assistant row uses an icon-only button with no visible text label.
    const completed = screen.getByRole("toolbar", { name: "Reply actions" });
    const forkButton = within(completed).getByRole("button", { name: "Fork side chat" });
    expect(forkButton.textContent).toBe("");
    fireEvent.click(forkButton);
    await waitFor(() => expect(onForkSideChat).toHaveBeenCalledWith({ upToEventId: "a1" }));

    // /side command while parent is working forks without calling feed.send or feed.stop
    const box = screen.getByRole("textbox");
    fireEvent.change(box, { target: { value: "/btw how does caching work?" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(onForkSideChat).toHaveBeenCalledWith({ question: "how does caching work?" }));
    expect(feed.send).not.toHaveBeenCalled();
    expect(feed.stop).not.toHaveBeenCalled();
  });

  it("falls back to Electron clipboard IPC when navigator.clipboard rejects in an unfocused window", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("Document is not focused"));
    const invoke = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    (window as unknown as { moshi?: { invoke: typeof invoke } }).moshi = { invoke };
    try {
      const event: ChatEvent = { id: "u-ipc", kind: "user", text: "Copy without focus" };
      render(<ChatMessageActions event={event} language="zh-CN" />);
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "复制消息" })); });
      expect(writeText).toHaveBeenCalledWith("Copy without focus");
      expect(invoke).toHaveBeenCalledWith(ipcChannels.clipboardWriteText, { text: "Copy without focus" });
      expect(screen.getByRole("button", { name: "已复制" })).toBeVisible();
      expect(screen.queryByRole("alert")).toBeNull();
    } finally {
      delete (window as unknown as { moshi?: unknown }).moshi;
    }
  });

  it("shows diff truncation warning, defaults workspace restore unchecked when truncated, hides checkbox when 0 files changed, and surfaces safety backup ID on partial rewind failure", async () => {
    const event: ChatEvent = { id: "u-trunc", kind: "user", text: "Big refactor", checkpointId: "cp-123" };
    const fetchCheckpointDiff = vi.fn()
      .mockResolvedValueOnce({
        checkpoint: sampleCheckpoint,
        filesChanged: 0,
        insertions: 0,
        deletions: 0,
        diff: "",
        truncated: false,
      })
      .mockResolvedValueOnce({
        checkpoint: sampleCheckpoint,
        filesChanged: 12,
        insertions: 500,
        deletions: 200,
        diff: "diff --git a/a.ts b/a.ts\n+many",
        truncated: true,
      });
    const restoreCheckpoint = vi.fn(async () => ({
      restored: sampleCheckpoint,
      safetyBackup: { ...sampleCheckpoint, id: "cp-safe-999", label: "Auto backup" },
    }));
    const onEditFromHere = vi.fn().mockRejectedValueOnce(new Error("Session disconnected"));

    const { rerender } = render(
      <ChatMessageActions
        event={event}
        language="zh-CN"
        canRewindConversation
        onEditFromHere={onEditFromHere}
        fetchCheckpointDiff={fetchCheckpointDiff}
        restoreCheckpoint={restoreCheckpoint}
      />,
    );

    // 0 files changed: workspace restore checkbox is omitted (only conversation rewind checkbox shown).
    fireEvent.click(screen.getByRole("button", { name: "撤销到此处" }));
    await screen.findByText(/无需还原文件/);
    expect(screen.queryByText("同时还原工作区文件")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));

    // Truncated diff: shows warning and defaults workspace restore checkbox to UNCHECKED.
    rerender(
      <ChatMessageActions
        event={event}
        language="zh-CN"
        canRewindConversation
        onEditFromHere={onEditFromHere}
        fetchCheckpointDiff={fetchCheckpointDiff}
        restoreCheckpoint={restoreCheckpoint}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "撤销到此处" }));
    expect(await screen.findByTestId("rewind-diff-truncated")).toHaveTextContent("变更预览已截断");
    const checkboxes = screen.getAllByRole("checkbox");
    expect(checkboxes[0]).not.toBeChecked(); // conservative default when truncated!

    // Opt in to file restore, then trigger partial failure (file restore OK, conversation rewind fails).
    fireEvent.click(checkboxes[0]!);
    fireEvent.click(screen.getByRole("button", { name: "还原并编辑" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("工作区文件已还原成功，但对话回退失败");
    expect(alert).toHaveTextContent("cp-safe-999");
    // Unchecks restoreFiles automatically so retry won't restore workspace twice.
    expect(screen.getAllByRole("checkbox")[0]).not.toBeChecked();
  });

  it("inserts an assistant reply into the parent chat draft without auto-sending", () => {
    const onInsertToParentDraft = vi.fn();
    const event: ChatEvent = { id: "a-side", kind: "assistant", text: "Side chat conclusion" };
    render(
      <ChatMessageActions
        event={event}
        language="zh-CN"
        onInsertToParentDraft={onInsertToParentDraft}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "填入原会话草稿" }));
    expect(onInsertToParentDraft).toHaveBeenCalledWith(event);
    expect(screen.getByRole("status")).toHaveTextContent("已填入原会话草稿（未自动发送）");
  });

  it("renders upgraded I18/I19/I20 icons and swaps only the copy SVG glyph without disturbing toolbar layout (C09)", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const assistantEvent: ChatEvent = {
      id: "a-icons",
      kind: "assistant",
      text: "Hello",
      at: new Date(Date.now() - 60_000).toISOString(),
    };
    const { container, rerender } = render(
      <ChatMessageActions event={assistantEvent} language="en" onForkFromHere={vi.fn()} />,
    );

    const toolbar = screen.getByRole("toolbar", { name: "Reply actions" });
    const initialChildren = Array.from(toolbar.children);
    expect(initialChildren).toHaveLength(3); // copy button, fork button, timestamp
    const copyButton = screen.getByRole("button", { name: "Copy reply" });
    const copySvg = copyButton.querySelector("svg")!;
    expect(copySvg).toHaveAttribute("width", "14");
    expect(copySvg).toHaveAttribute("height", "14");
    expect(copySvg).toHaveAttribute("stroke-width", "1.34");
    expect(copySvg.querySelector("rect")).toHaveAttribute("rx", "2");

    const forkSvg = screen.getByRole("button", { name: "Fork side chat" }).querySelector("svg")!;
    expect(forkSvg).toHaveAttribute("stroke-width", "1.34");
    expect(forkSvg.querySelector("path")).toHaveAttribute(
      "d",
      "M10.6 13.45V3M8.25 5.4 10.6 3l2.35 2.4M10.6 10.9H8.5Q4.4 10.9 4.4 6.8V5.6M2.4 7.6 4.4 5.6l2 2",
    );

    await act(async () => { fireEvent.click(copyButton); });
    expect(copyButton).toHaveAccessibleName("Copied");
    expect(copyButton.textContent).toBe("");
    expect(copyButton.querySelector("svg")).toBe(copySvg);
    expect(Array.from(toolbar.children)).toEqual(initialChildren);
    expect(container.querySelector(".chat-row-actions__time")).toBe(initialChildren[2]);

    const userEvent: ChatEvent = { id: "u-icons", kind: "user", text: "Prompt" };
    rerender(<ChatMessageActions event={userEvent} language="en" onEditFromHere={vi.fn()} />);
    const rewindSvg = screen.getByRole("button", { name: "Undo to here" }).querySelector("svg")!;
    expect(rewindSvg).toHaveAttribute("stroke-width", "1.36");
    expect(rewindSvg.querySelector("path")).toHaveAttribute(
      "d",
      "M5.65 3.6 2.5 6.75 5.65 9.9M2.7 6.75H9.35C14.4 6.75 14.4 14.1 9.35 14.1H7.25",
    );
  });
});
