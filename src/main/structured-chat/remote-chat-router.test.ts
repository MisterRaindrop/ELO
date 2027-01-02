import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { ChatHostEvent, RemoteChatSummary } from "../../chat-host/chat-host-protocol";
import { ChatHostServer } from "../../chat-host/chat-host-server";
import type { HostRecord } from "../../shared/contracts";
import type { StructuredChatPatch, StructuredChatRecord } from "../../shared/structured-chat";
import { hostSyncFixture, testHome } from "../hosts/host-sync-test-support";
import { RemoteChatTransport, type ChatHostTransport } from "../hosts/remote-chat-transport";
import { deletingWorktree, heldWorktrees } from "../worktrees/worktree-guard-fixture";
import type { ChatConnection, ChatSink } from "./connection";
import { RemoteChatRouter } from "./remote-chat-router";
import { StructuredChatStore } from "./structured-chat-store";
import { FakeChild } from "./structured-chat-test-support";

const [a, b] = hostSyncFixture().snapshot.hosts;
const mac: HostRecord = { ...a.host, id: "local", address: "127.0.0.1" };
const title = "终端字体渲染交互实现交接梳理";
const base: StructuredChatRecord = {
  id: "task", hostId: a.host.id, cwd: "/work", title: "work-codex", agent: "codex", agentSessionId: "native-session-1",
  createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z", permission: "read-only", effort: "high", model: "demo",
};
function row(id: string, extra: Partial<RemoteChatSummary> = {}): RemoteChatSummary {
  return { ...base, id, hostId: "local", status: "idle", pinned: false, archived: false, ...extra };
}

function pairedTransport(server: ChatHostServer) {
  return new RemoteChatTransport({ spawnStream: async () => {
    const child = new FakeChild();
    const [client, peer] = duplexPair();
    server.attach(peer);
    child.stdin.pipe(client).pipe(child.stdout);
    return child.asChild();
  } });
}

class Agent implements ChatConnection {
  ended = false;
  stubborn = false;
  constructor(readonly sink: ChatSink) { sink.activity("idle"); }
  send = vi.fn(async (_text: string, _images: unknown, seq?: number) => {
    this.sink.activity("working");
    this.sink.turnAccepted?.(seq);
  });
  interrupt = vi.fn(async () => { this.sink.activity("idle"); this.sink.turnEnded?.({ kind: "interrupted" }); });
  waitExit = vi.fn(async () => {});
  close = vi.fn(() => {
    if (this.stubborn || this.ended) return;
    this.ended = true;
    this.sink.ended(undefined);
  });
  kill = vi.fn(() => { if (!this.ended) { this.stubborn = false; this.close(); } });
}

async function fixture() {
  const home = await testHome();
  const store = new StructuredChatStore({ dataDirectory: home });
  const ledger = join(home, "migrated-remote-chats.json");
  const agents: Agent[] = [];
  const patches: StructuredChatPatch[] = [];
  const events = new Map<string, (event: ChatHostEvent) => void>();
  const reconnects = new Map<string, () => void>();
  const remote = new Map<string, RemoteChatSummary[]>();
  const probeHost = vi.fn(async (_host: HostRecord) => ({ available: true }));
  const detach = vi.fn();
  const call = vi.fn<ChatHostTransport["call"]>(async (id, method, input) => {
    const rows = remote.get(id) ?? [];
    remote.set(id, rows);
    if (method === "list") return { chats: [...rows] };
    if (method === "import") {
      const { chats } = input as { chats: StructuredChatRecord[] };
      const imported = chats.filter((c) => !rows.some((e) => e.id === c.id)).map((c) => row(c.id, c));
      const skipped = chats.filter((c) => rows.some((e) => e.id === c.id)).map((c) => c.id);
      rows.push(...imported);
      return { imported, skipped };
    }
    if (method === "runtime-settings") return input;
    const { chatId } = input as { chatId: string };
    const chat = rows.find((c) => c.id === chatId);
    if (method === "delete") {
      remote.set(id, rows.filter((c) => c.id !== chatId));
      return { ok: true, chatId };
    }
    if (method === "snapshot") return { chatId, chat, version: 10, unchanged: false,
      snapshot: { status: "idle", agent: "codex", events: [{ id: "last", kind: "user", text: "end" }], hasEarlier: true } };
    return { ok: true, chat };
  });
  const transport = {
    call, probeHost, close: vi.fn(), invalidate: vi.fn(),
    subscribe: vi.fn<ChatHostTransport["subscribe"]>((id, onEvent, onReconnect) => {
      events.set(id, onEvent);
      if (onReconnect) reconnects.set(id, onReconnect);
      return detach;
    }),
  };
  const routers = new Set<RemoteChatRouter>();
  const make = (link: ChatHostTransport = transport) => {
    const router = new RemoteChatRouter({
      store, transport: link, chatTitleFor: (id) => id === base.id ? title : undefined,
      host: async (id) => [a.host, b.host, mac].find((h) => h.id === id), isLocal: (host) => host.id === "local",
      records: { run: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }) },
      localEnvironment: async () => ({}), findExecutable: async () => "/test/codex",
      recovery: () => ({ resumeWorkOnRestart: true, autoContinueAfterUsageLimit: true }),
      connect: (_agent, _launch, sink) => { const agent = new Agent(sink); agents.push(agent); return agent; },
      publish: (patch) => patches.push(patch),
    });
    routers.add(router);
    return router;
  };
  onTestFinished(async () => {
    for (const router of routers) await router.closeAll(1);
    await store.flush();
  });
  return { make, ledger, store, transport, call, remote, agents, home, events, reconnects, detach, patches };
}

describe("RemoteChatRouter", () => {
  it("uses the original service on this Mac or on legacy hosts, including local rename, archive and delete", async () => {
    const { make, home, transport, call, agents } = await fixture();
    transport.probeHost.mockResolvedValue({ available: false });
    const router = make();
    await router.observeHosts([a, { ...a, host: mac }]);
    expect(transport.probeHost).toHaveBeenCalledExactlyOnceWith(a.host);
    const { chat } = await router.create({ agent: "codex", directory: home, hostId: mac.id });
    const legacy = await router.create({ agent: "codex", hostId: a.host.id, directory: "/work" });
    expect(agents).toHaveLength(2);
    await router.send({ chatId: chat.id, text: "local" });
    expect(agents[0].send).toHaveBeenCalled();
    expect(router.activeBusyChatCount()).toBe(1);
    await router.stop({ chatId: chat.id });
    expect(agents[0].interrupt).toHaveBeenCalledOnce();
    await router.rename({ chatId: chat.id, title });
    expect((await router.getRecord(chat.id))?.title).toBe(title);
    await router.archive({ chatId: chat.id, archived: true });
    expect((await router.list()).map((c) => c.id)).toEqual([legacy.chat.id]);
    await router.delete({ chatId: legacy.chat.id });
    expect(await router.list()).toEqual([]);
    await router.closeAll(1);
    expect(agents[0].close).toHaveBeenCalledOnce();
    expect(call).not.toHaveBeenCalled();
    expect(await make().list({ includeArchived: true })).toMatchObject([{ id: chat.id, archived: true, title }]);
  });

  it("migrates once per host, preserves titles/options, and never resumes migrated stubs after restart or delete", async () => {
    const { make, ledger, store, agents, call } = await fixture();
    await store.put({ ...base, turn: { startedAt: base.updatedAt! }, accountId: "system" });
    await store.put({ ...base, id: "second", agent: "claude", hostId: b.host.id, agentSessionId: undefined });
    await store.put({ ...base, id: "mac", hostId: mac.id });
    const router = make();
    await Promise.all([router.observeHosts([a, b]), router.observeHosts([a, b])]);
    const imports = () => call.mock.calls.filter(([, method]) => method === "import");
    expect(imports()).toHaveLength(2);
    const { hostId: _, ...wire } = base;
    expect(imports().find(([id]) => id === a.host.id)?.[2]).toEqual({ chats: [{ ...wire, title, archived: false }] });
    expect(await router.list()).toHaveLength(3);
    expect(await router.getRecord("task")).toMatchObject({ title, hostId: a.host.id, agentSessionId: base.agentSessionId });
    expect(JSON.parse(await readFile(ledger, "utf8"))).toEqual({
      task: { hostId: a.host.id, migratedAt: expect.any(String) }, second: { hostId: b.host.id, migratedAt: expect.any(String) },
    });
    expect((await stat(ledger)).mode & 0o777).toBe(0o600);
    await router.delete({ chatId: base.id });
    expect(await store.get(base.id)).toBeDefined();
    await router.closeAll();
    const next = make();
    expect(await next.resumeAfterRestart()).toBe(0);
    await expect(next.send({ chatId: "task", text: "duplicate" })).rejects.toThrow("离线");
    await next.observeHosts([a, b]);
    expect((await next.list()).map((c) => c.id).sort()).toEqual(["mac", "second"]);
    expect(imports()).toHaveLength(2);
    expect(agents).toHaveLength(0);
  });

  it("requires confirmed legacy exit before import, including when waitExit resolves on timeout", async () => {
    const { make, agents, call, transport, ledger } = await fixture();
    const router = make();
    transport.probeHost.mockResolvedValueOnce({ available: false });
    await router.observeHosts([a]);
    const { chat } = await router.create({ hostId: a.host.id, directory: "/work", agent: "codex" });
    agents[0].stubborn = true;
    router.disconnectHost(a.host.id);
    await router.observeHosts([a]);
    expect(agents[0].waitExit).toHaveBeenCalledOnce();
    expect(call.mock.calls.some(([, method]) => method === "import")).toBe(false);
    await expect(stat(ledger)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(router.send({ chatId: chat.id, text: "unsafe" })).rejects.toThrow("迁移");
    agents[0].stubborn = false;
    router.disconnectHost(a.host.id);
    await router.observeHosts([a]);
    expect(agents[0].ended).toBe(true);
    expect(call.mock.calls.filter(([, method]) => method === "import")).toHaveLength(1);
    expect((await router.list()).map((c) => c.id)).toEqual([chat.id]);
  });

  it("keeps ownership safe on a lost import acknowledgement and reconciles the skipped ID on reconnect", async () => {
    const { make, ledger, store, call, agents } = await fixture();
    await store.put(base);
    const execute = call.getMockImplementation()!;
    let drop = true;
    call.mockImplementation(async (...args) => {
      const result = await execute(...args);
      if (args[1] === "import" && drop) { drop = false; throw new Error("connection lost"); }
      return result;
    });
    const router = make();
    await router.observeHosts([a]);
    await expect(stat(ledger)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(router.send({ chatId: base.id, text: "unsafe" })).rejects.toThrow("迁移");
    await router.observeHosts([{ ...a, runtimeState: "offline" }]);
    await router.observeHosts([a]);
    expect(JSON.parse(await readFile(ledger, "utf8"))).toHaveProperty(base.id);
    expect(await router.list()).toMatchObject([{ id: base.id, title }]);
    expect(agents).toEqual([]);
  });

  it("reconciles a skipped native session with a different host-side ID without duplicating the chat", async () => {
    const { make, store, ledger, call, remote } = await fixture();
    await store.put(base);
    remote.set(a.host.id, [row("canonical", { title })]);
    const execute = call.getMockImplementation()!;
    call.mockImplementation(async (...args) => args[1] === "import"
      ? { imported: [], skipped: [base.id] } : execute(...args));
    const router = make();
    await router.observeHosts([a]);
    expect(await router.list()).toMatchObject([{ id: "canonical", title, hostId: a.host.id }]);
    expect(JSON.parse(await readFile(ledger, "utf8"))).toHaveProperty(base.id);
    router.disconnectHost(a.host.id);
    await router.observeHosts([a]);
    expect(call.mock.calls.filter(([, method]) => method === "import")).toHaveLength(1);
  });

  it("isolates rejected workspaces, publishes the rest, and retries only unconfirmed records", async () => {
    const { make, store, ledger, call } = await fixture();
    await store.put(base);
    await store.put({ ...base, id: "bad", cwd: "/missing", agentSessionId: "native-session-2" });
    const execute = call.getMockImplementation()!;
    call.mockImplementation(async (...args) => {
      if (args[1] === "import" && JSON.stringify(args[2]).includes("/missing")) {
        throw Object.assign(new Error("invalid workspace"), { code: "invalid_argument" });
      }
      return execute(...args);
    });
    const router = make();
    await router.observeHosts([a]);
    expect(Object.keys(JSON.parse(await readFile(ledger, "utf8")))).toEqual([base.id]);
    expect(await router.list()).toHaveLength(2);
    call.mockImplementation(execute);
    call.mockClear();
    router.disconnectHost(a.host.id);
    await router.observeHosts([a]);
    expect(call.mock.calls.find(([, method]) => method === "import")?.[2]).toMatchObject({ chats: [{ id: "bad" }] });
    expect(Object.keys(JSON.parse(await readFile(ledger, "utf8"))).sort()).toEqual(["bad", base.id]);
  });

  it("probes on first create before the initial workspace snapshot and supports attachment-only sends", async () => {
    const { make, transport, call, agents, remote } = await fixture();
    const execute = call.getMockImplementation()!;
    call.mockImplementation(async (...args) => args[1] === "create" ? { chat: row("direct") } : execute(...args));
    const router = make();
    const { chat } = await router.create({ hostId: a.host.id, agent: "codex", directory: "/work" });
    expect(transport.probeHost).toHaveBeenCalledExactlyOnceWith(a.host);
    expect(chat.hostId).toBe(a.host.id);
    remote.set(a.host.id, [row("direct")]);
    await router.send({ chatId: chat.id, images: [{}] });
    expect(call).toHaveBeenLastCalledWith(a.host.id, "send", { chatId: chat.id, text: "", images: [{}] });
    expect(agents).toHaveLength(0);
  });

  it("merges event changes, ignores foreign chat IDs and coalesces companion events at the patch revision", async () => {
    const { make, remote, events, patches, store } = await fixture();
    await store.put({ ...base, hostId: mac.id });
    remote.set(a.host.id, [row("x"), row(base.id)]);
    const router = make();
    await router.observeHosts([a, b]);
    expect(await router.list()).toHaveLength(2);
    const activity = vi.fn();
    router.subscribeActivity(activity);
    const prompt = { id: "p", title: "Run?", kind: "permission" as const, options: [] };
    const patch: StructuredChatPatch = { chatId: "x", version: 1, head: { agent: "codex", status: "waiting", prompt, hasEarlier: false } };
    const emit = events.get(a.host.id)!;
    events.get(b.host.id)!({ event: "chat.patch", data: patch });
    expect(activity).not.toHaveBeenCalled();
    emit({ event: "chat.patch", data: patch });
    emit({ event: "chat.prompt", data: { chatId: "x", prompt, version: 1 } });
    expect(activity).toHaveBeenCalledExactlyOnceWith({ chatId: "x", type: "approval-required" });
    expect(patches.at(-1)).toEqual(patch);
    emit({ event: "chat.turn_end", data: { chatId: "x", version: 2, lastTurn: { status: "done", endedAt: base.updatedAt! } } });
    expect(activity).toHaveBeenLastCalledWith({ chatId: "x", type: "completed" });
    emit({ event: "chat.summary", data: row("x", { title, lastTurn: { status: "done", endedAt: base.updatedAt! } }) });
    expect(activity).toHaveBeenLastCalledWith({ chatId: "x", type: "metadata-changed" });
    expect(await router.getRecord("x")).toMatchObject({ title, hostId: a.host.id });
    expect(await router.getRecord(base.id)).toMatchObject({ hostId: mac.id });
  });

  it("routes context operations to the owner without applying failed requests to a local mirror", async () => {
    const { make, call, remote, agents } = await fixture();
    remote.set(b.host.id, [row("x")]);
    const router = make();
    await router.observeHosts([a, b]);
    const ref = { chatId: "x" };
    await expect(router.compactContext({ ...ref, hostId: a.host.id })).rejects.toThrow("不属于");
    await router.compactContext({ ...ref, hostId: b.host.id, instructions: "keep tests" });
    expect(call).toHaveBeenLastCalledWith(b.host.id, "compact", { ...ref, instructions: "keep tests" });
    await router.rewind({ ...ref, upToEventId: "event-1" });
    expect(call).toHaveBeenLastCalledWith(b.host.id, "rewind", { ...ref, upToEventId: "event-1" });
    await router.clearContext(ref);
    expect(call).toHaveBeenLastCalledWith(b.host.id, "clear", ref);
    call.mockRejectedValueOnce(new Error("unsupported by old host"));
    await expect(router.compactContext(ref)).rejects.toThrow("unsupported by old host");
    expect(agents).toHaveLength(0);
  });

  it("routes to the owner, preserves the v1 answer envelope and fetches earlier rows by cursor", async () => {
    const { make, call, remote, agents, patches, detach, transport } = await fixture();
    remote.set(b.host.id, [row("x")]);
    const router = make();
    await router.observeHosts([a, b]);
    const ref = { chatId: "x" };
    await router.open(ref);
    call.mockResolvedValueOnce({ ...ref, version: 11, chat: row("x"), snapshot: {
      hasEarlier: false, agent: "codex", status: "idle", events: [{ id: "first", kind: "user", text: "hello" }],
    } });
    await router.loadEarlier(ref);
    expect(call).toHaveBeenLastCalledWith(b.host.id, "snapshot", { ...ref, beforeEventId: "last" });
    expect(patches.at(-1)?.prepend?.[0].id).toBe("first");
    await router.send({ ...ref, text: "hello" });
    await router.answer({ ...ref, promptId: "1", optionIds: ["accept"] });
    expect(call).toHaveBeenLastCalledWith(b.host.id, "answer", { ...ref, promptId: "1", answer: { optionIds: ["accept"] } });
    await router.setOptions({ ...ref, effort: "high" });
    await router.setPermission({ ...ref, permission: "read-only" });
    await router.recover(ref);
    await router.close(ref);
    await router.close({ ...ref, forget: true });
    expect(call.mock.calls.filter(([host]) => host === b.host.id).map(([, method]) => method))
      .toEqual(["runtime-settings", "list", "snapshot", "snapshot", "send", "answer", "options", "options", "recover", "stop", "delete"]);
    expect(agents).toHaveLength(0);
    const count = call.mock.calls.length;
    await router.closeAll();
    expect(call).toHaveBeenCalledTimes(count);
    expect(detach).toHaveBeenCalledTimes(2);
    expect(transport.close).toHaveBeenCalledOnce();
  });

  it("syncs all runtime settings on connect, edit and reconnect, and refreshes chats created offline", async () => {
    const { make, call, remote, reconnects } = await fixture();
    const router = make();
    await router.observeHosts([a, b]);
    expect(call).toHaveBeenCalledWith(a.host.id, "runtime-settings", expect.objectContaining({ idleStopMinutes: 0 }));
    const settings = { idleStopMinutes: 17, inheritShellEnvironment: false, autoName: false, queueFollowUps: true };
    await router.configureRuntimeAndPersist(settings);
    for (const host of [a, b]) expect(call).toHaveBeenCalledWith(host.host.id, "runtime-settings", settings);
    router.configureRuntime({ idleStopMinutes: 0 });
    remote.set(a.host.id, [row("during-outage")]);
    reconnects.get(a.host.id)!();
    expect(await router.list()).toMatchObject([{ id: "during-outage", hostId: a.host.id }]);
    expect(call).toHaveBeenCalledWith(a.host.id, "runtime-settings", { ...settings, idleStopMinutes: 0 });
  });

  it("imports a legacy chat into a real host without launching an agent and honors offline archive and delete", async () => {
    const { make, home, store, agents, ledger } = await fixture();
    const connect = vi.fn(() => { throw new Error("unexpected agent launch"); });
    const server = await ChatHostServer.open({ dataDir: join(home, "remote"), roots: [home] }, { connect });
    onTestFinished(() => server.close());
    await store.put({ ...base, cwd: home });
    const router = make(pairedTransport(server));
    await router.observeHosts([a]);
    expect(await router.list()).toMatchObject([{ ...base, cwd: home, title }]);
    expect(JSON.parse(await readFile(ledger, "utf8"))[base.id].hostId).toBe(a.host.id);
    expect(await server.handle({ id: "verify", method: "list", params: {} })).toMatchObject({
      ok: true, result: { chats: [{ ...base, title, cwd: home, hostId: "local", archived: false }] },
    });
    await router.closeAll();
    const ref = { chatId: base.id };
    expect(await server.handle({ id: "phone", method: "archive", params: { ...ref, archived: true, pinned: true } }))
      .toMatchObject({ ok: true });
    const restarted = make(pairedTransport(server));
    await restarted.observeHosts([a]);
    expect(await restarted.list()).toEqual([]);
    expect(await restarted.list({ includeArchived: true })).toMatchObject([{ title, pinned: true, archived: true }]);
    await restarted.archive({ ...ref, archived: false });
    expect(await restarted.list()).toMatchObject([{ id: base.id, title }]);
    expect(await server.handle({ id: "delete", method: "delete", params: ref })).toMatchObject({ ok: true });
    await vi.waitFor(async () => expect(await restarted.list()).toEqual([]));
    expect(connect).not.toHaveBeenCalled();
    expect(agents).toHaveLength(0);
  });

  it("runs the real v1 host over paired streams and leaves the remote turn alive on desktop quit", async () => {
    const { make, home, agents, store } = await fixture();
    const workers: Agent[] = [];
    const server = await ChatHostServer.open({ dataDir: join(home, "remote") }, {
      findExecutable: async () => "/fake/codex", localEnvironment: async () => ({ HOME: home }),
      connect: (_, launch, sink) => {
        expect(launch.local).toBe(true);
        const agent = new Agent(sink);
        workers.push(agent);
        return agent;
      },
    });
    onTestFinished(() => server.close());
    const router = make(pairedTransport(server));
    await router.observeHosts([a]);
    const { chat } = await router.create({ hostId: a.host.id, agent: "codex", directory: home, title });
    expect(chat.hostId).toBe(a.host.id);
    expect(await store.list()).toEqual([]);
    expect(agents).toHaveLength(0);
    const ref = { chatId: chat.id };
    await router.send({ ...ref, text: "run", clientMessageId: "message-1" });
    await router.rename({ ...ref, title: "renamed" });
    expect((await router.snapshot(ref)).snapshot.status).toBe("working");
    expect(await router.list()).toMatchObject([{ id: chat.id, title: "renamed", hostId: a.host.id }]);
    expect(router.activeBusyChatCount()).toBe(0);
    await router.closeAll();
    expect(workers[0].ended).toBe(false);
    expect(workers[0].interrupt).not.toHaveBeenCalled();
    expect(await server.handle({ id: "check", method: "ping" })).toMatchObject({ ok: true, result: { busyCount: 1 } });
    workers[0].sink.activity("idle");
    workers[0].sink.turnEnded?.({ kind: "completed" });
    expect(await server.handle({ id: "later", method: "snapshot", params: ref }))
      .toMatchObject({ ok: true, result: { snapshot: { lastTurn: { status: "done" } } } });
  });

  it("starts nothing on a host in a worktree that is being deleted, and can still end what is there", async () => {
    const { make, call, remote } = await fixture();
    remote.set(b.host.id, [row("gone", { cwd: "/w/gone" }), row("kept", { cwd: "/w/kept" })]);
    const router = make();
    await router.observeHosts([b]);
    const asked = deletingWorktree("/w/gone");
    const before = call.mock.calls.length;
    const ref = { chatId: "gone" };
    await expect(router.create({ hostId: b.host.id, agent: "codex", directory: "/w/gone" })).rejects.toThrow("正在删除");
    for (const start of [
      () => router.send({ ...ref, text: "go on" }), () => router.answer({ ...ref, promptId: "1", optionIds: ["accept"] }),
      () => router.recover(ref), () => router.compactContext(ref), () => router.clearContext(ref),
      () => router.rewind({ ...ref, upToEventId: "event-1" }), () => router.setOptions({ ...ref, effort: "high" }),
    ]) await expect(start()).rejects.toThrow("正在删除");
    expect(call).toHaveBeenCalledTimes(before);
    expect(asked.every(([host]) => host?.id === b.host.id)).toBe(true);
    await router.send({ chatId: "kept", text: "go on" });
    await router.snapshot(ref);
    await router.close(ref);
    await router.close({ ...ref, forget: true });
    expect(call.mock.calls.slice(before).map(([, method]) => method)).toEqual(["send", "snapshot", "stop", "delete"]);
  });

  it("waits until a remote chat's turn is over before its worktree may go, and says so when it goes on", async () => {
    const { make, call, remote } = await fixture();
    remote.set(b.host.id, [row("busy", { status: "starting" })]);
    const router = make();
    await router.observeHosts([b]);
    const before = call.mock.calls.length;
    for (const status of ["starting", "idle", "working", "idle", "idle"] as const) {
      call.mockImplementationOnce(async () => ({ ok: true, chat: row("busy", { status }) }));
    }
    await router.close({ chatId: "busy", waitExit: true });
    expect(call.mock.calls.slice(before).map(([, method]) => method)).toEqual(["stop", "stop", "stop", "stop", "stop"]);

    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    remote.set(b.host.id, [row("busy", { status: "working" })]);
    const refused = expect(router.close({ chatId: "busy", waitExit: true })).rejects.toThrow("还没有停下来");
    await vi.advanceTimersByTimeAsync(11_000);
    await refused;
  });

  it("keeps a deletion out of a remote chat's directory until the host has answered", async () => {
    const { make, call } = await fixture();
    const router = make();
    await router.observeHosts([b]);
    const held = heldWorktrees();
    const during: string[][] = [];
    call.mockImplementationOnce(async () => { during.push([...held]); return { chat: row("new", { cwd: "/w/a" }) }; });
    await router.create({ hostId: b.host.id, agent: "codex", directory: "/w/a" });
    call.mockImplementationOnce(async () => { during.push([...held]); throw new Error("connection lost"); });
    await expect(router.send({ chatId: "new", text: "hello" })).rejects.toThrow("connection lost");
    expect(during).toEqual([["/w/a"], ["/w/a"]]);
    expect(held).toEqual([]);
  });

  it("shows a worktree's deletion the archived chats that still run and those nobody can ask about", async () => {
    const { make, remote } = await fixture();
    remote.set(b.host.id, [row("open"), row("stopped", { status: "stopped" }),
      row("archived", { archived: true, status: "working" }), row("archived-stopped", { archived: true, status: "stopped" })]);
    const router = make();
    void router.observeHosts([b]);
    const seen = async () => Object.fromEntries((await router.worktreeChats()).map((chat) => [chat.id, chat.status]));
    expect(await seen()).toEqual({ open: "idle", stopped: "stopped", archived: "working" });
    router.disconnectHost(b.host.id);
    expect(await seen()).toEqual({ open: "idle", stopped: "idle", archived: "idle", "archived-stopped": "idle" });
    await expect(router.close({ chatId: "archived", waitExit: true })).rejects.toThrow("离线");
  });
});
