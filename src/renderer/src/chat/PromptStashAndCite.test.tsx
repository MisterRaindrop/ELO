// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatFeed, ChatSnapshot } from "./chat-feed";
import { ChatView } from "./ChatView";
import { CitationChips } from "./CitationChips";
import { formatPromptWithCitations, type ChatCitation } from "./message-citation";
import { PromptStashBar } from "./PromptStashBar";
import {
  PROMPT_STASH_ATTACHMENT_TTL_MS,
  PromptStashStore,
  type StorageLike,
} from "./prompt-stash";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const baseSnapshot: ChatSnapshot = { agent: "claude", status: "idle", events: [], hasEarlier: false };

function memoryStorage(initial: string | null = null): StorageLike {
  let saved = initial;
  return {
    getItem: () => saved,
    setItem: (_key: string, value: string) => {
      saved = value;
    },
  };
}

function fakeFeed(initial: Partial<ChatSnapshot> = {}, draftKey?: string) {
  let listener: ((snapshot: ChatSnapshot) => void) | undefined;
  let current: ChatSnapshot = { ...baseSnapshot, ...initial };
  const feed: ChatFeed = {
    ...(draftKey ? { draftKey } : {}),
    subscribe: vi.fn((next: (snapshot: ChatSnapshot) => void) => {
      listener = next;
      next(current);
      return () => {
        listener = undefined;
      };
    }),
    loadEarlier: vi.fn(async () => undefined),
    send: vi.fn(async () => undefined),
    answer: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    dispose: vi.fn(),
  };
  return {
    feed,
    push: (next: Partial<ChatSnapshot>) =>
      act(() => {
        current = { ...current, ...next };
        listener?.(current);
      }),
  };
}

function selectTextInElement(element: HTMLElement, textToSelect?: string): () => void {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  let targetNode: Text | null = null;
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    if (!textToSelect || (node.textContent && node.textContent.includes(textToSelect))) {
      targetNode = node;
      break;
    }
  }
  if (!targetNode) throw new Error("No text node found to select");

  const content = targetNode.textContent ?? "";
  const start = textToSelect ? Math.max(0, content.indexOf(textToSelect)) : 0;
  const end = textToSelect ? start + textToSelect.length : content.length;

  const range = document.createRange();
  range.setStart(targetNode, start);
  range.setEnd(targetNode, end);
  range.getBoundingClientRect = () => ({
    x: 100,
    y: 120,
    top: 120,
    left: 100,
    bottom: 140,
    right: 260,
    width: 160,
    height: 20,
    toJSON: () => ({}),
  });

  const removeAllRanges = vi.fn();
  const fakeSelection = {
    isCollapsed: false,
    rangeCount: 1,
    toString: () => content.slice(start, end),
    getRangeAt: () => range,
    removeAllRanges,
  } as unknown as Selection;

  const spy = vi.spyOn(window, "getSelection").mockReturnValue(fakeSelection);
  return () => {
    spy.mockRestore();
  };
}

describe("CitationChips", () => {
  it("supports jumping to source message, inline comment editing via updateCitationComment, and removal", () => {
    const initial: ChatCitation[] = [
      {
        id: "cite-1",
        messageId: "msg-assistant-1",
        role: "assistant",
        quotedText: "Use an idempotent token for retries.",
        sourceLabel: "Claude Code",
        createdAt: 100,
      },
      {
        id: "cite-2",
        messageId: "msg-user-1",
        role: "user",
        quotedText: "Keep migration backwards compatible.",
        comment: "Must stay zero-downtime",
        createdAt: 200,
      },
    ];
    const onJumpToMessage = vi.fn();

    function Harness() {
      const [citations, setCitations] = useState<ChatCitation[]>(initial);
      return (
        <CitationChips
          citations={citations}
          language="en"
          onChange={setCitations}
          onJumpToMessage={onJumpToMessage}
        />
      );
    }

    render(<Harness />);

    // Jump to source message when clicking chip body
    fireEvent.click(screen.getByRole("button", { name: /Jump to source message: Claude Code/i }));
    expect(onJumpToMessage).toHaveBeenCalledWith("msg-assistant-1");

    // Open inline note editor via pencil icon and save note with Enter
    const firstChip = screen.getByText(/Use an idempotent token/).closest<HTMLElement>(".chat-citation-chip")!;
    fireEvent.click(within(firstChip).getByRole("button", { name: "Add note" }));
    const noteInput = within(firstChip).getByRole("textbox", { name: "Citation note" });
    fireEvent.change(noteInput, { target: { value: "  Apply this to webhook worker  " } });
    fireEvent.keyDown(noteInput, { key: "Enter" });

    expect(within(firstChip).getByText("Apply this to webhook worker")).toBeInTheDocument();

    // Edit existing note and clear it
    fireEvent.click(within(firstChip).getByRole("button", { name: "Edit note" }));
    const editInput = within(firstChip).getByRole("textbox", { name: "Citation note" });
    expect(editInput).toHaveValue("Apply this to webhook worker");
    fireEvent.change(editInput, { target: { value: "   " } });
    fireEvent.click(within(firstChip).getByRole("button", { name: "Save" }));
    expect(within(firstChip).queryByText("Apply this to webhook worker")).not.toBeInTheDocument();

    // Remove the second citation
    const secondChip = screen.getByText(/Keep migration backwards compatible/).closest<HTMLElement>(".chat-citation-chip")!;
    fireEvent.click(within(secondChip).getByRole("button", { name: "Remove citation" }));
    expect(screen.queryByText(/Keep migration backwards compatible/)).not.toBeInTheDocument();
    expect(screen.getByText(/Use an idempotent token/)).toBeInTheDocument();
  });
});

describe("PromptStashBar", () => {
  it("lists stashed entries with search, citation count, attachment expiry/host warnings, restore, and delete", () => {
    const store = new PromptStashStore(memoryStorage());
    const now = Date.now();
    const cite: ChatCitation = {
      id: "c1",
      messageId: "m1",
      role: "assistant",
      quotedText: "Check cache invalidation path.",
      createdAt: now,
    };

    const older = store.stash({
      text: "Refactor caching layer",
      scopeKey: "structured:stash-bar",
      citations: [cite],
      attachments: [
        {
          id: "att-expired",
          name: "old-trace.png",
          uploadedAt: now - PROMPT_STASH_ATTACHMENT_TTL_MS - 1000,
          hostId: "host-a",
        },
        {
          id: "att-other-host",
          name: "remote.png",
          uploadedAt: now - 1000,
          hostId: "host-b",
        },
      ],
    })!;
    const newer = store.stash({
      text: "Deploy database migration",
      scopeKey: "structured:stash-bar",
    })!;

    const onRestore = vi.fn();
    render(
      <PromptStashBar
        store={store}
        scopeKey="structured:stash-bar"
        currentHostId="host-a"
        language="en"
        onRestore={onRestore}
      />,
    );

    const trigger = screen.getByRole("button", { name: "Stash (2)" });
    fireEvent.click(trigger);

    const dialog = screen.getByRole("dialog", { name: "Stashed drafts" });
    expect(within(dialog).getByText("Refactor caching layer")).toBeInTheDocument();
    expect(within(dialog).getByText("Deploy database migration")).toBeInTheDocument();
    expect(within(dialog).getByText("1 citation")).toBeInTheDocument();
    expect(within(dialog).getByText("1 attachment expired")).toBeInTheDocument();
    expect(within(dialog).getByText("1 attachment from another host")).toBeInTheDocument();

    // Filter using search input
    const search = within(dialog).getByRole("searchbox", { name: "Search stashed drafts" });
    fireEvent.change(search, { target: { value: "caching" } });
    expect(within(dialog).getByText("Refactor caching layer")).toBeInTheDocument();
    expect(within(dialog).queryByText("Deploy database migration")).not.toBeInTheDocument();

    // Clear search and delete the newer entry
    fireEvent.change(search, { target: { value: "" } });
    const deployItem = within(dialog).getByText("Deploy database migration").closest<HTMLElement>("li")!;
    fireEvent.click(within(deployItem).getByRole("button", { name: "Delete" }));
    expect(within(dialog).queryByText("Deploy database migration")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Stash (1)" })).toBeInTheDocument();
    expect(store.restore(newer.id)).toBeUndefined();

    // Restore remaining entry
    const cacheItem = within(dialog).getByText("Refactor caching layer").closest<HTMLElement>("li")!;
    fireEvent.click(within(cacheItem).getByRole("button", { name: "Restore" }));
    expect(onRestore).toHaveBeenCalledWith(expect.objectContaining({ id: older.id, text: "Refactor caching layer", citations: [cite] }));
    expect(screen.queryByRole("dialog", { name: "Stashed drafts" })).not.toBeInTheDocument();
    expect(store.list({ scopeKey: "structured:stash-bar" })).toHaveLength(0);
  });
});

describe("ChatView Prompt Stash & Citation integration", () => {
  it("stashes draft + citations with Cmd+S, restores latest when 1 exists, and opens picker when multiple exist", () => {
    const stashStore = new PromptStashStore(memoryStorage());
    const scopeKey = "structured:cmd-s-flow";
    const { feed } = fakeFeed(
      {
        events: [{ id: "a1", kind: "assistant", text: "Always validate webhook signatures." }],
      },
      scopeKey,
    );

    const { container } = render(<ChatView feed={feed} language="en" stashStore={stashStore} />);
    const composer = screen.getByRole("textbox", { name: "Message Claude Code" });

    // Select text inside assistant bubble and click "Cite"
    const assistantRow = container.querySelector<HTMLElement>('.chat-row--assistant[data-row="a1"]')!;
    const restoreSelection = selectTextInElement(assistantRow, "validate webhook signatures");
    try {
      fireEvent(document, new Event("selectionchange"));
      fireEvent.click(screen.getByRole("button", { name: "Cite" }));
    } finally {
      restoreSelection();
    }

    const citationsRegion = screen.getByRole("region", { name: "Attached message citations" });
    expect(within(citationsRegion).getByText(/validate webhook signatures/)).toBeInTheDocument();

    // Type draft and press Cmd+S -> stashes text + citations, clears composer, shows toast
    fireEvent.change(composer, { target: { value: "Write a unit test for this." } });
    fireEvent.keyDown(composer, { key: "s", metaKey: true });

    expect(composer).toHaveValue("");
    expect(screen.queryByRole("region", { name: "Attached message citations" })).not.toBeInTheDocument();
    expect(screen.getByText("Draft stashed")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Stash (1)" })).toBeInTheDocument();

    // Press Cmd+S on empty composer when exactly 1 stashed entry exists -> pops & restores draft + citations
    fireEvent.keyDown(composer, { key: "s", metaKey: true });
    expect(composer).toHaveValue("Write a unit test for this.");
    expect(
      within(screen.getByRole("region", { name: "Attached message citations" })).getByText(/validate webhook signatures/),
    ).toBeInTheDocument();
    expect(stashStore.list({ scopeKey })).toHaveLength(0);

    // Stash two entries via Ctrl+S and verify Cmd+S on empty composer opens the picker
    fireEvent.keyDown(composer, { key: "s", ctrlKey: true });
    fireEvent.change(composer, { target: { value: "Second draft to stash" } });
    fireEvent.keyDown(composer, { key: "s", ctrlKey: true });

    expect(composer).toHaveValue("");
    expect(screen.getByRole("button", { name: "Stash (2)" })).toBeInTheDocument();

    fireEvent.keyDown(composer, { key: "s", metaKey: true });
    const dialog = screen.getByRole("dialog", { name: "Stashed drafts" });
    expect(within(dialog).getByText("Write a unit test for this.")).toBeInTheDocument();
    expect(within(dialog).getByText("Second draft to stash")).toBeInTheDocument();

    // Pick the first draft from the popover
    const firstItem = within(dialog).getByText("Write a unit test for this.").closest<HTMLElement>("li")!;
    fireEvent.click(within(firstItem).getByRole("button", { name: "Restore" }));
    expect(composer).toHaveValue("Write a unit test for this.");
    expect(
      within(screen.getByRole("region", { name: "Attached message citations" })).getByText(/validate webhook signatures/),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Stash (1)" })).toBeInTheDocument();
  });

  it("jumps to a cited message outside the virtual window", () => {
    const { feed } = fakeFeed({ events: [
      { id: "source", kind: "assistant", text: "Original advice" },
      ...Array.from({ length: 100 }, (_, i) => ({ id: `r${i}`, kind: "notice" as const, text: `Line ${i}` })),
    ] });
    const { container } = render(<ChatView feed={feed} language="en" />);
    const scroll = container.querySelector<HTMLElement>(".chat-view__scroll")!;
    Object.defineProperties(scroll, { clientHeight: { value: 480 }, scrollHeight: { value: 9696 } });
    fireEvent.scroll(scroll);
    const restoreSelection = selectTextInElement(scroll.querySelector<HTMLElement>('[data-row="source"]')!);
    try {
      fireEvent(document, new Event("selectionchange"));
      fireEvent.click(screen.getByRole("button", { name: "Cite" }));
    } finally {
      restoreSelection();
    }
    scroll.scrollTop = 8000;
    fireEvent.scroll(scroll);
    expect(scroll.querySelector('[data-row="source"]')).toBeNull();
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = function () {
      if (this.dataset.row === "source") scroll.scrollTop = 0;
    };
    try {
      fireEvent.click(screen.getByRole("button", { name: /Jump to source message: Claude Code/i }));
      expect(scroll.scrollTop).toBe(0);
    } finally {
      HTMLElement.prototype.scrollIntoView = original;
    }
    expect(scroll.querySelector('[data-row="source"].chat-row--citation-flash')).toBeTruthy();
    expect(scroll.querySelectorAll("[data-row]").length).toBeLessThan(40);
  });

  it("cites selected assistant text, edits inline note, jumps to source, and sends formatPromptWithCitations payload", async () => {
    const stashStore = new PromptStashStore(memoryStorage());
    const { feed } = fakeFeed(
      {
        events: [
          { id: "a-msg-1", kind: "assistant", text: "Retry with exponential backoff and jitter." },
        ],
      },
      "structured:cite-send",
    );

    const { container } = render(<ChatView feed={feed} language="en" stashStore={stashStore} />);
    const assistantRow = container.querySelector<HTMLElement>('.chat-row--assistant[data-row="a-msg-1"]')!;
    const scrollIntoView = vi.fn();
    assistantRow.scrollIntoView = scrollIntoView;

    // Select text and click Cite
    const restoreSelection = selectTextInElement(assistantRow, "exponential backoff and jitter");
    try {
      fireEvent(document, new Event("selectionchange"));
      fireEvent.click(screen.getByRole("button", { name: "Cite" }));
    } finally {
      restoreSelection();
    }

    // Jump to source message via chip click
    fireEvent.click(screen.getByRole("button", { name: /Jump to source message: Claude Code/i }));
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "center" });

    // Attach inline note to the citation
    fireEvent.click(screen.getByRole("button", { name: "Add note" }));
    const noteInput = screen.getByRole("textbox", { name: "Citation note" });
    fireEvent.change(noteInput, { target: { value: "Cap max delay at 30s" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    // Type prompt and send
    const composer = screen.getByRole("textbox", { name: "Message Claude Code" });
    fireEvent.change(composer, { target: { value: "Implement this helper." } });
    fireEvent.keyDown(composer, { key: "Enter" });

    const expected = formatPromptWithCitations("Implement this helper.", [
      {
        id: "expected",
        messageId: "a-msg-1",
        role: "assistant",
        quotedText: "exponential backoff and jitter",
        sourceLabel: "Claude Code",
        comment: "Cap max delay at 30s",
        createdAt: 0,
      },
    ]);

    await waitFor(() => expect(feed.send).toHaveBeenCalledWith(expected, []));
    expect(composer).toHaveValue("");
    expect(screen.queryByRole("region", { name: "Attached message citations" })).not.toBeInTheDocument();
  });

  it("allows sending or steering a citation-only follow-up while working and clears citations after send", async () => {
    const stashStore = new PromptStashStore(memoryStorage());
    const { feed } = fakeFeed(
      {
        status: "working",
        supportsSteer: true,
        events: [{ id: "a-steer-1", kind: "assistant", text: "Consider splitting the worker queue." }],
      },
      "structured:cite-steer",
    );

    const { container } = render(<ChatView feed={feed} language="en" stashStore={stashStore} />);
    const assistantRow = container.querySelector<HTMLElement>('.chat-row--assistant[data-row="a-steer-1"]')!;

    const restoreSelection = selectTextInElement(assistantRow, "splitting the worker queue");
    try {
      fireEvent(document, new Event("selectionchange"));
      fireEvent.click(screen.getByRole("button", { name: "Cite" }));
    } finally {
      restoreSelection();
    }

    // Even with empty composer text, Steer now & Send are enabled because a citation is attached
    const steerBtn = screen.getByRole("button", { name: "Steer now" });
    expect(steerBtn).not.toBeDisabled();
    fireEvent.click(steerBtn);

    await waitFor(() =>
      expect(feed.send).toHaveBeenCalledWith(
        "Claude Code\n\n> splitting the worker queue",
        [],
        { mode: "steer" },
      ),
    );
    expect(screen.queryByRole("region", { name: "Attached message citations" })).not.toBeInTheDocument();
  });

  it("offers side-ask beside cite in the selection toolbar and supports Cmd+L / Cmd+E shortcuts", () => {
    const onSideAsk = vi.fn();
    const { feed } = fakeFeed(
      {
        events: [{ id: "u-side-1", kind: "user", text: "全球平均气温猜一下多少度" }],
      },
      "structured:cite-side-ask",
    );

    const { container } = render(<ChatView feed={feed} language="zh-CN" onSideAsk={onSideAsk} />);
    const userRow = container.querySelector<HTMLElement>('.chat-row--user[data-row="u-side-1"]')!;

    const restoreSelection = selectTextInElement(userRow, "全球平均气温");
    try {
      fireEvent(document, new Event("selectionchange"));
      expect(screen.getByRole("button", { name: "引用" })).toBeVisible();
      expect(screen.getByRole("button", { name: "侧边提问" })).toBeVisible();
      fireEvent.keyDown(document, { key: "e", code: "KeyE", metaKey: true });
    } finally {
      restoreSelection();
    }

    expect(onSideAsk).toHaveBeenCalledWith(expect.objectContaining({
      messageId: "u-side-1",
      quotedText: "全球平均气温",
    }));

    const restoreAgain = selectTextInElement(userRow, "多少度");
    try {
      fireEvent(document, new Event("selectionchange"));
      fireEvent.keyDown(document, { key: "l", code: "KeyL", metaKey: true });
    } finally {
      restoreAgain();
    }

    expect(screen.getByRole("region", { name: "已引用的消息片段" })).toHaveTextContent("多少度");
  });
});
