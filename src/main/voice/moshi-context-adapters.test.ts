import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppSnapshot, HostRecord, SessionRecord } from "../../shared/contracts";
import type { VoiceDiscussion } from "../../shared/voice";
import { BotRepository } from "../bots/BotRepository";
import { CoreDatabase } from "../core/database";
import { DailyChatService } from "../daily-chat/daily-chat-service";
import { DailyChatStore } from "../daily-chat/daily-chat-store";
import { ExecutionStore } from "../executions/ExecutionStore";
import type { AgentChatTail } from "../mobile/mobile-session-chat";
import { ContextBroker, type ContextPrincipal, type ContextRequest } from "./context-broker";
import { createMoshiContextReaders, type MoshiContextAdapterOptions } from "./moshi-context-adapters";

const principal = { sessionId: "voice", providerId: "codex", discussionId: "d1", projectId: "p1" } satisfies ContextPrincipal;
const foreign = { discussionId: "d2", projectId: "p2" };
const at = "2026-12-01T00:00:00.000Z";
const key = "sk-proj-" + "abcdef".repeat(5);
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function fixture(dailyChat: MoshiContextAdapterOptions["dailyChat"] = { list: vi.fn(), snapshot: vi.fn() }) {
  const core = new CoreDatabase(":memory:");
  cleanups.push(() => core.close());
  const bots = new BotRepository(core);
  bots.initialize(null);
  const [direct] = bots.snapshot().conversations;
  const thread = bots.createThread(direct.id, { id: "t1", title: "Thread summary" }).thread;
  const message = bots.appendMessage({ conversationId: thread.id, sender: "bot", text: "Thread result and " + key }).message;
  bots.appendMessage({ conversationId: direct.id, sender: "me", text: "Parent private marker" });
  const store = new ExecutionStore(core);
  const execution = store.create({ botId: direct.memberIds[0], conversationId: thread.id, hostId: "h", target: "s1", goal: "Execution details" });
  const host: HostRecord = {
    id: "h", displayName: "Development", username: "dev", address: "127.0.0.1", authKind: "ssh-agent",
    preferredTransport: "ssh", sshPort: 22, createdAt: at, updatedAt: at,
  };
  const session: SessionRecord = { id: "s1", hostId: "h", provider: "tmux", agentType: "codex", runtimeState: "idle", remoteSessionId: "main" };
  const task = { id: "t1", title: "Inspect dependencies", description: "Review the manifest", stage: "plan", priority: "medium" as const,
    checklist: [], sessionId: "s2", createdAt: at, updatedAt: at };
  const workspace: AppSnapshot = {
    language: "zh-CN", stages: [{ id: "plan", labelZh: "计划", labelEn: "Plan", color: "#000" }],
    tasks: [task, { ...task, id: "t2", title: "Private task", sessionId: "s1" }, { ...task, id: "t3", title: "Unlinked task" }],
    hosts: [{ host, runtimeState: "online", sessions: [session, { ...session, id: "s2", remoteSessionId: "private" }] }],
  };
  const discussion: VoiceDiscussion & { projectId: string } = {
    id: "d1", projectId: "p1", title: "Current discussion", draft: "private unsent draft", messages: [], updatedAt: at,
    context: { mode: "work", capturedAt: at, projectPath: "/work/current", terminalSnapshot: "stored terminal marker" },
  };
  const owners = new Map([["t1", principal], ["t2", foreign], ["s1", principal], ["s2", foreign],
    [direct.id, foreign], [thread.id, principal], [execution.id, principal]]);
  const capture = vi.fn(async () => "terminal output " + key);
  const agentChat = vi.fn(async (): Promise<AgentChatTail> => ({
    available: true, agent: "codex", identity: "a".repeat(64), start: 0,
    events: [{ id: "event", kind: "assistant", offset: 0, text: "Agent reply" }],
  }));
  const readDiscussion = vi.fn((id: string) => id === discussion.id ? discussion : undefined);
  const allow = new Set<string>();
  const broker = new ContextBroker({ audit: vi.fn(), hasConsent: ({ principal: caller, source }) => caller.providerId === "codex" && allow.has(source) });
  const readers = createMoshiContextReaders({
    bots, store, snapshot: () => workspace, capture, agentChat, dailyChat, discussion: readDiscussion,
    ownership: (_, id) => owners.get(id),
    conversationIds: () => [direct.id, thread.id],
  });
  for (const reader of readers) broker.register(reader);
  return { allow, owners, broker, capture, agentChat, readDiscussion, direct, thread, message, execution, workspace };
}

describe("Moshi ContextBroker readers", () => {
  it("reads exact discussion, tasks, Bot conversation, tmux, Agent chat and execution objects", async () => {
    const f = fixture();
    const query = (value: ContextRequest) => f.broker.query(principal, value);
    const current = (await query({ tool: "current_workspace_context" })).items[0];
    expect(current.text).toContain("/work/current");
    expect(current.text).not.toMatch(/unsent|terminal marker/u);
    expect(current.capturedAt).toBe(at);
    const cards = await query({ tool: "tasks_overview", taskIds: ["t1", "t2", "t3"] });
    expect(cards.items.map((item) => item.ref.id)).toEqual(["t1"]);
    expect(cards.items[0].text).toContain("计划");
    expect(f.capture).not.toHaveBeenCalled();
    expect((await query({ tool: "search_moshi_context", query: "thread", sources: ["bot"] })).items[0].text).toContain("Thread result");
    const refs = [
      ["bot", f.thread.id, "Thread result"], ["sessions", "s1", "terminal output"],
      ["agent-chat", "s1", "Agent reply"], ["executions", f.execution.id, "Execution details"],
    ];
    for (const [source, id, content] of refs) {
      const page = (await query({ tool: "read_moshi_ref", ref: { source, id } })).items[0];
      expect(page.text).toContain(content);
      expect(page.text).not.toContain(key);
      expect(page.text).not.toContain("Parent private marker");
      expect(page.ref).toEqual({ source, id });
    }
    expect(f.capture).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "h" }), expect.objectContaining({ id: "s1" }), 50);
  });

  it("blocks foreign objects, cross-project search and forged scopes before opening content", async () => {
    const f = fixture();
    const scope = { kind: "discussion", discussionId: "d2" } as const;
    for (const [source, id] of [["discussion", "d2"], ["bot", f.direct.id], ["sessions", "s2"], ["agent-chat", "s2"]]) {
      expect((await f.broker.query(principal, { tool: "read_moshi_ref", ref: { source, id }, scope })).items).toEqual([]);
    }
    expect(f.readDiscussion).not.toHaveBeenCalled();
    expect(f.capture).not.toHaveBeenCalled();
    expect(f.agentChat).not.toHaveBeenCalled();
    const request = { tool: "search_moshi_context", query: "private", sources: ["tasks"], scope: { kind: "project", projectId: "p2" } } as const;
    expect((await f.broker.query(principal, request)).items).toEqual([]);
    f.allow.add("tasks");
    expect((await f.broker.query(principal, request)).items.map(({ ref }) => ref.id)).toEqual(["t2"]);
    expect((await f.broker.query({ ...principal, providerId: "gemini" }, request)).items).toEqual([]);
    f.owners.set("s2", { discussionId: "d1", projectId: "p2" });
    expect((await f.broker.query(principal, { tool: "read_moshi_ref", ref: { source: "sessions", id: "s2" } })).items).toEqual([]);
    expect(f.capture).not.toHaveBeenCalled();
  });

  it("drops a terminal read if ownership changes while it is being captured", async () => {
    const f = fixture();
    f.capture.mockImplementationOnce(async () => {
      f.owners.set("s1", foreign);
      return "old in-flight output";
    });
    const result = await f.broker.query(principal, { tool: "read_moshi_ref", ref: { source: "sessions", id: "s1" } });
    expect(result.items).toEqual([]);
    expect(result.unavailableReason).toContain("读取失败");
  });

  it("rechecks exact conversation ownership on a Bot message reference", async () => {
    const f = fixture();
    const local = await f.broker.query(principal, { tool: "search_moshi_context", sources: ["bot"], query: "Thread result" });
    expect(local.items[0].text).toContain("Thread result");
    expect((await f.broker.query(principal, { tool: "search_moshi_context", sources: ["bot"], query: "Parent private marker" })).items).toEqual([]);
    f.allow.add("bot");
    const scope = { kind: "workspace" } as const;
    const result = await f.broker.query(principal, { tool: "search_moshi_context", sources: ["bot"], query: "Thread result", scope });
    expect(result.items[0].text).toContain("Thread result");
    const wrong = { ...result.items[0].ref, id: `message:${f.direct.id}:${f.message.id}` };
    expect((await f.broker.query(principal, { tool: "read_moshi_ref", ref: wrong, scope })).items).toEqual([]);
    f.owners.set(f.thread.id, foreign);
    expect((await f.broker.query(principal, { tool: "read_moshi_ref", ref: result.items[0].ref })).items).toEqual([]);
  });

  it("searches real Daily Chat history and follows an older ref only with workspace consent", async () => {
    const root = await mkdtemp(join(tmpdir(), "moshi-context-test-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const store = new DailyChatStore(root);
    const id = randomUUID();
    const turn = { clientMessageId: randomUUID(), turnId: randomUUID(), attempt: 1, at };
    await store.createRecord({ id, draftId: randomUUID(), title: "Daily log", driver: "api", pinned: false, createdAt: at,
      updatedAt: at, lastReplySeq: 0, readReplySeq: 0,
      binding: { kind: "api", provider: "openai", model: "test", endpointFingerprint: "test", endpointHost: "example.invalid" } },
    { ...turn, kind: "user", state: "accepted", text: "Older grocery list" });
    await store.appendTranscript(id, Array.from({ length: 30 }, (_, index) => ({
      ...turn, turnId: randomUUID(), clientMessageId: randomUUID(), kind: "assistant", state: "completed",
      events: [{ id: String(index), kind: "assistant", text: "Dinner notes", at }, { id: `tool-${index}`, kind: "tool", text: "internal tool detail" }],
    })));
    const createAdapter = vi.fn(() => { throw new Error("Unexpected provider start"); });
    const dailyChat = new DailyChatService({ store, createAdapter, models: vi.fn(),
      promoteDeps: { isLocalHost: vi.fn(), prepareTargetDirectory: vi.fn(), startWorkspaceChat: vi.fn(), startTerminalSession: vi.fn() } });
    cleanups.push(() => dailyChat.closeAll());
    const read = vi.spyOn(dailyChat, "snapshot");
    const f = fixture(dailyChat);
    const request = { tool: "search_moshi_context", query: "Dinner notes", sources: ["daily-chat"], scope: { kind: "workspace" } } as const;
    expect((await f.broker.query(principal, request)).items).toEqual([]);
    expect(read).not.toHaveBeenCalled();
    f.allow.add("daily-chat");
    expect((await f.broker.query(principal, { ...request, scope: { kind: "project" } })).items).toEqual([]);
    const [item] = (await f.broker.query(principal, request)).items;
    expect(item.text).toContain("Dinner notes");
    expect(item.text).not.toContain("internal tool detail");
    expect(item.nextRef).toMatchObject({ id, source: "daily-chat" });
    const page = { tool: "read_moshi_ref", ref: item.nextRef!, scope: request.scope } as const;
    expect((await f.broker.query(principal, page)).items[0].text).toContain("Older grocery list");
    f.allow.clear();
    expect((await f.broker.query(principal, page)).items).toEqual([]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(createAdapter).not.toHaveBeenCalled();
  });
});
