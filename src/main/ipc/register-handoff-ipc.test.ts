import { describe, expect, it, vi } from "vitest";
import type { AppSnapshot, HostRecord } from "../../shared/contracts";
import { handoffChannels, handoffInvokeChannels } from "../../shared/handoff";
import { terminalAgentLaunch } from "../sessions/agent-launch";
import { parseStartSessionInput } from "../sessions/new-session";
import { registerHandoffIpc, type HandoffIpcDependencies } from "./register-handoff-ipc";

const host: HostRecord = {
  id: "host-1",
  displayName: "Local Mac",
  address: "127.0.0.1",
  sshPort: 22,
  username: "dev",
  authKind: "ssh-agent",
  preferredTransport: "ssh",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

function makeDeps(): HandoffIpcDependencies & {
  createChat: ReturnType<typeof vi.fn>;
  startSessionMock: ReturnType<typeof vi.fn>;
} {
  const createChat = vi.fn(async (input) => ({
    chat: {
      id: "chat-new",
      hostId: input.hostId,
      cwd: input.directory ?? "/repo",
      agent: input.agent,
      title: input.title ?? "New",
      createdAt: "2026-01-01T00:00:00Z",
      status: "working" as const,
      ...(input.accountId ? { accountId: input.accountId } : {}),
    },
  }));
  const startSessionMock = vi.fn(async (input: unknown) => {
    parseStartSessionInput(input);
    return {
      tasks: [],
      stages: [],
      hosts: [],
      language: "en" as const,
      startedSessionId: "term-new",
      launch: "sent" as const,
    };
  });
  const snapshot: AppSnapshot = {
    tasks: [],
    stages: [],
    language: "en",
    hosts: [
      {
        host,
        runtimeState: "online",
        sessions: [
          {
            id: "term-1",
            provider: "moshi",
            hostId: host.id,
            remoteSessionId: "term-1",
            displayName: "Backend API",
            agentType: "claude",
            cwd: "/repo/api",
            runtimeState: "idle",
          },
        ],
      },
    ],
  };

  return {
    createChat,
    startSessionMock,
    getSnapshot: () => snapshot,
    getHost: async (id) => (id === host.id ? host : undefined),
    readTerminalTranscript: vi.fn(async () => ({
      available: true as const,
      agent: "claude" as const,
      identity: "id-1",
      start: 0,
      events: [
        { id: "e1", kind: "user" as const, text: "Add rate limiting", offset: 0 },
        { id: "e2", kind: "tool" as const, name: "edit_file", text: '{"path":"src/rate.ts"}', offset: 10 },
        { id: "e3", kind: "assistant" as const, text: "Implemented token bucket in src/rate.ts", offset: 20 },
      ],
    })),
    inspectGit: vi.fn(async () => ({
      directory: "/repo/api",
      repositoryPath: "/repo/api",
      branch: "feat/rate-limit",
      detached: false,
      changes: [{ path: "src/rate.ts", indexStatus: "M", worktreeStatus: " " }],
      commits: [],
    })),
    structuredChats: {
      getRecord: vi.fn(async (id: string) => id === "chat-1" ? {
        id: "chat-1",
        hostId: host.id,
        cwd: "/repo/web",
        agent: "codex" as const,
        title: "UI Polish",
        createdAt: "2026-01-01T00:00:00Z",
        accountId: "work-acct",
        model: "gpt-5.4",
      } : undefined),
      snapshot: vi.fn(async () => ({
        chatId: "chat-1",
        version: 1,
        snapshot: {
          agent: "codex",
          status: "working" as const,
          hasEarlier: false,
          events: [
            { id: "u1", kind: "user" as const, text: "Refactor header" },
            { id: "a1", kind: "assistant" as const, text: "Header refactored cleanly" },
            { id: "u2", kind: "user" as const, text: "Now update footer" },
          ],
        },
      })),
      create: createChat,
    },
    startSession: startSessionMock,
  };
}

describe("registerHandoffIpc", () => {
  it("isolates cross-agent chat and side chat and preserves explicit auto", async () => {
    const deps = makeDeps();
    const record = await deps.structuredChats!.getRecord!("chat-1");
    deps.structuredChats!.getRecord = async () => ({ ...record!, effort: "high" });
    const handlers = new Map<string, (event: Electron.IpcMainInvokeEvent, value: unknown) => unknown>();
    registerHandoffIpc((ch, fn) => handlers.set(ch, fn), deps);
    const ev = {} as Electron.IpcMainInvokeEvent;
    const input = { chatId: "chat-1", targetAgentType: "claude" };
    await handlers.get(handoffChannels.handoff)!(ev, { ...input, targetMode: "chat" });
    await handlers.get(handoffChannels.forkSideChat)!(ev, input);
    expect(deps.createChat).toHaveBeenCalledTimes(2);
    for (const [chat] of deps.createChat.mock.calls) {
      expect(chat).toMatchObject({ agent: "claude" });
      for (const key of ["model", "effort", "accountId"]) expect(chat).not.toHaveProperty(key);
    }
    await handlers.get(handoffChannels.handoff)!(ev, { ...input, targetMode: "chat", model: "opus", effort: "max" });
    expect(deps.createChat).toHaveBeenLastCalledWith(expect.objectContaining({ model: "opus", effort: "max" }));
    await handlers.get(handoffChannels.handoff)!(ev, { chatId: "chat-1", targetMode: "chat", effort: "auto" });
    expect(deps.createChat).toHaveBeenLastCalledWith(expect.objectContaining({ effort: "auto", accountId: "work-acct" }));
    await handlers.get(handoffChannels.handoff)!(ev, { ...input, targetMode: "terminal" });
    const terminal = deps.startSessionMock.mock.calls[0]?.[0];
    expect(terminal).toMatchObject({ agent: "claude" });
    for (const key of ["model", "effort", "accountId", "continueChatId"]) expect(terminal).not.toHaveProperty(key);
  });

  describe.each(["codex", "agy", "unknown"] as const)("%s cloud terminal", (provider) => {
    it.each([
      [handoffChannels.summarize, { sessionId: "term-1" }],
      [handoffChannels.handoff, { source: { kind: "terminal", id: "term-1" }, targetMode: "chat" }],
      [handoffChannels.handoff, { sessionId: "term-1", targetMode: "terminal" }],
      [handoffChannels.forkSideChat, { sessionId: "term-1", question: "What changed?" }],
    ] as const)("rejects %s before reading or replaying the launch prompt (%j)", async (channel, input) => {
      const deps = makeDeps();
      const session = deps.getSnapshot().hosts[0].sessions[0];
      session.agentType = provider === "agy" ? "antigravity" : "codex";
      session.cloud = { provider };
      deps.getTerminalLaunchContext = vi.fn(() => ({ initialPrompt: "do not run locally" }));
      const handlers = new Map<string, (event: Electron.IpcMainInvokeEvent, value: unknown) => unknown>();
      registerHandoffIpc((ch, fn) => handlers.set(ch, fn), deps);

      await expect(handlers.get(channel)!({} as Electron.IpcMainInvokeEvent, input))
        .rejects.toThrow("云端会话暂不支持切回本地对话或侧聊 / Cloud sessions cannot hand off to local chat");
      expect(deps.readTerminalTranscript).not.toHaveBeenCalled();
      expect(deps.inspectGit).not.toHaveBeenCalled();
      expect(deps.getTerminalLaunchContext).not.toHaveBeenCalled();
      expect(deps.createChat).not.toHaveBeenCalled();
      expect(deps.startSessionMock).not.toHaveBeenCalled();
    });
  });

  it("summarizes both terminal sessions and structured chats, respecting upToEventId", async () => {
    const deps = makeDeps();
    const handlers = new Map<string, (event: Electron.IpcMainInvokeEvent, value: unknown) => unknown>();
    registerHandoffIpc((ch, fn) => handlers.set(ch, fn), deps);
    expect([...handlers.keys()].sort()).toEqual([...handoffInvokeChannels].sort());

    const ev = {} as Electron.IpcMainInvokeEvent;
    const termSummary = await handlers.get(handoffChannels.summarize)!(ev, { sessionId: "term-1" });
    expect(termSummary).toMatchObject({
      sourceKind: "terminal",
      sourceId: "term-1",
      branch: "feat/rate-limit",
      changedFiles: ["src/rate.ts"],
      latestConclusion: "Implemented token bucket in src/rate.ts",
    });

    const chatSummary = await handlers.get(handoffChannels.summarize)!(ev, {
      source: { kind: "chat", id: "chat-1" },
      upToEventId: "a1",
    }) as { summary: string };
    expect(chatSummary.summary).toContain("Refactor header");
    expect(chatSummary.summary).not.toContain("Now update footer");
  });

  it("hands off terminal -> chat and chat -> terminal carrying pinned account and continueChatId", async () => {
    const deps = makeDeps();
    const handlers = new Map<string, (event: Electron.IpcMainInvokeEvent, value: unknown) => unknown>();
    registerHandoffIpc((ch, fn) => handlers.set(ch, fn), deps);
    const ev = {} as Electron.IpcMainInvokeEvent;

    const toChat = await handlers.get(handoffChannels.handoff)!(ev, {
      source: { kind: "terminal", id: "term-1" },
      targetMode: "chat",
      targetAgentType: "codex",
      model: "gpt-5.4-mini",
      effort: "high",
      permission: "full",
    });
    expect(toChat).toMatchObject({ targetMode: "chat", chat: { id: "chat-new" } });
    expect(deps.createChat).toHaveBeenCalledWith(expect.objectContaining({
      hostId: host.id,
      directory: "/repo/api",
      agent: "codex",
      model: "gpt-5.4-mini",
      effort: "high",
      permission: "full",
      prompt: expect.stringContaining("# Handoff Compaction"),
    }));

    const toTerminal = await handlers.get(handoffChannels.handoff)!(ev, {
      source: { kind: "chat", id: "chat-1" },
      targetMode: "terminal",
      extraInstruction: "Focus on accessibility",
    });
    expect(toTerminal).toMatchObject({ targetMode: "terminal", sessionId: "term-new" });
    expect(deps.startSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      hostId: host.id,
      directory: "/repo/web",
      agent: "codex",
      continueChatId: "chat-1",
      prompt: expect.stringContaining("Focus on accessibility"),
    }));
  });

  it.each([
    ["antigravity", "default", "agy --model gemini-3-pro --effort high --prompt-interactive"],
    ["antigravity", "auto", "agy --model gemini-3-pro --effort high --mode auto --prompt-interactive"],
    ["antigravity", "read-only", "agy --model gemini-3-pro --effort high --mode plan --sandbox --prompt-interactive"],
    ["antigravity", "full", "agy --model gemini-3-pro --effort high --dangerously-skip-permissions --prompt-interactive"],
    ["gemini", "auto", "gemini -m gemini-3-pro --prompt-interactive"],
  ] as const)("launches %s with %s from a chat without a native id through the real parser and CLI builder", async (agent, permission, expected) => {
    const deps = makeDeps();
    const record = await deps.structuredChats!.getRecord!("chat-1");
    deps.structuredChats!.getRecord = async () => ({
      ...record!, agent, permission, effort: "high", model: "gemini-3-pro", title: "工作 (handoff) / ".repeat(12),
    });
    const handlers = new Map<string, (event: Electron.IpcMainInvokeEvent, value: unknown) => unknown>();
    registerHandoffIpc((ch, fn) => handlers.set(ch, fn), deps);
    const input = { source: { kind: "chat", id: "chat-1" }, targetMode: "terminal" };
    await handlers.get(handoffChannels.handoff)!({} as Electron.IpcMainInvokeEvent, input);
    expect(deps.structuredChats!.snapshot).toHaveBeenCalledWith({ chatId: "chat-1" }, { waitForHistory: true });
    const parsed = parseStartSessionInput(deps.startSessionMock.mock.calls[0]![0]);
    expect(parsed).toMatchObject({ hostId: host.id, agent, directory: "/repo/web", continueChatId: "chat-1" });
    expect(parsed.name).toBeUndefined();
    const launch = terminalAgentLaunch(agent, parsed);
    expect(launch.command).toContain(expected);
    expect(launch.command).toContain("Now update footer");
    expect(launch.command).toContain("Header refactored cleanly");
    expect(launch.afterStart).toBeUndefined();
  });

  it("does not silently relax read-only permissions for an ACP-only mode", async () => {
    const deps = makeDeps();
    const record = await deps.structuredChats!.getRecord!("chat-1");
    deps.structuredChats!.getRecord = async () => ({ ...record!, agent: "gemini", permission: "read-only" });
    const handlers = new Map<string, (event: Electron.IpcMainInvokeEvent, value: unknown) => unknown>();
    registerHandoffIpc((ch, fn) => handlers.set(ch, fn), deps);
    await expect(handlers.get(handoffChannels.handoff)!({} as Electron.IpcMainInvokeEvent,
      { chatId: "chat-1", targetMode: "terminal" })).rejects.toThrow("read-only");
    expect(deps.startSessionMock).not.toHaveBeenCalled();
  });

  it("keeps the agy agent for permission changes before a terminal transcript is available and skips sending an empty handoff prompt", async () => {
    const deps = makeDeps();
    deps.getSnapshot().hosts[0]!.sessions[0]!.agentType = "agy";
    deps.readTerminalTranscript = async () => undefined;
    const handlers = new Map<string, (event: Electron.IpcMainInvokeEvent, value: unknown) => unknown>();
    registerHandoffIpc((ch, fn) => handlers.set(ch, fn), deps);
    const result = await handlers.get(handoffChannels.handoff)!({} as Electron.IpcMainInvokeEvent,
      { sessionId: "term-1", targetMode: "chat", permission: "auto" });
    expect(result).toMatchObject({ targetMode: "chat", transcriptAvailable: false, prompt: "" });
    expect(deps.createChat).toHaveBeenCalledWith(expect.objectContaining({ agent: "antigravity", permission: "auto" }));
    expect(deps.createChat.mock.calls[0]![0]).not.toHaveProperty("prompt");
  });

  it("drops conflicting effort both at terminal launch and on return to chat", async () => {
    const deps = makeDeps();
    const record = await deps.structuredChats!.getRecord!("chat-1");
    const model = "gemini-4-neon-xhigh";
    deps.structuredChats!.getRecord = async () => ({ ...record!, agent: "antigravity", model, effort: "high" });
    const handlers = new Map<string, (event: Electron.IpcMainInvokeEvent, value: unknown) => unknown>();
    registerHandoffIpc((ch, fn) => handlers.set(ch, fn), deps);
    const ev = {} as Electron.IpcMainInvokeEvent;
    const invoke = handlers.get(handoffChannels.handoff)!;
    await invoke(ev, { chatId: "chat-1", targetMode: "terminal" });
    expect(deps.startSessionMock.mock.calls[0]?.[0]).toMatchObject({ model });
    expect(deps.startSessionMock.mock.calls[0]?.[0]).not.toHaveProperty("effort");
    const session = deps.getSnapshot().hosts[0]!.sessions[0]!;
    session.id = "term-new";
    session.agentType = "antigravity";
    deps.readTerminalTranscript = async () => undefined;
    await invoke(ev, { sessionId: session.id, targetMode: "chat" });
    expect(deps.createChat.mock.calls[0]?.[0]).toMatchObject({ model });
    expect(deps.createChat.mock.calls[0]?.[0]).not.toHaveProperty("effort");
  });

  it("preserves pinned account and read-only permission across Chat -> Terminal -> Chat round trip", async () => {
    const deps = makeDeps();
    deps.readTerminalTranscript = vi.fn(async () => ({
      available: true as const,
      agent: "antigravity" as const,
      identity: "id-agy",
      start: 0,
      events: [
        { id: "e1", kind: "user" as const, text: "Continue task", offset: 0 },
        { id: "e2", kind: "assistant" as const, text: "Checked everything", offset: 10 },
      ],
    }));
    const record = await deps.structuredChats!.getRecord!("chat-1");
    deps.structuredChats!.getRecord = async () => ({
      ...record!,
      agent: "antigravity",
      accountId: "acct-pinned",
      model: "gemini-3-pro",
      effort: "high",
      permission: "read-only",
    });
    const handlers = new Map<string, (event: Electron.IpcMainInvokeEvent, value: unknown) => unknown>();
    registerHandoffIpc((ch, fn) => handlers.set(ch, fn), deps);
    const ev = {} as Electron.IpcMainInvokeEvent;

    await handlers.get(handoffChannels.handoff)!(ev, { source: { kind: "chat", id: "chat-1" }, targetMode: "terminal" });
    // Register the created terminal in snapshot so we can hand it back to chat.
    deps.getSnapshot().hosts[0]!.sessions.push({
      id: "term-new",
      provider: "moshi",
      hostId: host.id,
      remoteSessionId: "term-new",
      displayName: "Roundtrip",
      agentType: "antigravity",
      cwd: "/repo/web",
      runtimeState: "idle",
    });

    const backToChat = await handlers.get(handoffChannels.handoff)!(ev, {
      source: { kind: "terminal", id: "term-new" },
      targetMode: "chat",
    });
    expect(backToChat).toMatchObject({ targetMode: "chat", transcriptAvailable: true });
    expect(deps.createChat).toHaveBeenLastCalledWith(expect.objectContaining({
      agent: "antigravity",
      accountId: "acct-pinned",
      model: "gemini-3-pro",
      effort: "high",
      permission: "read-only",
    }));
  });

  it("awaits ACP handoff dispatch and surfaces sendError synchronously instead of returning false success", async () => {
    const deps = makeDeps();
    deps.getSnapshot().hosts[0]!.sessions[0]!.agentType = "antigravity";
    deps.readTerminalTranscript = vi.fn(async () => ({
      available: true as const,
      agent: "antigravity" as const,
      identity: "id-agy-2",
      start: 0,
      events: [
        { id: "e1", kind: "user" as const, text: "Check ACP", offset: 0 },
      ],
    }));
    deps.createChat.mockResolvedValueOnce({
      chat: {
        id: "chat-acp",
        hostId: host.id,
        cwd: "/repo/api",
        agent: "antigravity",
        title: "ACP",
        createdAt: "2026-01-01T00:00:00Z",
        status: "idle",
      },
      sendError: "ACP dispatch failed",
    });
    const handlers = new Map<string, (event: Electron.IpcMainInvokeEvent, value: unknown) => unknown>();
    registerHandoffIpc((ch, fn) => handlers.set(ch, fn), deps);
    const result = await handlers.get(handoffChannels.handoff)!({} as Electron.IpcMainInvokeEvent, {
      source: { kind: "terminal", id: "term-1" },
      targetMode: "chat",
    });
    expect(result).toMatchObject({ targetMode: "chat", sendError: "ACP dispatch failed", transcriptAvailable: true });
    expect(deps.createChat).toHaveBeenCalledWith(expect.objectContaining({
      agent: "antigravity",
      permission: "auto",
      prompt: expect.stringContaining("# Handoff Compaction"),
    }));
  });

  it("defaults terminal -> chat handoff permission to auto when none is explicitly requested or inherited", async () => {
    const deps = makeDeps();
    const handlers = new Map<string, (event: Electron.IpcMainInvokeEvent, value: unknown) => unknown>();
    registerHandoffIpc((ch, fn) => handlers.set(ch, fn), deps);
    const ev = {} as Electron.IpcMainInvokeEvent;

    await handlers.get(handoffChannels.handoff)!(ev, {
      source: { kind: "terminal", id: "term-1" },
      targetMode: "chat",
    });
    expect(deps.createChat).toHaveBeenCalledWith(expect.objectContaining({
      agent: "claude",
      permission: "auto",
    }));
  });

  it("carries a freshly launched terminal's initial prompt into chat when switched before transcript_full.jsonl exists", async () => {
    const deps = makeDeps();
    deps.getSnapshot().hosts[0]!.sessions[0]!.agentType = "antigravity";
    deps.readTerminalTranscript = vi.fn(async () => ({
      available: false as const,
      reason: "没找到这个 Antigravity 的会话记录",
    }));
    const handlers = new Map<string, (event: Electron.IpcMainInvokeEvent, value: unknown) => unknown>();
    registerHandoffIpc((ch, fn) => handlers.set(ch, fn), {
      ...deps,
      getTerminalLaunchContext: (sessionId) => sessionId === "term-1"
        ? { agent: "antigravity", initialPrompt: "分析一下代码", model: "gemini-4-neon", effort: "high" }
        : undefined,
    });
    const ev = {} as Electron.IpcMainInvokeEvent;

    const result = await handlers.get(handoffChannels.handoff)!(ev, {
      source: { kind: "terminal", id: "term-1" },
      targetMode: "chat",
    });
    expect(result).toMatchObject({
      targetMode: "chat",
      transcriptAvailable: true,
      prompt: "分析一下代码",
    });
    expect(deps.createChat).toHaveBeenCalledWith(expect.objectContaining({
      agent: "antigravity",
      permission: "auto",
      model: "gemini-4-neon",
      effort: "high",
      prompt: "分析一下代码",
      deferDelivery: true,
    }));
  });

  it("sends only the side question on a native fork and falls back when unavailable", async () => {
    const deps = makeDeps();
    const fork = { ...await deps.structuredChats!.getRecord!("chat-1")!, id: "child", status: "stopped" as const };
    const forkChatAt = vi.fn().mockResolvedValueOnce(fork).mockRejectedValueOnce(new Error("unsupported"));
    const send = vi.fn();
    Object.assign(deps.structuredChats!, { forkChatAt, send });
    const handlers = new Map<string, (event: Electron.IpcMainInvokeEvent, value: unknown) => unknown>();
    registerHandoffIpc((ch, fn) => handlers.set(ch, fn), deps);
    const invoke = handlers.get(handoffChannels.forkSideChat)!;
    const input = { chatId: "chat-1", upToEventId: "a1", title: "Branch", question: "Why?" };
    const ev = {} as Electron.IpcMainInvokeEvent;
    expect(await invoke(ev, input)).toMatchObject({ chat: { id: "child" }, prompt: "Why?" });
    expect(forkChatAt).toHaveBeenCalledWith("chat-1", "a1", "Branch");
    expect(send).toHaveBeenCalledWith({ chatId: "child", text: "Why?" });
    expect(deps.createChat).not.toHaveBeenCalled();
    await invoke(ev, input);
    expect(deps.createChat).toHaveBeenCalledWith(expect.objectContaining({ prompt: expect.stringContaining("Header refactored") }));
    await invoke(ev, { ...input, targetAgentType: "claude" });
    expect(forkChatAt).toHaveBeenCalledTimes(2);
  });

  it("forks a side chat with compacted context and side question while carrying pinned accountId", async () => {
    const deps = makeDeps();
    const handlers = new Map<string, (event: Electron.IpcMainInvokeEvent, value: unknown) => unknown>();
    registerHandoffIpc((ch, fn) => handlers.set(ch, fn), deps);
    const ev = {} as Electron.IpcMainInvokeEvent;

    const forked = await handlers.get(handoffChannels.forkSideChat)!(ev, {
      chatId: "chat-1",
      question: "Does this break mobile layout?",
    });
    expect(forked).toMatchObject({
      sourceKind: "chat",
      sourceId: "chat-1",
      chat: { id: "chat-new", accountId: "work-acct" },
    });
    expect(deps.createChat).toHaveBeenCalledWith(expect.objectContaining({
      accountId: "work-acct",
      prompt: expect.stringContaining("## Side question\nDoes this break mobile layout?"),
    }));
  });

  it("rejects invalid requests", async () => {
    const deps = makeDeps();
    const handlers = new Map<string, (event: Electron.IpcMainInvokeEvent, value: unknown) => unknown>();
    registerHandoffIpc((ch, fn) => handlers.set(ch, fn), deps);
    const ev = {} as Electron.IpcMainInvokeEvent;

    await expect(handlers.get(handoffChannels.summarize)!(ev, {})).rejects.toThrow("Missing handoff source");
    await expect(handlers.get(handoffChannels.handoff)!(ev, { chatId: "chat-1", targetMode: "invalid" })).rejects.toThrow("Invalid handoff target mode");
  });
});
