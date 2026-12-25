import { EventEmitter } from "node:events";
import { DatabaseSync } from "node:sqlite";
import type { MessagePortMain, WebContents } from "electron";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import type { GeminiLiveEvent, GeminiLivePcmFrame } from "../../shared/gemini-live";
import { ActionBroker } from "./action-broker";
import { ContextBroker, type ContextAuditEvent } from "./context-broker";
import type { GeminiLiveClientOptions } from "./gemini-live-client";
import { GeminiLiveSessionBridge, type GeminiLiveMainPort } from "./gemini-live-session-bridge";

class Port extends EventEmitter implements GeminiLiveMainPort {
  start = vi.fn();
  close = vi.fn();
  postMessage = vi.fn((message: unknown) => structuredClone(message));

  capture(pcm: unknown, frameId = 1, turnEpoch = 0) {
    this.emit("message", { data: { type: "audio", frameId, pcm, turnEpoch } });
  }

  acknowledge(frameId: number, dropped = false) {
    this.emit("message", { data: { type: "audio-ack", frameId, dropped } });
  }

  takeAudio() {
    return this.postMessage.mock.results.flatMap(({ value }) => value?.type === "audio" ? [value] : []);
  }
}

class Sender extends EventEmitter {
  id = 42;
  isDestroyed = vi.fn(() => false);
}

const principal = { sessionId: "live-1", discussionId: "discussion-1", projectId: "project-1", providerId: "gemini" };
const started: GeminiLiveEvent = { type: "started", turnEpoch: 0, resumed: false, model: "gemini-4-live" };
const output = (bytes: number, turnEpoch = 0): GeminiLiveEvent => ({
  type: "audio", sampleRate: 24_000, turnEpoch, pcm: new ArrayBuffer(bytes),
});

function fixture(actionBroker?: ActionBroker, actionEnabled = false) {
  const port = new Port();
  const sender = new Sender();
  const audit = vi.fn<(event: ContextAuditEvent) => void>();
  const contextBroker = new ContextBroker({ audit });
  const client = { start: vi.fn(), close: vi.fn(), sendAudio: vi.fn((_frame: GeminiLivePcmFrame) => true) };
  let clientOptions!: GeminiLiveClientOptions;
  const bridge = new GeminiLiveSessionBridge({
    contextBroker,
    actionBroker,
    createClient: (options) => { clientOptions = options; return client; },
  });
  const startOptions = { sender, port, principal, ...(actionEnabled && {
    actionSourceAttribution: [{ source: "discussion", tainted: true }],
  }) };
  const session = bridge.start(startOptions);
  const emit = clientOptions.onEvent;
  emit(started);
  return {
    bridge, port, sender, session, audit, contextBroker, client, emit, startOptions,
    declarations: clientOptions.config?.functionDeclarations,
    tool: (name: string, args: Record<string, unknown>, turnEpoch = 0, signal = new AbortController().signal) =>
      clientOptions.onToolCall!({ id: "tool", name, args, turnEpoch }, { signal, timeoutMs: 2_000 }),
  };
}

afterEach(() => vi.restoreAllMocks());

describe("GeminiLiveSessionBridge", () => {
  it("accepts Electron's port and sender types", () => {
    expectTypeOf<MessagePortMain>().toExtend<GeminiLiveMainPort>();
    expectTypeOf<WebContents>().toExtend<Parameters<GeminiLiveSessionBridge["start"]>[0]["sender"]>();
  });

  it("validates both PCM frame boundaries and ACKs rejected microphone frames", () => {
    const { port, client, emit, session } = fixture();
    for (const [index, invalid] of [
      new ArrayBuffer(0), new ArrayBuffer(3), new ArrayBuffer(3_202), new Uint8Array(4), "base64",
    ].entries()) port.capture(invalid, index + 1);
    const max = new ArrayBuffer(3_200);
    port.capture(max, 6);
    expect(client.sendAudio.mock.calls).toEqual([[{ pcm: max, turnEpoch: 0 }]]);
    expect(port.postMessage.mock.calls.slice(1)).toEqual(Array.from({ length: 6 }, (_, index) => [
      { type: "audio-ack", frameId: index + 1 },
    ]));

    for (const bytes of [0, 3, 4_802, 4_800]) emit(output(bytes));
    const audio = port.takeAudio();
    expect(audio).toEqual([{ type: "audio", pcm: new ArrayBuffer(4_800), turnEpoch: 0, frameId: 1, sampleRate: 24_000 }]);
    expect(session.stats).toEqual({ droppedInputFrames: 5, droppedOutputFrames: 3 });
  });

  it("drops stale and future microphone epochs and drops stale provider audio", () => {
    const { port, client, emit, session } = fixture();
    emit({ type: "interrupted", turnEpoch: 1 });
    port.capture(new ArrayBuffer(2), 1, 0);
    port.capture(new ArrayBuffer(2), 2, 2);
    port.capture(new ArrayBuffer(2), 3, 1);
    emit(output(2, 0));
    emit(output(2, 1));
    expect(client.sendAudio.mock.calls).toEqual([[{ pcm: new ArrayBuffer(2), turnEpoch: 1 }]]);
    expect(port.takeAudio().map(({ turnEpoch }) => turnEpoch)).toEqual([1]);
    expect(session.stats).toEqual({ droppedInputFrames: 2, droppedOutputFrames: 1 });
  });

  it("limits input by bytes and frames, refills at the audio rates, and counts client rejections", () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(1_000);
    const { port, client, session } = fixture();
    for (let id = 1; id <= 3; id++) port.capture(new ArrayBuffer(3_200), id);
    expect(client.sendAudio).toHaveBeenCalledTimes(2);
    clock.mockReturnValue(1_060);
    port.capture(new ArrayBuffer(3_200), 4);
    expect(client.sendAudio).toHaveBeenCalledTimes(3);

    clock.mockReturnValue(2_000);
    for (let id = 5; id <= 17; id++) port.capture(new ArrayBuffer(2), id);
    expect(client.sendAudio).toHaveBeenCalledTimes(15);
    clock.mockReturnValue(2_020);
    client.sendAudio.mockReturnValueOnce(false);
    port.capture(new ArrayBuffer(2), 18);
    expect(client.sendAudio).toHaveBeenCalledTimes(16);
    expect(session.stats.droppedInputFrames).toBe(3);
  });

  it("bounds pending output bytes and frames until ACK, including across interruptions", () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(1_000);
    const { port, emit, session } = fixture();
    emit(output(4_800)); emit(output(4_800)); emit(output(1_920));
    emit(output(2));
    emit({ type: "interrupted", turnEpoch: 1 });
    emit(output(2, 1));
    expect(port.takeAudio()).toHaveLength(3);

    for (const frameId of [999, 1, 1, 2, 3]) port.acknowledge(frameId, frameId === 1);
    clock.mockReturnValue(2_000);
    for (let n = 0; n < 13; n++) emit(output(2, 1));
    expect(port.takeAudio()).toHaveLength(15);
    expect(session.stats.droppedOutputFrames).toBe(4);
  });

  it("rate limits provider bursts even when the renderer immediately returns credits", () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(1_000);
    const { port, emit, session } = fixture();
    emit(output(4_800)); port.acknowledge(1);
    emit(output(4_800)); port.acknowledge(2);
    emit(output(4_800));
    expect(port.takeAudio()).toHaveLength(2);
    expect(session.stats.droppedOutputFrames).toBe(1);
    clock.mockReturnValue(1_060);
    emit(output(4_800));
    expect(port.takeAudio()).toHaveLength(3);
  });

  it("cleans up the client and port once when its window is destroyed", () => {
    const { bridge, port, sender, client, session, emit } = fixture();
    Object.defineProperty(sender, "id", { get() { throw new Error("Object has been destroyed"); } });
    sender.emit("destroyed");
    port.emit("close");
    session.close();
    emit(output(2));
    expect(bridge.activeSessionCount).toBe(0);
    expect(client.close).toHaveBeenCalledOnce();
    expect(port.close).toHaveBeenCalledOnce();
    expect(port.listenerCount("message")).toBe(0);
    expect(port.listenerCount("close")).toBe(0);
    expect(sender.listenerCount("destroyed")).toBe(0);
    expect(port.takeAudio()).toHaveLength(0);
  });

  it("rejects a second port for the same window and accepts a new session after peer closure", () => {
    const { bridge, port, client, startOptions } = fixture();
    const extraPort = new Port();
    expect(() => bridge.start({ ...startOptions, port: extraPort })).toThrow(/已有/);
    expect(extraPort.close).toHaveBeenCalledOnce();
    port.emit("close");
    expect(client.close).toHaveBeenCalledOnce();
    bridge.start({ ...startOptions, port: new Port() });
    expect(bridge.activeSessionCount).toBe(1);
    bridge.dispose();
    expect(bridge.activeSessionCount).toBe(0);
  });

  it("forwards provider termination before releasing the port", () => {
    const { emit, port, bridge } = fixture();
    const event = { type: "closed", reason: "duration-limit" } as const;
    emit(event);
    expect(port.postMessage).toHaveBeenLastCalledWith(event);
    expect(port.close).toHaveBeenCalledOnce();
    expect(bridge.activeSessionCount).toBe(0);
  });

  it("declares the four broker tools and forwards source filters, refs, limits and trusted scope", async () => {
    const { declarations, contextBroker, tool, audit } = fixture();
    const candidate = { id: "task-1", discussionId: principal.discussionId, projectId: principal.projectId,
      read: () => ({ text: "Workshop notes", nextCursor: "next-page" }) };
    const context = vi.fn(() => [candidate]);
    const tasks = vi.fn(() => [candidate]);
    const search = vi.fn(() => [candidate]);
    const read = vi.fn(() => [candidate]);
    contextBroker.register({ source: "board", scopes: ["discussion", "project"], queries: {
      current_workspace_context: context, tasks_overview: tasks, search_moshi_context: search, read_moshi_ref: read,
    } });
    contextBroker.register({ source: "other", scopes: ["discussion"], queries: { search_moshi_context: search } });

    expect(declarations?.map(({ name }) => name)).toEqual([
      "current_workspace_context", "tasks_overview", "search_moshi_context", "read_moshi_ref",
    ]);
    expect(declarations?.[2].parametersJsonSchema).toMatchObject({ required: ["query"], properties: {
      sources: { maxItems: 8 }, limit: { maximum: 20 },
    } });
    await tool("current_workspace_context", { sessionId: "foreign", tool: "read_moshi_ref" });
    await tool("tasks_overview", { taskIds: ["task-1"], scope: "project" });
    const result = await tool("search_moshi_context", { query: "notes", sources: ["board"], limit: 1 });
    expect(result).toMatchObject({ source: ["board"], items: [{ ref: { source: "board", id: "task-1" } }] });
    await tool("read_moshi_ref", { ref: { source: "board", id: "task-1", cursor: "next-page" } });
    expect(context).toHaveBeenCalledWith({ tool: "current_workspace_context" }, expect.objectContaining({
      scope: { kind: "discussion", discussionId: principal.discussionId },
    }));
    expect(tasks).toHaveBeenCalledWith({ tool: "tasks_overview", taskIds: ["task-1"] }, expect.objectContaining({
      scope: { kind: "project", projectId: principal.projectId },
    }));
    expect(search).toHaveBeenCalledExactlyOnceWith({ tool: "search_moshi_context", query: "notes", sources: ["board"] },
      expect.objectContaining({ limit: 1, signal: expect.any(AbortSignal) }));
    expect(read).toHaveBeenCalledWith({ tool: "read_moshi_ref", ref: { source: "board", id: "task-1", cursor: "next-page" } },
      expect.objectContaining({ limit: 1 }));
    expect(audit).toHaveBeenCalledTimes(4);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "live-1", providerId: "gemini" }));
    await expect(tool("search_moshi_context", { query: "notes", scope: "workspace" })).resolves.toMatchObject({ items: [] });
    await expect(tool("propose_action", {})).resolves.toEqual({ error: "tool_unavailable" });
  });

  it("passes the short timeout and cancellation signal through and rejects obsolete calls", async () => {
    const { tool, contextBroker, emit } = fixture();
    const query = vi.spyOn(contextBroker, "query");
    const controller = new AbortController();
    await tool("search_moshi_context", { query: "notes" }, 0, controller.signal);
    expect(query).toHaveBeenCalledWith(principal, expect.objectContaining({ tool: "search_moshi_context" }), {
      timeoutMs: 1_975, signal: controller.signal, maxBytes: 8_000, maxChars: 2_000,
    });
    emit({ type: "interrupted", turnEpoch: 1 });
    await expect(tool("current_workspace_context", {}, 0)).resolves.toEqual({ error: "tool_cancelled" });
    controller.abort();
    await expect(tool("current_workspace_context", {}, 1, controller.signal)).resolves.toEqual({ error: "tool_cancelled" });
    expect(query).toHaveBeenCalledOnce();
  });

  it("only exposes opt-in L2 proposals and leaves them awaiting trusted approval", async () => {
    const database = new DatabaseSync(":memory:");
    const execute = vi.fn(() => ({ status: "executed" } as const));
    try {
      const broker = new ActionBroker({ database, execute, verifyApproval: () => false, resolveTarget: () => ({ version: "1" }) });
      expect(fixture(broker).declarations).toHaveLength(4);
      const { tool, declarations } = fixture(broker, true);
      expect(declarations?.at(-1)?.name).toBe("propose_action");
      await expect(tool("propose_action", { action: "send_to_bot", targetId: "bot", text: "send" }))
        .resolves.toEqual({ error: "invalid_proposal" });
      const result = await tool("propose_action", { action: "create_task", targetId: "board", title: "Next task", sessionId: "foreign" });
      expect(result).toEqual({ status: "pending_approval", proposalId: expect.any(String), expiresAt: expect.any(Number) });
      const row = database.prepare("SELECT session_id, proposal_json FROM voice_action_proposals").get()!;
      expect(row.session_id).toBe("live-1");
      expect(JSON.parse(String(row.proposal_json))).toMatchObject({ action: "create_task", tainted: true, target: { kind: "board", id: "board" } });
      expect(execute).not.toHaveBeenCalled();
    } finally {
      database.close();
    }
  });

  it("exposes L3 cross-session dispatch actions when enableL3Actions is set and reports auto-executed receipts", async () => {
    const database = new DatabaseSync(":memory:");
    const execute = vi.fn(() => ({ status: "executed", resultRef: "sess-1" } as const));
    try {
      const broker = new ActionBroker({
        database,
        enabledL3Actions: ["send_to_session", "send_to_bot", "reply_bot_question"],
        execute,
        verifyApproval: () => true,
        resolveTarget: () => ({ version: "v1", displayName: "Claude", agentMode: "Claude Code · tmux" }),
      });
      const port = new Port();
      const sender = new Sender();
      const contextBroker = new ContextBroker({ audit: vi.fn() });
      const client = { start: vi.fn(), close: vi.fn(), sendAudio: vi.fn(() => true) };
      let clientOptions!: GeminiLiveClientOptions;
      const bridge = new GeminiLiveSessionBridge({
        contextBroker,
        actionBroker: broker,
        createClient: (options) => { clientOptions = options; return client; },
      });
      bridge.start({
        sender,
        port,
        principal,
        actionSourceAttribution: [{ source: "discussion", tainted: true }],
        enableL3Actions: true,
      });
      clientOptions.onEvent(started);

      const decl = clientOptions.config?.functionDeclarations?.at(-1);
      expect(decl?.name).toBe("propose_action");
      expect(decl?.parametersJsonSchema).toMatchObject({
        properties: {
          action: { enum: ["create_task", "update_task_stage", "send_to_session", "send_to_bot", "reply_bot_question"] },
        },
      });
      const pending = await clientOptions.onToolCall!(
        { id: "t1", name: "propose_action", args: { action: "send_to_session", targetId: "sess-1", text: "run tests" }, turnEpoch: 0 },
        { signal: new AbortController().signal, timeoutMs: 2_000 },
      );
      expect(pending).toEqual({ status: "pending_approval", proposalId: expect.any(String), expiresAt: expect.any(Number) });

      // Simulate an auto-executing proposer returning a proposal whose receipt is already executed.
      const autoPropose = vi.spyOn(broker, "propose").mockImplementationOnce(async (origin, intent) => {
        const proposal = await ActionBroker.prototype.propose.call(broker, origin, intent);
        await broker.approveAndExecute({
          proposalId: proposal.id,
          sessionId: proposal.sessionId,
          paramsHash: proposal.paramsHash,
          source: "desktop",
          actorId: "desktop-voice",
          confirmationId: "auto-1",
          decision: "approve_once",
        });
        return proposal;
      });
      const executed = await clientOptions.onToolCall!(
        { id: "t2", name: "propose_action", args: { action: "send_to_session", targetId: "sess-1", text: "status" }, turnEpoch: 0 },
        { signal: new AbortController().signal, timeoutMs: 2_000 },
      );
      expect(autoPropose).toHaveBeenCalledOnce();
      expect(executed).toEqual({ status: "executed", proposalId: expect.any(String), resultRef: "sess-1" });
    } finally {
      database.close();
    }
  });
});
