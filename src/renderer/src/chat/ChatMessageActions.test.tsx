// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CheckpointDiffResult, CheckpointRestoreResult } from "../../../shared/checkpoints";
import type { ChatEvent, ChatFeed, ChatSnapshot } from "./chat-feed";
import { ChatMessageActions } from "./ChatMessageActions";
import { ChatView, parseSideChatCommand } from "./ChatView";

afterEach(cleanup);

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
  it("puts prompt back into composer immediately when user message has no checkpointId", () => {
    const event: ChatEvent = { id: "u1", kind: "user", text: "Explain the parser" };
    const onEditFromHere = vi.fn();
    render(<ChatMessageActions event={event} language="en" onEditFromHere={onEditFromHere} />);

    fireEvent.click(screen.getByRole("button", { name: "Edit from here" }));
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

    fireEvent.click(screen.getByRole("button", { name: "Edit from here" }));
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

    fireEvent.click(screen.getByRole("button", { name: "Edit from here" }));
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
      events: [{ id: "a1", kind: "assistant", text: "Working on refactor" }],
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

    // Fork from assistant row
    fireEvent.click(screen.getByRole("button", { name: "Fork side chat" }));
    await waitFor(() => expect(onForkSideChat).toHaveBeenCalledWith({ upToEventId: "a1" }));

    // /side command while parent is working forks without calling feed.send or feed.stop
    const box = screen.getByRole("textbox");
    fireEvent.change(box, { target: { value: "/btw how does caching work?" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(onForkSideChat).toHaveBeenCalledWith({ question: "how does caching work?" }));
    expect(feed.send).not.toHaveBeenCalled();
    expect(feed.stop).not.toHaveBeenCalled();
  });
});
