import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AcpTranscriptStore } from "../main/structured-chat/acp-transcript-store";
import type { ChatConnection, ChatSink, ConnectionLaunch } from "../main/structured-chat/connection";
import { MAX_FRAME_BYTES } from "../main/structured-chat/json-lines";
import { remoteChatAgents, type ChatHostEvent, type ChatHostResponse, type ChatHostResults } from "./chat-host-protocol";
import { ChatHostServer } from "./chat-host-server";

class TestAgent implements ChatConnection {
  ended = false;
  sent: string[] = [];
  constructor(readonly launch: ConnectionLaunch, readonly sink: ChatSink) {
    sink.activity("idle");
    sink.session(launch.resume ?? "native-session-01");
  }
  async send(text: string, _images: unknown, seq?: number) {
    this.sent.push(text);
    this.sink.activity("working");
    this.sink.turnAccepted?.(seq);
  }
  async interrupt() {
    this.sink.activity("idle");
    this.sink.turnEnded?.({ kind: "interrupted" });
  }
  close() {
    if (this.ended) return;
    this.ended = true;
    this.sink.ended(undefined);
  }
  kill() { this.close(); }
}

let root: string;
let dataDir: string;
let host: ChatHostServer;
let agents: TestAgent[];
const records = { run: vi.fn(async () => ({
  stdout: JSON.stringify({ available: true, identity: "native-log", records: [] }), stderr: "", exitCode: 0,
})) };
const deps = {
  connect: (_agent: string, launch: ConnectionLaunch, sink: ChatSink) => {
    const connection = new TestAgent(launch, sink);
    agents.push(connection);
    return connection;
  },
  findExecutable: async (agent: string) => agent === "claude" ? undefined : `/fake/${agent}`,
  localEnvironment: async () => ({ HOME: root, PATH: "/usr/bin" }),
  records,
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ech-"));
  dataDir = join(root, "data");
  agents = [];
  records.run.mockClear();
  host = await ChatHostServer.open({ dataDir, roots: [root] }, deps);
});

afterEach(async () => {
  await host.close();
  await rm(root, { recursive: true, force: true });
});

async function call<M extends keyof ChatHostResults>(method: M, params: unknown = {}): Promise<ChatHostResults[M]> {
  const response = await host.handle({ id: "r", method, params });
  if (!response.ok) throw new Error(JSON.stringify(response.error));
  return response.result as ChatHostResults[M];
}

function failure(method: string, params: unknown, code = "invalid_argument") {
  return expect(host.handle({ id: "bad", method, params })).resolves.toMatchObject({
    id: "bad", ok: false, error: { code, message: expect.any(String) },
  });
}

function imported(id = "one") {
  return { id, cwd: root, title: "Existing task", agent: "codex", agentSessionId: "session-0123" };
}

async function restart() {
  await host.close();
  host = await ChatHostServer.open({ dataDir, roots: [root] }, deps);
}

async function snapshot(chatId: string, args: object = {}) {
  const result = await call("snapshot", { chatId, ...args });
  if (result.unchanged) throw new Error("expected full snapshot");
  return result;
}

function memoryPeer() {
  const responses: ChatHostResponse[] = [];
  const events: ChatHostEvent[] = [];
  const stream = new Duplex({
    read() {},
    write(chunk, _encoding, done) {
      const message = JSON.parse(chunk.toString());
      if ("event" in message) events.push(message);
      else responses.push(message);
      done();
    },
  });
  host.attach(stream);
  return { stream, events, responses };
}

describe("chat host v1", () => {
  it("defaults to staying connected and persists only explicit runtime updates", async () => {
    expect(await call("ping")).toEqual({
      version: expect.any(String), pid: process.pid, nodeVersion: process.version, chatCount: 0, busyCount: 0, idleStopMinutes: 0,
    });
    expect((await stat(dataDir)).mode & 0o777).toBe(0o700);
    expect(await call("runtime-settings")).toEqual({ idleStopMinutes: 0, inheritShellEnvironment: true, autoName: true });
    const updated = { idleStopMinutes: 10, inheritShellEnvironment: false, queueFollowUps: true, autoName: false };
    expect(await call("runtime-settings", updated)).toEqual(updated);
    await restart();
    expect(await call("runtime-settings")).toEqual(updated);
    expect((await call("ping")).idleStopMinutes).toBe(10);
    expect(await call("runtime-settings", { idleStopMinutes: 0 })).toEqual({ ...updated, idleStopMinutes: 0 });
    await restart();
    expect((await call("ping")).idleStopMinutes).toBe(0);
    await failure("runtime-settings", { idleStopMinutes: -1 });
    expect(await call("list")).toEqual({ chats: [] });
  });

  it("keeps an idle process for days until automatic idle stopping is explicitly enabled", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const { chat } = await call("create", { agent: "codex", directory: root });
      expect(chat.status).toBe("idle");
      await vi.advanceTimersByTimeAsync(7 * 24 * 60 * 60_000);
      expect(agents[0].ended).toBe(false);
      await call("runtime-settings", { idleStopMinutes: 1 });
      await vi.advanceTimersByTimeAsync(59_999);
      expect(agents[0].ended).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(agents[0].ended).toBe(true);
      expect((await snapshot(chat.id)).snapshot.stopReason).toBe("idle_timeout");
    } finally {
      vi.useRealTimers();
    }
  });

  it("deduplicates imported ids and (agent,session) pairs across batches, concurrent requests and restarts", async () => {
    const first = { ...imported(), model: "m", effort: "high", permission: "read-only", pinned: true };
    const batch = [
      first, { ...first, agentSessionId: "different-id" }, imported("two"),
      { ...first, id: "three", agent: "claude", archived: true }, { ...imported(), id: undefined },
    ];
    const [a, b] = await Promise.all([call("import", { chats: batch }), call("import", { chats: [first] })]);
    expect(a.imported.map(c => c.id)).toEqual(["one", "three"]);
    expect(a.imported[0]).toMatchObject({ ...first, hostId: "local", status: "stopped", archived: false });
    expect(a.skipped).toEqual(["one", "two", "one"]);
    expect(b).toEqual({ imported: [], skipped: ["one"] });
    expect((await call("list")).chats.map(c => c.id)).toEqual(["one"]);
    expect((await call("list", { includeArchived: true })).chats).toHaveLength(2);
    expect(await call("ping")).toMatchObject({ chatCount: 2, busyCount: 0 });
    await restart();
    expect(await call("import", { chats: [first] })).toEqual({ imported: [], skipped: ["one"] });
    expect(agents).toHaveLength(0);
    expect(records.run).not.toHaveBeenCalled();
  });

  it("never evicts existing records when a batch or concurrent creates would overflow the store", async () => {
    await host.close();
    const chats = Array.from({ length: 499 }, (_, i) => ({
      id: `kept-${i}`, hostId: "local", cwd: root, agent: "codex", title: "Kept", createdAt: "2026-01-01T00:00:00Z",
    }));
    await writeFile(join(dataDir, "structured-chats.json"), JSON.stringify({ version: 1, chats }));
    await restart();
    await failure("import", { chats: [imported(), { ...imported("two"), agentSessionId: "session-4567" }] }, "conflict");
    expect((await call("ping")).chatCount).toBe(499);
    const results = await Promise.all(["a", "b"].map(id => host.handle({
      id, method: "create", params: { agent: "codex", directory: root },
    })));
    expect(results.filter(result => result.ok)).toHaveLength(1);
    expect(results.find(result => !result.ok)).toMatchObject({ error: { code: "conflict" } });
    expect(agents).toHaveLength(1);
    const kept = (await call("list")).chats;
    expect(kept).toHaveLength(500);
    expect(kept.at(-1)?.id).toBe("kept-0");
  });

  it("persists rename and archive flags for a loaded chat, then deletes both the record and metadata", async () => {
    const chatId = "one";
    await call("import", { chats: [imported()] });
    const initial = await snapshot(chatId);
    expect((await call("rename", { chatId, title: " Revised " })).chat.title).toBe("Revised");
    expect((await call("archive", { chatId, pinned: true })).chat).toMatchObject({ pinned: true, archived: false });
    const desired = { id: chatId, title: "Revised", archived: true, pinned: true };
    expect((await call("archive", { chatId, archived: true })).chat).toMatchObject(desired);
    expect((await snapshot(chatId, { afterVersion: initial.version })).chat).toMatchObject(desired);
    expect((await call("list")).chats).toHaveLength(0);
    const meta = join(dataDir, "chat-host-meta.json");
    expect((await stat(meta)).mode & 0o777).toBe(0o600);
    expect((await readdir(dataDir)).filter(path => path.endsWith(".tmp"))).toEqual([]);
    await restart();
    expect((await call("list", { includeArchived: true })).chats[0]).toMatchObject(desired);
    expect((await call("archive", { chatId, archived: false })).chat.pinned).toBe(true);
    expect(await call("delete", { chatId })).toEqual({ ok: true, chatId });
    expect(JSON.parse(await readFile(meta, "utf8"))).not.toHaveProperty(chatId);
    await restart();
    expect((await call("list", { includeArchived: true })).chats).toEqual([]);
    await failure("snapshot", { chatId }, "not_found");
    await failure("delete", { chatId }, "not_found");
    expect(agents).toHaveLength(0);
  });

  it("rejects outside directories, sibling prefixes, traversal and symlinks before any imports or launches", async () => {
    await mkdir(join(root, "work"));
    await mkdir(join(root, "outside"));
    await symlink(join(root, "outside"), join(root, "work", "link"));
    await host.close();
    host = await ChatHostServer.open({ dataDir, roots: [join(root, "work"), join(root, "second")] }, deps);
    for (const cwd of [join(root, "work-more"), `${root}/work/../outside`, join(root, "work/link/missing"), "relative"]) {
      await failure("create", { hostId: "other", agent: "codex", directory: cwd });
      await failure("create", { agent: "codex", directory: join(root, "work"), cwd });
      await failure("import", { chats: [{ ...imported(), cwd: join(root, "work") }, { ...imported("two"), cwd }] });
    }
    await failure("create", { agent: "codex" });
    expect((await call("list")).chats).toEqual([]);
    const allowed = [join(root, "work"), join(root, "second/project"), join(homedir(), ".moshi/worktrees/chat-host-fixture")];
    const result = await call("import", { chats: allowed.map((cwd, i) => ({ id: String(i), cwd, agent: "codex", title: "Allowed" })) });
    expect(result.imported.map(c => c.cwd)).toEqual(allowed);
    expect(agents).toHaveLength(0);
  });

  it("waits for native history, short-circuits unchanged versions and lazily resumes the original thread once", async () => {
    await call("import", { chats: [imported()] });
    await restart();
    records.run.mockResolvedValueOnce({
      stdout: JSON.stringify({ available: true, identity: "log", records: [
        { offset: 0, value: { type: "response_item", payload: {
          type: "message", role: "assistant", content: [{ type: "output_text", text: "from the native log" }],
        } } },
      ] }), stderr: "", exitCode: 0,
    });
    const chatId = "one";
    const first = await snapshot(chatId);
    expect(first.snapshot.events[0]).toMatchObject({ kind: "assistant", text: "from the native log" });
    expect(first.chat.preview).toBe("from the native log");
    expect(await call("snapshot", { chatId, afterVersion: first.version })).toEqual({ unchanged: true, chatId, version: first.version });
    expect(records.run).toHaveBeenCalledTimes(1);
    expect(agents).toHaveLength(0);
    const message = { chatId, text: "continue", clientMessageId: "client-1" };
    expect((await call("send", message)).chat.status).toBe("working");
    await call("send", message);
    expect(agents[0].launch).toMatchObject({ local: true, resume: "session-0123", strictResume: true });
    expect(agents[0].sent).toEqual(["continue"]);
    expect((await call("ping")).busyCount).toBe(1);
    expect((await snapshot(chatId, { afterVersion: first.version })).snapshot.events.at(-1)?.text).toBe("continue");
    await call("stop", { chatId });
    expect((await call("ping")).busyCount).toBe(0);
    await call("send", { chatId, text: "follow-up" });
    expect(agents).toHaveLength(1);
    expect(agents[0].sent).toEqual(["continue", "follow-up"]);
    await host.close();
    expect(agents[0].ended).toBe(true);
    await restart();
    expect(agents).toHaveLength(1);
    expect((await call("list")).chats[0].recovery?.kind).toBe("restart");
    expect((await call("recover", { chatId, action: "now" })).chat?.status).toBe("working");
    expect(agents[1].launch.resume).toBe("session-0123");
  });

  it("pages through real ACP JSONL across the service's byte window, excluding the cursor and reporting hasEarlier", async () => {
    const chatId = "one";
    await call("import", { chats: [{ ...imported(), agent: "antigravity" }] });
    const store = new AcpTranscriptStore(join(dataDir, "chat-transcripts"));
    const rows = Array.from({ length: 12 }, (_, i) => ({ id: `row-${i}`, kind: "assistant" as const, text: "x".repeat(32_000) }));
    await store.append(chatId, 1, rows);
    const tail = await snapshot(chatId, { limit: 3 });
    expect(tail.snapshot.events.map(row => row.id)).toEqual(["row-9", "row-10", "row-11"]);
    expect(tail.snapshot.hasEarlier).toBe(true);
    const older = await snapshot(chatId, { afterVersion: tail.version, beforeEventId: "row-9", limit: 7 });
    expect(older.snapshot.events.map(row => row.id)).toEqual(rows.slice(2, 9).map(row => row.id));
    expect(older.snapshot.hasEarlier).toBe(true);
    const start = await snapshot(chatId, { beforeEventId: "row-2", limit: 7 });
    expect(start.snapshot.events.map(row => row.id)).toEqual(["row-0", "row-1"]);
    expect(start.snapshot.hasEarlier).toBe(false);
    expect((await snapshot(chatId, { beforeEventId: "row-0" })).snapshot.events).toEqual([]);
    await failure("snapshot", { chatId, beforeEventId: "bogus" });
    await failure("snapshot", { chatId, limit: -1 });
    expect(agents).toHaveLength(0);
  });

  it("runs context commands on the host, preserving native usage and the delivered transcript", async () => {
    const { chat } = await call("create", { agent: "codex", directory: root, prompt: "first" });
    const chatId = chat.id;
    const live = agents[0];
    const compact = vi.fn(async () => {
      live.sink.contextUsage?.({ usedTokens: 520, maxTokens: 258400 });
      return true;
    });
    Object.assign(live, { compact });
    live.sink.activity("idle");
    live.sink.turnEnded?.({ kind: "completed" });
    await failure("compact", { chatId, instructions: "a".repeat(2001) });
    await failure("rewind", { chatId, upToEventId: "" });
    expect(await call("compact", { chatId, instructions: "keep tests" })).toMatchObject({ ok: true, chat: { id: chatId } });
    expect(compact).toHaveBeenCalledWith("keep tests");
    const page = (await snapshot(chatId)).snapshot;
    expect(page.contextUsage).toMatchObject({ usedTokens: 520, maxTokens: 258400 });
    expect(live.sent).toEqual(["first"]);
    const user = page.events.find(event => event.kind === "user")!;
    expect(await call("rewind", { chatId, upToEventId: user.id })).toMatchObject({ ok: true });
    expect(await call("clear", { chatId })).toMatchObject({ ok: true });
    expect((await snapshot(chatId)).snapshot.events.at(-1)?.id).toMatch(/^clear:/u);
  });

  it("coerces the local host, forwards options and enqueues busy follow-ups", async () => {
    const result = await call("create", { hostId: "elsewhere", directory: root, agent: "codex", prompt: "first" });
    expect(result.chat).toMatchObject({ hostId: "local", cwd: root, archived: false, pinned: false, preview: "first" });
    const chatId = result.chat.id;
    const selection = { model: "demo-model", effort: "high", permission: "read-only" };
    expect(await call("options", { chatId, ...selection })).toMatchObject({ ...selection, chat: selection });
    expect(await call("send", { chatId, text: "second", mode: "queue" })).toMatchObject({ queued: true });
    expect((await snapshot(chatId)).snapshot.queuedMessages?.[0].text).toBe("second");
    expect(agents[0].sent).toEqual(["first"]);
    expect(await call("delete", { chatId })).toEqual({ ok: true, chatId });
    expect(agents[0].ended).toBe(true);
    const missing = await call("create", { directory: root, agent: "claude" });
    expect(missing.sendError).toBeTruthy();
    expect(missing.chat.status).toBe("stopped");
  });

  it("keeps a restored queue dormant and distinguishes it from a new direct send", async () => {
    const { chat } = await call("create", { agent: "codex", directory: root, prompt: "first" });
    const chatId = chat.id;
    expect((await call("send", { chatId, text: "later", mode: "queue" })).queued).toBe(true);
    await restart();
    expect(agents).toHaveLength(1);
    expect(agents[0].ended).toBe(true);
    expect((await call("send", { chatId, text: "resume" })).queued).toBeUndefined();
    expect(agents[1].sent).toEqual(["resume"]);
    expect((await snapshot(chatId)).snapshot.queuedMessages?.[0].text).toBe("later");
  });

  it("returns a snapshot while an explicitly requested AGY discovery is pending", async () => {
    await host.close();
    let finish!: () => void;
    const readAntigravityModels = vi.fn(async () => {
      await new Promise<void>(resolve => { finish = resolve; });
      return [{ provider: "antigravity" as const, id: "demo", label: "Demo", supportedEfforts: [] }];
    });
    host = await ChatHostServer.open({ dataDir, roots: [root] }, { ...deps, readAntigravityModels });
    expect((await call("models")).discoveryPending).toBeUndefined();
    expect(readAntigravityModels).not.toHaveBeenCalled();
    expect((await call("models", { refresh: true })).discoveryPending).toBe(true);
    expect((await call("models")).discoveryPending).toBe(true);
    expect((await call("models", { refresh: true })).discoveryPending).toBe(true);
    expect(readAntigravityModels).toHaveBeenCalledTimes(1);
    finish();
    await vi.waitFor(async () => {
      const result = await call("models");
      expect(result.discoveryPending).toBeUndefined();
      expect(result.agents.find(agent => agent.id === "antigravity")?.models).toMatchObject([{ id: "" }, { id: "demo" }]);
    });
    expect(readAntigravityModels).toHaveBeenCalledTimes(1);
  });

  it("detects available agents and reports their advertised model options", async () => {
    await call("create", { directory: root, agent: "codex" });
    const model = { id: "tiny", label: "Tiny", supportedEfforts: ["high" as const] };
    agents[0].sink.liveOptions?.({ models: [model] });
    await snapshot((await call("list")).chats[0].id);
    const result = await call("models");
    expect(result.agents).toMatchObject([
      { id: "antigravity", available: true, label: "Antigravity", models: [{ id: "", label: "Antigravity（默认）" }] },
      { id: "claude", available: false },
      { id: "codex", available: true, models: [{ id: "", label: "Codex（默认）" }, model] },
      { id: "gemini", available: true, models: [{ id: "" }, { id: "gemini-2.5-pro" }, { id: "gemini-2.5-flash" }] },
      { id: "opencode", available: true, models: [{ id: "", label: "OpenCode（默认）" }] },
    ]);
    for (const agent of result.agents) expect(agent).not.toHaveProperty("defaultModel");
  });

  it("appends only installed structured agents and keeps the CLI default alongside a configured model", () => {
    const result = remoteChatAgents(["cursor", "aider", "codex", "cursor"], [
      { provider: "codex", id: "", label: "Default", supportedEfforts: [], isDefault: true },
      { provider: "codex", id: "tiny", label: "Tiny", supportedEfforts: ["high"], isDefault: true },
    ]);
    expect(result.map(agent => agent.id)).toEqual(["antigravity", "claude", "codex", "gemini", "opencode", "cursor"]);
    expect(result[2]).toMatchObject({ available: true, defaultModel: "tiny", models: [{ id: "" }, { id: "tiny" }] });
    expect(result.at(-1)).toEqual({ id: "cursor", available: true, label: "Cursor", models: [] });
  });

  it("discovers AGY effort variants on refresh and keeps them across non-blocking reads", async () => {
    const agy = join(root, "agy");
    await writeFile(agy, "#!/bin/sh\nprintf 'gemini-4-neon-low\\tGemini 4 Neon (Low)\\ngemini-4-neon-high\\tGemini 4 Neon (High)\\n'\n",
      { mode: 0o700 });
    await host.close();
    host = await ChatHostServer.open({ dataDir, roots: [root] }, {
      ...deps, findExecutable: async agent => agent === "antigravity" ? agy : undefined,
    });
    const fallback = { id: "", label: "Antigravity（默认）", supportedEfforts: [] };
    expect((await call("models")).agents[0].models).toEqual([fallback]);
    const family = { id: "gemini-4-neon", label: "Gemini 4 Neon", supportedEfforts: ["low", "high"],
      variants: { low: "gemini-4-neon-low", high: "gemini-4-neon-high" } };
    expect((await call("models", { refresh: true })).discoveryPending).toBe(true);
    await vi.waitFor(async () => {
      const result = await call("models");
      expect(result.discoveryPending).toBeUndefined();
      expect(result.agents[0].models).toEqual([fallback, family]);
    });
    expect((await call("models")).agents[0].models).toEqual([fallback, family]);
  });
});

describe("NDJSON and subscriptions", () => {
  it("routes only subscribed streams, emits one prompt/turn end and handles repeated structured or legacy answers", async () => {
    const { stream, responses, events } = memoryPeer();
    const other = memoryPeer();
    stream.push('{"id":"sub","method":"subscribe","params":{}}\n');
    await vi.waitFor(() => expect(responses).toEqual([{ id: "sub", ok: true, result: { ok: true } }]));
    const { chat } = await call("create", { agent: "codex", directory: root, prompt: "please continue" });
    const chatId = chat.id;
    const { sink } = agents[0];
    const answer = vi.fn((_ids: readonly string[], _text: string | undefined, _structured?: unknown) => {
      sink.prompts.remove("p1");
    });
    sink.prompts.add({
      prompt: { kind: "permission", id: "p1", title: "Proceed?", options: [{ id: "yes", label: "Yes" }] },
      answer,
    });
    sink.changed();
    expect((await snapshot(chatId)).snapshot.prompt?.id).toBe("p1");
    const structured = { kind: "permission", decisionId: "yes" };
    const params = { chatId, promptId: "p1", answer: structured };
    const [first, second] = await Promise.all([call("answer", params), call("answer", params)]);
    expect(first).toMatchObject({ ok: true, chat: { id: chatId } });
    expect(second).toEqual({ ok: true, alreadyResolved: true });
    expect(answer).toHaveBeenCalledExactlyOnceWith([], undefined, structured);
    const legacy = vi.fn(() => { sink.prompts.remove("p2"); });
    sink.prompts.add({ prompt: { kind: "question", id: "p2", title: "Which?", options: [] }, answer: legacy });
    expect(await call("answer", params)).toEqual({ ok: true, alreadyResolved: true });
    await call("answer", { chatId, promptId: "p2", answer: { optionIds: [], text: "the first" } });
    expect(legacy).toHaveBeenCalledExactlyOnceWith([], "the first");
    sink.timeline.upsert({ kind: "assistant", id: "msg", text: "All\ndone." });
    sink.activity("idle");
    sink.turnEnded?.({ kind: "completed" });
    const final = await snapshot(chatId);
    expect(final.chat.preview).toBe("All done.");
    expect(events.filter(e => e.event === "chat.prompt").map(e => e.data.prompt.id)).toEqual(["p1", "p2"]);
    expect(events.filter(e => e.event === "chat.turn_end")).toMatchObject([{ data: { chatId, lastTurn: { status: "done" } } }]);
    expect(events.filter(e => e.event === "chat.patch").at(-1)?.data.version).toBe(final.version);
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({
      event: "chat.summary", data: expect.objectContaining({ id: chatId, preview: "All done." }),
    })));
    expect(other.events).toHaveLength(0);
    await restart();
    expect((await call("list")).chats[0].preview).toBe("All done.");
    expect(await call("answer", params)).toEqual({ ok: true, alreadyResolved: true });
    expect(agents).toHaveLength(1);
  });

  it("continues a turn when a subscriber goes away and reuses the process after it finishes", async () => {
    const peer = memoryPeer();
    peer.stream.push('{"id":"1","method":"subscribe"}\n');
    await vi.waitFor(() => expect(peer.responses).toHaveLength(1));
    const { chat } = await call("create", { agent: "codex", directory: root, prompt: "go" });
    const closed = once(peer.stream, "close");
    peer.stream.destroy();
    await closed;
    expect(agents[0].ended).toBe(false);
    expect((await call("ping")).busyCount).toBe(1);
    agents[0].sink.activity("idle");
    agents[0].sink.turnEnded?.({ kind: "completed" });
    expect((await snapshot(chat.id)).chat.status).toBe("idle");
    await call("send", { chatId: chat.id, text: "again" });
    expect(agents).toHaveLength(1);
    expect(agents[0].sent).toEqual(["go", "again"]);
  });

  it("keeps UTF-8 boundaries, rejects malformed and oversized lines and resynchronizes at LF", async () => {
    const { stream, responses } = memoryPeer();
    const wire = Buffer.from(JSON.stringify({ id: "一", method: "import", params: { chats: [imported()] } }) + "\r\n");
    const split = wire.indexOf("一") + 1;
    stream.push(wire.subarray(0, split));
    stream.push(wire.subarray(split));
    stream.push("bad\n\n");
    stream.push(Buffer.alloc(MAX_FRAME_BYTES, 0x61));
    stream.push('x\n{"id":"x","method":"bogus","params":{}}\n{"id":"p","method":"ping"}\n');
    await vi.waitFor(() => expect(responses).toHaveLength(5));
    expect(responses.filter(row => !row.ok)).toMatchObject(Array.from({ length: 3 }, () => ({
      ok: false, error: { code: "invalid_argument" },
    })));
    expect(responses.find(row => row.id === "一")).toMatchObject({ ok: true, result: { imported: [{ id: "one" }] } });
    expect(responses.find(row => row.id === "p")).toMatchObject({ ok: true, result: { pid: process.pid } });
    expect((await call("list")).chats).toHaveLength(1);
  });

  it("preserves complete events and a usable earlier cursor when UTF-8 makes a snapshot exceed 16 MiB", async () => {
    const { chat } = await call("create", { agent: "codex", directory: root });
    const text = "字".repeat(60_000);
    for (let i = 0; i < 95; i++) agents[0].sink.timeline.upsert({ kind: "assistant", id: String(i), text });
    const { stream, responses } = memoryPeer();
    stream.push(JSON.stringify({ id: "big", method: "snapshot", params: { chatId: chat.id } }) + "\n");
    await vi.waitFor(() => expect(responses).toHaveLength(1), { timeout: 5_000 });
    const [reply] = responses;
    if (!reply.ok || !("snapshot" in reply.result)) throw new Error("expected a paged response");
    expect(Buffer.byteLength(JSON.stringify(reply)) + 1).toBeLessThanOrEqual(MAX_FRAME_BYTES);
    const { events, hasEarlier } = reply.result.snapshot;
    expect(hasEarlier).toBe(true);
    expect(events.at(-1)).toEqual({ kind: "assistant", id: "94", text });
    const earlier = await snapshot(chat.id, { beforeEventId: events[0].id });
    expect(earlier.snapshot.events.length + events.length).toBe(95);
    expect(earlier.snapshot.hasEarlier).toBe(false);
  });

  it("leaves regular files intact at an occupied socket path", async () => {
    const socketPath = join(root, "occupied");
    await writeFile(socketPath, "keep me");
    await expect(ChatHostServer.open({ dataDir, socketPath }, deps)).rejects.toThrow(/non-socket/u);
    expect(await readFile(socketPath, "utf8")).toBe("keep me");
  });

  it("binds a private UDS, protects the live listener, and replaces only a dead socket", async ({ skip }) => {
    const socketPath = join(root, "chat.sock");
    await host.close();
    try {
      host = await ChatHostServer.open({ dataDir, socketPath }, deps);
    } catch (error) {
      const cause = error as NodeJS.ErrnoException;
      if (cause.code === "EPERM" && cause.syscall === "listen") {
        skip("Sandbox denies UDS listen. Duplex tests cover RPC and subscriptions.");
        return;
      }
      throw error;
    }
    const socket = await stat(socketPath);
    expect(socket.isSocket()).toBe(true);
    expect(socket.mode & 0o777).toBe(0o600);
    await expect(ChatHostServer.open({ dataDir, socketPath }, deps)).rejects.toThrow(/already listening/u);
    const client = createConnection(socketPath);
    try {
      await once(client, "connect");
      const replies: unknown[] = [];
      let pending = "";
      client.setEncoding("utf8").on("data", chunk => {
        const lines = (pending + chunk).split("\n");
        pending = lines.pop()!;
        for (const line of lines) replies.push(JSON.parse(line));
      });
      client.write('{"id":"1","method":"pi');
      client.write('ng","params":{}}\n{"id":"2","method":"subscribe","params":{}}\n');
      await vi.waitFor(() => expect(replies).toHaveLength(2));
      expect(replies).toContainEqual({ id: "1", ok: true, result: expect.objectContaining({ idleStopMinutes: 0 }) });
      expect(replies).toContainEqual({ id: "2", ok: true, result: { ok: true } });
      await call("import", { chats: [imported()] });
      await vi.waitFor(() => expect(replies).toContainEqual({ event: "chat.summary", data: expect.objectContaining({ id: "one" }) }));
    } finally {
      client.destroy();
      await host.close();
    }
    await expect(stat(socketPath)).rejects.toMatchObject({ code: "ENOENT" });
    const abandoned = join(root, "abandoned.sock");
    host = await ChatHostServer.open({ dataDir, socketPath: abandoned }, deps);
    // Simulate an unclean exit without leaving a process behind. Node unlinks the
    // original listener path on close, leaving the renamed socket without a listener.
    await rename(abandoned, socketPath);
    await host.close();
    expect((await stat(socketPath)).isSocket()).toBe(true);
    host = await ChatHostServer.open({ dataDir, socketPath }, deps);
    expect((await stat(socketPath)).mode & 0o777).toBe(0o600);
  });
});
