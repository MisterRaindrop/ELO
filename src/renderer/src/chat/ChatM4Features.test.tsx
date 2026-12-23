// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatFeed, ChatSnapshot } from "./chat-feed";
import type { DictationAdapter } from "./ChatDictationButton";
import { ChatView, parseClearCommand } from "./ChatView";

afterEach(cleanup);

function makeFeed(snapshot: ChatSnapshot, overrides: Partial<ChatFeed> = {}): ChatFeed {
  return {
    draftKey: `test-m4-${Math.random().toString(36).slice(2)}`,
    subscribe: (listener) => {
      listener(snapshot);
      return () => undefined;
    },
    loadEarlier: vi.fn(async () => undefined),
    send: vi.fn(async () => undefined),
    answer: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    dispose: vi.fn(),
    ...overrides,
  };
}

describe("M4 ChatView features (/clear, Dual Rewind, Composer Dictation)", () => {
  it("parses and executes /clear via feed.clearContext() without calling feed.send()", async () => {
    expect(parseClearCommand("/clear")).toBe(true);
    expect(parseClearCommand(" /CLEAR  ")).toBe(true);
    expect(parseClearCommand("/clear extra")).toBe(false);

    const clearContext = vi.fn(async () => undefined);
    const feed = makeFeed(
      {
        agent: "codex",
        status: "idle",
        hasEarlier: false,
        events: [{ id: "u1", kind: "user", text: "Hello" }],
      },
      { clearContext },
    );

    render(<ChatView feed={feed} language="en" />);

    const box = screen.getByRole("textbox");
    fireEvent.change(box, { target: { value: "/clear" } });
    // Built-in /clear appears in slash menu
    expect(screen.getByRole("option", { name: /\/clear/u })).toBeTruthy();

    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(clearContext).toHaveBeenCalledTimes(1));
    expect(feed.send).not.toHaveBeenCalled();
    expect((box as HTMLTextAreaElement).value).toBe("");
  });

  it("supports dual rewind (conversation history + optional workspace restore) from a user message", async () => {
    const rewind = vi.fn(async () => undefined);
    const feed = makeFeed(
      {
        agent: "claude",
        status: "idle",
        hasEarlier: false,
        events: [
          { id: "u1", kind: "user", text: "First prompt" },
          { id: "a1", kind: "assistant", text: "First reply" },
          { id: "u2", kind: "user", text: "Second prompt" },
          { id: "a2", kind: "assistant", text: "Second reply" },
        ],
      },
      { rewind },
    );

    render(<ChatView feed={feed} language="en" />);

    const editButtons = screen.getAllByRole("button", { name: "Edit from here" });
    fireEvent.click(editButtons[1]!);

    // Dual rewind dialog opens with conversation rewind checked by default
    const convoCheckbox = await screen.findByRole("checkbox", { name: /Also rewind conversation from here/i });
    expect(convoCheckbox).toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "Rewind & edit" }));
    await waitFor(() => expect(rewind).toHaveBeenCalledWith("u2"));
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Second prompt");
  });

  it("appends finalized voice dictation transcript into composer draft", () => {
    let emitFinal: ((text: string) => void) | undefined;
    const stopMock = vi.fn();
    const adapter: DictationAdapter = {
      supported: true,
      start: ({ onFinal }) => {
        emitFinal = onFinal;
        return { stop: stopMock };
      },
    };
    const feed = makeFeed({
      agent: "codex",
      status: "idle",
      hasEarlier: false,
      events: [],
    });

    render(<ChatView feed={feed} language="en" dictationAdapter={adapter} />);

    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "Please refactor" } });

    const add = screen.getByRole("button", { name: "Attachments and tools" });
    fireEvent.click(add);
    const micBtn = screen.getByRole("button", { name: "Voice dictation" });
    fireEvent.click(micBtn);
    expect(add).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("button", { name: "Stop voice dictation" })).toHaveAttribute("aria-pressed", "true");

    act(() => {
      emitFinal?.("the auth module");
    });
    expect(box.value).toBe("Please refactor the auth module");

    fireEvent.click(screen.getByRole("button", { name: "Stop voice dictation" }));
    expect(stopMock).toHaveBeenCalledTimes(1);
  });

  it("ignores delayed onEnd/onFinal callbacks from a previously stopped dictation session", () => {
    const callbacks: Array<{ onFinal: (t: string) => void; onEnd: () => void; stop: ReturnType<typeof vi.fn> }> = [];
    const adapter: DictationAdapter = {
      supported: true,
      start: ({ onFinal, onEnd }) => {
        const stop = vi.fn();
        callbacks.push({ onFinal, onEnd, stop });
        return { stop };
      },
    };
    const feed = makeFeed({
      agent: "codex",
      status: "idle",
      hasEarlier: false,
      events: [],
    });

    const { unmount } = render(<ChatView feed={feed} language="en" dictationAdapter={adapter} />);

    // Open + menu -> start session A -> stop session A -> immediately start session B
    fireEvent.click(screen.getByRole("button", { name: "Attachments and tools" }));
    fireEvent.click(screen.getByRole("button", { name: "Voice dictation" }));
    fireEvent.click(screen.getByRole("button", { name: "Stop voice dictation" }));
    fireEvent.click(screen.getByRole("button", { name: "Attachments and tools" }));
    fireEvent.click(screen.getByRole("button", { name: "Voice dictation" }));
    expect(callbacks).toHaveLength(2);

    // Delayed callbacks from session A must NOT affect session B or clear its ref
    act(() => {
      callbacks[0]!.onFinal("stale A text");
      callbacks[0]!.onEnd();
    });
    expect(screen.getByRole("button", { name: "Stop voice dictation" })).toHaveAttribute("aria-pressed", "true");
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");

    // Session B still works and stops cleanly on unmount
    act(() => {
      callbacks[1]!.onFinal("live B text");
    });
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("live B text");
    unmount();
    expect(callbacks[1]!.stop).toHaveBeenCalledTimes(1);
  });
});
