// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ipcChannels } from "../../../shared/contracts";
import { handoffChannels } from "../../../shared/handoff";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import { showToast } from "../Toasts";
import { useConversationSwitch } from "./use-conversation-switch";

vi.mock("../Toasts", () => ({ showToast: vi.fn() }));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const chat: StructuredChatSummary = {
  id: "source",
  title: "Source",
  hostId: "host",
  cwd: "/repo",
  createdAt: "today",
  status: "idle",
  agent: "antigravity",
};
const session = { id: "created", hostId: chat.hostId, provider: "moshi", agentType: chat.agent };
const snapshot = { hosts: [{ host: { id: chat.hostId }, sessions: [session] }] };
const id = "0f0e0d0c-1111-4222-8333-444455556666";

function setup(
  latest = chat,
  extraInstructionForChat?: (chatId: string) => string | undefined | Promise<string | undefined>,
) {
  const invoke = vi.fn(async (channel: string, _input?: unknown): Promise<unknown> => {
    if (channel === ipcChannels.structuredChatList) return [latest];
    if (channel === ipcChannels.sessionStart) return { ...snapshot, startedSessionId: session.id, launch: "sent" };
    if (channel === ipcChannels.snapshotGet) return snapshot;
    if (channel === handoffChannels.handoff) return { targetMode: "terminal", sessionId: session.id };
    throw new Error(channel);
  });
  const addChat = vi.fn(),
    openChat = vi.fn(),
    showTerminal = vi.fn();
  const hook = renderHook(
    (viewKey: string) =>
      useConversationSwitch({
        language: "en",
        viewKey,
        invoke: invoke as never,
        addChat,
        openChat,
        showTerminal,
        extraInstructionForChat,
      }),
    { initialProps: "source" },
  );
  return { ...hook, invoke, addChat, openChat, showTerminal };
}

describe("switching conversation surfaces", () => {
  it("keeps the source selected during a cold import, then uses current actions without stealing focus", async () => {
    let ready!: () => void;
    const prepareChat = () =>
      new Promise<void>((resolve) => {
        ready = resolve;
      });
    const invoke = vi.fn().mockResolvedValue({ chat });
    const addChat = vi.fn(),
      first = vi.fn(),
      second = vi.fn();
    const { result, rerender } = renderHook(
      ({ openChat, viewKey }) =>
        useConversationSwitch({
          language: "en",
          invoke,
          addChat,
          openChat,
          showTerminal: vi.fn(),
          prepareChat,
          viewKey,
        }),
      { initialProps: { openChat: first, viewKey: "terminal" } },
    );
    const source = { kind: "terminal", id: "one" } as const;
    const handoff = result.current.handoffToChat;
    let done!: Promise<void>;
    act(() => {
      done = handoff(source);
    });
    expect(result.current.busy.has("terminal:one")).toBe(true);
    expect(invoke).toHaveBeenCalledOnce();
    expect(first).not.toHaveBeenCalled();
    rerender({ openChat: second, viewKey: "other" });
    expect(result.current.handoffToChat).toBe(handoff);
    await act(async () => {
      ready();
      await done;
    });
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith(chat, false, source, expect.any(Object));
  });

  it("holds a cold page failure behind the in-flight launch and leaves the original pane available", async () => {
    let finish!: (result: unknown) => void;
    const invoke = vi.fn().mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const showTerminal = vi.fn();
    const { result } = renderHook(() =>
      useConversationSwitch({
        language: "en",
        invoke,
        addChat: vi.fn(),
        openChat: vi.fn(),
        showTerminal,
        prepareTerminal: vi.fn().mockRejectedValue(new Error("Terminal import failed")),
      }),
    );
    let done!: Promise<void>;
    await act(async () => {
      done = result.current.continueOrHandoffChatInTerminal(chat);
    });
    expect(result.current.busy.has("chat:source")).toBe(true);
    await act(() => result.current.continueOrHandoffChatInTerminal(chat));
    expect(invoke).toHaveBeenCalledOnce();
    await act(async () => {
      finish({ session });
      await done;
    });
    expect(result.current.busy.size).toBe(0);
    expect(showTerminal).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith(expect.any(String), "Terminal import failed", { tone: "error" });
  });

  it("ignores handoff completions after the workspace unmounts", async () => {
    const { result, invoke, unmount, addChat, openChat } = setup();
    invoke.mockResolvedValueOnce({ chat, sendError: "offline" });
    let done!: Promise<void>;
    act(() => {
      done = result.current.handoffToChat({ kind: "terminal", id: "one" });
    });
    unmount();
    await done;
    expect(addChat).not.toHaveBeenCalled();
    expect(openChat).not.toHaveBeenCalled();
    expect(showToast).not.toHaveBeenCalled();
  });

  it("waits for a cold queue read and leaves the chat intact if the read fails", async () => {
    const read = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue("check tests");
    const { result, invoke, showTerminal } = setup(chat, read);
    await act(() => result.current.continueOrHandoffChatInTerminal(chat));
    expect(invoke).not.toHaveBeenCalled();
    expect(showTerminal).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith(expect.any(String), "offline", { tone: "error" });
    await act(() => result.current.continueOrHandoffChatInTerminal(chat));
    expect(invoke).toHaveBeenCalledWith(
      handoffChannels.handoff,
      expect.objectContaining({ extraInstruction: "check tests" }),
    );
  });

  it.each(["claude", "codex"] as const)(
    "forks %s using the refreshed conversation id and preserves permission",
    async (agent) => {
      const { result, invoke, showTerminal } = setup({ ...chat, agent, agentSessionId: id, permission: "read-only" });
      await act(() => result.current.continueOrHandoffChatInTerminal({ ...chat, agent }));
      expect(invoke).toHaveBeenCalledWith(ipcChannels.sessionStart, {
        agent: "shell",
        hostId: chat.hostId,
        directory: chat.cwd,
        continueChatId: chat.id,
        permission: "read-only",
        prompt:
          agent === "claude"
            ? `claude --resume ${id} --fork-session --permission-mode plan`
            : `codex fork ${id} --sandbox read-only --ask-for-approval on-request`,
      });
      expect(invoke).not.toHaveBeenCalledWith(handoffChannels.handoff, expect.anything());
      expect(showTerminal).toHaveBeenCalledWith(session, true, chat.id, false);
    },
  );

  it.each(["antigravity", "gemini", "claude", "codex"] as const)(
    "hands off %s with no current native resume id and forwards queued follow-ups",
    async (agent) => {
      const { result, invoke, showTerminal } = setup({ ...chat, agent }, () => "Queued follow-up:\n1. check tests");
      await act(() => result.current.continueOrHandoffChatInTerminal({ ...chat, agent, agentSessionId: id }));
      expect(invoke).toHaveBeenCalledWith(handoffChannels.handoff, {
        source: { kind: "chat", id: chat.id },
        targetMode: "terminal",
        extraInstruction: "Queued follow-up:\n1. check tests",
      });
      expect(invoke).not.toHaveBeenCalledWith(ipcChannels.sessionStart, expect.anything());
      expect(showTerminal).toHaveBeenCalledWith(session, true, chat.id, false);
    },
  );

  it("shares a synchronous lock across repeated Continue-in-chat clicks and awaits async openChat cleanup", async () => {
    const { result, invoke, rerender, addChat, openChat } = setup();
    const source = { kind: "terminal", id: "source" } as const;
    let resolve!: (value: unknown) => void;
    let resolveOpen!: () => void;
    invoke.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    openChat.mockImplementationOnce(
      () =>
        new Promise<void>((done) => {
          resolveOpen = done;
        }),
    );
    let pending!: Promise<void>;
    act(() => {
      pending = result.current.handoffToChat(source, { targetAgentType: "antigravity", model: "gemini-3-pro" });
      void result.current.handoffToChat(source, { effort: "high" });
      void result.current.handoffToChat(source, { permission: "full" });
    });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(result.current.busy.has("terminal:source")).toBe(true);
    rerender("another tab");
    rerender("source");
    await act(async () => {
      resolve({ targetMode: "chat", chat, transcriptAvailable: true });
      await Promise.resolve();
    });
    // Lock must stay held until async openChat cleanup finishes.
    expect(result.current.busy.has("terminal:source")).toBe(true);
    await act(async () => {
      resolveOpen();
      await pending;
    });
    expect(addChat).toHaveBeenCalledWith(chat);
    expect(openChat).toHaveBeenCalledWith(chat, false, source, { hadSendError: false, transcriptAvailable: true });
    expect(result.current.busy.size).toBe(0);
  });

  it("warns and reports transcriptAvailable=false when terminal transcript could not be read", async () => {
    const { result, invoke, openChat } = setup();
    const source = { kind: "terminal", id: "source" } as const;
    invoke.mockResolvedValueOnce({ targetMode: "chat", chat, transcriptAvailable: false });
    await act(() => result.current.handoffToChat(source));
    expect(openChat).toHaveBeenCalledWith(chat, true, source, { hadSendError: false, transcriptAvailable: false });
    expect(showToast).toHaveBeenCalledWith(
      "Opened new chat (original terminal kept)",
      "Could not read terminal transcript; the original terminal was kept running.",
      { tone: "error" },
    );
  });

  it("keeps independent chats busy, deduplicates calls and permits retry after failure", async () => {
    const { result, invoke, showTerminal } = setup();
    let reject!: (error: Error) => void;
    invoke.mockReturnValueOnce(
      new Promise((_, fail) => {
        reject = fail;
      }),
    );
    let pending!: Promise<void>;
    await act(async () => {
      pending = result.current.continueOrHandoffChatInTerminal(chat);
      await result.current.continueOrHandoffChatInTerminal({ ...chat, id: "other" });
      await result.current.continueOrHandoffChatInTerminal(chat);
    });
    expect(showTerminal).toHaveBeenCalledTimes(1);
    expect(result.current.busy).toEqual(new Set(["chat:source"]));
    await act(async () => {
      reject(new Error("offline"));
      await pending;
    });
    expect(showToast).toHaveBeenCalledWith(expect.any(String), "offline", { tone: "error" });
    expect(result.current.busy.size).toBe(0);
    await act(() => result.current.continueOrHandoffChatInTerminal(chat));
    expect(showTerminal).toHaveBeenCalledTimes(2);
  });

  it("reports a missing terminal and partial launch failures without claiming a missing session", async () => {
    const { result, invoke, showTerminal } = setup();
    invoke.mockResolvedValueOnce({ targetMode: "terminal", sessionId: "unknown" });
    await act(() => result.current.continueOrHandoffChatInTerminal(chat));
    expect(showTerminal).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith(expect.any(String), "Created terminal not found", { tone: "error" });
    invoke.mockResolvedValueOnce({ targetMode: "terminal", sessionId: session.id, launchError: "CLI missing" });
    await act(() => result.current.continueOrHandoffChatInTerminal(chat));
    expect(showTerminal).toHaveBeenCalledWith(session, true, chat.id, true);
    expect(showToast).toHaveBeenCalledWith(expect.any(String), "CLI missing", { tone: "error" });
  });
});
