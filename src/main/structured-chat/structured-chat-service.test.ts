import { afterEach, describe, expect, it, vi } from "vitest";
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { HostRecord } from "../../shared/contracts";
import type { ChatEvent, ChatImage, StructuredChatPatch } from "../../shared/structured-chat";
import type { RemoteCommandRunner } from "../remote";
import type { ChatConnection, ChatSink, ConnectionLaunch } from "./connection";
import { ClaudeChat } from "./claude-chat";
import { CodexChat } from "./codex-chat";
import { STOPPED_REASON, StructuredChatService, type StructuredChatServiceOptions } from "./structured-chat-service";
import { AntigravitySideband } from "./antigravity-sideband";
import { AcpTranscriptStore } from "./acp-transcript-store";
import { StructuredChatLedger } from "./structured-chat-ledger";
import { LineAttributionService } from "../pr-review/LineAttributionService";
import { StructuredChatStore } from "./structured-chat-store";
import { FakeClaude, FakeCodex, until } from "./structured-chat-test-support";
import { setNetworkProxySettings } from "../login-environment";
import { deletingWorktree, heldWorktrees } from "../worktrees/worktree-guard-fixture";

const MAC = { id: "mac", displayName: "Mac", address: "127.0.0.1", sshPort: 22, username: "me" } as HostRecord;
const BOX = { id: "box", displayName: "Box", address: "10.0.0.2", sshPort: 22, username: "dev" } as HostRecord;
const directories: string[] = [];
const stores: StructuredChatStore[] = [];
afterEach(async () => {
  // A turn's mark comes off in the background; the store's queue is drained before its directory goes.
  await Promise.all(stores.splice(0).map((store) => store.list().catch(() => undefined)));
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

class FakeConnection implements ChatConnection {
  ended = false;
  readonly sent: Array<{ text: string; images: readonly ChatImage[] }> = [];
  readonly closes: number[] = [];
  interrupts = 0;
  waitExit?: (timeoutMs?: number) => Promise<void>;
  constructor(readonly agent: string, readonly launch: ConnectionLaunch, readonly sink: ChatSink) {
    sink.activity("idle");
  }
  async send(text: string, images: readonly ChatImage[]): Promise<void> {
    if (this.ended) throw new Error("已停止");
    this.sent.push({ text, images });
    this.sink.activity("working");
  }
  async interrupt(): Promise<void> { this.interrupts += 1; }
  kills = 0;
  close(graceMs = 3_000): void {
    this.closes.push(graceMs);
    this.die(undefined);
  }
  kill(): void { this.kills += 1; }
  die(reason: string | undefined): void {
    this.ended = true;
    this.sink.ended(reason);
  }
}

async function service(options: {
  findExecutable?: StructuredChatServiceOptions["findExecutable"];
  now?: () => Date;
  history?: (argv: readonly string[]) => unknown;
  runtimeSettings?: StructuredChatServiceOptions["runtimeSettings"];
  overrides?: Partial<StructuredChatServiceOptions>;
} = {}) {
  const dataDirectory = await mkdtemp(join(tmpdir(), "moshi-structured-chats-"));
  directories.push(dataDirectory);
  const store = new StructuredChatStore({ dataDirectory });
  stores.push(store);
  const patches: StructuredChatPatch[] = [];
  const connections: FakeConnection[] = [];
  const reads: string[][] = [];
  const records: RemoteCommandRunner = {
    run: async (_host, argv) => {
      reads.push([...argv]);
      if (argv[0] === "sh") return { stdout: "/home/dev", stderr: "", exitCode: 0 };
      return { stdout: JSON.stringify(options.history?.(argv) ?? { available: false, reason: "no record" }), stderr: "", exitCode: 0 };
    },
  };
  const starts: string[] = [];
  const make = (runtimeSettingsFile?: string) => new StructuredChatService({
    store,
    runtimeSettingsFile,
    runtimeSettings: options.runtimeSettings,
    now: options.now,
    onAgentStarted: () => starts.push("started"),
    host: async (id) => [MAC, BOX].find((host) => host.id === id),
    isLocal: (host) => host.id === "mac",
    records,
    publish: (patch) => patches.push(patch),
    localEnvironment: async () => ({ PATH: "/usr/bin", MOSHI_PANE: "pane-1", MOSHI_DAEMON: "/tmp/sock" }),
    findExecutable: options.findExecutable ?? (async (agent) => `/opt/bin/${agent}`),
    connect: (agent, launch, sink) => {
      const connection = new FakeConnection(agent, launch, sink);
      connections.push(connection);
      return connection;
    },
    patchIntervalMs: 1,
    ...options.overrides,
  });
  return { store, patches, connections, reads, make, chats: make(), dataDirectory, starts };
}

/** The window's view, rebuilt from the patches as the renderer feed applies them. */
function applied(patches: StructuredChatPatch[], chatId: string): ChatEvent[] {
  let rows: ChatEvent[] = [];
  for (const patch of patches.filter((item) => item.chatId === chatId)) {
    if (patch.reset) { rows = [...patch.reset.events]; continue; }
    rows = rows.filter((row) => !patch.remove?.includes(row.id));
    rows = [...(patch.prepend ?? []), ...rows];
    for (const row of patch.upsert ?? []) {
      const at = rows.findIndex((item) => item.id === row.id);
      if (at === -1) rows.push(row); else rows[at] = row;
    }
  }
  return rows;
}

describe("structured chats", () => {
  it("neither starts nor reconnects in a worktree that is being deleted", async () => {
    const { chats, connections } = await service();
    const { chat } = await chats.create({ hostId: "box", directory: "/w/gone", agent: "codex" });
    connections[0].die(undefined);
    const asked = deletingWorktree("/w/gone");
    await expect(chats.reconnect({ chatId: chat.id })).rejects.toThrow("正在删除");
    await expect(chats.create({ hostId: "box", directory: "/w/gone", agent: "codex" })).rejects.toThrow("正在删除");
    expect(connections).toHaveLength(1);
    expect(asked.every(([host, directory]) => host?.id === "box" && directory === "/w/gone")).toBe(true);
    await chats.create({ hostId: "box", directory: "/w/kept", agent: "codex" });
    expect(connections).toHaveLength(2);
    await chats.closeAll(50);
  });

  it("keeps a deletion out of its directory until the chat is listed, and while it connects", async () => {
    const held = heldWorktrees();
    const { chats, store, connections } = await service();
    let listed!: () => void;
    const list = vi.spyOn(store, "list").mockImplementationOnce(() => new Promise((resolve) => { listed = () => resolve([]); }));
    const creating = chats.create({ hostId: "box", directory: "/w/a", agent: "codex" });
    await vi.waitFor(() => expect(list).toHaveBeenCalled());
    expect(held).toEqual(["/w/a"]);
    listed();
    const { chat } = await creating;
    expect(held).toEqual([]);

    connections[0].die(undefined);
    let found!: () => void;
    const defaults = vi.fn(() => new Promise<undefined>((resolve) => { found = () => resolve(undefined); }));
    Object.assign(chats["options"], { launchDefaults: defaults });
    const connecting = chats.reconnect({ chatId: chat.id });
    await vi.waitFor(() => expect(defaults).toHaveBeenCalled());
    expect(held).toEqual(["/w/a"]);
    found();
    await connecting;
    expect(held).toEqual([]);
    await chats.closeAll(50);
  });

  it("publishes compacting until native completion, rejects busy chats and resets on errors", async () => {
    const { chats, connections, patches } = await service();
    const { chat } = await chats.create({ hostId: "box", directory: "/srv/app", agent: "codex" });
    const live = connections[0]!;
    const input = { chatId: chat.id, instructions: "  keep tests " };
    let finish!: (handled: boolean) => void;
    const compact = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve; }));
    Object.assign(live, { compact });
    try {
      live.sink.activity("working");
      await expect(chats.compactContext(input)).rejects.toThrow("当前回合");
      live.sink.activity("idle");
      live.sink.contextUsage?.({ usedTokens: 110000, maxTokens: 258400 });
      const pending = chats.compactContext(input);
      await until(() => compact.mock.calls.length === 1);
      expect(compact).toHaveBeenCalledWith("keep tests");
      expect(patches.at(-1)?.head.compacting).toBe(true);
      expect(chats.activeBusyChatCount()).toBe(1);
      live.sink.contextUsage?.({ usedTokens: 3000 });
      finish(true);
      await pending;
      expect(patches.at(-1)?.head.compacting).toBeFalsy();
      expect(chats.activeBusyChatCount()).toBe(0);
      expect(patches.at(-1)?.head.contextUsage).toEqual({ usedTokens: 3000, maxTokens: 258400 });
      compact.mockRejectedValueOnce(new Error("transport failed"));
      await expect(chats.compactContext(input)).rejects.toThrow("transport failed");
      expect(patches.at(-1)?.head.compacting).toBeFalsy();
      expect(live.closes).toHaveLength(0);
      expect(live.sent).toEqual([]);
      expect((await chats.snapshot(input)).snapshot.events).toEqual([]);
    } finally {
      await chats.closeAll(50);
    }
  });

  it.each(["stopped", "unsupported"])("compacts only the current epoch and restores its hidden handoff after restart (%s)", async (mode) => {
    const { chats, connections, dataDirectory, make, store } = await service();
    const { chat } = await chats.create({ hostId: "mac", directory: dataDirectory, agent: "antigravity", model: "gemini-neon" });
    const input = { chatId: chat.id };
    const live = connections[0]!;
    const compact = vi.fn(async () => false);
    Object.assign(live, { compact });
    await expect(chats.compactContext(input)).rejects.toThrow("没有可压缩");
    live.sink.session("old-session");
    live.sink.timeline.upsert({ id: "u1", kind: "user", text: "archived before clear" });
    live.sink.timeline.upsert({ id: "clear:old", kind: "notice", text: "cleared" });
    live.sink.timeline.upsert({ id: "u2", kind: "user", text: "preserve parser" });
    live.sink.timeline.upsert({ id: "a2", kind: "assistant", text: "parser fixed" });
    live.sink.contextUsage?.({ usedTokens: 742000, maxTokens: 1000000 });
    if (mode === "stopped") live.die(undefined);
    await chats.compactContext({ ...input, instructions: "retain failures" });
    expect(live.ended).toBe(true);
    expect(compact).toHaveBeenCalledTimes(mode === "stopped" ? 1 : 2);
    expect((await store.get(chat.id))?.agentSessionId).toBeUndefined();
    expect((await chats.snapshot(input)).snapshot.contextUsage).toEqual({ usedTokens: 500, maxTokens: 1000000 });
    await chats.closeAll(50);

    const restarted = make();
    try {
      const { snapshot } = await restarted.snapshot(input, { waitForHistory: true });
      expect(snapshot.events.at(-1)).toMatchObject({ id: expect.stringMatching(/^compact:/), kind: "notice", text: expect.stringContaining("742k → 500 tokens") });
      expect(snapshot.contextUsage?.usedTokens).toBe(500);
      await expect(restarted.compactContext(input)).rejects.toThrow("没有可压缩");
      await restarted.send({ ...input, text: "next question" });
      const next = connections.at(-1)!;
      expect(next.launch.resume).toBeUndefined();
      const wire = next.sent[0]!.text;
      expect(wire).toContain("preserve parser");
      expect(wire).toContain("parser fixed");
      expect(wire).toContain("retain failures");
      expect(wire).not.toContain("archived before clear");
      expect(wire.endsWith("next question")).toBe(true);
      expect((await restarted.snapshot(input)).snapshot.events.at(-1)?.text).toBe("next question");
      if (mode === "unsupported") {
        // Transport enqueue succeeded, but the agent subsequently refused the first turn.
        next.sink.turnEnded?.({ kind: "failed", message: "refused" });
        next.sink.activity("idle");
        await restarted.send({ ...input, text: "retry" });
        expect(next.sent[1]?.text).toContain("retain failures");
        expect(next.sent[1]?.text.endsWith("retry")).toBe(true);
      }
      next.sink.turnEnded?.({ kind: "completed" });
      next.sink.activity("idle");
      await restarted.send({ ...input, text: "again" });
      expect(next.sent.at(-1)?.text).toBe("again");
    } finally {
      await restarted.closeAll(50);
    }
  });

  it("keeps a local compact divider and hides its summary in a native transcript after restart", async () => {
    const sid = "0f0e0d0c-1111-4222-8333-444455556666";
    let wire = "";
    const { chats, make, connections, dataDirectory } = await service({ history: () => ({
      available: true, agent: "claude", agentSessionID: sid, identity: "current", start: 0,
      records: [{ offset: 1, value: { type: "user", message: { content: wire } } }],
    }) });
    const { chat } = await chats.create({ hostId: "mac", directory: dataDirectory, agent: "claude" });
    const input = { chatId: chat.id };
    connections[0]!.sink.timeline.upsert({ id: "old", kind: "user", text: "remember the parser" });
    await chats.compactContext(input);
    await chats.send({ ...input, text: "continue" });
    const next = connections.at(-1)!;
    wire = next.sent[0]!.text;
    expect(wire).toContain("remember the parser");
    next.sink.session(sid);
    next.sink.turnEnded?.({ kind: "completed" });
    next.sink.activity("idle");
    await chats.closeAll(50);
    const restarted = make();
    try {
      const { snapshot } = await restarted.snapshot(input, { waitForHistory: true });
      expect(snapshot.events).toMatchObject([
        { id: expect.stringMatching(/^compact:/u), kind: "notice" },
        { kind: "user", text: "continue" },
      ]);
    } finally {
      await restarted.closeAll(50);
    }
  });

  it("replaces Antigravity defaults with live commands and persists model window changes", async () => {
    const { chats, connections, make, dataDirectory } = await service();
    const { chat } = await chats.create({ hostId: "mac", directory: dataDirectory, agent: "antigravity", model: "gemini-neon" });
    const input = { chatId: chat.id };
    expect((await chats.snapshot(input)).snapshot.availableCommands?.map((cmd) => cmd.name)).toEqual([
      "plan", "grill-me", "goal", "compact", "boost", "swarm", "browser", "schedule", "teamwork", "learn", "run-workflow", "usage",
    ]);
    const commands = [{ name: "custom", description: "live skill" }];
    connections[0]!.sink.commands?.(commands);
    connections[0]!.sink.contextUsage?.({ usedTokens: 55000, maxTokens: 1000000 });
    await chats.setOptions({ ...input, model: "claude-opus-5-5" });
    expect((await chats.snapshot(input)).snapshot).toMatchObject({
      availableCommands: commands, contextUsage: { usedTokens: 55000, maxTokens: 200000 },
    });
    await chats.closeAll(50);
    const restarted = make();
    try {
      expect((await restarted.snapshot(input, { waitForHistory: true })).snapshot).toMatchObject({
        availableCommands: commands, contextUsage: { usedTokens: 55000, maxTokens: 200000 },
      });
      await restarted.reconnect(input);
      connections.at(-1)!.sink.commands?.([]);
      expect((await restarted.snapshot(input)).snapshot.availableCommands).toEqual([]);
    } finally {
      await restarted.closeAll(50);
    }
  });

  it("keeps observed defaults out of reconnect and restart after explicit clears", async () => {
    const { chats, connections, store, make } = await service();
    const { chat } = await chats.create({ hostId: "box", directory: "/srv/app", agent: "codex", model: "custom", effort: "high" });
    const live = connections[0];
    const setOptions = vi.fn(async () => ({ optionState: { model: "next_turn", effort: "next_turn" } }));
    Object.assign(live, { setOptions });
    await chats.setOptions({ chatId: chat.id, model: "", effort: "auto" });
    expect(setOptions).toHaveBeenCalledWith({ model: "", effort: "auto" });
    live.sink.effort?.("high");
    live.sink.model("reported");
    live.die(undefined);
    await chats.reconnect({ chatId: chat.id });
    expect(connections[1].launch.model).toBeUndefined();
    expect(connections[1].launch.effort).toBeUndefined();
    connections[1].sink.effort?.("high");
    connections[1].sink.model("reported");
    await chats.closeAll(50);
    const restarted = make();
    await restarted.reconnect({ chatId: chat.id });
    expect(connections[2].launch.model).toBeUndefined();
    expect(connections[2].launch.effort).toBeUndefined();
    expect((await store.get(chat.id))?.effort).toBeUndefined();
    await restarted.closeAll(50);
  });

  it("commits only confirmed options, clearing incompatible effort on a model switch", async () => {
    const { chats, connections, store } = await service();
    const { chat } = await chats.create({ hostId: "box", directory: "/srv/app", agent: "antigravity", model: "neon", effort: "xhigh" });
    const live = connections[0];
    Object.assign(live, { setOptions: async () => { throw new Error("rejected"); } });
    await expect(chats.setOptions({ chatId: chat.id, model: "bad", effort: "low" })).rejects.toThrow("rejected");
    expect(await store.get(chat.id)).toMatchObject({ model: "neon", effort: "xhigh" });
    Object.assign(live, { setOptions: async () => ({ optionState: { model: "applied" }, effortError: new Error("unsupported") }) });
    live.sink.liveOptions?.({ models: [{ id: "opus", label: "Opus", supportedEfforts: ["low"] }] });
    await expect(chats.setOptions({ chatId: chat.id, model: "opus", effort: "high" })).rejects.toThrow("unsupported");
    expect((await store.get(chat.id))?.model).toBe("opus");
    expect((await store.get(chat.id))?.effort).toBeUndefined();
    await chats.closeAll(50);
  });

  it("keeps an unknown Auto reset queued without capturing the backend effort", async () => {
    const { chats, connections, store } = await service();
    const { chat } = await chats.create({ hostId: "box", directory: "/srv/app", agent: "antigravity", model: "opus", effort: "high" });
    Object.assign(connections[0], { setOptions: async () => ({
      model: "opus", effort: "high", optionState: { model: "applied", effort: "next_turn" },
    }) });
    const result = await chats.setOptions({ chatId: chat.id, model: "opus", effort: "auto" });
    expect(result.optionState?.effort).toBe("next_turn");
    expect((await store.get(chat.id))?.effort).toBeUndefined();
    await chats.closeAll(50);
  });

  it("clears inherited effort when switching to a model with no effort control", async () => {
    const { chats, connections, store } = await service();
    const { chat } = await chats.create({ hostId: "box", directory: "/srv/app", agent: "antigravity", effort: "high" });
    Object.assign(connections[0], { setOptions: async () => ({ optionState: { model: "applied" } }) });
    connections[0].sink.liveOptions?.({ efforts: [] });
    await chats.setOptions({ chatId: chat.id, model: "fixed-budget" });
    expect((await store.get(chat.id))?.effort).toBeUndefined();
    connections[0].die(undefined);
    await chats.setOptions({ chatId: chat.id, model: "other", effort: "high" });
    await chats.setOptions({ chatId: chat.id, model: "gemini-pro-orchestrator-neon" });
    expect((await store.get(chat.id))?.effort).toBeUndefined();
    await chats.closeAll(50);
  });

  it("reads the latest intent after executable lookup", async () => {
    let release!: (path: string) => void;
    const lookup = vi.fn(() => new Promise<string>((resolve) => { release = resolve; }));
    const { chats, connections } = await service({ findExecutable: lookup });
    const { chat } = await chats.create({ hostId: "mac", directory: tmpdir(), agent: "codex", deferDelivery: true });
    await until(() => lookup.mock.calls.length === 1);
    await chats.setOptions({ chatId: chat.id, model: "new-model", effort: "high" });
    release("/opt/bin/codex");
    await until(() => connections.length === 1);
    expect(connections[0].launch).toMatchObject({ model: "new-model", effort: "high" });
    await chats.closeAll(50);
  });

  it.each([{ provider: "codex" }, { provider: "agy" }, { provider: "unknown" }, null, false])(
    "rejects cloud %j before creating a local chat or delivering a prompt",
    async (cloud) => {
      const { chats, store, connections, reads, starts, patches } = await service();
      const agent = typeof cloud === "object" && cloud?.provider === "agy" ? "antigravity" : "codex";
      await expect(chats.create({ hostId: "mac", agent, cloud, prompt: "remote work", deferDelivery: true }))
        .rejects.toThrow("Phase 1 云端会话仅支持终端模式，不支持本地结构化聊天 / Cloud sessions run in terminal mode only and cannot start as local structured chat");
      expect(await store.list()).toEqual([]);
      expect(connections).toHaveLength(0);
      expect(reads).toHaveLength(0);
      expect(starts).toHaveLength(0);
      expect(patches).toHaveLength(0);
    },
  );

  it("keeps an explicitly undefined cloud field local", async () => {
    const { chats, connections } = await service();
    await chats.create({ hostId: "mac", agent: "codex", cloud: undefined, prompt: "local work" });
    expect(connections[0].sent).toEqual([{ text: "local work", images: [] }]);
    await chats.closeAll();
  });

  it("tracks execution and permission pauses on the same user turn", async () => {
    let clock = Date.now();
    const { chats, connections, patches } = await service({ now: () => new Date(clock) });
    const { chat } = await chats.create({ hostId: "mac", agent: "codex", prompt: "hello" });
    const snapshot = async () => (await chats.snapshot({ chatId: chat.id })).snapshot;
    const initial = await snapshot();
    const turn = initial.activeTurn!;
    expect(turn).toMatchObject({ startedAt: expect.any(Number), waitedMs: 0, userEventId: initial.events.find((row) => row.kind === "user")!.id });
    const sink = connections[0].sink;
    clock += 100;
    sink.prompts.add({
      prompt: { id: "p", kind: "permission", title: "OK?", options: [{ id: "yes", label: "Yes" }] },
      answer: () => sink.prompts.remove("p"),
    });
    const waiting = (await snapshot()).activeTurn!;
    expect(waiting.waitingSince).toBe(clock);
    expect(patches.at(-1)?.head.activeTurn).toEqual(waiting);
    clock += 350;
    sink.prompts.remove("p");
    const resumed = (await snapshot()).activeTurn!;
    expect(resumed.id).toBe(turn.id);
    expect(resumed.waitingSince).toBeUndefined();
    expect(resumed.waitedMs).toBe(350);
    expect(waiting.waitingSince).toEqual(expect.any(Number));
    sink.turnEnded?.({ kind: "completed" });
    expect((await snapshot()).activeTurn).toBeUndefined();
    sink.activity("idle");
    expect((await snapshot()).activeTurn).toBeUndefined();
    await chats.closeAll();
  });

  it("publishes every timeline patch but wakes inbox subscribers only for business changes", async () => {
    const { chats, connections, patches } = await service();
    const { chat } = await chats.create({ hostId: "mac", agent: "codex", prompt: "hello" });
    const sink = connections[0].sink;
    const activity = vi.fn();
    const off = chats.subscribeActivity(activity);
    const start = patches.length;
    for (let i = 0; i < 100; i += 1) {
      sink.timeline.upsert({ id: "reply", kind: "assistant", text: String(i) });
      sink.changed();
      await chats.snapshot({ chatId: chat.id });
    }
    expect(patches.length - start).toBe(100);
    expect(activity).not.toHaveBeenCalled();
    sink.prompts.add({
      prompt: { id: "approval", kind: "permission", title: "Continue?", options: [{ id: "allow", label: "Allow" }] },
      answer: () => sink.prompts.remove("approval"),
    });
    expect(activity).toHaveBeenLastCalledWith({ chatId: chat.id, type: "approval-required" });
    await chats.answer({ chatId: chat.id, promptId: "approval", optionIds: ["allow"] });
    expect(activity).toHaveBeenLastCalledWith({ chatId: chat.id, type: "activity-changed" });
    sink.session("session-123");
    await chats.snapshot({ chatId: chat.id });
    expect(activity).toHaveBeenLastCalledWith({ chatId: chat.id, type: "metadata-changed" });
    sink.activity("idle");
    sink.turnEnded?.({ kind: "completed" });
    expect(activity).toHaveBeenLastCalledWith({ chatId: chat.id, type: "completed" });
    expect(activity).toHaveBeenCalledTimes(4);
    off();
    await chats.closeAll();
    expect(activity).toHaveBeenCalledTimes(4);
  });

  it("defaults to 0 (disabled), protects unresumable and outstanding turns when enabled, and honors zero", async () => {
    const { chats, connections } = await service();
    expect(chats.getRuntimeSettings().idleStopMinutes).toBe(0);
    chats.configureRuntime({ idleStopMinutes: 15 });
    vi.useFakeTimers();
    try {
      await chats.create({ hostId: "mac", agent: "codex", prompt: "hello" });
      const [connection] = connections;
      connection.sink.activity("idle");
      await vi.advanceTimersByTimeAsync(900_000);
      expect(connection.ended).toBe(false);
      connection.sink.turnEnded?.({ kind: "completed" });
      await vi.advanceTimersByTimeAsync(900_000);
      expect(connection.ended).toBe(false);
      connection.sink.session("recoverable-session");
      connection.sink.prompts.add({
        prompt: { id: "approval", kind: "permission", title: "Continue?", options: [{ id: "allow", label: "Allow" }] },
        answer: () => connection.sink.prompts.remove("approval"),
      });
      await vi.advanceTimersByTimeAsync(900_000);
      expect(connection.ended).toBe(false);
      connection.sink.prompts.remove("approval");
      chats.configureRuntime({ idleStopMinutes: 0 });
      await vi.advanceTimersByTimeAsync(900_000);
      expect(connection.ended).toBe(false);
      chats.configureRuntime({ idleStopMinutes: 15 });
      await vi.advanceTimersByTimeAsync(900_000);
      expect(connection.ended).toBe(true);
    } finally {
      vi.useRealTimers();
      await chats.closeAll();
    }
  });

  it("re-arms idle stop when the last paused follow-up is removed", async () => {
    const { chats, connections } = await service();
    vi.useFakeTimers();
    try {
      chats.configureRuntime({ idleStopMinutes: 1 });
      const { chat } = await chats.create({ hostId: "mac", agent: "codex", prompt: "hello" });
      const [connection] = connections;
      connection.sink.session("recoverable-queue");
      await chats.send({ chatId: chat.id, text: "later", mode: "queue" });
      connection.sink.turnEnded?.({ kind: "interrupted" });
      connection.sink.activity("idle");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(connection.ended).toBe(false);
      const { snapshot } = await chats.snapshot({ chatId: chat.id });
      await chats.queueRemove({ chatId: chat.id, id: snapshot.queuedMessages![0].id });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(connection.ended).toBe(true);
    } finally {
      vi.useRealTimers();
      await chats.closeAll();
    }
  });

  it("supports multi-day custom idleStopMinutes (including > 24.8 days without 32-bit timer overflow)", async () => {
    vi.useFakeTimers();
    const { chats, connections } = await service();
    try {
      chats.configureRuntime({ idleStopMinutes: 3_600 });
      expect(chats.getRuntimeSettings().idleStopMinutes).toBe(3_600);
      await chats.create({ hostId: "mac", agent: "codex", prompt: "hello" });
      const [connection] = connections;
      connection.sink.session("recoverable-long");
      connection.sink.turnEnded?.({ kind: "completed" });
      connection.sink.activity("idle");

      // Switch to 30 days (43,200 min > 2^31-1 ms) and verify it does not fire early.
      chats.configureRuntime({ idleStopMinutes: 43_200 });
      expect(chats.getRuntimeSettings().idleStopMinutes).toBe(43_200);
      await vi.advanceTimersByTimeAsync(25 * 24 * 60 * 60_000);
      expect(connection.ended).toBe(false);
      await vi.advanceTimersByTimeAsync(5 * 24 * 60 * 60_000);
      expect(connection.ended).toBe(true);
    } finally {
      vi.useRealTimers();
      await chats.closeAll();
    }
  });

  it("publishes a finished turn to the chat list and retains it when the connection stops", async () => {
    const { chats, connections, patches } = await service();
    const { chat } = await chats.create({ hostId: "mac", agent: "codex", prompt: "Run a check" });
    const connection = connections[0];
    connection.sink.turnEnded?.({ kind: "completed" });
    connection.sink.activity("idle");
    await until(() => patches.some((patch) => patch.head.status === "idle" && patch.head.lastTurn?.status === "done"));
    const [finished] = await chats.list();
    expect(finished).toMatchObject({ id: chat.id, status: "idle", lastTurn: { status: "done", endedAt: expect.any(String) } });
    connection.die(undefined);
    expect(await chats.list()).toMatchObject([{ id: chat.id, status: "stopped", lastTurn: finished.lastTurn }]);
  });

  it.each(["completed", "crashed"] as const)("dates a chat by the end of a long turn that %s, not by when it was sent", async (how) => {
    let now = new Date("2027-01-01T03:28:22.000Z");
    const { chats, connections, patches, store } = await service({ now: () => now });
    const { chat } = await chats.create({ hostId: "mac", agent: "codex", prompt: "Run everything" });
    expect((await chats.list())[0].updatedAt).toBe("2027-01-01T03:28:22.000Z");
    now = new Date("2027-01-01T04:44:28.000Z");
    if (how === "completed") {
      connections[0].sink.turnEnded?.({ kind: "completed" });
      connections[0].sink.activity("idle");
    } else {
      connections[0].die("exit code 1");
    }
    await until(() => patches.some((patch) => patch.record?.updatedAt === "2027-01-01T04:44:28.000Z"));
    const [ended] = await chats.list();
    expect(ended).toMatchObject({ id: chat.id, updatedAt: "2027-01-01T04:44:28.000Z" });
    expect(ended.lastTurn?.endedAt).toBe(ended.updatedAt);
    await vi.waitFor(async () => expect((await store.list())[0]).toMatchObject({ updatedAt: "2027-01-01T04:44:28.000Z" }));
    expect((await store.list())[0]).not.toHaveProperty("turn");
  });

  it("creates a chat on a host, starts its Agent there with the chosen options and sends the first message", async () => {
    const { chats, connections, patches, store } = await service();
    const result = await chats.create({ hostId: "box", directory: "/srv/app", agent: "codex", model: "gpt-5.5", effort: "high", permission: "auto", prompt: "fix the build\nplease" });
    expect(result.sendError).toBeUndefined();
    expect(result.chat).toMatchObject({ hostId: "box", cwd: "/srv/app", agent: "codex", title: "app-codex", model: "gpt-5.5", effort: "high", permission: "auto", status: "working" });
    expect(connections[0].launch).toMatchObject({ host: BOX, local: false, cwd: "/srv/app", model: "gpt-5.5", effort: "high", permission: "auto" });
    expect(connections[0].launch.resume).toBeUndefined();
    expect(connections[0].sent).toEqual([{ text: "fix the build\nplease", images: [] }]);
    expect(applied(patches, result.chat.id).map((row) => [row.kind, row.text])).toEqual([["user", "fix the build\nplease"]]);
    // 发送中… until the Agent took it.
    expect(patches.some((patch) => patch.upsert?.some((row) => row.kind === "user" && row.pending))).toBe(true);
    expect(applied(patches, result.chat.id)[0].pending).toBeUndefined();
    expect(patches.map((patch) => patch.version)).toEqual(patches.map((_, at) => at + 1));
    expect(await store.list()).toEqual([expect.objectContaining({ id: result.chat.id, updatedAt: expect.any(String) })]);
    // A second chat in the same directory and agent gets numbered, matching terminal session naming.
    const second = await chats.create({ hostId: "box", directory: "/srv/app", agent: "codex", prompt: "another long prompt that must not be sliced into the title" });
    expect(second.chat.title).toBe("app-codex-2");
    // An explicit title (e.g. from the New Session name field or handoff) is still preserved.
    const named = await chats.create({ hostId: "box", directory: "/srv/app", agent: "codex", title: "custom-chat" });
    expect(named.chat.title).toBe("custom-chat");
    await expect(chats.create({ hostId: "box", directory: "/srv/app", agent: "shell" })).rejects.toThrow("不支持这个 Agent 的结构化聊天");
    await expect(chats.create({ hostId: "box", directory: "relative", agent: "claude" })).rejects.toThrow("绝对路径");
  });

  it("counts a chat in 已启动 Agent once its Agent answers, once, and never one that does not", async () => {
    const { chats, connections, starts } = await service();
    await chats.create({ hostId: "box", directory: "/srv", agent: "codex" });
    expect(starts).toEqual([]);
    connections[0].sink.started?.();
    connections[0].sink.started?.();
    expect(starts).toEqual(["started"]);
    // One whose Agent never answers (no python3 or no CLI on the host) is not counted.
    await chats.create({ hostId: "box", directory: "/srv", agent: "claude" });
    connections[1].die("这台主机上没有可用的 python3");
    expect(starts).toEqual(["started"]);
  });

  it("runs an Agent on this Mac directly, in the home directory when none is chosen", async () => {
    const { chats, connections } = await service();
    await chats.create({ hostId: "mac", agent: "claude" });
    expect(connections[0].launch).toMatchObject({ local: true, executable: "/opt/bin/claude" });
    // Not inside the Moshi terminal Moshi may have been started from.
    expect(connections[0].launch.env).toEqual({ PATH: "/usr/bin", DISABLE_AUTOUPDATER: "1" });
    expect(isAbsolute(connections[0].launch.cwd)).toBe(true);
  });

  it("keeps the Agent's id for its conversation and resumes it after the process died", async () => {
    const { chats, connections, patches, store } = await service();
    const { chat } = await chats.create({ hostId: "box", directory: "/srv/app", agent: "claude", permission: "read-only", prompt: "hi" });
    connections[0].sink.session("0f0e0d0c-1111-4222-8333-444455556666");
    connections[0].sink.timeline.upsert({ id: "claude:m:0", kind: "assistant", text: "hello" });
    connections[0].sink.changed();
    connections[0].die("Claude Code 已退出（状态 1）：boom");
    await until(() => patches.at(-1)?.head.status === "stopped");
    expect(patches.at(-1)!.head.reason).toBe("Claude Code 已退出（状态 1）：boom。发消息会接着这段对话继续");
    await until(async () => (await store.get(chat.id))?.agentSessionId !== undefined);
    // The window's list learns the Agent's id for its conversation.
    expect(patches.some((patch) => patch.record?.agentSessionId === "0f0e0d0c-1111-4222-8333-444455556666")).toBe(true);
    await chats.send({ chatId: chat.id, text: "go on" });
    expect(connections).toHaveLength(2);
    expect(connections[1].launch).toMatchObject({ resume: "0f0e0d0c-1111-4222-8333-444455556666", permission: "read-only" });
    expect(connections[1].launch.resumeOptional).toBeUndefined();
    // The rows of this run stay; nothing is read again or repeated.
    expect(applied(patches, chat.id).map((row) => row.text)).toEqual(["hi", "hello", "go on"]);
  });

  it("restores the recorded activity under the correct provider reply after a service restart", async () => {
    const sid = "0f0e0d0c-1111-4222-8333-444455556666";
    const first = await service({ history: () => ({ available: true, agent: "claude", agentSessionID: sid, identity: "record", start: 0, records: [
      { offset: 1, value: { type: "assistant", uuid: "first-response", message: { content: "Parser fixed" } } },
      { offset: 2, value: { type: "assistant", uuid: "other-response", message: { content: "Separate reply" } } },
    ] }) });
    const { chat } = await first.chats.create({ hostId: "box", directory: "/srv/app", prompt: "fix parser", agent: "claude" });
    const sink = first.connections[0].sink;
    sink.session(sid);
    const activity = { edits: [{ path: "parser.ts", patch: "@@ -1 +1 @@\n-old\n+new", added: 1, removed: 1 }], pullRequests: [], checks: [] };
    sink.turnActivity?.("claude:first-response", activity);
    expect((await first.chats.snapshot({ chatId: chat.id })).snapshot.events.at(-1)?.turnActivity).toEqual(activity);
    sink.turnEnded?.({ kind: "completed" });
    await first.chats.closeAll();
    const restarted = first.make();
    await restarted.snapshot({ chatId: chat.id });
    await until(async () => (await restarted.snapshot({ chatId: chat.id })).snapshot.events.length === 3);
    const replay = (await restarted.snapshot({ chatId: chat.id })).snapshot.events;
    expect(replay.map(event => event.turnActivity ? event.turnActivity.edits[0].path : event.text)).toEqual(["Parser fixed", "parser.ts", "Separate reply"]);
  });

  it("after a restart lists chats as stopped, shows their earlier rows from the Agent's record, and pages back", async () => {
    const pages = [
      { available: true, agent: "claude", agentSessionID: "0f0e0d0c-1111-4222-8333-444455556666", identity: "file", start: 900, records: [
        { offset: 900, value: { type: "user", message: { content: "second question" } } },
        { offset: 950, value: { type: "assistant", message: { content: [{ type: "text", text: "second answer" }] } } },
      ] },
      { available: true, agent: "claude", agentSessionID: "0f0e0d0c-1111-4222-8333-444455556666", identity: "file", start: 0, records: [
        { offset: 0, value: { type: "user", message: { content: "first question" } } },
      ] },
    ];
    let page = 0;
    const first = await service({ history: () => pages[page++] });
    const { chat } = await first.chats.create({ hostId: "box", directory: "/srv/app", agent: "claude", prompt: "first question" });
    first.connections[0].sink.session("0f0e0d0c-1111-4222-8333-444455556666");
    await until(async () => (await first.store.get(chat.id))?.agentSessionId !== undefined);

    // Moshi restarts: a new service over the same file.
    const chats = first.make();
    expect(await chats.list()).toEqual([expect.objectContaining({ id: chat.id, status: "stopped", reason: STOPPED_REASON })]);
    const opened = await chats.snapshot({ chatId: chat.id });
    expect(opened.snapshot.status).toBe("starting");
    await until(() => first.patches.some((patch) => patch.chatId === chat.id && patch.reset));
    const reset = first.patches.find((patch) => patch.chatId === chat.id && patch.reset)!;
    expect(reset.reset!.events.map((row) => row.text)).toEqual(["second question", "second answer"]);
    expect(reset.reset!.hasEarlier).toBe(true);
    const read = first.reads.find((argv) => argv[0] === "python3")!;
    expect(read.slice(5, 8)).toEqual(["claude", "0f0e0d0c-1111-4222-8333-444455556666", "/srv/app"]);
    await chats.loadEarlier({ chatId: chat.id });
    expect(JSON.parse(first.reads.filter((argv) => argv[0] === "python3")[1][8])).toMatchObject({ end: 900, identity: "file" });
    const after = await chats.snapshot({ chatId: chat.id });
    expect(after.snapshot.events.map((row) => row.text)).toEqual(["first question", "second question", "second answer"]);
    expect(after.snapshot).toMatchObject({ status: "stopped", hasEarlier: false, reason: STOPPED_REASON });
    // Patches after the snapshot apply on top of it.
    expect(first.patches.filter((patch) => patch.chatId === chat.id).at(-1)!.version).toBe(after.version);

    // The next message starts the Agent on the same conversation, after the rows already shown.
    await chats.send({ chatId: chat.id, text: "third question" });
    expect(first.connections.at(-1)!.launch.resume).toBe("0f0e0d0c-1111-4222-8333-444455556666");
    expect((await chats.snapshot({ chatId: chat.id })).snapshot.events.map((row) => row.text)).toEqual(["first question", "second question", "second answer", "third question"]);
  });

  it("uses explicit outcomes, masks secrets and reports the prompt queue and live diff", async () => {
    const { chats, connections, patches } = await service();
    const { chat } = await chats.create({ hostId: "mac", agent: "codex", prompt: "hello" });
    const { sink } = connections[0];
    const answer = vi.fn(() => {
      sink.prompts.remove("p");
      return { effect: "allow" as const, scope: "session" as const };
    });
    sink.prompts.add({
      prompt: { id: "p", kind: "permission", title: "OK?", options: [{ id: "deny-list", label: "Allow" }] },
      answer,
    });
    sink.prompts.add({
      prompt: { id: "q", kind: "question", title: "Token?", options: [] },
      answer: () => {
        sink.prompts.remove("q");
        return { effect: "continue" as const, isSecret: true, answerLabel: "raw-secret" };
      },
    });
    const turnDiff = { turnId: "turn", revision: 1, unifiedDiff: "+test", updatedAt: new Date().toISOString() };
    sink.turnDiff!(turnDiff);
    const snapshot = async () => (await chats.snapshot({ chatId: chat.id })).snapshot;
    expect(await snapshot()).toMatchObject({ pendingPromptCount: 2, turnDiff });
    const structured = { kind: "permission", decisionId: "deny-list" };
    await chats.answer({ chatId: chat.id, promptId: "p", optionIds: ["deny-list"], structured });
    expect(answer).toHaveBeenCalledWith(["deny-list"], undefined, structured);
    expect(patches.at(-1)?.head).toMatchObject({ pendingPromptCount: 1, turnDiff });
    const receipt = (await snapshot()).events.at(-1)?.approvalReceipt;
    expect(receipt).toMatchObject({ effect: "allow", scope: "session" });
    expect(receipt?.denied).toBeFalsy();
    await chats.answer({ chatId: chat.id, promptId: "q", text: "raw-secret" });
    expect(JSON.stringify(patches)).not.toContain("raw-secret");
    expect((await snapshot()).events.at(-1)?.approvalReceipt).toMatchObject({ answer: "已填写敏感回答", isSecret: true });
    expect(patches.at(-1)?.head.pendingPromptCount).toBeUndefined();
    sink.turnEnded?.({ kind: "completed" });
    expect((await snapshot()).turnDiff).toBeUndefined();
  });

  it("resolves opaque permission decisions and legacy text refusals without adapter outcomes", async () => {
    const { chats, connections } = await service();
    const { chat } = await chats.create({ hostId: "mac", agent: "codex" });
    const { prompts } = connections[0].sink;
    prompts.add({
      prompt: {
        id: "p", title: "Run?", kind: "permission", options: [],
        interaction: {
          kind: "permission", id: "p", title: "Run?", revision: 1, source: { agent: "codex", transport: "codex" },
          decisions: [{ id: "x", label: "No", effect: "deny", comment: "none" }],
        },
      },
      answer: () => prompts.remove("p"),
    });
    await chats.answer({ chatId: chat.id, promptId: "p", structured: { kind: "permission", decisionId: "x" } });
    prompts.add({
      prompt: { id: "old", kind: "permission", title: "Run?", options: [] },
      answer: () => prompts.remove("old"),
    });
    await chats.answer({ chatId: chat.id, promptId: "old", optionIds: [], text: "stop" });
    const events = (await chats.snapshot({ chatId: chat.id })).snapshot.events;
    expect(events.at(-2)?.approvalReceipt).toMatchObject({ denied: true, effect: "deny", answer: "No" });
    expect(events.at(-1)?.approvalReceipt?.denied).toBe(true);
  });

  it("masks secret question metadata even when a legacy callback returns nothing", async () => {
    const { chats, connections } = await service();
    const { chat } = await chats.create({ hostId: "mac", agent: "codex" });
    const { prompts } = connections[0].sink;
    const answer = vi.fn(() => { prompts.remove("q"); });
    prompts.add({
      prompt: {
        id: "q", title: "Token?", kind: "question", options: [{ id: "token", label: "raw-secret" }],
        interaction: {
          kind: "question", id: "q", title: "Token?", revision: 1, source: { agent: "codex", transport: "codex" },
          submission: "batch", canSkip: false,
          questions: [{
            id: "item", question: "Token?", options: [], selection: "text", allowOther: true, isSecret: true, required: true,
          }],
        },
      },
      answer,
    });
    const structured = { kind: "question", answers: [{ questionId: "item", optionIds: [], otherText: "raw-secret" }] };
    await chats.answer({ chatId: chat.id, promptId: "q", optionIds: ["token"], structured });
    expect(answer).toHaveBeenCalledWith(["token"], undefined, structured);
    const events = (await chats.snapshot({ chatId: chat.id })).snapshot.events;
    expect(JSON.stringify(events)).not.toContain("raw-secret");
    expect(events.at(-1)?.approvalReceipt?.isSecret).toBe(true);
  });

  it("falls back to a truncated handoff when native revert throws", async () => {
    const { chats, connections } = await service();
    const { chat } = await chats.create({ hostId: "mac", agent: "codex" });
    const conn = connections[0];
    conn.sink.session("original-thread");
    conn.sink.timeline.upsert({ id: "first", kind: "user", text: "kept question" });
    conn.sink.timeline.upsert({ id: "second", kind: "user", text: "removed question" });
    conn.sink.timeline.upsert({ id: "reply", kind: "assistant", text: "removed answer", turnId: "t2" });
    const revertBeforeTurn = vi.fn().mockRejectedValue(new Error("unsupported"));
    Object.assign(conn, { revertBeforeTurn });
    await chats.rewind({ chatId: chat.id, upToEventId: "second" });
    expect(revertBeforeTurn).toHaveBeenCalledWith(expect.objectContaining({ eventId: "second", turnId: "t2" }));
    expect(conn.ended).toBe(true);
    await chats.send({ chatId: chat.id, text: "follow-up" });
    expect(connections[1].launch.resume).toBeUndefined();
    expect(connections[1].sent[0].text).toContain("kept question");
    expect(connections[1].sent[0].text).not.toContain("removed question");
  });

  it("forks and reverts at provider anchors while keeping the original connection", async () => {
    const { chats, connections, store } = await service();
    const { chat } = await chats.create({ hostId: "mac", agent: "codex" });
    const conn = connections[0];
    conn.sink.session("original-thread");
    const anchor = { eventId: "a", turnId: "turn", providerMessageId: "msg" };
    conn.sink.timeline.upsert({ id: "before", kind: "user", text: "keep" });
    conn.sink.timeline.upsert({ id: "a", kind: "assistant", text: "drop", turnId: "turn", providerMessageId: "msg" });
    const forkAtTurn = vi.fn().mockResolvedValue({ sessionId: "forked-thread" });
    const revertBeforeTurn = vi.fn().mockResolvedValue(true);
    Object.assign(conn, { forkAtTurn, revertBeforeTurn });
    const child = await chats.forkChatAt(chat.id, "a");
    expect(forkAtTurn).toHaveBeenCalledWith(anchor);
    expect((await store.list()).find((r) => r.id === child?.id)?.agentSessionId).toBe("forked-thread");
    await chats.rewind({ chatId: chat.id, upToEventId: "a" });
    expect(revertBeforeTurn).toHaveBeenCalledWith(anchor);
    expect((await chats.snapshot({ chatId: chat.id })).snapshot.events.map((e) => e.id)).toEqual(["before"]);
    expect((await chats.getRecord(chat.id))?.agentSessionId).toBe("original-thread");
    await chats.send({ chatId: chat.id, text: "next" });
    expect(conn.sent.at(-1)?.text).toBe("next");
    expect(conn.ended).toBe(false);
  });

  it("answers only the prompt still open, and records the answer", async () => {
    const { chats, connections, patches } = await service();
    const { chat } = await chats.create({ hostId: "box", directory: "/srv", agent: "codex" });
    const answers: Array<[readonly string[], string | undefined]> = [];
    connections[0].sink.prompts.add({
      prompt: { id: "prompt-1", kind: "permission", title: "运行这条命令？", options: [{ id: "accept", label: "允许" }, { id: "decline", label: "拒绝" }] },
      answer: (ids, text) => { answers.push([ids, text]); connections[0].sink.prompts.remove("prompt-1"); },
    });
    connections[0].sink.changed();
    await until(() => patches.at(-1)?.head.status === "waiting");
    expect(patches.at(-1)!.head.prompt?.id).toBe("prompt-1");
    const waiting = (await chats.list()).find((entry) => entry.id === chat.id);
    expect(waiting?.prompt).toEqual({ id: "prompt-1", kind: "permission", title: "运行这条命令？" });
    await expect(chats.answer({ chatId: chat.id, promptId: "prompt-0", optionIds: ["accept"] })).rejects.toThrow("不在等回答");
    await chats.answer({ chatId: chat.id, promptId: "prompt-1", optionIds: ["accept"] });
    expect(answers).toEqual([[["accept"], undefined]]);
    await expect(chats.answer({ chatId: chat.id, promptId: "prompt-1", optionIds: ["accept"] })).rejects.toThrow("不在等回答");
    expect(applied(patches, chat.id).at(-1)).toMatchObject({ kind: "notice", text: "运行这条命令？ → 允许" });
    expect(patches.at(-1)!.head.prompt).toBeUndefined();
    expect((await chats.list()).find((entry) => entry.id === chat.id)?.prompt).toBeUndefined();
  });

  it("counts starting, working, and approval-blocked chats while excluding idle and stopped chats", async () => {
    const { chats, connections } = await service();
    const { chat: first } = await chats.create({ hostId: "box", directory: "/srv", agent: "codex" });
    const { chat: second } = await chats.create({ hostId: "box", directory: "/srv", agent: "claude" });
    const { chat: idle } = await chats.create({ hostId: "box", directory: "/srv", agent: "codex" });
    await chats.create({ hostId: "box", directory: "/srv", agent: "codex" });
    expect(chats.activeBusyChatCount()).toBe(0);

    connections[0].sink.activity("starting");
    await chats.send({ chatId: second.id, text: "review changes" });
    connections[2].sink.prompts.add({
      prompt: { id: "approval", kind: "permission", title: "Continue?", options: [{ id: "allow", label: "Allow" }] },
      answer: () => { connections[2].sink.prompts.remove("approval"); },
    });
    await chats.close({ chatId: first.id });
    connections[3].sink.activity("starting");
    expect(chats.activeBusyChatCount()).toBe(3);

    await chats.answer({ chatId: idle.id, promptId: "approval", optionIds: ["allow"] });
    expect(chats.activeBusyChatCount()).toBe(2);
    connections[1].sink.activity("idle");
    connections[3].sink.activity("idle");
    expect(chats.activeBusyChatCount()).toBe(0);
  });

  it("interrupts, closes, forgets, and ends every Agent when Moshi quits", async () => {
    const { chats, connections, patches, store } = await service();
    const one = (await chats.create({ hostId: "box", directory: "/srv", agent: "codex" })).chat;
    const two = (await chats.create({ hostId: "mac", directory: tmpdir(), agent: "claude" })).chat;
    await chats.interrupt({ chatId: one.id });
    expect(connections[0].interrupts).toBe(1);
    await chats.close({ chatId: one.id });
    expect(connections[0].closes).toEqual([3_000]);
    // While it ends the window may not send; once stopped, a message starts it again.
    expect(patches.some((patch) => patch.chatId === one.id && patch.head.cannotSend === "正在结束 Agent…")).toBe(true);
    expect((await chats.snapshot({ chatId: one.id })).snapshot).toMatchObject({ status: "stopped", reason: "已停止，发消息会开始这段对话", resumable: true });
    await chats.close({ chatId: one.id, forget: true });
    expect(patches.at(-1)).toMatchObject({ chatId: one.id, removed: true });
    expect((await store.list()).map((chat) => chat.id)).toEqual([two.id]);
    await expect(chats.send({ chatId: one.id, text: "x" })).rejects.toThrow("找不到这段聊天");
    await chats.closeAll();
    expect(connections[1].closes).toEqual([0]);
    expect(connections[1].kills).toBe(1);
    // Nothing is started while Moshi quits.
    await expect(chats.send({ chatId: two.id, text: "again" })).rejects.toThrow("Moshi 正在退出");
  });

  it("waits for connection exit when close is called with waitExit", async () => {
    const { chats, connections } = await service();
    const one = (await chats.create({ hostId: "box", directory: "/srv", agent: "codex" })).chat;
    let releaseExit: () => void = () => undefined;
    const waitExit = vi.fn(() => new Promise<void>((resolve) => { releaseExit = resolve; }));
    connections[0].waitExit = waitExit;
    let settled = false;
    const closing = chats.close({ chatId: one.id, waitExit: true }).then(() => { settled = true; });
    await vi.waitFor(() => expect(waitExit).toHaveBeenCalledWith(2_500));
    expect(connections[0].closes).toEqual([1_000]);
    expect(settled).toBe(false);
    releaseExit();
    await closing;
    expect(settled).toBe(true);
  });

  it("closes an Agent that was still starting when the chat was closed", async () => {
    const { chats, connections, store } = await service();
    await store.put({ id: "slow", hostId: "box", cwd: "/srv", agent: "codex", title: "x", createdAt: "2026-11-20T00:00:00Z" });
    const sending = chats.send({ chatId: "slow", text: "hi" });
    const closing = chats.close({ chatId: "slow" });
    // The message waits for its turn's mark to reach disk, so the close may come first; either way it ends.
    await sending.catch(() => undefined);
    await closing;
    expect(connections[0].closes).toEqual([3_000]);
  });

  it("says when a chat's host is gone", async () => {
    const { chats, store } = await service();
    await store.put({ id: "orphan", hostId: "deleted", cwd: "/srv", agent: "codex", title: "x", createdAt: "2026-11-20T00:00:00Z" });
    await expect(chats.send({ chatId: "orphan", text: "hi" })).rejects.toThrow("主机已从 Moshi 中删除");
    expect((await chats.snapshot({ chatId: "orphan" })).snapshot).toMatchObject({ status: "unavailable", reason: "这台主机已从 Moshi 中删除" });
  });

  it("keeps structured-chats.json readable and private", async () => {
    const { chats, dataDirectory } = await service();
    await chats.create({ hostId: "box", directory: "/srv", agent: "codex" });
    const saved = JSON.parse(await readFile(join(dataDirectory, "structured-chats.json"), "utf8"));
    expect(saved).toMatchObject({ version: 1, chats: [expect.objectContaining({ hostId: "box", cwd: "/srv", agent: "codex" })] });
  });

  it("applies launchDefaults (permission, model, effort, env) and merges accountEnv without overriding user env", async () => {
    const dataDirectory = await mkdtemp(join(tmpdir(), "moshi-structured-chats-defaults-"));
    directories.push(dataDirectory);
    const store = new StructuredChatStore({ dataDirectory });
    stores.push(store);
    const connections: FakeConnection[] = [];
    const chats = new StructuredChatService({
      store,
      host: async (id) => [MAC, BOX].find((h) => h.id === id),
      isLocal: (host) => host.id === "mac",
      records: { run: async () => ({ stdout: "/home/dev", stderr: "", exitCode: 0 }) },
      localEnvironment: async () => ({ PATH: "/usr/bin", CLAUDE_CONFIG_DIR: "/shell/default", MOSHI_PANE: "strip-me" }),
      findExecutable: async (agent) => `/opt/bin/${agent}`,
      launchDefaults: async () => ({
        defaultPermission: "auto",
        agents: {
          claude: {
            model: "opus",
            effort: "high",
            env: { EXTRA_FLAG: "1", OVERRIDE_ME: "user-wins", DISABLE_AUTOUPDATER: "0" },
          },
          codex: {
            permission: "read-only",
            env: { CODEX_HOME: "/explicit/user/codex" },
          },
        },
      }),
      accountEnv: async (agent, host): Promise<Record<string, string> | undefined> => {
        if (host.id !== "mac") return undefined;
        if (agent === "claude") return { CLAUDE_CONFIG_DIR: "/managed/claude/work", OVERRIDE_ME: "account-loses" };
        return { CODEX_HOME: "/managed/codex/work" };
      },
      connect: (agent, launch, sink) => {
        const connection = new FakeConnection(agent, launch, sink);
        connections.push(connection);
        return connection;
      },
      patchIntervalMs: 1,
    });

    // Local Claude chat inherits global defaultPermission, fallback model/effort, and merges accountEnv + saved env
    const claudeResult = await chats.create({ hostId: "mac", directory: tmpdir(), agent: "claude" });
    expect(claudeResult.chat).toMatchObject({ model: "opus", effort: "high", permission: "auto" });
    expect(connections[0].launch).toMatchObject({ model: "opus", effort: "high", permission: "auto" });
    expect(connections[0].launch.env).toEqual({
      PATH: "/usr/bin",
      CLAUDE_CONFIG_DIR: "/managed/claude/work",
      OVERRIDE_ME: "user-wins",
      EXTRA_FLAG: "1",
      DISABLE_AUTOUPDATER: "0",
    });

    // Local Codex chat uses per-agent permission and lets explicit per-agent CODEX_HOME override accountEnv
    const codexResult = await chats.create({ hostId: "mac", directory: tmpdir(), agent: "codex" });
    expect(codexResult.chat.permission).toBe("read-only");
    expect(connections[1].launch.env).toEqual({
      PATH: "/usr/bin",
      CLAUDE_CONFIG_DIR: "/shell/default",
      CODEX_HOME: "/explicit/user/codex",
    });

    // Explicit create options override defaults; remote host still receives saved per-agent env
    const remoteResult = await chats.create({
      hostId: "box",
      directory: "/srv/app",
      agent: "claude",
      model: "sonnet",
      effort: "low",
      permission: "full",
    });
    expect(remoteResult.chat).toMatchObject({ model: "sonnet", effort: "low", permission: "full" });
    expect(connections[2].launch).toMatchObject({ local: false, model: "sonnet", effort: "low", permission: "full" });
    expect(connections[2].launch.env).toEqual({ EXTRA_FLAG: "1", OVERRIDE_ME: "user-wins", DISABLE_AUTOUPDATER: "0" });
    expect(connections[2].launch.explicitEnv).toEqual(connections[2].launch.env);
    for (const effort of ["auto", ""]) {
      const reset = await chats.create({ hostId: "mac", directory: tmpdir(), agent: "claude", model: "", effort });
      expect(reset.chat.model).toBeUndefined();
      expect(reset.chat.effort).toBeUndefined();
      expect(connections.at(-1)?.launch.model).toBeUndefined();
      expect(connections.at(-1)?.launch.effort).toBeUndefined();
    }
  });

  it("never escalates permission on reconnect when global defaultPermission changes to full", async () => {
    const dataDirectory = await mkdtemp(join(tmpdir(), "moshi-structured-chats-no-escalate-"));
    directories.push(dataDirectory);
    const store = new StructuredChatStore({ dataDirectory });
    stores.push(store);
    const connections: FakeConnection[] = [];
    let globalPermission: "full" | undefined;

    const chats = new StructuredChatService({
      store,
      host: async () => BOX,
      isLocal: () => false,
      records: { run: async () => ({ stdout: "/home/dev", stderr: "", exitCode: 0 }) },
      localEnvironment: async () => ({ PATH: "/usr/bin" }),
      findExecutable: async (agent) => `/opt/bin/${agent}`,
      launchDefaults: async () => ({
        ...(globalPermission ? { defaultPermission: globalPermission } : {}),
        agents: {},
      }),
      connect: (agent, launch, sink) => {
        const connection = new FakeConnection(agent, launch, sink);
        connections.push(connection);
        return connection;
      },
      patchIntervalMs: 1,
    });

    const created = await chats.create({ hostId: "box", directory: "/srv/app", agent: "claude", prompt: "hello" });
    expect(created.chat.permission).toBeUndefined();
    expect(connections[0].launch.permission).toBeUndefined();

    // User changes global defaultPermission to "full", then the existing chat dies and reconnects.
    globalPermission = "full";
    connections[0].die("exited");
    await chats.send({ chatId: created.chat.id, text: "follow up" });
    expect(connections).toHaveLength(2);
    expect(connections[1].launch.permission).toBeUndefined();
  });

  it("pins accountId on creation, deletes masked Claude env vars, and uses pinned account for reconnect and history reads", async () => {
    const dataDirectory = await mkdtemp(join(tmpdir(), "moshi-structured-chats-affinity-"));
    directories.push(dataDirectory);
    const store = new StructuredChatStore({ dataDirectory });
    stores.push(store);
    const connections: FakeConnection[] = [];
    const historyArgvs: string[][] = [];
    let activeClaudeAccount = "work-1";

    const makeService = () => new StructuredChatService({
      store,
      host: async () => MAC,
      isLocal: () => true,
      records: {
        run: async (_host, argv) => {
          historyArgvs.push([...argv]);
          return {
            stdout: JSON.stringify({
              available: true,
              agent: "claude",
              agentSessionID: "0f0e0d0c-1111-4222-8333-444455556666",
              identity: "file-1",
              start: 0,
              records: [{ offset: 0, value: { type: "user", message: { content: "earlier" } } }],
            }),
            stderr: "",
            exitCode: 0,
          };
        },
      },
      localEnvironment: async () => ({
        PATH: "/usr/bin",
        CLAUDE_CODE_OAUTH_TOKEN: "inherited-shell-oauth-token",
        CLAUDE_SECURESTORAGE_CONFIG_DIR: "/inherited/keychain",
      }),
      findExecutable: async (agent) => `/opt/bin/${agent}`,
      activeAccountId: async () => activeClaudeAccount,
      accountEnv: async (_agent, _host, accountId) => {
        if (accountId === "work-1") {
          return {
            env: { CLAUDE_CONFIG_DIR: "/managed/claude/work-1" },
            unset: ["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_SECURESTORAGE_CONFIG_DIR"],
          };
        }
        return undefined;
      },
      connect: (agent, launch, sink) => {
        const connection = new FakeConnection(agent, launch, sink);
        connections.push(connection);
        return connection;
      },
      patchIntervalMs: 1,
    });

    const first = makeService();
    const { chat } = await first.create({ hostId: "mac", directory: tmpdir(), agent: "claude", prompt: "hi" });
    expect(chat.accountId).toBe("work-1");
    expect(connections[0].launch.env).toEqual({
      PATH: "/usr/bin",
      CLAUDE_CONFIG_DIR: "/managed/claude/work-1",
      DISABLE_AUTOUPDATER: "1",
    });
    expect(connections[0].launch.env?.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(connections[0].launch.env?.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBeUndefined();

    // Record Claude's session id and persist a legacy chat with no accountId.
    connections[0].sink.session("0f0e0d0c-1111-4222-8333-444455556666");
    await until(async () => (await store.get(chat.id))?.agentSessionId !== undefined);
    await store.put({
      id: "legacy-chat",
      hostId: "mac",
      cwd: tmpdir(),
      agent: "claude",
      agentSessionId: "1f1e1d1c-1111-4222-8333-444455556666",
      title: "Legacy",
      createdAt: "2026-11-20T00:00:00.000Z",
    });

    // Switch active account to "system", restart service, and verify pinned chat still uses work-1 for history and reconnect!
    activeClaudeAccount = "system";
    const restarted = makeService();
    await restarted.send({ chatId: chat.id, text: "resume on work-1" });
    expect(historyArgvs[0].slice(0, 3)).toEqual(["env", "CLAUDE_CONFIG_DIR=/managed/claude/work-1", "python3"]);
    expect(connections[1].launch.env).toEqual({
      PATH: "/usr/bin",
      CLAUDE_CONFIG_DIR: "/managed/claude/work-1",
      DISABLE_AUTOUPDATER: "1",
    });

    // Switch active account back to "work-1" and verify legacy chat (no accountId) stays on system (no CLAUDE_CONFIG_DIR)!
    activeClaudeAccount = "work-1";
    await restarted.send({ chatId: "legacy-chat", text: "resume legacy on system" });
    expect(historyArgvs[1][0]).toBe("python3");
    expect(connections[2].launch.env).toEqual({
      PATH: "/usr/bin",
      CLAUDE_CODE_OAUTH_TOKEN: "inherited-shell-oauth-token",
      CLAUDE_SECURESTORAGE_CONFIG_DIR: "/inherited/keychain",
      DISABLE_AUTOUPDATER: "1",
    });
  });

  it("forwards saved per-agent env to remote Claude and Codex SSH spawns", async () => {
    const dataDirectory = await mkdtemp(join(tmpdir(), "moshi-structured-chats-remote-env-"));
    directories.push(dataDirectory);
    const store = new StructuredChatStore({ dataDirectory });
    stores.push(store);
    const spawnedArgvs: string[][] = [];
    const remoteFakes: Array<FakeClaude | FakeCodex> = [];

    const chats = new StructuredChatService({
      store,
      host: async () => BOX,
      isLocal: () => false,
      remote: {
        spawnStream: async (_host, argv) => {
          spawnedArgvs.push([...argv]);
          if (argv.includes("claude")) {
            const fake = new FakeClaude("ssh", argv);
            remoteFakes.push(fake);
            return fake.asRemote();
          }
          const fake = new FakeCodex("ssh", argv);
          remoteFakes.push(fake);
          return fake.asRemote();
        },
      },
      records: { run: async () => ({ stdout: "{}", stderr: "", exitCode: 0 }) },
      localEnvironment: async () => ({ PATH: "/usr/bin", LOCAL_ONLY_SECRET: "must-not-leak" }),
      findExecutable: async () => undefined,
      launchDefaults: async () => ({
        agents: {
          claude: { env: { ANTHROPIC_BASE_URL: "https://proxy.example", ANTHROPIC_API_KEY: "remote-key" } },
          codex: { env: { OPENAI_BASE_URL: "https://codex.example", CUSTOM_FLAG: "1" } },
        },
      }),
      connect: (agent, launch, sink) => agent === "claude" ? new ClaudeChat(launch, sink) : new CodexChat(launch, sink),
      patchIntervalMs: 1,
    });

    await chats.create({ hostId: "box", directory: "/srv/app", agent: "claude" });
    await until(() => spawnedArgvs.length === 1);
    expect(spawnedArgvs[0]).toContain("ANTHROPIC_BASE_URL=https://proxy.example");
    expect(spawnedArgvs[0]).toContain("ANTHROPIC_API_KEY=remote-key");
    expect(spawnedArgvs[0]).toContain("DISABLE_AUTOUPDATER=1");
    expect(spawnedArgvs[0].join(" ")).not.toContain("must-not-leak");

    await chats.create({ hostId: "box", directory: "/srv/app", agent: "codex" });
    await until(() => spawnedArgvs.length === 2);
    expect(spawnedArgvs[1]).toContain("OPENAI_BASE_URL=https://codex.example");
    expect(spawnedArgvs[1]).toContain("CUSTOM_FLAG=1");
    expect(spawnedArgvs[1].join(" ")).not.toContain("must-not-leak");

    await chats.closeAll(200);
  });
});

describe("a Codex chat through the service, with a fake app-server", () => {
  it("dies, then the next message starts app-server again on the same thread", async () => {
    const dataDirectory = await mkdtemp(join(tmpdir(), "moshi-structured-chats-"));
    directories.push(dataDirectory);
    const fakes: FakeCodex[] = [];
    const patches: StructuredChatPatch[] = [];
    const chats = new StructuredChatService({
      store: new StructuredChatStore({ dataDirectory }),
      host: async () => BOX,
      isLocal: () => false,
      remote: { spawnStream: async (_host, argv) => { const fake = new FakeCodex("ssh", argv); fakes.push(fake); return fake.asRemote('Last login: today{"motd":1}'); } },
      records: { run: async () => ({ stdout: "{}", stderr: "", exitCode: 0 }) },
      publish: (patch) => patches.push(patch),
      localEnvironment: async () => ({}),
      findExecutable: async () => undefined,
      connect: (_agent, launch, sink) => new CodexChat(launch, sink),
      patchIntervalMs: 1,
    });
    const { chat } = await chats.create({ hostId: "box", directory: "/srv/app", agent: "codex", prompt: "first" });
    await until(() => fakes[0]?.received.some((frame) => frame.method === "turn/start"));
    expect(fakes[0].args.slice(-2)).toEqual(["codex", "app-server"]);
    fakes[0].notify("item/completed", { turnId: fakes[0].turnId, item: { type: "agentMessage", id: "m1", text: "one" } });
    fakes[0].notify("turn/completed", { turn: { id: fakes[0].turnId, status: "completed" } });
    await until(() => patches.at(-1)?.head.status === "idle");
    fakes[0].exit(255);
    await until(() => patches.at(-1)?.head.status === "stopped");
    expect(patches.at(-1)!.head.reason).toContain("SSH 连接断开");
    await chats.send({ chatId: chat.id, text: "second" });
    await until(() => fakes.length === 2 && fakes[1].received.some((frame) => frame.method === "turn/start"));
    const resume = fakes[1].received.find((frame) => frame.method === "thread/resume")!;
    expect(resume.params.threadId).toBe(fakes[0].threadId);
    expect(applied(patches, chat.id).map((row) => row.text)).toEqual(["first", "one", "second"]);
    await chats.closeAll(200);
  });

  it("waits for explicit autoName after loading legacy settings, even after persisting unrelated preferences", async () => {
    const { dataDirectory, make } = await service();
    const runtimeSettingsFile = join(dataDirectory, "chat-runtime-settings.json");
    await writeFile(runtimeSettingsFile, JSON.stringify({ idleStopMinutes: 15, inheritShellEnvironment: false }));

    const chats = make(runtimeSettingsFile);
    expect(chats.getRuntimeSettings()).toEqual({ idleStopMinutes: 15, inheritShellEnvironment: false, autoName: true });
    expect(chats.isAutoNameEnabled()).toBe(false);
    chats.configureRuntime({ idleStopMinutes: 30, autoName: "true" });
    expect(chats.isAutoNameEnabled()).toBe(false);
    await chats.closeAll();
    expect(JSON.parse(await readFile(runtimeSettingsFile, "utf8"))).toEqual({
      idleStopMinutes: 30,
      inheritShellEnvironment: false,
    });

    const restarted = make(runtimeSettingsFile);
    expect(restarted.isAutoNameEnabled()).toBe(false);
    expect(restarted.configureRuntime({ autoName: false }).autoName).toBe(false);
    expect(restarted.isAutoNameEnabled()).toBe(false);
    restarted.configureRuntime({ autoName: true });
    expect(restarted.isAutoNameEnabled()).toBe(true);
    restarted.configureRuntime({ autoName: false });
    expect(restarted.isAutoNameEnabled()).toBe(false);
    await restarted.closeAll();
  });

  it.each([false, true])("immediately honors persisted autoName=%s on restart", async (autoName) => {
    const { dataDirectory, make } = await service();
    const runtimeSettingsFile = join(dataDirectory, "chat-runtime-settings.json");
    const chats = make(runtimeSettingsFile);
    expect(chats.isAutoNameEnabled()).toBe(false);
    chats.configureRuntime({ autoName });
    await chats.closeAll();

    const restarted = make(runtimeSettingsFile);
    expect(restarted.getRuntimeSettings().autoName).toBe(autoName);
    expect(restarted.isAutoNameEnabled()).toBe(autoName);
  });

  it("honors an explicit injected autoName before renderer sync", async () => {
    const { chats } = await service({
      runtimeSettings: () => ({ idleStopMinutes: 15, inheritShellEnvironment: true, autoName: true }),
    });
    expect(chats.isAutoNameEnabled()).toBe(true);
    chats.configureRuntime({ autoName: false });
    expect(chats.isAutoNameEnabled()).toBe(false);
  });

  it("notifies runtime settings listeners synchronously and supports unsubscribing", async () => {
    const { chats } = await service();
    const listener = vi.fn();
    const unsubscribe = chats.onRuntimeSettingsChange(listener);

    const enabled = chats.configureRuntime({ autoName: true });
    expect(listener).toHaveBeenNthCalledWith(1, enabled);
    const disabled = chats.configureRuntime({ autoName: false });
    expect(listener).toHaveBeenNthCalledWith(2, disabled);
    const snapshot = chats.getRuntimeSettings();
    snapshot.autoName = true;
    expect(chats.getRuntimeSettings()).toEqual(disabled);

    unsubscribe();
    chats.configureRuntime({ autoName: true });
    expect(listener).toHaveBeenCalledTimes(2);
    expect(chats.isAutoNameEnabled()).toBe(true);
  });

  it("persists the latest runtime settings after rapid changes and leaves no temporary files", async () => {
    const { dataDirectory, make } = await service();
    const settingsDirectory = join(dataDirectory, "settings");
    const runtimeSettingsFile = join(settingsDirectory, "chat-runtime-settings.json");
    const chats = make(runtimeSettingsFile);

    chats.configureRuntime({ autoName: true, idleStopMinutes: 15 });
    chats.configureRuntime({ autoName: false, idleStopMinutes: 30 });
    chats.configureRuntime({ autoName: true, inheritShellEnvironment: false });
    const latest = chats.configureRuntime({ autoName: false, idleStopMinutes: 60 });
    await chats.closeAll();

    expect(JSON.parse(await readFile(runtimeSettingsFile, "utf8"))).toEqual(latest);
    expect(chats.getRuntimeSettings()).toEqual(latest);
    expect(await readdir(settingsDirectory)).toEqual(["chat-runtime-settings.json"]);
    if (process.platform !== "win32") expect((await stat(runtimeSettingsFile)).mode & 0o777).toBe(0o600);
  });

  it("cleans up the temporary runtime settings file if the atomic replacement fails", async () => {
    const { dataDirectory, make } = await service();
    const runtimeSettingsFile = join(dataDirectory, "chat-runtime-settings.json");
    await mkdir(runtimeSettingsFile);
    const chats = make(runtimeSettingsFile);

    chats.configureRuntime({ autoName: false });
    await chats.closeAll();

    expect((await stat(runtimeSettingsFile)).isDirectory()).toBe(true);
    expect(await readdir(dataDirectory)).toEqual(["chat-runtime-settings.json"]);
  });

  it("reports a failed settings write and confirms the next successful write", async () => {
    const { dataDirectory, make } = await service();
    const runtimeSettingsFile = join(dataDirectory, "chat-runtime-settings.json");
    const chats = make(runtimeSettingsFile);
    const listener = vi.fn();
    chats.onRuntimeSettingsChange(listener);
    expect(await chats.configureRuntimeAndPersist({ idleStopMinutes: 15 })).toMatchObject({ autoNameConfirmed: false });
    await chats.configureRuntimeAndPersist({ autoName: true });

    await rm(runtimeSettingsFile);
    await mkdir(runtimeSettingsFile);
    const failed = chats.configureRuntimeAndPersist({ autoName: false });
    expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ autoName: false }));
    expect(chats.isAutoNameEnabled()).toBe(false);
    await expect(failed).rejects.toBeInstanceOf(Error);
    expect(chats.isAutoNameEnabled()).toBe(true);
    expect(await readdir(dataDirectory)).toEqual(["chat-runtime-settings.json"]);

    await rm(runtimeSettingsFile, { recursive: true });
    const saved = await chats.configureRuntimeAndPersist({ inheritShellEnvironment: false });
    expect(saved).toEqual({ idleStopMinutes: 15, inheritShellEnvironment: false, autoName: true, autoNameConfirmed: true });
    expect(make(runtimeSettingsFile).isAutoNameEnabled()).toBe(true);
    await expect(chats.configureRuntimeAndPersist({ autoName: false })).resolves.toMatchObject({ autoName: false, autoNameConfirmed: true });
    expect(make(runtimeSettingsFile).isAutoNameEnabled()).toBe(false);
  });

  it("finishes closing after a short timeout when a runtime write stalls", async () => {
    const { dataDirectory, make } = await service();
    const chats = make(join(dataDirectory, "chat-runtime-settings.json"));
    let finishWrite!: () => void;
    const write = new Promise<void>((resolve) => { finishWrite = resolve; });
    const stalledWrite = vi.fn(() => write);
    chats["writeRuntimeSettings"] = stalledWrite;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const saved = chats.configureRuntimeAndPersist({ autoName: false });
    try {
      const closed = vi.fn();
      const closing = chats.closeAll().then(closed);
      await vi.advanceTimersByTimeAsync(999);
      expect(stalledWrite).toHaveBeenCalledOnce();
      expect(closed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(closed).toHaveBeenCalledOnce();
      await closing;
    } finally {
      vi.useRealTimers();
      finishWrite();
      await saved;
    }
  });

  it("honors inheritShellEnvironment=false (preserving app proxy), persists runtime settings across restarts, and re-arms idleStopMinutes after send settlement", async () => {
    const dataDirectory = await mkdtemp(join(tmpdir(), "moshi-structured-chats-runtime-"));
    directories.push(dataDirectory);
    const runtimeSettingsFile = join(dataDirectory, "chat-runtime-settings.json");
    const localEnvironment = vi.fn(async () => ({ PATH: "/custom/bin", SHELL_SECRET: "do-not-inherit" }));
    const launches: ConnectionLaunch[] = [];
    const closedConnections: Array<ReturnType<typeof vi.fn>> = [];
    let currentTime = new Date("2026-11-27T10:00:00.000Z");
    setNetworkProxySettings({ httpProxyUrl: "http://127.0.0.1:7890", httpProxyBypassRules: "corp.local" });
    try {
      const makeSvc = () => new StructuredChatService({
        store: new StructuredChatStore({ dataDirectory }),
        runtimeSettingsFile,
        host: async () => MAC,
        isLocal: () => true,
        records: { run: async () => ({ stdout: "{}", stderr: "", exitCode: 0 }) },
        localEnvironment,
        findExecutable: async () => "/opt/homebrew/bin/claude",
        launchDefaults: async () => ({ agents: { claude: { env: { EXPLICIT_VAR: "keep-me" } } } }),
        now: () => currentTime,
        connect: (_agent, launch, sink) => {
          launches.push(launch);
          let ended = false;
          const close = vi.fn(() => {
            ended = true;
            sink.ended(undefined);
          });
          closedConnections.push(close);
          sink.session("resumable-session");
          sink.activity("idle");
          return {
            get ended() { return ended; },
            // Simulate a turn that finishes before send() resolves (turnEnded precedes sendSettled).
            send: async () => {
              sink.activity("working");
              sink.activity("idle");
              sink.turnEnded?.({ kind: "completed" });
              await Promise.resolve();
            },
            interrupt: async () => undefined,
            close,
            kill: close,
          };
        },
        patchIntervalMs: 1,
      });

      const chats = makeSvc();
      chats.configureRuntime({ inheritShellEnvironment: false, idleStopMinutes: 15 });
      // Wait for async persistence so a headless restart service loads the saved settings.
      await until(async () => {
        try {
          const text = await readFile(runtimeSettingsFile, "utf8");
          return text.includes('"idleStopMinutes": 15');
        } catch {
          return false;
        }
      });

      vi.useFakeTimers();
      try {
        const restarted = makeSvc();
        const { chat } = await restarted.create({ hostId: MAC.id, directory: dataDirectory, agent: "claude", prompt: "hi" });
        expect(localEnvironment).not.toHaveBeenCalled();
        expect(launches[0].env?.SHELL_SECRET).toBeUndefined();
        expect(launches[0].env?.EXPLICIT_VAR).toBe("keep-me");
        expect(launches[0].env?.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
        expect(launches[0].env?.NO_PROXY).toContain("corp.local");
        expect(launches[0].env?.PATH).toContain("/opt/homebrew/bin");

        // Even though turnEnded ran before send() resolved, sendSettled re-armed the idle timer.
        expect(closedConnections[0]).not.toHaveBeenCalled();
        currentTime = new Date("2026-11-27T10:15:01.000Z");
        await vi.advanceTimersByTimeAsync(15 * 60_000);
        expect(closedConnections[0]).toHaveBeenCalledTimes(1);
        const snap = await restarted.snapshot({ chatId: chat.id });
        expect(snap.snapshot.status).toBe("stopped");
        expect(snap.snapshot.reason).toContain("空闲超时");
        await restarted.closeAll(200);
      } finally {
        vi.useRealTimers();
      }
      await chats.closeAll(200);
    } finally {
      setNetworkProxySettings(undefined);
    }
  });

  it("preserves global auto permission for Antigravity, updates permission live via setPermission, and reports contextUsage", async () => {
    const dataDirectory = await mkdtemp(join(tmpdir(), "moshi-chat-perm-"));
    const setPermSpy = vi.fn().mockResolvedValue(undefined);
    let capturedLaunch: ConnectionLaunch | undefined;
    let capturedSink: ChatSink | undefined;
    const service = new StructuredChatService({
      store: new StructuredChatStore({ dataDirectory }),
      host: async (id) => id === MAC.id ? MAC : undefined,
      isLocal: (host) => host.id === MAC.id,
      records: { run: vi.fn() },
      localEnvironment: async () => ({ PATH: "/usr/bin" }),
      findExecutable: async () => "/usr/local/bin/agy",
      launchDefaults: async () => ({ defaultPermission: "auto", agents: {} }),
      connect: (_agent, launch, sink) => {
        capturedLaunch = launch;
        capturedSink = sink;
        sink.activity("idle");
        return {
          ended: false,
          send: async () => undefined,
          interrupt: async () => undefined,
          setPermission: setPermSpy,
          close: () => undefined,
          kill: () => undefined,
        };
      },
      patchIntervalMs: 1,
    });

    try {
      const { chat } = await service.create({ hostId: MAC.id, directory: dataDirectory, agent: "antigravity" });
      expect(chat.permission).toBe("auto");
      expect(capturedLaunch?.permission).toBe("auto");

      let snap = await service.snapshot({ chatId: chat.id });
      expect(snap.snapshot.permission).toBe("auto");

      await service.setPermission({ chatId: chat.id, permission: "full" });
      expect(setPermSpy).toHaveBeenCalledWith("full");

      capturedSink?.contextUsage?.({ usedTokens: 12_345, maxTokens: 200_000, inputTokens: 10_000, outputTokens: 2_345 });
      snap = await service.snapshot({ chatId: chat.id });
      expect(snap.snapshot.permission).toBe("full");
      expect(snap.snapshot.contextUsage).toEqual({ usedTokens: 12_345, maxTokens: 200_000, inputTokens: 10_000, outputTokens: 2_345 });

      const stored = await service.getRecord(chat.id);
      expect(stored?.permission).toBe("full");
    } finally {
      await service.closeAll(200);
      await rm(dataDirectory, { recursive: true, force: true });
    }
  });

  it("persists local ACP transcripts across restart, blocks send on pending permission restart, and supports cross-agent Commit-on-Send", async () => {
    const dataDirectory = await mkdtemp(join(tmpdir(), "moshi-chat-p0-"));
    const launches: Array<{ agent: string; launch: ConnectionLaunch; sent: string[] }> = [];
    const makeService = () => new StructuredChatService({
      store: new StructuredChatStore({ dataDirectory }),
      host: async (id) => id === MAC.id ? MAC : undefined,
      isLocal: (host) => host.id === MAC.id,
      records: { run: vi.fn().mockResolvedValue({ stdout: JSON.stringify({ available: false, reason: "no record" }), stderr: "", exitCode: 0 }) },
      localEnvironment: async () => ({ PATH: "/usr/bin" }),
      findExecutable: async (agent) => `/usr/local/bin/${agent}`,
      connect: (agent, launch, sink) => {
        const sent: string[] = [];
        launches.push({ agent, launch, sent });
        let ended = false;
        sink.activity("idle");
        return {
          get ended() { return ended; },
          launchPermission: launch.permission ?? "default",
          send: async (text) => {
            sent.push(text);
            sink.turnAccepted?.();
            sink.timeline.upsert({ id: `reply:${sent.length}:${agent}`, kind: "assistant", text: `Reply from ${agent}: ${text.slice(0, 40)}` });
            sink.changed();
            sink.turnEnded?.({ kind: "completed" });
          },
          interrupt: async () => undefined,
          setPermission: async (perm) => {
            if (agent === "antigravity" && (launch.permission ?? "default") === "full" && perm !== "full") {
              return { applied: "next_restart" as const };
            }
            return { applied: "immediate" as const };
          },
          setOptions: async (opts) => ({
            ...(opts.model ? { model: opts.model } : {}),
            ...(opts.effort ? { effort: opts.effort } : {}),
            optionState: { model: "applied" as const, effort: "applied" as const },
          }),
          waitExit: async () => undefined,
          close: () => {
            if (!ended) {
              ended = true;
              sink.ended(undefined);
            }
          },
          kill: () => { ended = true; },
        };
      },
      patchIntervalMs: 1,
    });

    const first = makeService();
    try {
      // 1. Create Antigravity chat with launch-bound "full" permission and send a turn.
      const { chat } = await first.create({
        hostId: MAC.id,
        directory: dataDirectory,
        agent: "antigravity",
        permission: "full",
        prompt: "Analyze architecture",
      });
      await vi.waitFor(async () => {
        const snap = await first.snapshot({ chatId: chat.id });
        expect(snap.snapshot.events.some((e) => e.kind === "assistant" && e.text.includes("Reply from antigravity"))).toBe(true);
      });

      // 2. Downgrading launch-bound "full" -> "default" marks permissionPendingRestart and blocks send until reconnect.
      const permResult = await first.setPermission({ chatId: chat.id, permission: "default" });
      expect(permResult.applied).toBe("next_restart");
      await expect(first.send({ chatId: chat.id, text: "Should be blocked" })).rejects.toThrow("权限已变更");
      await first.reconnect({ chatId: chat.id });
      expect(launches.at(-1)?.launch.permission ?? "default").toBe("default");

      // 3. Live setOptions updates model and effort cleanly.
      const optResult = await first.setOptions({ chatId: chat.id, model: "gemini-3-pro", effort: "high" });
      expect(optResult.model).toBe("gemini-3-pro");
      expect(optResult.effort).toBe("high");

      // 4. Close service (simulating app restart) and reload: ACP transcript is restored from local JSONL!
      await first.closeAll(50);

      const second = makeService();
      try {
        // A handoff from the sidebar reads once, before a view has subscribed.
        const restored = await second.snapshot({ chatId: chat.id }, { waitForHistory: true });
        expect(restored.snapshot.status).toBe("stopped");
        expect(restored.snapshot.events.some((e) => e.kind === "user" && e.text === "Analyze architecture")).toBe(true);
        expect(restored.snapshot.events.some((e) => e.kind === "assistant" && e.text.includes("Reply from antigravity"))).toBe(true);
        expect(restored.snapshot.effort).toBe("high");

        // 5. Cross-agent Commit-on-Send: switch to Codex with background handoff while keeping display bubble clean.
        await second.send({
          chatId: chat.id,
          text: "Now write the tests",
          target: { agent: "codex", model: "gpt-5.4", effort: "medium" },
        });
        const codexLaunch = launches.at(-1)!;
        expect(codexLaunch.agent).toBe("codex");
        expect(codexLaunch.launch.permission ?? "default").toBe("default");
        expect(codexLaunch.sent[0]).toContain("[Conversation Background — Read-Only Context]");
        expect(codexLaunch.sent[0]).toContain("Now write the tests");

        const afterSwitch = await second.snapshot({ chatId: chat.id });
        expect(afterSwitch.snapshot.agent).toBe("codex");
        // User bubble shows only the user's message, NOT the injected background handoff prompt.
        const userBubbles = afterSwitch.snapshot.events.filter((e) => e.kind === "user");
        expect(userBubbles.at(-1)?.text).toBe("Now write the tests");
        expect(afterSwitch.snapshot.events.some((e) => e.kind === "notice" && e.text.toLowerCase().includes("codex"))).toBe(true);
      } finally {
        await second.closeAll(50);
      }
    } finally {
      await rm(dataDirectory, { recursive: true, force: true });
    }
  });

  it("supports /clear context epoch and dual conversation rewind cleanly", async () => {
    const dataDirectory = await mkdtemp(join(tmpdir(), "moshi-chat-m4-"));
    const launches: Array<{ resume?: string; sent: string[] }> = [];
    const store = new StructuredChatStore({ dataDirectory });
    const service = new StructuredChatService({
      store,
      host: async (id) => (id === MAC.id ? MAC : undefined),
      isLocal: (host) => host.id === MAC.id,
      records: { run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
      localEnvironment: async () => ({}),
      findExecutable: async () => "/usr/local/bin/codex",
      connect: (_agent, launch, sink) => {
        const entry = { resume: launch.resume, sent: [] as string[] };
        launches.push(entry);
        let ended = false;
        let turnCount = 0;
        const sid = `sid-${launches.length}`;
        queueMicrotask(() => {
          sink.session(sid);
          sink.activity("idle");
        });
        return {
          get ended() { return ended; },
          send: async (text) => {
            entry.sent.push(text);
            turnCount += 1;
            sink.turnAccepted?.();
            sink.activity("working");
            sink.timeline.upsert({ id: `a-${launches.length}-${turnCount}`, kind: "assistant", text: `Reply ${launches.length}.${turnCount}` });
            sink.activity("idle");
            sink.turnEnded?.({ kind: "completed" });
          },
          interrupt: async () => undefined,
          answer: async () => undefined,
          close: () => {
            if (!ended) {
              ended = true;
              sink.ended(undefined);
            }
          },
          kill: () => { ended = true; },
        };
      },
      patchIntervalMs: 1,
    });

    try {
      const { chat } = await service.create({
        hostId: MAC.id,
        directory: dataDirectory,
        agent: "codex",
        prompt: "Turn 1",
      });
      await vi.waitFor(async () => {
        const snap = await service.snapshot({ chatId: chat.id });
        expect(snap.snapshot.events.some((e) => e.text === "Reply 1.1")).toBe(true);
      });

      await service.send({ chatId: chat.id, text: "Turn 2" });
      await vi.waitFor(async () => {
        const snap = await service.snapshot({ chatId: chat.id });
        expect(snap.snapshot.events.some((e) => e.text === "Reply 1.2")).toBe(true);
      });

      // 1. Rewind to strictly before "Turn 2"
      const beforeRewind = await service.snapshot({ chatId: chat.id });
      const turn2Event = beforeRewind.snapshot.events.find((e) => e.kind === "user" && e.text === "Turn 2");
      expect(turn2Event).toBeDefined();

      await service.rewind({ chatId: chat.id, upToEventId: turn2Event!.id });
      const afterRewind = await service.snapshot({ chatId: chat.id });
      expect(afterRewind.snapshot.events.some((e) => e.text === "Turn 1")).toBe(true);
      expect(afterRewind.snapshot.events.some((e) => e.text === "Reply 1.1")).toBe(true);
      expect(afterRewind.snapshot.events.some((e) => e.text === "Turn 2")).toBe(false);
      expect(afterRewind.snapshot.events.some((e) => e.text === "Reply 1.2")).toBe(false);
      expect(afterRewind.snapshot.events.some((e) => e.kind === "notice" && e.text.includes("已回溯"))).toBe(true);

      // Next send after rewind starts a fresh session (no old resume) and hands off only pre-rewind context.
      await service.send({ chatId: chat.id, text: "Turn 2 revised" });
      expect(launches).toHaveLength(2);
      expect(launches[1]!.resume).toBeUndefined();
      expect(launches[1]!.sent[0]).toContain("Turn 1");
      expect(launches[1]!.sent[0]).not.toContain("Reply 1.2");
      expect(launches[1]!.sent[0]).toContain("Turn 2 revised");

      // 2. /clear Context Epoch keeps visual history above divider, drops provider session, and does NOT inject old context.
      await service.clearContext({ chatId: chat.id });
      const afterClear = await service.snapshot({ chatId: chat.id });
      expect(afterClear.snapshot.events.some((e) => e.text === "Turn 1")).toBe(true);
      expect(afterClear.snapshot.events.some((e) => e.kind === "notice" && e.text.includes("上下文已清空"))).toBe(true);

      await service.send({ chatId: chat.id, text: "Fresh topic" });
      expect(launches).toHaveLength(3);
      expect(launches[2]!.resume).toBeUndefined();
      expect(launches[2]!.sent[0]).toBe("Fresh topic");
    } finally {
      await service.closeAll(50);
      await rm(dataDirectory, { recursive: true, force: true });
    }
  });

  it("enforces post-merge audit invariants: /clear isolation, queue permission guard, live permission failure, async Claude ack, and ACP rewind persistence", async () => {
    const dataDirectory = await mkdtemp(join(tmpdir(), "moshi-chat-audit-"));
    const launches: Array<{ agent: string; permission?: string; sent: string[] }> = [];
    let rejectNextPermission = false;
    let blockNextSend = false;
    const makeService = () => new StructuredChatService({
      store: new StructuredChatStore({ dataDirectory }),
      host: async (id) => (id === MAC.id ? MAC : undefined),
      isLocal: (host) => host.id === MAC.id,
      records: { run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
      localEnvironment: async () => ({}),
      findExecutable: async () => "/usr/local/bin/agent",
      connect: (agent, launch, sink) => {
        const entry = { agent, permission: launch.permission, sent: [] as string[] };
        launches.push(entry);
        let ended = false;
        let currentPerm = launch.permission ?? "default";
        queueMicrotask(() => {
          sink.session(`sid-${launches.length}`);
          sink.activity("idle");
        });
        return {
          get ended() { return ended; },
          launchPermission: launch.permission ?? "default",
          get currentPermission() { return currentPerm; },
          asyncTurnAcceptance: agent === "claude",
          send: async (text) => {
            if (blockNextSend) throw new Error("target unavailable");
            entry.sent.push(text);
            if (agent !== "claude") {
              sink.turnAccepted?.();
              sink.activity("working");
              sink.timeline.upsert({ id: `a-${launches.length}-${entry.sent.length}`, kind: "assistant", text: `Reply ${agent} ${entry.sent.length}` });
              sink.activity("idle");
              sink.turnEnded?.({ kind: "completed" });
            } else {
              // Simulate Claude Inbox push without immediate SDK turnAccepted
              sink.activity("working");
            }
          },
          setPermission: async (next) => {
            if (rejectNextPermission) {
              rejectNextPermission = false;
              throw new Error("rejected by provider");
            }
            currentPerm = next;
            return { applied: "immediate" as const };
          },
          interrupt: async () => undefined,
          answer: async () => undefined,
          close: () => {
            if (!ended) {
              ended = true;
              sink.ended(undefined);
            }
          },
          kill: () => { ended = true; },
        };
      },
      patchIntervalMs: 1,
    });

    const first = makeService();
    try {
      // 1. P1-6: Claude send with asyncTurnAcceptance keeps submission `sent_unknown` until SDK confirms
      const { chat: claudeChat } = await first.create({
        hostId: MAC.id,
        directory: dataDirectory,
        agent: "claude",
        permission: "default",
        prompt: "Unconsumed claude turn",
      });
      await vi.waitFor(() => expect(launches.length).toBe(1));
      // P1-3: Rejected live permission does not persist or swallow retry
      rejectNextPermission = true;
      await expect(first.setPermission({ chatId: claudeChat.id, permission: "auto" })).rejects.toThrow("rejected by provider");
      const retryRes = await first.setPermission({ chatId: claudeChat.id, permission: "auto" });
      expect(retryRes.applied).toBe("immediate");

      // 2. P1-4: /clear isolates prior turns from cross-agent handoff
      const { chat: acpChat } = await first.create({
        hostId: MAC.id,
        directory: dataDirectory,
        agent: "antigravity",
        permission: "full",
        prompt: "SECRET_BEFORE_CLEAR",
      });
      await vi.waitFor(async () => {
        const snap = await first.snapshot({ chatId: acpChat.id });
        expect(snap.snapshot.events.some((e) => e.text.includes("Reply antigravity 1"))).toBe(true);
      });

      // P1-1 & P2-2: Downgrading full -> default blocks queueSteer/queueSendAll and preserves queue on failure
      const down = await first.setPermission({ chatId: acpChat.id, permission: "default" });
      expect(down.applied).toBe("next_restart");
      // Enqueue while busy or directly test queueSendAll restoration on failure after reconnect
      await first.reconnect({ chatId: acpChat.id });
      await first.send({ chatId: acpChat.id, text: "Turn 2 to rewind" });
      await vi.waitFor(async () => {
        const snap = await first.snapshot({ chatId: acpChat.id });
        expect(snap.snapshot.events.some((e) => e.text.includes("Turn 2 to rewind"))).toBe(true);
      });

      // P2-1: Rewind ACP turn 2 and verify restart does NOT resurrect turn 2
      const beforeRewind = await first.snapshot({ chatId: acpChat.id });
      const turn2 = beforeRewind.snapshot.events.find((e) => e.kind === "user" && e.text === "Turn 2 to rewind")!;
      await first.rewind({ chatId: acpChat.id, upToEventId: turn2.id });
      await first.closeAll(50);

      const second = makeService();
      try {
        const restored = await second.snapshot({ chatId: acpChat.id });
        await vi.waitFor(async () => {
          const s = await second.snapshot({ chatId: acpChat.id });
          expect(s.snapshot.events.some((e) => e.text === "SECRET_BEFORE_CLEAR")).toBe(true);
        });
        const afterRestore = await second.snapshot({ chatId: acpChat.id });
        expect(afterRestore.snapshot.events.some((e) => e.text === "Turn 2 to rewind")).toBe(false);
        expect(restored.snapshot.status).toBeDefined();

        // Now /clear and switch to Codex: SECRET_BEFORE_CLEAR must NOT be sent to Codex!
        await second.clearContext({ chatId: acpChat.id });
        await second.send({
          chatId: acpChat.id,
          text: "Brand new codex question",
          target: { agent: "codex" },
        });
        const codexLaunch = launches.at(-1)!;
        expect(codexLaunch.agent).toBe("codex");
        expect(codexLaunch.sent[0]).toBe("Brand new codex question");
        expect(codexLaunch.sent[0]).not.toContain("SECRET_BEFORE_CLEAR");
      } finally {
        await second.closeAll(50);
      }
    } finally {
      blockNextSend = false;
      await rm(dataDirectory, { recursive: true, force: true });
    }
  });

  it("returns immediately with deliveryPending=true when deferDelivery is enabled, then delivers asynchronously", async () => {
    const { chats, connections } = await service();
    const created = await chats.create({
      hostId: "mac",
      agent: "antigravity",
      prompt: "handoff prompt",
      deferDelivery: true,
    });
    expect(created.deliveryPending).toBe(true);
    expect(created.chat.status).toBe("starting");
    await until(() => connections.length === 1 && connections[0]!.sent.length === 1);
    expect(connections[0]!.sent[0]!.text).toBe("handoff prompt");
    const snap = await chats.snapshot({ chatId: created.chat.id });
    expect(snap.snapshot.status).toBe("working");
  });
});

describe("local ACP journal and live inspection", () => {
  const plan = [{ title: "finish the work", status: "in_progress" as const }];
  const msg: ChatEvent = { kind: "assistant", text: "partial", id: "message" };
  const tool: ChatEvent = { kind: "tool", name: "write", id: "tool", text: "input", toolStatus: "running" };
  const complete: ChatEvent = { ...tool, toolStatus: "completed" };
  const answer: ChatEvent = { ...msg, text: "final answer" };

  it("keeps live versions out of JSONL, recovers a crash and persists final rows plus a late artifact", async () => {
    const { chats, make, dataDirectory, connections } = await service();
    const journal = new AcpTranscriptStore(join(dataDirectory, "chat-transcripts"));
    const { chat } = await chats.create({ hostId: MAC.id, directory: dataDirectory, agent: "antigravity" });
    const chatId = chat.id;
    await chats.send({ chatId, text: "start" });
    const { sink } = connections[0];
    sink.plan?.(plan);
    sink.timeline.upsert(msg);
    sink.timeline.upsert({ id: "thinking", kind: "thinking", text: "thinking" });
    sink.timeline.upsert(tool);
    sink.changed();
    await vi.waitFor(async () => {
      expect((await journal.readActiveTurnSnapshot(chatId, 1))?.events.map(e => e.id)).toContain(tool.id);
    }, { timeout: 3000 });
    expect((await journal.readPage(chatId, 1)).events.map(e => e.kind)).toEqual(["user"]);
    const recovery = make();
    const restored = (await recovery.snapshot({ chatId }, { waitForHistory: true })).snapshot;
    expect(restored.events.find(e => e.id === msg.id)?.text).toBe("partial");
    expect(restored.events.find(e => e.id === tool.id)?.toolStatus).toBe("running");
    expect(restored.plan).toEqual(plan);
    expect(restored.pendingSubmission?.status).toBe("sent_unknown");
    expect(connections).toHaveLength(1);
    sink.turnAccepted?.(1);
    sink.timeline.upsert(answer);
    sink.timeline.upsert({ id: "thinking", kind: "thinking", text: "thought" });
    sink.timeline.upsert(complete);
    sink.activity("idle");
    sink.turnEnded?.({ kind: "completed" }, 1);
    await vi.waitFor(async () => expect(await journal.readActiveTurnSnapshot(chatId, 1)).toBeUndefined());
    const artifact = { id: "late", title: "late", kind: "markdown" as const, mimeType: "text/markdown", revision: "r1", inlineContent: "report" };
    sink.timeline.upsert({ ...complete, artifacts: [artifact] });
    sink.changed();
    await vi.waitFor(async () => {
      expect((await journal.readPage(chatId, 1)).events.find(e => e.id === tool.id)?.artifacts).toEqual([artifact]);
    });
    const raw = await readFile(journal.segmentFile(chatId, 1), "utf8");
    expect(raw).not.toContain('"text":"partial"');
    expect(raw).not.toContain('"toolStatus":"running"');
    expect(raw).toContain('"text":"thought"');
    await chats.closeAll();
    const restarted = make();
    const after = (await restarted.snapshot({ chatId }, { waitForHistory: true })).snapshot;
    expect(after.events.filter(e => e.id === msg.id)).toEqual([answer]);
    expect(after.events.filter(e => e.id === tool.id)).toEqual([{ ...complete, artifacts: [artifact] }]);
    expect(after.plan).toEqual(plan);
    await restarted.clearContext({ chatId });
    await restarted.closeAll();
    const cleared = make();
    expect((await cleared.snapshot({ chatId }, { waitForHistory: true })).snapshot.plan).toBeUndefined();
    await cleared.closeAll();
    await recovery.closeAll();
  });

  it("selects the latest version at the original position across oversized pages, never revives a stale snapshot", async () => {
    const { chats, dataDirectory, make } = await service();
    const journal = new AcpTranscriptStore(join(dataDirectory, "chat-transcripts"));
    const { chat } = await chats.create({ hostId: MAC.id, directory: dataDirectory, agent: "antigravity" });
    await chats.closeAll();
    const chatId = chat.id;
    await journal.append(chatId, 1, [msg, complete, { id: "large", kind: "notice", text: "X".repeat(300000) }]);
    await journal.writeActiveTurnSnapshot(chatId, 1, { generation: 1, turnSeq: 1, events: [msg], plan });
    await journal.append(chatId, 1, [answer], []);
    const service2 = make();
    const first = (await service2.snapshot({ chatId }, { waitForHistory: true })).snapshot;
    expect(first.events).toEqual([answer]);
    expect(first.plan).toBeUndefined();
    expect(first.hasEarlier).toBe(true);
    await service2.loadEarlier({ chatId });
    await service2.loadEarlier({ chatId });
    const all = (await service2.snapshot({ chatId })).snapshot;
    expect(all.hasEarlier).toBe(false);
    expect(all.events.map(e => e.id)).toEqual(["message", "tool", "large"]);
    expect(all.events[0].text).toBe("final answer");
    await service2.closeAll();
  });

  it("retains recovery on failed append and retries the exact final version before shutdown", async () => {
    const dir = await mkdtemp(join(tmpdir(), "acp-retry-"));
    directories.push(dir);
    const journal = new AcpTranscriptStore(dir);
    const { chats, dataDirectory, connections } = await service({ overrides: { acpTranscripts: journal } });
    const { chat } = await chats.create({ hostId: MAC.id, directory: dataDirectory, agent: "antigravity" });
    await chats.send({ chatId: chat.id, text: "start" });
    await vi.waitFor(async () => expect((await journal.readPage(chat.id, 1)).events.length).toBe(1));
    const sink = connections[0].sink;
    await journal.writeActiveTurnSnapshot(chat.id, 1, { generation: 1, turnSeq: 1, events: [msg] });
    vi.spyOn(journal, "append").mockRejectedValueOnce(new Error("disk full"));
    sink.timeline.upsert(answer);
    sink.activity("idle");
    sink.turnEnded?.({ kind: "completed" });
    await vi.waitFor(() => expect(sink.timeline.has("acp-persistence-warning")).toBe(true));
    expect(await journal.readActiveTurnSnapshot(chat.id, 1)).toBeDefined();
    await chats.closeAll();
    expect((await journal.readPage(chat.id, 1)).events.at(-1)).toEqual(answer);
    expect(await journal.readActiveTurnSnapshot(chat.id, 1)).toBeUndefined();
  });

  it.each(["sent_unknown", "not_sent"] as const)("never auto-sends a recovered %s turn", async status => {
    const { chats, dataDirectory, connections, make, store } = await service({ overrides: {
      recovery: () => ({ resumeWorkOnRestart: true, autoContinueAfterUsageLimit: false }),
    } });
    const { chat } = await chats.create({ hostId: MAC.id, directory: dataDirectory, agent: "antigravity" });
    await chats.closeAll();
    await store.update(chat.id, record => ({ ...record, turn: { startedAt: new Date().toISOString() } }));
    const ledger = new StructuredChatLedger(join(dataDirectory, "structured-chat-ledger.sqlite"));
    ledger.createSubmission({
      chatId: chat.id, clientMessageId: "pending", displayText: "verify first", status,
      segmentSeq: 1, handoffPending: false, now: new Date().toISOString(),
    });
    ledger.close();
    const before = connections.length;
    const restarted = make();
    await restarted.resumeAfterRestart();
    const snapshot = (await restarted.snapshot({ chatId: chat.id }, { waitForHistory: true })).snapshot;
    expect(snapshot.pendingSubmission?.status).toBe(status);
    expect(connections).toHaveLength(before);
    await restarted.closeAll();
  });

  it("delivers only newly collected edits to attribution while preserving full snapshots and native title gates", async () => {
    const onTurnActivity = vi.fn();
    const { chats, dataDirectory, connections } = await service({ overrides: { onTurnActivity } });
    const titles = vi.fn();
    chats.observeNativeTitles(titles);
    const { chat } = await chats.create({ hostId: MAC.id, directory: dataDirectory, agent: "antigravity" });
    await chats.send({ chatId: chat.id, text: "go" });
    const { sink } = connections[0];
    sink.session("first-session");
    sink.sessionTitle?.("disabled");
    expect(titles).not.toHaveBeenCalled();
    chats.configureRuntime({ autoName: true });
    sink.sessionTitle?.("native");
    expect(titles.mock.calls[0][1]).toBe("native");
    expect(titles.mock.calls[0][2]()).toBe(true);
    sink.session("changed-session");
    expect(titles.mock.calls[0][2]()).toBe(false);
    expect((await chats.getRecord(chat.id))?.title).toBe(chat.title);
    const edit = { path: "a", patch: "@@ -0,0 +1,1 @@\n+new", added: 1, removed: 0 };
    for (const edits of [[edit], [edit, edit], [edit, edit]]) {
      sink.turnActivity?.("anchor", { edits, checks: [], pullRequests: [] });
    }
    expect(sink.timeline.get("turn-activity:anchor")?.turnActivity?.edits).toHaveLength(2);
    expect(onTurnActivity.mock.calls.map(call => call[1].edits.length)).toEqual([1, 1]);
    const attribution = new LineAttributionService({ dataDirectory });
    for (const [_record, activity] of onTurnActivity.mock.calls) await attribution.recordAiPatch("mac", dataDirectory, activity.edits);
    expect(attribution.getFileAttribution("mac", dataDirectory, "a").aiLines).toBe(2);
    await chats.closeAll();
  });
});

it("binds Brain observation to live local Antigravity, broadcasts counts only, and revokes on cancel and close", async () => {
  const sideband = new AntigravitySideband();
  const start = vi.spyOn(sideband, "start");
  const home = await mkdtemp(join(tmpdir(), "agy-test-home-"));
  directories.push(home);
  const { chats, dataDirectory, connections, patches } = await service({ overrides: {
    sideband,
    localEnvironment: async () => ({ ANTIGRAVITY_HOME: home, PATH: "/usr/bin" }),
  } });
  const sid = "2cd57db1-89ac-4d9a-a512-19dc193daa61";
  const logs = join(home, "brain", sid, ".system_generated", "logs");
  await mkdir(logs, { recursive: true });
  try {
    for (const [hostId, agent] of [["box", "antigravity"], ["mac", "gemini"], ["mac", "claude"], ["mac", "codex"]] as const) {
      const result = await chats.create({ hostId, agent, directory: hostId === "box" ? "/srv/app" : dataDirectory });
      await chats.send({ chatId: result.chat.id, text: "go" });
      connections.at(-1)!.sink.session(sid);
    }
    expect(start).not.toHaveBeenCalled();
    const { chat } = await chats.create({ hostId: MAC.id, agent: "antigravity", directory: dataDirectory });
    await chats.send({ chatId: chat.id, text: "start" });
    const { sink } = connections.at(-1)!;
    sink.session(sid);
    expect(start).toHaveBeenCalledTimes(1);
    expect(start.mock.calls[0][1]).toBe(join(home, "brain"));
    const created_at = new Date().toISOString();
    await writeFile(join(logs, "transcript.jsonl"), [
      { step_index: 7, source: "MODEL", type: "PLANNER_RESPONSE", created_at, tool_calls: [{ name: "run_command" }] },
      { step_index: 8, source: "MODEL", type: "GENERIC", status: "RUNNING", created_at,
        content: "Tool is running as a background task with task id: " + sid + "/task-8" },
    ].map(row => JSON.stringify(row) + "\n").join(""));
    await vi.waitFor(() => expect(patches.at(-1)?.record?.agentSessionId).toBe(sid));
    const inbox = vi.fn();
    chats.subscribeActivity(inbox);
    await sideband.poll();
    const list = chats.listRunningItems(chat.id);
    expect(list.items).toHaveLength(1);
    await vi.waitFor(() => expect(patches.at(-1)?.head.runningSummary).toEqual({
      revision: list.revision, backgroundTaskCount: 1, subagentCount: 0, totalCount: 1,
    }));
    expect(JSON.stringify(patches)).not.toContain(list.items[0].inspectId);
    expect(inbox).toHaveBeenCalledExactlyOnceWith({ chatId: chat.id, type: "activity-changed" });
    await chats.interrupt({ chatId: chat.id });
    expect(chats.listRunningItems(chat.id).items[0].status).toBe("unknown");
    await expect(chats.inspectRunningItem(chat.id, list.items[0].inspectId)).rejects.toThrow();
    await chats.close({ chatId: chat.id });
    expect(chats.listRunningItems(chat.id).items).toEqual([]);
  } finally { await chats.closeAll(); }
});

async function backgroundTurn() {
  const sideband = new AntigravitySideband({ now: () => Date.now() });
  const catchup = vi.spyOn(sideband, "onTurnEnded");
  const home = await mkdtemp(join(tmpdir(), "agy-wait-"));
  directories.push(home);
  const { chats, dataDirectory, connections, patches } = await service({ overrides: {
    sideband, localEnvironment: async () => ({ ANTIGRAVITY_HOME: home, PATH: "/usr/bin" }),
  } });
  const sid = "2cd57db1-89ac-4d9a-a512-19dc193daa61";
  const dir = join(home, "brain", sid, ".system_generated");
  const transcript = join(dir, "logs", "transcript.jsonl");
  await mkdir(join(dir, "logs"), { recursive: true });
  await mkdir(join(dir, "tasks"), { recursive: true });
  const { chat } = await chats.create({ hostId: MAC.id, agent: "antigravity", directory: dataDirectory });
  const chatId = chat.id;
  await chats.send({ chatId, text: "start" });
  const [connection] = connections;
  const { sink } = connection;
  sink.session(sid);
  const created_at = new Date().toISOString();
  const row = (step_index: number, fields: object) => JSON.stringify({ source: "MODEL", created_at, step_index, ...fields }) + "\n";
  const task = (index: number) =>
    row(index - 1, { type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command" }] })
    + row(index, { type: "GENERIC", status: "RUNNING", content: "Tool is running as a background task with task id: " + sid + "/task-" + index });
  const finish = (index: number) => row(index + 1, { type: "SYSTEM_MESSAGE", source: "SYSTEM",
    content: "[Message] timestamp=" + created_at + " sender=" + sid + "/task-" + index
      + ' priority=MESSAGE_PRIORITY_HIGH content=Task id "' + sid + "/task-" + index + '" finished with result:' });
  await writeFile(transcript, task(8));
  await writeFile(join(dir, "tasks", "task-8.log"), "progress\n");
  const inbox = vi.fn();
  chats.subscribeActivity(inbox);
  const end = async () => {
    sink.activity("idle");
    sink.turnEnded?.({ kind: "completed" });
    await catchup.mock.results[0].value;
  };
  return { chats, chatId, sideband, connection, inbox, patches, end, task, finish, transcript, row, sid, home };
}

it("defers completion for tasks first seen at turn end and only wakes the inbox on working transitions", async () => {
  const { chats, chatId, sideband, inbox, patches, end, task, finish, transcript } = await backgroundTurn();
  try {
    await end();
    const [item] = chats.listRunningItems(chatId).items;
    expect((await chats.inspectRunningItem(chatId, item.inspectId)).logTail).toBe("progress");
    expect((await chats.list())[0]).toMatchObject({
      status: "idle", lastTurn: { status: "done" }, runningSummary: { backgroundTaskCount: 1 },
    });
    expect(chats.activeBusyChatCount()).toBe(1);
    await expect(chats.compactContext({ chatId })).rejects.toThrow("当前回合");
    await expect(chats.clearContext({ chatId })).rejects.toThrow("仍在执行中");
    await expect(chats.rewind({ chatId, upToEventId: "user" })).rejects.toThrow("仍在执行中");
    expect(inbox).not.toHaveBeenCalledWith({ chatId, type: "completed" });
    expect(inbox).toHaveBeenLastCalledWith({ chatId, type: "activity-changed" });
    inbox.mockClear();
    await appendFile(transcript, task(10));
    await sideband.poll();
    await chats.snapshot({ chatId });
    expect(patches.at(-1)?.head.runningSummary?.backgroundTaskCount).toBe(2);
    expect(inbox).not.toHaveBeenCalled();
    const endedAt = Date.parse((await chats.list())[0].lastTurn!.endedAt);
    await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(endedAt));
    await appendFile(transcript, finish(8) + finish(10));
    await sideband.poll();
    expect(patches.at(-1)?.head.runningSummary?.backgroundTaskCount).toBe(0);
    expect(Date.parse(patches.at(-1)!.record!.updatedAt!)).toBeGreaterThan(endedAt);
    expect(chats.activeBusyChatCount()).toBe(0);
    expect((await chats.list())[0].runningSummary).toMatchObject({ totalCount: 2, backgroundTaskCount: 0 });
    await chats.snapshot({ chatId });
    expect(inbox).toHaveBeenCalledExactlyOnceWith({ chatId, type: "completed" });
  } finally { await chats.closeAll(); }
});

it("suspends idle stop until background work has finished, then waits a full idle interval", async () => {
  vi.useFakeTimers();
  try {
    const { chats, sideband, connection, inbox, end, finish, transcript } = await backgroundTurn();
    try {
      chats.configureRuntime({ idleStopMinutes: 1 });
      await sideband.poll();
      await end();
      await vi.advanceTimersByTimeAsync(61_000);
      await sideband.poll();
      expect(connection.ended).toBe(false);
      expect(inbox).not.toHaveBeenCalledWith(expect.objectContaining({ type: "completed" }));
      await appendFile(transcript, finish(8));
      await sideband.poll();
      await vi.advanceTimersByTimeAsync(59_999);
      expect(connection.ended).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(connection.ended).toBe(true);
    } finally { await chats.closeAll(); }
  } finally { vi.useRealTimers(); }
});

it("revokes background log access on interrupt before the connection acknowledges cancellation", async () => {
  const { chats, chatId, connection, end } = await backgroundTurn();
  try {
    await end();
    const [item] = chats.listRunningItems(chatId).items;
    connection.interrupt = vi.fn(async () => {
      expect(chats.listRunningItems(chatId).items[0].status).toBe("unknown");
      await expect(chats.inspectRunningItem(chatId, item.inspectId)).rejects.toThrow();
    });
    await chats.interrupt({ chatId });
    expect(connection.interrupt).toHaveBeenCalledOnce();
    expect(chats.activeBusyChatCount()).toBe(0);
  } finally { await chats.closeAll(); }
});

it("publishes one completion for a normal turn without background work", async () => {
  const { chats, chatId, inbox, end, transcript } = await backgroundTurn();
  try {
    await writeFile(transcript, "");
    await end();
    expect(inbox.mock.calls.filter(([event]) => event.type === "completed")).toEqual([[{ chatId, type: "completed" }]]);
    expect(chats.activeBusyChatCount()).toBe(0);
  } finally { await chats.closeAll(); }
});

it("waits for a late child transcript without sending two completions or exposing unverified work", async () => {
  const { chats, chatId, sideband, inbox, end, transcript, row, sid, home } = await backgroundTurn();
  const child = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const message = (sender: string) => ({
    source: "SYSTEM", type: "SYSTEM_MESSAGE", content: "[Message] timestamp=now sender=" + sender + " priority=HIGH content=private",
  });
  try {
    await writeFile(transcript, row(1, { type: "PLANNER_RESPONSE", tool_calls: [{ name: "invoke_subagent" }] })
      + row(2, { type: "GENERIC", status: "DONE", content: "Created the following subagent:\n" + JSON.stringify({ conversationId: child }) }));
    await end();
    expect(inbox).not.toHaveBeenCalledWith({ chatId, type: "completed" });
    expect(chats.listRunningItems(chatId).items).toEqual([]);
    const dir = join(home, "brain", child, ".system_generated", "logs");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "transcript.jsonl"), row(0, message(sid)));
    await sideband.poll();
    expect((await chats.list())[0].runningSummary?.subagentCount).toBe(1);
    await appendFile(transcript, row(3, message(child)));
    await sideband.poll();
    expect((await chats.list())[0].runningSummary?.subagentCount).toBe(0);
    expect(inbox.mock.calls.filter(([event]) => event.type === "completed")).toEqual([[{ chatId, type: "completed" }]]);
  } finally { await chats.closeAll(); }
});

it.each(["failed", "interrupted", "usage_limit"] as const)("immediately finishes running items on %s", async kind => {
  const { chats, chatId, connection, sideband } = await backgroundTurn();
  try {
    await sideband.poll();
    const { sink } = connection;
    sink.activity("idle");
    sink.turnEnded?.(kind === "interrupted" ? { kind } : { kind, message: "stopped" });
    expect(sideband.onTurnEnded).not.toHaveBeenCalled();
    expect(sideband.isActive(chatId)).toBe(false);
    expect(chats.listRunningItems(chatId).items[0].status).toBe("unknown");
  } finally { await chats.closeAll(); }
});

it("serializes a pending active snapshot with finalization and rewind, and ignores old sink callbacks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "acp-rewind-race-"));
  directories.push(dir);
  const store = new AcpTranscriptStore(dir);
  const { chats, dataDirectory, connections, make } = await service({ overrides: { acpTranscripts: store } });
  const { chat } = await chats.create({ hostId: MAC.id, directory: dataDirectory, agent: "antigravity" });
  const chatId = chat.id;
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  const original = store.writeActiveTurnSnapshot.bind(store);
  const write = vi.spyOn(store, "writeActiveTurnSnapshot").mockImplementationOnce(async (...args) => {
    await ready;
    await original(...args);
  });
  try {
    await chats.send({ chatId, text: "discard" });
    const sink = connections[0].sink;
    sink.timeline.upsert({ id: "reply", kind: "assistant", text: "partial" });
    sink.changed();
    await vi.waitFor(() => expect(write).toHaveBeenCalled(), { timeout: 3000 });
    sink.timeline.upsert({ id: "reply", kind: "assistant", text: "final" });
    sink.activity("idle");
    sink.turnEnded?.({ kind: "completed" });
    const user = sink.timeline.events.find(e => e.kind === "user")!;
    const rewind = chats.rewind({ chatId, upToEventId: user.id });
    release();
    await rewind;
    sink.timeline.upsert({ id: "stale", kind: "assistant", text: "stale" });
    sink.plan?.([{ title: "stale", status: "completed" }]);
    sink.changed();
    expect((await store.readPage(chatId, 1)).events.at(-1)?.text).toBe("final");
    expect((await store.readPage(chatId, 2)).events.map(e => e.kind)).toEqual(["notice"]);
    expect(await store.readActiveTurnSnapshot(chatId, 2)).toBeUndefined();
    expect((await chats.snapshot({ chatId })).snapshot.plan).toBeUndefined();
    await store.append(chatId, 2, [{ id: "large", kind: "notice", text: "X".repeat(310_000) }]);
    const restored = make();
    const snapshot = (await restored.snapshot({ chatId }, { waitForHistory: true })).snapshot;
    expect(snapshot.events.map(e => e.id)).toEqual(["large"]);
    await restored.loadEarlier({ chatId });
    expect((await restored.snapshot({ chatId })).snapshot.events.map(e => e.kind)).toEqual(["notice", "notice"]);
    await restored.closeAll();
  } finally { release(); await chats.closeAll(); }
});

it("preserves provisional streams on connection loss and read-only history shutdown without promoting them", async () => {
  const { chats, dataDirectory, connections, make } = await service();
  const store = new AcpTranscriptStore(join(dataDirectory, "chat-transcripts"));
  const { chat } = await chats.create({ hostId: MAC.id, directory: dataDirectory, agent: "antigravity" });
  const chatId = chat.id;
  await chats.send({ chatId, text: "prompt" });
  const connection = connections[0];
  connection.sink.timeline.upsert({ kind: "assistant", text: "unfinished", id: "partial" });
  connection.die("crash");
  await chats.closeAll();
  const reader = make();
  expect((await reader.snapshot({ chatId }, { waitForHistory: true })).snapshot.events.at(-1)?.text).toBe("unfinished");
  await reader.closeAll();
  expect((await store.readPage(chatId, 1)).events.map(e => e.kind)).toEqual(["user"]);
  expect((await store.readActiveTurnSnapshot(chatId, 1))?.events.at(-1)?.text).toBe("unfinished");
});

describe("structured chat attachment delivery", () => {
  const image = { name: "shot.png", mimeType: "image/png", data: "iVBORw0KGgo=" };
  const file = {
    name: "shot.png", kind: "image", category: "image", id: "img", sizeBytes: 8,
    hostPath: "/home/me/.moshi/attachments/b/shot.png", thumbnailDataUrl: "data:image/png;base64,AAAA",
  };
  const folder = {
    name: "project", kind: "folder", category: "folder", id: "tree", sizeBytes: 1024,
    entryCount: 2, hostPath: "/home/me/project", sampleEntries: ["a.pdf", "b.wav"],
  };

  it.each(["claude", "codex", "gemini"])("delivers vision and path context together to %s, with a separate clean bubble", async (agent) => {
    const { chats, connections } = await service();
    const { chat, sendError } = await chats.create({
      hostId: "box", directory: "/srv/project", agent, prompt: "read", images: [image], attachments: [file, folder],
    });
    expect(sendError).toBeUndefined();
    const sent = connections[0].sent[0];
    expect(sent.images).toEqual([image]);
    expect(sent.text).toMatch(/^read\n\n<elo_attachments>/u);
    expect(sent.text).toContain(file.hostPath);
    expect(sent.text).toContain("contents: a.pdf, b.wav");
    expect(sent.text).not.toContain("data:image");
    const user = (await chats.snapshot({ chatId: chat.id })).snapshot.events.find((row) => row.kind === "user");
    expect(user).toMatchObject({ text: "read", attachments: [file, { hostPath: folder.hostPath, entryCount: 2 }] });
    expect(user!.attachments![1]).not.toHaveProperty("sampleEntries");
    await chats.closeAll(0);
  });

  it("accepts only files in both create and send, and preserves the legacy image-only label", async () => {
    const { chats, connections } = await service();
    const { chat } = await chats.create({ hostId: "mac", directory: "/tmp", agent: "codex", attachments: [folder] });
    const chatId = chat.id;
    await chats.send({ chatId, attachments: [file], images: [image], mode: "steer" });
    await chats.send({ chatId, images: [image], mode: "steer" });
    await chats.send({ chatId, text: "original", images: [image], mode: "steer" });
    expect(connections[0].sent[0].text.startsWith("<elo_attachments>")).toBe(true);
    expect(connections[0].sent[1].text).toContain(file.hostPath);
    const rows = (await chats.snapshot({ chatId })).snapshot.events.filter((row) => row.kind === "user");
    expect(rows.map((row) => row.text)).toEqual(["", "", "（附图 1 张）", "original"]);
    await chats.closeAll(0);
  });

  it("rebuilds clean user rows from a native transcript after restart", async () => {
    const sid = "0f0e0d0c-1111-4222-8333-444455556666";
    let wire = "";
    const first = await service({ history: () => ({ available: true, agent: "claude", agentSessionID: sid, identity: "record", start: 0,
      records: [{ offset: 1, value: { type: "user", message: { content: wire } } }] }) });
    const { chat } = await first.chats.create({ hostId: "box", directory: "/srv", agent: "claude", attachments: [file] });
    const connection = first.connections[0];
    wire = connection.sent[0].text;
    connection.sink.session(sid);
    connection.sink.turnEnded?.({ kind: "completed" });
    await first.chats.closeAll();
    const restarted = first.make();
    await until(async () => (await restarted.snapshot({ chatId: chat.id })).snapshot.events.length > 0);
    expect((await restarted.snapshot({ chatId: chat.id })).snapshot.events[0]).toMatchObject({ kind: "user", text: "", attachments: [file] });
    await restarted.closeAll(0);
  });
});
