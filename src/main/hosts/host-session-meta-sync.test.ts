import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, readdir, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { normalizeActivityAiSummarySettings } from "../../shared/activity";
import { defaultPluginModelSettings } from "../../shared/plugins/plugin-model-settings";
import { ActivityInboxService } from "../activity/ActivityInboxService";
import { ActivityAiSummaryService } from "../activity/activity-ai-summary";
import { SessionTitleService } from "../activity/session-title-service";
import { boundHostSessionMeta, HOST_META_LIMIT, sanitizeHostSessionMeta } from "./host-session-meta";
import {
  HostSessionMetaSync, hostSessionConversationKey, mergeHostSessionMeta, readHostSessionMetaScript,
  writeHostSessionMetaScript, type HostSessionMetaEntryV1, type HostSessionMetaV1, type SessionMetaServices,
} from "./host-session-meta-sync";
import { hostSyncFixture, testHome } from "./host-sync-test-support";

const early = "2026-01-01T00:00:00.000Z";
const middle = "2026-02-01T00:00:00.000Z";
const late = "2026-03-01T00:00:00.000Z";
const key = "codex:native";
const ai: HostSessionMetaEntryV1 = {
  title: "Remote AI title", titleSource: "llm", titleLocked: true,
  summary: "Completed two parts", summarySource: "llm", summaryLanguage: "zh", progress: "2/3", contentHash: "core-hash", updatedAt: middle,
};
const manual: HostSessionMetaEntryV1 = { title: "Manual", titleSource: "custom", titleLocked: true, updatedAt: early };
const doc = (entry: HostSessionMetaEntryV1, hostId = "a"): HostSessionMetaV1 =>
  ({ v: 1, hostId, entries: { [key]: entry }, updatedAt: entry.updatedAt });
const merge = (a: HostSessionMetaEntryV1, b: HostSessionMetaEntryV1) => mergeHostSessionMeta(doc(a), doc(b)).entries[key];

afterEach(() => vi.useRealTimers());

describe("HostSessionMetaV1", () => {
  it("uses native conversation IDs before tmux and daemon names", () => {
    const session = hostSyncFixture().snapshot.hosts[0].sessions[0];
    for (const agentType of ["codex", "claude", "antigravity"]) {
      expect(hostSessionConversationKey({ ...session, agentType, agentSessionID: " sid " })).toBe(agentType + ":sid");
      expect(hostSessionConversationKey({ ...session, agentType, conversationId: "id" })).toBe(agentType + ":id");
    }
    expect(hostSessionConversationKey({ ...session, agentType: "agy" }, "id")).toBe("antigravity:id");
    expect(hostSessionConversationKey(session)).toBe("tmux:pane");
    expect(hostSessionConversationKey({ ...session, provider: "moshi", agentType: "bash" }, "id")).toBe("daemon:pane");
    expect(hostSessionConversationKey(session, "bad\nid")).toBeUndefined();
  });

  it("resolves custom edits and explicit clears by timestamp while merging generated fields independently", () => {
    expect(merge(manual, ai)).toMatchObject({ title: "Manual", summary: ai.summary, progress: ai.progress });
    expect(merge(ai, manual)).toMatchObject({ titleSource: "custom", title: "Manual", contentHash: ai.contentHash });
    const renamed = { ...manual, title: "Phone", updatedAt: middle };
    expect(merge(manual, renamed)).toEqual(renamed);
    expect(merge(renamed, manual)).toEqual(renamed);
    const clear = { titleLocked: false, updatedAt: late };
    expect(merge(renamed, clear)).toEqual(clear);
    expect(merge(clear, renamed)).toEqual(clear);
    expect(merge(renamed, { ...clear, updatedAt: early })).toEqual(renamed);
    expect(merge(renamed, { ...clear, titleSource: "custom" })).not.toHaveProperty("title");
    expect(merge(renamed, { updatedAt: late, archived: true }).title).toBe("Phone");
    expect(merge({ ...clear, updatedAt: early }, ai)).toEqual(ai);
    const mac = doc({ ...manual, readAt: late, updatedAt: late });
    const times = new Map([[key, { title: early, marks: late }]]);
    expect(mergeHostSessionMeta(mac, doc(renamed), times).entries[key]).toMatchObject({ title: "Phone", readAt: late });
  });

  it("prefers an equal-content remote LLM result, otherwise the newer LLM and mark timestamps", () => {
    const local = { ...ai, title: "Local", summary: "Local progress", updatedAt: late };
    expect(merge(local, ai)).toEqual({ ...ai, updatedAt: late });
    expect(merge({ ...local, contentHash: "different" }, ai).title).toBe("Local");
    expect(merge({ ...local, contentHash: "different", updatedAt: early }, ai)).toEqual(ai);
    expect(merge({ ...local, archived: false, archivedAt: early, readAt: late, readEventId: "mac" },
      { ...ai, archived: true, archivedAt: middle, readAt: middle, readEventId: "phone" })).toMatchObject({
      archived: true, archivedAt: middle, readAt: late, readEventId: "mac",
    });
    const after = merge({ updatedAt: early, archived: true, archivedAt: early, readAt: middle, readEventId: "old" },
      { updatedAt: late, archived: false, archivedAt: null, readAt: null, readEventId: null });
    expect(after).toEqual({ updatedAt: late, archived: false, archivedAt: null, readAt: null, readEventId: null });
  });

  it("is deterministic and idempotent, preserves unrelated old entries and never crosses hosts", () => {
    const phone = doc(ai);
    const mac = doc(manual);
    mac.entries["tmux:legacy"] = { archived: true, archivedAt: early, updatedAt: early };
    phone.entries["claude:old"] = { ...manual, updatedAt: "2020-01-01T00:00:00Z" };
    const merged = mergeHostSessionMeta(mac, phone);
    expect(mergeHostSessionMeta(merged, phone)).toEqual(merged);
    expect(mergeHostSessionMeta(mac, merged)).toEqual(merged);
    expect(Object.keys(merged.entries)).toEqual(["claude:old", key, "tmux:legacy"]);
    expect(mac.entries[key]).toEqual(manual);
    expect(phone.entries[key]).toEqual(ai);
    expect(() => mergeHostSessionMeta(mac, doc(ai, "b"))).toThrow("host");
  });

  it("rejects unsafe keys and strips extra data, transcripts and secrets from both directions", () => {
    const input = doc({ ...manual, title: "password: hunter2", progress: "API_KEY=private",
      readEventId: "keychain://private", contentHash: "sk-test-private", summary: "user: private\nassistant: data" });
    Object.assign(input.entries[key], { apiKey: "private", messages: ["private"] });
    input.entries["tmux:sk-secret"] = ai;
    input.entries["daemon:pane"] = { ...ai, summary: "https://user:private@example.com" };
    input.entries["claude:b"] = { ...manual, title: ["-----BEGIN", "OPENSSH PRIVATE KEY-----"].join(" ") };
    const safe = sanitizeHostSessionMeta(input, "a");
    expect(JSON.stringify(safe)).not.toMatch(/hunter2|secret|private|keychain|OPENSSH|messages|assistant:/iu);
    expect(safe.entries[key]).toEqual({ updatedAt: early });
    expect(() => sanitizeHostSessionMeta({ ...input, v: 2 }, "a")).toThrow();
    const opaque = doc({ ...manual, title: "opaque-fixture" });
    expect(sanitizeHostSessionMeta(opaque, "a", ["opaque-fixture"]).entries[key]).toEqual({ updatedAt: early });
  });

  it("only evicts the oldest archived rows under byte pressure and fails closed with too much live data", () => {
    const mac = doc(ai);
    const row = { summary: "中".repeat(512), updatedAt: middle };
    for (let i = 0; i < 1400; i++) mac.entries["tmux:" + i] = row;
    expect(() => boundHostSessionMeta(mac)).toThrow("size limit");
    for (let i = 0; i < 300; i++) {
      mac.entries["tmux:" + i] = { ...row, archived: true, archivedAt: i === 299 ? early : middle };
    }
    const bounded = boundHostSessionMeta(mac);
    expect(Buffer.byteLength(JSON.stringify(bounded))).toBeLessThanOrEqual(HOST_META_LIMIT);
    expect(bounded.entries["tmux:299"]).toBeUndefined();
    expect(bounded.entries["tmux:298"]).toEqual(mac.entries["tmux:298"]);
    expect(bounded.entries[key]).toEqual(ai);
    expect(mac.entries["tmux:299"]).toBeDefined();
  });

  it.skipIf(process.platform === "win32")("atomically replaces complete UTF-8, detects concurrent edits, and rejects symlinks or oversized files", async () => {
    const home = await testHome();
    const path = join(home, ".moshi/state/host-session-meta.json");
    const shell = (script: string, input = "", hash = "missing", size = Buffer.byteLength(input)) =>
      spawnSync("sh", ["-c", script, "meta", String(size), hash], { input, env: { ...process.env, HOME: home }, encoding: "utf8" });
    expect(shell(readHostSessionMetaScript).stdout).toBe("");
    const json = JSON.stringify(doc({ ...manual, title: "标题 $(exit 1)" })) + "\n";
    expect(shell(writeHostSessionMetaScript, json).status).toBe(0);
    expect(shell(readHostSessionMetaScript).stdout).toBe(json);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    const hash = createHash("sha256").update(json).digest("hex");
    expect(shell(writeHostSessionMetaScript, "short", hash, 100).status).not.toBe(0);
    expect(shell(writeHostSessionMetaScript, "{}", "stale").stdout).toBe("changed");
    expect(await readFile(path, "utf8")).toBe(json);
    expect(shell(writeHostSessionMetaScript, "{}", hash).status).toBe(0);
    expect(await readFile(path, "utf8")).toBe("{}");
    expect(await readdir(join(home, ".moshi/state"))).toEqual(["host-session-meta.json"]);
    await writeFile(path, "x".repeat(HOST_META_LIMIT + 1));
    expect(shell(readHostSessionMetaScript).status).not.toBe(0);
    const link = await testHome();
    await symlink(join(home, ".moshi"), join(link, ".moshi"));
    expect(spawnSync("sh", ["-c", readHostSessionMetaScript], { env: { ...process.env, HOME: link } }).status).not.toBe(0);
  });
});

function fixture() {
  vi.useFakeTimers();
  const host = hostSyncFixture();
  const titles = {
    getSnapshot: async () => ({}), peekConversationId: () => "native", hostTitle: vi.fn((): HostSessionMetaEntryV1 | undefined => manual),
    importHostTitle: vi.fn(),
  };
  const services: SessionMetaServices = {
    titles, summaries: { loadCachedSummaries: async () => {}, hostSummary: () => undefined, importHostSummary: vi.fn() },
    inbox: { hostSessionMarks: async () => new Map(), importHostMarks: vi.fn() },
  };
  const sync = new HostSessionMetaSync(host.transport, services);
  onTestFinished(() => sync.dispose());
  const flush = async (id?: string) => { sync.schedule(id); await vi.advanceTimersByTimeAsync(500); };
  return { ...host, sync, flush, titles, services };
}

describe("HostSessionMetaSync", () => {
  it("publishes semantic chat titles by native ID without exporting another host's chats or raw records", async () => {
    const { services, titles, run, flush } = fixture();
    const chat = { id: "c", hostId: "a", agent: "antigravity", agentSessionId: "abc-12345", status: "idle",
      cwd: "/private/path", title: "path-antigravity", createdAt: early, accountId: "private" } as const;
    services.structuredChats = () => [
      chat, { ...chat, id: "other", hostId: "b", agentSessionId: "elsewhere" },
      { ...chat, id: "missing", agentSessionId: undefined },
      { ...chat, id: "manual", agent: "claude", agentSessionId: "other-session", title: "手动命名" },
    ];
    titles.hostTitle.mockImplementation((id?: string) => id === "chat:c"
      ? { ...ai, title: "终端字体渲染交互实现交接梳理" } : undefined);
    await flush("a");
    const raw = run.mock.calls[1][1]!;
    expect(Object.keys(JSON.parse(raw).entries)).toEqual(["antigravity:abc-12345", "claude:other-session"]);
    expect(JSON.parse(raw).entries["antigravity:abc-12345"]).toMatchObject({ title: "终端字体渲染交互实现交接梳理", titleSource: "llm" });
    expect(JSON.parse(raw).entries["claude:other-session"]).toMatchObject({ title: "手动命名", titleSource: "custom" });
    expect(raw).not.toMatch(/private|elsewhere|chat:c|chat:missing/);
  });

  it("imports a host rename into the structured title cache even with no tmux session", async () => {
    const { hostId, snapshot, services, titles, run, flush } = fixture();
    snapshot.hosts[0].sessions = [];
    services.structuredChats = () => [{ id: "local-chat", hostId: "a", agent: "codex", agentSessionId: "native",
      cwd: "/project", title: "project-codex", createdAt: early, status: "stopped" }];
    titles.hostTitle.mockReturnValue(undefined);
    run.mockResolvedValueOnce(JSON.stringify(doc(manual, hostId)));
    await flush("a");
    expect(titles.importHostTitle).toHaveBeenCalledWith("chat:local-chat", expect.objectContaining({ title: "Manual" }), "native");
    expect(run).toHaveBeenCalledOnce();
  });

  it("binds first-use preview events even before inbox threads exist", async () => {
    const { hostId, run, sync, services, titles } = fixture();
    titles.hostTitle.mockReturnValue(undefined);
    run.mockResolvedValue(JSON.stringify(doc(ai, hostId)));
    await sync.prepare("s-a", "native");
    await sync.prepare("s-a", "native", "first-event");
    await sync.prepare("s-a", "native", "first-event");
    expect(run).toHaveBeenCalledTimes(2);
    expect(services.summaries.importHostSummary).toHaveBeenLastCalledWith(
      expect.objectContaining({ sessionId: "s-a", conversationId: "native", eventId: "first-event" }), ai);
  });

  it("still hydrates remote summaries and marks if write-back fails", async () => {
    const { hostId, run, flush, services } = fixture();
    run.mockResolvedValueOnce(JSON.stringify(doc({ ...ai, archived: true, archivedAt: middle }, hostId)))
      .mockRejectedValueOnce(new Error("read-only"));
    await flush("a");
    expect(run).toHaveBeenCalledTimes(2);
    expect(services.summaries.importHostSummary).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "s-a" }),
      expect.objectContaining({ summary: ai.summary, title: "Manual" }));
    expect(services.inbox.importHostMarks).toHaveBeenCalledOnce();
  });

  it("pulls again after a concurrent edit and skips writing when the merged entries already match", async () => {
    const { hostId, run, flush, titles } = fixture();
    const phone = { ...manual, title: "Fresh", updatedAt: late };
    run.mockResolvedValueOnce("").mockResolvedValueOnce("changed").mockResolvedValue(JSON.stringify(doc(phone, hostId)));
    await flush("a");
    expect(run.mock.calls.map(([args]) => args[3])).toEqual(["read-host-session-meta", "write-host-session-meta", "read-host-session-meta"]);
    expect(JSON.parse(run.mock.calls[1][1]!)).toEqual(doc(manual, hostId));
    expect(titles.importHostTitle).toHaveBeenCalledWith("s-a", phone, "native");
    await flush("a");
    expect(run).toHaveBeenCalledTimes(4);
  });

  it("skips edited, disconnected, ambiguous and stale targets while isolating host failures", async () => {
    const { snapshot, flush, run, connect, registry } = fixture();
    snapshot.hosts[0].runtimeState = "disconnected";
    snapshot.hosts[1].host.username = "other";
    await flush();
    expect(connect).not.toHaveBeenCalled();
    snapshot.hosts[0].runtimeState = "online";
    snapshot.hosts[1].host.username = "dev";
    connect.mockRejectedValueOnce(new Error("offline"));
    await flush();
    expect(run).toHaveBeenCalledTimes(2);
    expect(JSON.parse(run.mock.calls[1][1]!).hostId).toBe("1".repeat(32));
    registry.bumpRevision("b");
    snapshot.hosts[1].sessions[0].id = "s-a";
    await flush();
    expect(run).toHaveBeenCalledTimes(3);
    expect(run.mock.calls[2][0][3]).toBe("read-host-session-meta");
  });

  it("coalesces rapid changes and never writes through a disconnected or superseded connection", async () => {
    const { sync, flush, connect, run, snapshot } = fixture();
    let release!: (raw: string) => void;
    run.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    sync.schedule("a");
    await vi.advanceTimersByTimeAsync(400);
    await flush("a");
    await flush("a");
    expect(connect).toHaveBeenCalledOnce();
    snapshot.hosts[0].runtimeState = "disconnected";
    release("");
    await vi.advanceTimersByTimeAsync(500);
    expect(run).toHaveBeenCalledOnce();
    snapshot.hosts[0].runtimeState = "online";
    await flush("a");
    expect(run).toHaveBeenCalledTimes(3);
    sync.schedule();
    sync.dispose();
    await vi.advanceTimersByTimeAsync(500);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("never overwrites malformed, wrong-host or over-limit state", async () => {
    const { run, flush, titles } = fixture();
    for (const raw of ["{", JSON.stringify(doc(manual, "other")), " ".repeat(HOST_META_LIMIT + 1) + JSON.stringify(doc(ai, "0".repeat(32)))]) {
      run.mockResolvedValueOnce(raw);
      await flush("a");
    }
    expect(run).toHaveBeenCalledTimes(3);
    expect(titles.importHostTitle).not.toHaveBeenCalled();
  });

  it("joins first-use probes, hydrates real caches and archives offline, then sends a local unarchive and rename", async () => {
    const { hostId, snapshot, run, transport } = hostSyncFixture();
    const dataDirectory = await testHome();
    const now = () => Date.parse(late);
    const fetchImpl = vi.fn<typeof fetch>();
    let sync: HostSessionMetaSync;
    const prepare = (id: string, conversationId?: string, eventId?: string) => sync.prepare(id, conversationId, eventId);
    const summaries = new ActivityAiSummaryService({
      settingsStore: { get: () => normalizeActivityAiSummarySettings({ enabled: true }), save: vi.fn() },
      pluginModelSettings: () => defaultPluginModelSettings, apiKey: async () => "dummy", fetchImpl, beforeSummarize: prepare,
    });
    const titles = new SessionTitleService({
      now, getSnapshot: () => snapshot, aiSummary: summaries, beforeResolve: prepare,
      readRecord: async ({ sessionId }) => sessionId === "s-a" ? {
        available: true, agentSessionID: "native",
        events: [{ kind: "user", text: "Initial question" }, { kind: "assistant", text: "Latest reply" }],
      } : { available: false },
    });
    const inbox = new ActivityInboxService({
      now, dataDirectory, sources: () => ({ ...snapshot, botRows: [] }), publish: vi.fn(),
      isAiSummaryEnabled: () => true, peekAiSummary: (input) => summaries.peekCached(input),
    });
    sync = new HostSessionMetaSync(transport, { titles, summaries, inbox });
    onTestFinished(() => { titles.dispose(); sync.dispose(); });
    let file = JSON.stringify(doc({
      ...ai, archived: true, archivedAt: middle, readAt: middle, readEventId: "phone-read",
    }, hostId));
    run.mockImplementation(async (argv, stdin) => {
      if (argv[3] === "read-host-session-meta") return file;
      file = stdin!;
      return "";
    });
    titles.observe();
    const input = { sessionId: "s-a", conversationId: "native", language: snapshot.language, eventId: "f:" + early };
    const summary = await summaries.summarize({ ...input, events: [], fallbackText: "Latest reply" });
    expect(summary).toEqual({ title: ai.title, summary: ai.summary, progress: ai.progress });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(titles.peekTitle("s-a")).toBe(ai.title);
    expect(titles.peekConversationId("s-a")).toBe("native");
    const item = (await inbox.snapshot()).items.find((item) => item.sessionId === "s-a")!;
    expect(item).toMatchObject({ archived: true, unread: false, summaryText: ai.summary, summaryTitle: ai.title });
    expect(run).toHaveBeenCalledOnce();
    await inbox.desktopAction({ action: "unarchive", items: [{ threadKey: item.threadKey, eventId: item.eventId }] });
    await titles.setCustomTitle("s-a", "Mac title");
    sync.reconnect("a");
    await sync.prepare("s-a", "native");
    expect(JSON.parse(file)).toMatchObject({ v: 1, hostId, entries: { [key]: {
      titleSource: "custom", title: "Mac title", archived: false, archivedAt: null, summary: ai.summary, readEventId: "phone-read",
    } } });
    expect(file).not.toMatch(/private transcript|Latest reply|Initial question|s-b/u);
    expect(run.mock.calls[2][0].join(" ")).not.toContain("Mac title");
    sync.reconnect("a");
    await sync.prepare("s-a", "native");
    expect(run).toHaveBeenCalledTimes(4);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
