import { afterEach, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, stat, readFile, unlink, writeFile } from "node:fs/promises";
import { generateKeyPairSync } from "node:crypto";
import { EventEmitter } from "node:events";
import { connect } from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApplePush, MobileNotifications, apnsConfig, type MobileNotificationsOptions, type PushRegistration, type PushSendOptions } from "./mobile-notifications";
import { createMobileNotificationPrefsHandlers, MobileNotificationPrefsStore, normalizeMobileNotificationPrefs } from "./mobile-notification-prefs";
import type { AppSnapshot, SessionRecord } from "../../shared/contracts";
import type { NeedsYouRow } from "../../shared/needs-you";
import type { SessionSubagent } from "../../shared/subagent-roster";

vi.mock("node:http2", () => ({ connect: vi.fn() }));

const directories: string[] = [];
const services: MobileNotifications[] = [];
afterEach(async () => {
  services.splice(0).forEach((service) => service.stop());
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs();
  await Promise.all(directories.splice(0).map((p) => rm(p, { recursive: true, force: true })));
});
const registration = { bundle: "com.misterraindrop.moshi.ios.dev", sandbox: true, sessionID: "s", hostID: "h",
  token: "a".repeat(64), kind: "alert", macFingerprint: "b".repeat(64) };
const subagent = (state: SessionSubagent["state"]): SessionSubagent => ({ id: "child", source: "hook-subagent", state, updatedAtMs: 1_000 });
async function fixture(agentType?: string, options?: MobileNotificationsOptions) {
  const directory = await mkdtemp(join(tmpdir(), "moshi-push-")); directories.push(directory);
  let state = "idle", online = true, now = 1_000_000;
  let attentionType: SessionRecord["attentionType"];
  let subagents: SessionRecord["subagents"];
  let hookState: SessionRecord["hookState"];
  const sent: unknown[] = [];
  const snapshot = () => ({ hosts: [{ host: { id: "h" }, runtimeState: online ? "online" : "offline",
    sessions: [{ id: "s", runtimeState: state, displayName: "fixture", agentType, attentionType, subagents, hookState }, { id: "s2", runtimeState: state, displayName: "fixture 2" }] }] }) as AppSnapshot;
  const service = new MobileNotifications(directory, snapshot, { async send(_, value) { sent.push(value); return 200; } }, () => now, options);
  services.push(service);
  return { service, sent, directory, snapshot, state: (s: string) => { state = s; }, online: (v: boolean) => { online = v; },
    now: () => now, advance: (n: number) => { now += n; }, attention: (type: SessionRecord["attentionType"]) => { attentionType = type; },
    subagents: (children: SessionSubagent[]) => { subagents = children; },
    stopEvent: (seq: number) => { state = "idle"; hookState = { paneId: "pane-1", state: "idle", seq, event: "Stop" }; } };
}
it("alerts once for completed turns and approval, but never treats a disconnect as completion", async () => {
  const f = await fixture();
  await f.service.register("phone", registration);
  await f.service.tick(); expect(f.sent).toHaveLength(0);
  f.state("working"); await f.service.tick(); expect(f.sent).toHaveLength(0);
  f.state("idle"); await f.service.tick(); f.advance(8_000); await f.service.tick(); expect(f.sent).toHaveLength(1);
  f.state("working"); await f.service.tick();
  f.online(false); await f.service.tick(); expect(f.sent).toHaveLength(1);
  f.online(true); f.state("waiting"); await f.service.tick(); await f.service.tick(); expect(f.sent).toHaveLength(2);
  expect(f.sent[1]).toEqual({ aps: { alert: { title: "fixture", body: "需要你确认" }, sound: "default", "thread-id": "s" },
    sessionID: "s", hostID: "h", macFingerprint: registration.macFingerprint });
  if (process.platform !== "win32") expect((await stat(join(f.directory, "mobile-push.json"))).mode & 0o777).toBe(0o600);
  await f.service.revoke("phone"); f.state("idle"); await f.service.tick(); expect(f.sent).toHaveLength(2);
});

it.each([
  { parent: "idle", child: "working" },
  { parent: "completed", child: "working" },
  { parent: "unknown", child: "working" },
  { parent: "idle", child: "waiting" },
] as const)("keeps a $parent parent active while its child is $child, then settles once", async ({ parent, child }) => {
  const f = await fixture();
  await f.service.register("phone", { ...registration, kind: "activity" });
  await f.service.register("phone", registration);
  f.state("working"); await f.service.tick();
  f.state(parent); f.subagents([subagent(child)]); await f.service.tick();
  f.advance(30_001); await f.service.tick();
  const working = { aps: { event: "update", "content-state": { state: "working", status: "正在处理" } } };
  expect(f.sent).toMatchObject([working, working]);

  const finished = parent === "unknown" ? "idle" : parent;
  f.state(finished); f.subagents([subagent("done")]); await f.service.tick();
  f.advance(7_999); await f.service.tick();
  expect(f.sent).toHaveLength(2);
  f.advance(1); await f.service.tick(); await f.service.tick();
  expect(f.sent.slice(2)).toMatchObject([
    { aps: { event: "update", "content-state": { state: finished, status: "本轮已结束" } } },
    { aps: { alert: { body: "本轮已结束" } } },
  ]);
});

it.each(["parent resumes", "child starts"])("restarts the settle window when the %s during a transient idle period", async (scenario) => {
  const f = await fixture();
  await f.service.register("phone", { ...registration, kind: "activity" });
  await f.service.register("phone", registration);
  f.state("working"); await f.service.tick();
  f.state("idle"); await f.service.tick();
  f.advance(7_999);
  if (scenario === "parent resumes") f.state("working");
  else f.subagents([subagent("working")]);
  await f.service.tick();
  f.advance(1); await f.service.tick();
  expect(f.sent).toMatchObject([{ aps: { event: "update", "content-state": { state: "working" } } }]);

  f.state("idle"); f.subagents([]); await f.service.tick();
  f.advance(7_999); await f.service.tick();
  expect(f.sent).toHaveLength(1);
  f.advance(1); await f.service.tick(); await f.service.tick();
  expect(f.sent.slice(1)).toMatchObject([
    { aps: { event: "update", "content-state": { state: "idle", status: "本轮已结束" } } },
    { aps: { alert: { body: "本轮已结束" } } },
  ]);
});

it("alerts for approval immediately while canceling a pending completion", async () => {
  const f = await fixture();
  await f.service.register("phone", registration);
  f.state("working"); await f.service.tick();
  f.state("idle"); await f.service.tick();
  expect(f.sent).toEqual([]);
  f.state("waiting"); f.attention("permission"); f.subagents([subagent("waiting")]);
  await f.service.tick();
  expect(f.sent).toMatchObject([{ aps: { alert: { body: "需要你确认" } } }]);
  f.advance(8_000); await f.service.tick();
  expect(f.sent).toHaveLength(1);
});

it("keeps the Live Activity working while delivering a waiting parent's alert", async () => {
  const f = await fixture();
  await f.service.register("phone", { ...registration, kind: "activity" });
  await f.service.register("phone", registration);
  f.state("waiting"); f.attention("permission"); f.subagents([subagent("working")]);
  await f.service.tick();
  expect(f.sent).toMatchObject([
    { aps: { event: "update", "content-state": { state: "working" } } },
    { aps: { alert: { body: "需要你确认" } } },
  ]);
});

it("observes resumption between APNs ticks and wakes for the new settle deadline", async () => {
  vi.useFakeTimers();
  let changed!: () => void;
  const off = vi.fn();
  const f = await fixture(undefined, { subscribeSessionChanges(notify) { changed = notify; return off; } });
  const tick = vi.spyOn(f.service, "tick");
  await f.service.start();
  await f.service.register("phone", registration);
  f.state("working"); await f.service.tick();
  f.stopEvent(2); await f.service.tick();

  f.advance(4_000); await vi.advanceTimersByTimeAsync(4_000);
  f.state("working"); changed();
  f.stopEvent(2); changed();
  await vi.advanceTimersByTimeAsync(0);
  f.advance(4_000); await vi.advanceTimersByTimeAsync(4_000);
  expect(f.sent).toEqual([]);
  f.advance(4_000); await vi.advanceTimersByTimeAsync(4_000);
  await Promise.all(tick.mock.results.map(({ value }) => value));
  expect(f.sent).toMatchObject([{ aps: { alert: { body: "本轮已结束" } } }]);

  f.service.stop();
  expect(off).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("settles from the newer Stop when a whole turn happened between polls", async () => {
  const f = await fixture();
  await f.service.register("phone", registration);
  f.state("working"); await f.service.tick();
  f.stopEvent(2); await f.service.tick();
  f.advance(8_000);
  f.stopEvent(4); await f.service.tick();
  f.advance(7_999); await f.service.tick();
  expect(f.sent).toEqual([]);
  f.advance(1); await f.service.tick(); await f.service.tick();
  expect(f.sent).toMatchObject([{ aps: { alert: { body: "本轮已结束" } } }]);
});

it("clears the custom completion settle window when stopped", async () => {
  const f = await fixture(undefined, { completionDebounceMs: 100 });
  await f.service.register("phone", registration);
  f.state("working"); await f.service.tick();
  f.state("idle"); await f.service.tick();
  f.advance(99); await f.service.tick();
  expect(f.sent).toEqual([]);

  f.service.stop();
  f.advance(1); await f.service.tick();
  f.advance(99); await f.service.tick();
  expect(f.sent).toEqual([]);
  f.advance(1); await f.service.tick(); await f.service.tick();
  expect(f.sent).toMatchObject([{ aps: { alert: { body: "本轮已结束" } } }]);
});

it("checks quiet hours again when the completion settles and consumes a muted completion", async () => {
  let date = new Date(2026, 11, 12, 22, 59);
  const prefs = normalizeMobileNotificationPrefs({ quietHoursEnabled: true });
  const f = await fixture(undefined, { getNotificationPrefs: () => prefs, now: () => date });
  await f.service.register("phone", registration);
  f.state("working"); await f.service.tick();
  f.state("idle"); await f.service.tick();
  date = new Date(2026, 11, 12, 23);
  f.advance(8_000); await f.service.tick();
  date = new Date(2026, 11, 13, 8);
  await f.service.tick();
  expect(f.sent).toEqual([]);
});

it("uses saved preferences immediately and does not replay muted completions", async () => {
  let date = new Date(2026, 11, 12, 23);
  let store: MobileNotificationPrefsStore;
  const f = await fixture(undefined, { getNotificationPrefs: () => store.get(), now: () => date });
  store = new MobileNotificationPrefsStore(f.directory);
  const handlers = createMobileNotificationPrefsHandlers(store);
  await f.service.register("phone", registration);

  f.state("working"); await f.service.tick();
  await handlers.save({ ...store.get(), quietHoursEnabled: true });
  f.state("idle"); await f.service.tick();
  date = new Date(2026, 11, 13, 8);
  await f.service.tick();
  expect(f.sent).toEqual([]);

  await handlers.save({ ...store.get(), quietHoursEnabled: false, notifyCompleted: false });
  f.state("working"); await f.service.tick();
  f.state("idle"); await f.service.tick();
  await handlers.save({ ...store.get(), notifyCompleted: true });
  await f.service.tick();
  expect(f.sent).toEqual([]);

  f.state("working"); await f.service.tick();
  f.state("idle"); await f.service.tick(); f.advance(8_000); await f.service.tick();
  expect(f.sent).toMatchObject([{ aps: { alert: { title: "fixture", body: "本轮已结束" } } }]);
});

it("gates selected-session bell and long-command alerts, and recognizes explicit completion", async () => {
  let date = new Date(2026, 11, 12, 23);
  let prefs = normalizeMobileNotificationPrefs({ quietHoursEnabled: true, notifyBell: true, notifyLongCommand: true });
  const f = await fixture(undefined, { getNotificationPrefs: () => prefs, now: () => date });
  await f.service.register("phone", registration);

  await f.service.notifyTerminal("h", "s", "bell");
  await f.service.notifyTerminal("h", "s", "long-command");
  expect(f.sent).toEqual([]);

  date = new Date(2026, 11, 13, 8);
  prefs = { ...prefs, notifyBell: false };
  await f.service.notifyTerminal("h", "s", "bell");
  await f.service.notifyTerminal("h", "s2", "long-command");
  await f.service.notifyTerminal("h", "s", "long-command");
  f.state("working"); await f.service.tick();
  f.state("completed"); await f.service.tick(); f.advance(8_000); await f.service.tick();
  expect(f.sent).toMatchObject([
    { aps: { alert: { body: "长命令执行结束" } }, sessionID: "s", hostID: "h" },
    { aps: { alert: { body: "本轮已结束" } }, sessionID: "s", hostID: "h" },
  ]);
});

it("keeps muted legacy approvals eligible and still updates Live Activities and resolves delivered alerts silently", async () => {
  const prefs = normalizeMobileNotificationPrefs({ quietHoursEnabled: true, allowApprovalsDuringQuietHours: false });
  const f = await fixture(undefined, { getNotificationPrefs: () => prefs, now: () => new Date(2026, 11, 12, 23) });
  await f.service.register("phone", { ...registration, kind: "activity" });
  await f.service.register("phone", registration);
  f.state("waiting"); await f.service.tick();
  expect(f.sent).toMatchObject([{ aps: { event: "update", "content-state": { state: "waiting" } } }]);

  prefs.allowApprovalsDuringQuietHours = true;
  prefs.notifyApproval = false;
  await f.service.tick();
  expect(f.sent).toHaveLength(1);
  prefs.notifyApproval = true;
  await f.service.tick(); await f.service.tick();
  expect(f.sent).toHaveLength(2);
  expect(f.sent[1]).toMatchObject({ aps: { alert: { body: "需要你确认" } } });

  prefs.notifyApproval = false;
  f.state("working"); await f.service.tick();
  expect(f.sent.slice(2)).toMatchObject([
    { aps: { event: "update", "content-state": { state: "working" } } },
    { aps: { "content-available": 1, badge: 0 }, resolvedNeedsYouKeys: ["session:h:s"] },
  ]);
});

it.each(["plan", "question"] as const)("silences a session waiting on a %s during quiet hours", async (attention) => {
  const prefs = normalizeMobileNotificationPrefs({ quietHoursEnabled: true });
  const f = await fixture(undefined, { getNotificationPrefs: () => prefs, now: () => new Date(2026, 11, 12, 23) });
  await f.service.register("phone", registration);
  f.attention(attention);
  f.state("waiting"); await f.service.tick();
  expect(f.sent).toEqual([]);
  prefs.quietHoursEnabled = false;
  await f.service.tick(); await f.service.tick();
  expect(f.sent).toHaveLength(1);
});

it("rewrites the registrations file only when a tick changed them", async () => {
  const f = await fixture();
  const file = join(f.directory, "mobile-push.json");
  await f.service.register("phone", registration);
  await f.service.tick();
  await unlink(file);
  await f.service.tick(); await f.service.tick();
  await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
  f.state("working"); await f.service.tick();
  expect(JSON.parse(await readFile(file, "utf8"))[0].state).toBe("working");
  await unlink(file);
  f.advance(31 * 86_400_000); await f.service.tick();
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual([]);
});
it("retries a failed registration write on the next unchanged tick", async () => {
  const f = await fixture();
  const file = join(f.directory, "mobile-push.json");
  await f.service.register("phone", registration);
  await f.service.tick();
  const temp = `${file}.tmp`;
  await mkdir(temp); // Force the atomic replacement to fail while keeping the previous file intact.
  f.state("working");
  await expect(f.service.tick()).rejects.toThrow();
  expect(JSON.parse(await readFile(file, "utf8"))[0].state).toBe("idle");
  await rm(temp, { recursive: true });
  await f.service.tick(); // No additional state change: the pending write still needs a retry.
  expect(JSON.parse(await readFile(file, "utf8"))[0].state).toBe("working");
});
it("refreshes live activity stale dates on a bounded heartbeat and expires registrations", async () => {
  const f = await fixture();
  await f.service.register("phone", { ...registration, kind: "activity" });
  await f.service.tick(); await f.service.tick(); expect(f.sent).toHaveLength(1);
  expect(f.sent[0]).toMatchObject({ aps: { event: "update", "stale-date": 1045 } });
  f.advance(30_001); await f.service.tick(); expect(f.sent).toHaveLength(2);
  f.advance(8 * 3_600_000); await f.service.tick(); expect(f.sent).toHaveLength(2);
});
it("rejects unconfigured pushes and invalid registrations", async () => {
  const f = await fixture();
  expect(apnsConfig({})).toBeUndefined();
  expect(apnsConfig({ MOSHI_APNS_KEY_PATH: "/test.p8", MOSHI_APNS_KEY_ID: "ABCDEFGHIJ", MOSHI_APNS_TEAM_ID: "0123456789" })).toBeDefined();
  const empty = new MobileNotifications(f.directory, () => ({ hosts: [] }) as unknown as AppSnapshot);
  expect(empty.status().configured).toBe(false);
  await expect(empty.register("phone", registration)).rejects.toThrow();
  await expect(f.service.register("phone", { ...registration, bundle: "other.app" })).rejects.toThrow();
  await expect(f.service.register("phone", { ...registration, sessionID: "other" })).rejects.toThrow();
});

it.each(["ELO_APNS_TOPICS", "MOSHI_APNS_TOPICS"])("accepts dev3 and explicit topics from %s", async (variable) => {
  vi.stubEnv("ELO_APNS_TOPICS", undefined);
  vi.stubEnv("MOSHI_APNS_TOPICS", undefined);
  vi.stubEnv(variable, "org.example.elo, org.example.elo.preview");
  const f = await fixture();
  for (const bundle of ["com.misterraindrop.moshi.ios.dev3", "org.example.elo", "org.example.elo.preview"]) {
    await expect(f.service.register("phone", { ...registration, bundle })).resolves.toEqual({ registered: true });
  }
  await expect(f.service.register("phone", { ...registration, bundle: "org.example.elo.other" })).rejects.toThrow("通知注册信息无效");
});

it("uses the same configured APNs topics when registering and restoring", async () => {
  const bundle = "org.example.elo";
  const f = await fixture(undefined, { topics: [bundle] });
  await f.service.register("phone", { ...registration, bundle });
  const sender = { send: vi.fn(async () => 200) };
  const rejected = new MobileNotifications(f.directory, f.snapshot, sender, () => 1_000_000, { topics: [] });
  const allowed = new MobileNotifications(f.directory, f.snapshot, sender, () => 1_000_000, { topics: [bundle] });
  services.push(rejected, allowed);
  f.state("waiting");
  await rejected.start(); await rejected.tick();
  expect(sender.send).not.toHaveBeenCalled();
  await allowed.start(); await allowed.tick();
  expect(sender.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ bundle }), expect.anything(), undefined);
});

it.each([
  { language: "en", working: "Working", waiting: "Needs your approval" },
  { language: "zh-CN", working: "正在处理", waiting: "需要你确认" },
] as const)("localizes Live Activities and approval alerts in $language", async ({ language, working, waiting }) => {
  const f = await fixture(undefined, { language });
  await f.service.register("phone", { ...registration, kind: "activity" });
  await f.service.register("phone", registration);
  f.state("working"); await f.service.tick();
  f.state("waiting"); await f.service.tick();
  expect(f.sent[0]).toMatchObject({ aps: { "content-state": { status: working } } });
  expect(f.sent[1]).toMatchObject({ aps: { "content-state": { status: waiting } } });
  expect(f.sent[2]).toMatchObject({ aps: { alert: { body: waiting } } });
});
it("replaces the previous session registration and does not trust client delivery state", async () => {
  const f = await fixture();
  await f.service.register("phone", { ...registration, token: "c".repeat(64), state: "waiting", sentAt: Number.MAX_SAFE_INTEGER });
  f.state("waiting"); await f.service.tick(); expect(f.sent).toHaveLength(1);
  await f.service.register("phone", { ...registration, sessionID: "s2" });
  const stored = JSON.parse(await readFile(join(f.directory, "mobile-push.json"), "utf8"));
  expect(stored).toHaveLength(1);
  expect(stored[0].token).toBe(registration.token);
  expect(stored[0].sessionID).toBe("s2");
  expect(stored[0].state).toBeUndefined();
});
it("does not send queued registrations after their owner was revoked during an in-flight push", async () => {
  const f = await fixture();
  let release!: () => void;
  let started!: () => void;
  const entered = new Promise<void>((resolve) => { started = resolve; });
  let count = 0;
  const service = new MobileNotifications(f.directory, () => ({ hosts: [{ host: { id: "h" }, runtimeState: "online",
    sessions: [{ id: "s", runtimeState: "waiting" }] }] }) as AppSnapshot, { async send() {
      count += 1; started(); await new Promise<void>((resolve) => { release = resolve; }); return 200;
    } });
  await service.register("phone", registration);
  await service.register("phone", { ...registration, kind: "activity" });
  const tick = service.tick(); await entered;
  await service.revoke("phone"); release(); await tick;
  expect(count).toBe(1);
  expect(JSON.parse(await readFile(join(f.directory, "mobile-push.json"), "utf8"))).toEqual([]);
});


it("never sends hookless Agent turn alerts, and labels live activity as unknown", async () => {
  const f = await fixture("kiro");
  await f.service.register("phone", registration);
  f.state("working"); await f.service.tick();
  f.state("waiting"); await f.service.tick();
  f.state("idle"); await f.service.tick();
  expect(f.sent).toEqual([]);
  await f.service.register("phone", { ...registration, kind: "activity" });
  await f.service.tick();
  expect(f.sent[0]).toMatchObject({ aps: { "content-state": { state: "unknown", status: "状态未知" } } });
});

const unifiedRegistration = { bundle: registration.bundle, sandbox: true, token: registration.token,
  kind: "bot_needs_you", macFingerprint: registration.macFingerprint };
const approval: NeedsYouRow = { key: "approval:a1", kind: "approval", approval: true, title: "检查部署", detail: "允许运行部署？",
  at: 10, botName: "部署助手", conversationId: "c1", executionId: "e1", approvalId: "a1", itemUid: "i1", hostId: "h", sessionId: "s" };
const question: NeedsYouRow = { key: "question:e2", kind: "question", approval: false, title: "选择环境", detail: "部署到哪里？",
  at: 20, conversationId: "c1", executionId: "e2" };
const sessionCard: NeedsYouRow = { key: "session:h:s", kind: "session", approval: false, title: "fixture", detail: "等回答",
  at: 30, hostId: "h", sessionId: "s" };

async function needsFixture(initial: NeedsYouRow[] = [], options?: MobileNotificationsOptions) {
  const base = await fixture();
  let rows = initial;
  let result = 200;
  const sent: Array<{ target: PushRegistration; payload: unknown; options?: PushSendOptions }> = [];
  const needsYou = vi.fn(() => rows);
  const sender = { send: vi.fn(async (target: PushRegistration, payload: unknown, options?: PushSendOptions) => {
    sent.push({ target, payload, options }); return result;
  }) };
  base.state("waiting");
  const snapshot = base.snapshot;
  const service = new MobileNotifications(base.directory, snapshot, sender, base.now,
    options ? { ...options, needsYou } : needsYou);
  services.push(service);
  const stored = async () => JSON.parse(await readFile(join(base.directory, "mobile-push.json"), "utf8")) as PushRegistration[];
  return { service, sent, sender, needsYou, directory: base.directory, snapshot, stored, state: base.state, online: base.online, advance: base.advance,
    rows: (next: NeedsYouRow[]) => { rows = next; }, result: (status: number) => { result = status; } };
}

it("applies the approval exception to unified alerts and only sends questions that still need an answer after quiet hours", async () => {
  let date = new Date(2026, 11, 12, 14);
  const prefs = normalizeMobileNotificationPrefs({
    notifyCompleted: false, quietHoursEnabled: true, quietStartMinutes: 780, quietEndMinutes: 900,
  });
  const resolved = { ...question, key: "question:e3" };
  const f = await needsFixture([approval, question, resolved], { getNotificationPrefs: () => prefs, now: () => date });
  await f.service.register("phone", unifiedRegistration);
  await f.service.tick(); await f.service.tick();
  expect(f.sent.map(({ payload }) => payload)).toEqual([
    expect.objectContaining({ needsYou: expect.objectContaining({ key: approval.key }) }),
  ]);
  expect(Object.keys((await f.stored())[0].notifiedKeys!)).toEqual([approval.key]);

  f.rows([approval, question]);
  await f.service.tick();
  date = new Date(2026, 11, 12, 15);
  await f.service.tick(); await f.service.tick();
  expect(f.sent).toHaveLength(2);
  expect(f.sent[1].payload).toMatchObject({ needsYou: { key: question.key } });
});

it("uses the linked card's approval status for the selected session alert during quiet hours", async () => {
  const prefs = normalizeMobileNotificationPrefs({ quietHoursEnabled: true });
  const f = await needsFixture([sessionCard], {
    getNotificationPrefs: () => prefs, now: () => new Date(2026, 11, 12, 23),
  });
  await f.service.register("phone", registration);
  await f.service.register("phone", unifiedRegistration);
  await f.service.tick();
  expect(f.sent).toEqual([]);
  expect((await f.stored()).every((record) => !record.notifiedKeys)).toBe(true);

  f.rows([{ ...sessionCard, approval: true }]);
  await f.service.tick(); await f.service.tick();
  expect(f.sent).toHaveLength(1);
  expect(f.sent[0]).toMatchObject({
    target: { kind: "alert" },
    payload: { aps: { category: "BOT_APPROVAL" }, needsYou: { key: sessionCard.key } },
  });
});

it("accepts a Mac-wide subscription without a session, validates fields and deduplicates per device", async () => {
  const f = await needsFixture();
  const service = new MobileNotifications(f.directory, () => ({ hosts: [] }) as unknown as AppSnapshot, f.sender, () => 1_000_000);
  await service.register("phone", { ...unifiedRegistration, notifiedKeys: { [approval.key]: { at: 1, kind: "approval" } } });
  await service.register("phone", { ...unifiedRegistration, token: "c".repeat(64) });
  await service.register("other-phone", unifiedRegistration);
  expect(await f.stored()).toMatchObject([
    { deviceID: "phone", kind: "bot_needs_you", token: "c".repeat(64), expiresAt: 1_000_000 + 30 * 86_400_000 },
    { deviceID: "other-phone", kind: "bot_needs_you" },
  ]);
  expect((await f.stored())[0].notifiedKeys).toBeUndefined();
  for (const invalid of [{ bundle: "other.app" }, { token: "invalid" }, { macFingerprint: "A".repeat(64) },
    { sandbox: "true" }, { kind: "other" }, { hostID: 42 }, { sessionID: [] }]) {
    await expect(service.register("phone", { ...unifiedRegistration, ...invalid })).rejects.toThrow("通知注册信息无效");
  }
  await expect(service.register(42 as unknown as string, unifiedRegistration)).rejects.toThrow();
  await expect(service.register("phone", registration)).rejects.toThrow("通知关联会话不存在");
});

it("delivers every card kind with precise targets, total badge and stable distinct collapse IDs", async () => {
  const rows: NeedsYouRow[] = [approval, { ...approval, key: "approval:a2", approvalId: "a2" }, question,
    { ...question, key: "plan:e3", kind: "plan" }, { ...question, key: "choice:e4", kind: "choice" },
    { ...question, key: "item:i5", kind: "item", itemUid: "i5" },
    { ...question, key: "session:h:s", kind: "session", hostId: "h", sessionId: "s" }];
  const f = await needsFixture(rows);
  await f.service.register("phone", unifiedRegistration);
  await f.service.tick(); await f.service.tick();
  expect(f.sent).toHaveLength(rows.length);
  expect(f.sent[0]).toMatchObject({ payload: {
    aps: { alert: { title: "部署助手", body: "允许运行部署？" }, sound: "default", badge: rows.length, "thread-id": "c1", category: "BOT_APPROVAL" },
    needsYou: { key: approval.key, kind: "approval", conversationId: "c1", executionId: "e1", approvalId: "a1", itemUid: "i1", hostId: "h", sessionId: "s" },
    macFingerprint: registration.macFingerprint,
  } });
  expect(f.sent[2]).toMatchObject({ payload: { aps: { alert: { title: question.title }, category: "BOT_NEEDS_YOU" } } });
  const ids = f.sent.map((send) => send.options!.collapseId!);
  expect(new Set(ids).size).toBe(rows.length);
  expect(ids.every((id) => Buffer.byteLength(id) <= 64)).toBe(true);
  f.rows([...rows, { ...question, key: "question:e6" }]); await f.service.tick();
  expect(f.sent).toHaveLength(rows.length + 1);
});

it("persists receipts across restarts and token refreshes, expires after 30 days and reads legacy records", async () => {
  const f = await needsFixture([approval]);
  await f.service.register("phone", unifiedRegistration); await f.service.tick();
  await f.service.register("phone", { ...unifiedRegistration, token: "c".repeat(64), notifiedKeys: {} });
  await f.service.tick(); expect(f.sent).toHaveLength(1);
  const records = await f.stored();
  expect(records[0].notifiedKeys).toEqual({ [approval.key]: { at: 1_000_000, kind: "approval", fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/u) } });
  records.push({ ...registration, kind: "alert", deviceID: "legacy", expiresAt: 2_000_000 } as PushRegistration);
  await writeFile(join(f.directory, "mobile-push.json"), JSON.stringify(records));
  let now = 1_000_000;
  const restarted = new MobileNotifications(f.directory, () => ({ hosts: [] }) as unknown as AppSnapshot, f.sender, () => now, f.needsYou);
  services.push(restarted); await restarted.start();
  await restarted.tick(); expect(f.sent).toHaveLength(1);
  expect(await f.stored()).toHaveLength(2);
  now += 31 * 86_400_000; await restarted.tick();
  expect(await f.stored()).toEqual([]);
});

it.each(["bot_needs_you", "alert"] as const)("notifies consecutive questions with the same execution key for %s subscriptions", async (kind) => {
  const first = { ...question, hostId: "h", sessionId: "s" };
  const f = await needsFixture([first]);
  await f.service.register("phone", kind === "alert" ? registration : unifiedRegistration);
  await f.service.tick(); await f.service.tick();
  const fingerprint = (await f.stored())[0].notifiedKeys![question.key].fingerprint;
  expect(f.sent).toHaveLength(1);
  const second = { ...first, title: "确认版本", detail: "部署哪个版本？", at: first.at + 1 };
  f.rows([second]); await f.service.tick(); await f.service.tick();
  expect(f.sent).toHaveLength(2);
  expect(f.sent[0].payload).toMatchObject({ aps: { alert: { body: first.detail } } });
  expect(f.sent[1].payload).toMatchObject({ aps: { alert: { title: second.title, body: second.detail } }, needsYou: { key: "question:e2", executionId: "e2" } });
  expect(f.sent[1].options?.collapseId).toBe(f.sent[0].options?.collapseId);
  expect((await f.stored())[0].notifiedKeys![question.key].fingerprint).not.toBe(fingerprint);
});

it("retries changed card content until APNs accepts it without overwriting the previous receipt", async () => {
  const f = await needsFixture([question]);
  await f.service.register("phone", unifiedRegistration); await f.service.tick();
  const previous = (await f.stored())[0].notifiedKeys![question.key];
  f.rows([{ ...question, detail: "请再确认一次" }]);
  f.result(503); await f.service.tick();
  expect((await f.stored())[0].notifiedKeys![question.key]).toEqual(previous);
  f.result(200); await f.service.tick(); await f.service.tick();
  expect(f.sent).toHaveLength(3);
  expect((await f.stored())[0].notifiedKeys![question.key].fingerprint).not.toBe(previous.fingerprint);
});

it("adopts persisted receipts without fingerprints and still notifies later questions on that key", async () => {
  const f = await needsFixture([question]);
  await f.service.register("phone", unifiedRegistration); await f.service.tick();
  const records = await f.stored();
  delete records[0].notifiedKeys![question.key].fingerprint;
  await writeFile(join(f.directory, "mobile-push.json"), JSON.stringify(records));
  const restarted = new MobileNotifications(f.directory, f.snapshot, f.sender, () => 1_000_000, f.needsYou);
  services.push(restarted); await restarted.start(); await restarted.tick();
  expect(f.sent).toHaveLength(1);
  expect((await f.stored())[0].notifiedKeys![question.key].fingerprint).toMatch(/^[a-f0-9]{64}$/u);
  f.rows([{ ...question, detail: "下一个问题" }]); await restarted.tick();
  expect(f.sent).toHaveLength(2);
});

it("silently invalidates resolved cards with the remaining badge and retries failed invalidations", async () => {
  const f = await needsFixture([approval, question]);
  await f.service.register("phone", unifiedRegistration); await f.service.tick();
  f.rows([question]); f.result(503); await f.service.tick();
  expect((await f.stored())[0].notifiedKeys).toHaveProperty(approval.key);
  f.result(200); await f.service.tick(); await f.service.tick();
  expect(f.sent).toHaveLength(4);
  expect(f.sent[3]).toMatchObject({ options: { pushType: "background" }, payload: {
    aps: { "content-available": 1, badge: 1 }, resolvedNeedsYouKeys: [approval.key], macFingerprint: registration.macFingerprint,
  } });
  expect(f.sent[3].payload).not.toHaveProperty("aps.alert");
  expect((await f.stored())[0].notifiedKeys).toEqual({ [question.key]: { at: 1_000_000, kind: "question", fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/u) } });
  f.rows([]); await f.service.tick();
  expect(f.sent.at(-1)).toMatchObject({ payload: { aps: { badge: 0 }, resolvedNeedsYouKeys: [question.key] } });
  f.rows([approval]); await f.service.tick();
  expect(f.sent.at(-1)?.options?.collapseId).toBe(f.sent[0].options?.collapseId);
});

it("batches resolved keys by serialized UTF-8 bytes and retries only rejected batches", async () => {
  const cards = Array.from({ length: 80 }, (_, i) => ({ ...question, key: `question:${i}-${'确认"\\'.repeat(25)}` }));
  const f = await needsFixture([...cards, approval]);
  await f.service.register("phone", unifiedRegistration); await f.service.tick();
  const send = f.sender.send.mockClear();
  send.mockImplementation(async (_, payload) => {
    if (Buffer.byteLength(JSON.stringify(payload), "utf8") >= 3_500) return 413;
    return send.mock.calls.length === 2 ? 503 : 200;
  });
  f.rows([approval]); await f.service.tick();
  const batches = send.mock.calls.map(([, payload, options]) => {
    expect(Buffer.byteLength(JSON.stringify(payload), "utf8")).toBeLessThan(3_500);
    expect(payload).toMatchObject({ aps: { badge: 1, "content-available": 1 }, macFingerprint: registration.macFingerprint });
    expect(options?.pushType).toBe("background");
    return (payload as { resolvedNeedsYouKeys: string[] }).resolvedNeedsYouKeys;
  });
  expect(batches.length).toBeGreaterThan(2);
  expect(batches.flat().sort()).toEqual(cards.map((card) => card.key).sort());
  expect(new Set(send.mock.calls.map(([, , options]) => options?.collapseId)).size).toBe(batches.length);
  expect(Object.keys((await f.stored())[0].notifiedKeys!).sort()).toEqual([...batches[1], approval.key].sort());
  const rejected = send.mock.calls[1];
  await f.service.tick(); await f.service.tick();
  expect(send.mock.calls.slice(batches.length)).toEqual([rejected]);
  expect(Object.keys((await f.stored())[0].notifiedKeys!)).toEqual([approval.key]);
});

it("splits a 413 response and retains individual keys that cannot be delivered", async () => {
  const oversized = { ...question, key: `item:${"项".repeat(1_200)}`, kind: "item" as const };
  const f = await needsFixture([question, approval, oversized]);
  await f.service.register("phone", unifiedRegistration); await f.service.tick();
  const attempts: string[][] = [];
  let rejectQuestion = true;
  f.sender.send.mockImplementation(async (_, value) => {
    const { resolvedNeedsYouKeys: keys } = value as { resolvedNeedsYouKeys: string[] };
    attempts.push(keys);
    return keys.length > 1 || (rejectQuestion && keys[0] === question.key) ? 413 : 200;
  });
  f.rows([]); await f.service.tick();
  expect(attempts).toEqual([[approval.key, question.key], [approval.key], [question.key]]);
  expect(Object.keys((await f.stored())[0].notifiedKeys!).sort()).toEqual([oversized.key, question.key]);
  rejectQuestion = false; await f.service.tick(); await f.service.tick();
  expect(attempts.slice(3)).toEqual([[question.key]]);
  expect(Object.keys((await f.stored())[0].notifiedKeys!)).toEqual([oversized.key]);
});

it.each([400, 403, 410])("drops unified registrations after APNs %i on either delivery or invalidation", async (status) => {
  for (const resolving of [false, true]) {
    const f = await needsFixture([approval, question]);
    await f.service.register("phone", unifiedRegistration);
    if (resolving) { await f.service.tick(); f.rows([]); }
    f.result(status); await f.service.tick();
    expect(await f.stored()).toEqual([]);
    expect(f.sent).toHaveLength(resolving ? 3 : 1);
  }
});

it("retries transient failures without replaying successful cards", async () => {
  const f = await needsFixture([approval, question]);
  await f.service.register("phone", unifiedRegistration);
  f.sender.send.mockRejectedValueOnce(new Error("offline"));
  await f.service.tick();
  expect(Object.keys((await f.stored())[0].notifiedKeys!)).toEqual([question.key]);
  await f.service.tick(); await f.service.tick();
  expect(f.sent.map((send) => send.payload)).toEqual([
    expect.objectContaining({ needsYou: expect.objectContaining({ key: question.key }) }),
    expect.objectContaining({ needsYou: expect.objectContaining({ key: approval.key }) }),
  ]);
});

it("enriches session alerts and invalidates them without duplicating unified session cards", async () => {
  const row: NeedsYouRow = { ...approval, key: "session:h:s", kind: "session" };
  const f = await needsFixture([row, question]);
  await f.service.register("phone", unifiedRegistration); await f.service.register("phone", registration);
  await f.service.tick(); await f.service.tick();
  expect(f.sent).toHaveLength(2);
  expect(f.sent[1]).toMatchObject({ target: { kind: "alert" }, payload: {
    sessionID: "s", hostID: "h", needsYou: { key: row.key, hostId: "h", sessionId: "s" }, aps: { badge: 2 },
  } });
  // When only the terminal changes, four-argument callers still invalidate their terminal card.
  const legacy = await fixture(); await legacy.service.register("phone", registration);
  legacy.state("waiting"); await legacy.service.tick(); legacy.state("working"); await legacy.service.tick();
  expect(legacy.sent[1]).toMatchObject({ aps: { "content-available": 1, badge: 0 }, resolvedNeedsYouKeys: ["session:h:s"] });
});

it("lets the unified subscription own Bot cards linked to the selected terminal", async () => {
  const f = await needsFixture([approval]);
  await f.service.register("phone", registration); await f.service.register("phone", unifiedRegistration);
  await f.service.tick(); await f.service.tick();
  expect(f.sent).toHaveLength(1);
  expect(f.sent[0]).toMatchObject({ target: { kind: "bot_needs_you" }, payload: { needsYou: { approvalId: "a1" } } });
  f.rows([]); await f.service.tick(); await f.service.tick();
  expect(f.sent).toHaveLength(2);
  expect(f.sent[1]).toMatchObject({ payload: { resolvedNeedsYouKeys: [approval.key] } });
});

it.each([{ scenario: "an empty list", cards: [] }, { scenario: "a linked Bot approval", cards: [approval] }])(
  "sends an ordinary session completion with $scenario in Needs You", async ({ cards }) => {
    const f = await needsFixture(cards);
    await f.service.register("phone", registration);
    f.state("working"); await f.service.tick();
    f.state("idle"); await f.service.tick(); f.advance(8_000); await f.service.tick(); await f.service.tick();
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0].payload).toEqual({ aps: { alert: { title: "fixture", body: "本轮已结束" }, sound: "default", "thread-id": "s" },
      sessionID: "s", hostID: "h", macFingerprint: registration.macFingerprint });
    expect(f.sent[0].options?.collapseId).toBeUndefined();
    expect((await f.stored())[0].notifiedKeys).toBeUndefined();
  });

it.each(["alert", "bot_needs_you"])("keeps one receipt as a waiting card moves from %s to a new owner", async (first) => {
  const f = await needsFixture([sessionCard]);
  const registrations = first === "alert" ? [registration, unifiedRegistration] : [unifiedRegistration, registration];
  await f.service.register("phone", registrations[0]); await f.service.tick();
  await f.service.register("phone", registrations[1]); await f.service.tick();
  await f.service.register("phone", { ...registration, token: "c".repeat(64), sandbox: false }); await f.service.tick();
  // The unified registration takes over the original session when the phone selects another.
  await f.service.register("phone", { ...registration, sessionID: "s2" }); await f.service.tick();
  expect(f.sent).toHaveLength(1);
  f.rows([{ ...sessionCard, detail: "另一个问题" }]); await f.service.tick(); await f.service.tick();
  expect(f.sent).toHaveLength(2);
  expect(f.sent[1]).toMatchObject({ target: { kind: "bot_needs_you" }, payload: { aps: { alert: { body: "另一个问题" } } } });
  f.rows([]); f.state("working"); await f.service.tick(); await f.service.tick();
  expect(f.sent).toHaveLength(3);
  expect(f.sent[2].payload).toMatchObject({ resolvedNeedsYouKeys: [sessionCard.key] });
  f.rows([sessionCard]); f.state("waiting"); await f.service.tick();
  expect(f.sent).toHaveLength(4);
});

it.each([
  { field: "device", deviceID: "tablet", input: registration },
  { field: "bundle", deviceID: "phone", input: { ...registration, bundle: "com.misterraindrop.moshi.ios" } },
  { field: "Mac", deviceID: "phone", input: { ...registration, macFingerprint: "d".repeat(64) } },
])("delivers the same waiting card independently for a different $field", async ({ deviceID, input }) => {
  const f = await needsFixture([sessionCard]);
  await f.service.register("phone", unifiedRegistration); await f.service.tick();
  await f.service.register(deviceID, input); await f.service.tick(); await f.service.tick();
  expect(f.sent).toHaveLength(2);
  expect(f.sent[1]).toMatchObject({ target: { deviceID, bundle: input.bundle, macFingerprint: input.macFingerprint },
    payload: { needsYou: { key: sessionCard.key } } });
});

it.each([false, true])("reconciles older receipts on restart when the unified route has expired=%s", async (expired) => {
  const f = await needsFixture([sessionCard, approval]);
  await f.service.register("phone", unifiedRegistration); await f.service.tick();
  const [unified] = await f.stored();
  const receipts = unified.notifiedKeys!;
  await writeFile(join(f.directory, "mobile-push.json"), JSON.stringify([
    { ...unified, expiresAt: expired ? 1_000_000 : unified.expiresAt, notifiedKeys: { [sessionCard.key]: receipts[sessionCard.key] } },
    { ...registration, deviceID: unified.deviceID, expiresAt: unified.expiresAt, notifiedKeys: { [approval.key]: receipts[approval.key] } },
  ]));
  await f.service.start(); await f.service.tick();
  expect(f.sent).toHaveLength(2);
  f.rows([]); f.state("idle"); await f.service.tick();
  expect(f.sent).toHaveLength(3);
  expect(f.sent[2].payload).toMatchObject({ resolvedNeedsYouKeys: [approval.key, sessionCard.key] });
  expect((await f.stored()).map((record) => record.notifiedKeys)).toEqual(expired ? [{}] : [{}, {}]);
});

it("carries an accepted waiting alert through an in-flight token refresh", async () => {
  const f = await needsFixture([sessionCard]);
  await f.service.register("phone", registration);
  let accept!: (status: number) => void;
  const pending = new Promise<number>((resolve) => { accept = resolve; });
  f.sender.send.mockImplementationOnce(() => pending);
  const tick = f.service.tick();
  await vi.waitFor(() => expect(f.sender.send).toHaveBeenCalledTimes(1));
  await f.service.register("phone", { ...registration, token: "c".repeat(64) });
  accept(200); await tick; await f.service.tick();
  expect(f.sender.send).toHaveBeenCalledTimes(1);
  expect((await f.stored())[0].notifiedKeys?.[sessionCard.key]?.fingerprint).toBeDefined();
});

it("invalidates a terminal card from the authoritative list even if the terminal snapshot still says waiting", async () => {
  const row: NeedsYouRow = { ...question, key: "session:h:s", kind: "session", hostId: "h", sessionId: "s" };
  const f = await needsFixture([row]);
  await f.service.register("phone", registration); await f.service.tick();
  f.rows([]); await f.service.tick(); await f.service.tick();
  expect(f.sent).toHaveLength(2);
  expect(f.sent[1]).toMatchObject({ payload: { aps: { "content-available": 1, badge: 0 }, resolvedNeedsYouKeys: [row.key] } });
});

it("keeps a terminal card through disconnects until its resolution is known", async () => {
  const f = await fixture();
  await f.service.register("phone", registration);
  f.state("waiting"); await f.service.tick();
  f.online(false); await f.service.tick();
  expect(f.sent).toHaveLength(1);
  f.online(true); f.state("working"); await f.service.tick();
  expect(f.sent[1]).toMatchObject({ aps: { "content-available": 1 }, resolvedNeedsYouKeys: ["session:h:s"] });
});

it.each(["alert", "bot_needs_you"])("keeps %s terminal receipts while offline or unknown with an empty Needs You list", async (kind) => {
  const item: NeedsYouRow = { ...question, kind: "item", key: "item:i1", itemUid: "i1" };
  const f = await needsFixture([sessionCard, item]);
  await f.service.register("phone", kind === "alert" ? registration : unifiedRegistration);
  await f.service.tick();
  const deliveries = f.sent.length;
  const receipt = (await f.stored())[0].notifiedKeys![sessionCard.key];
  f.rows([]); f.online(false); await f.service.tick();
  f.online(true); f.state("unknown"); await f.service.tick();
  expect(f.sent.slice(deliveries).map((send) => send.payload)).toEqual(kind === "alert" ? [] : [
    expect.objectContaining({ resolvedNeedsYouKeys: [item.key] }),
  ]);
  const retained = (await f.stored())[0].notifiedKeys!;
  expect(Object.keys(retained)).toEqual([sessionCard.key]);
  expect(retained[sessionCard.key]).toMatchObject(receipt);
  await f.service.start();
  f.state("waiting"); await f.service.tick();
  f.rows([sessionCard]); await f.service.tick();
  expect(f.sent).toHaveLength(kind === "alert" ? 1 : 3);
  f.rows([]); f.state(kind === "alert" ? "idle" : "working"); await f.service.tick();
  expect(f.sent.at(-1)?.payload).toMatchObject({ resolvedNeedsYouKeys: [sessionCard.key] });
  expect((await f.stored())[0].notifiedKeys).toEqual({});
});

it("does not invalidate a Bot card while the authoritative list still contains it", async () => {
  const f = await needsFixture([approval]);
  const base = await fixture();
  let state = "waiting";
  const service = new MobileNotifications(base.directory, () => ({ hosts: [{ host: { id: "h" }, runtimeState: "online",
    sessions: [{ id: "s", runtimeState: state }] }] }) as AppSnapshot, f.sender, Date.now, f.needsYou);
  await service.register("phone", registration); await service.tick();
  state = "working"; await service.tick();
  expect(f.sent).toHaveLength(1);
  f.rows([]); await service.tick();
  expect(f.sent[1]).toMatchObject({ payload: { resolvedNeedsYouKeys: [approval.key] } });
});

it("stops queued unified card sends when the device is revoked during delivery", async () => {
  const f = await needsFixture([approval, question]);
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  f.sender.send.mockImplementationOnce(async () => { entered(); await new Promise<void>((resolve) => { release = resolve; }); return 200; });
  await f.service.register("phone", unifiedRegistration);
  const tick = f.service.tick(); await started;
  await f.service.revoke("phone"); release(); await tick;
  expect(f.sender.send).toHaveBeenCalledTimes(1);
  expect(await f.stored()).toEqual([]);
});

it("does not replay persisted unified cards when the provider is temporarily absent", async () => {
  const f = await needsFixture([approval]);
  await f.service.register("phone", unifiedRegistration); await f.service.tick();
  const legacy = new MobileNotifications(f.directory, f.snapshot, f.sender, () => 1_000_000);
  services.push(legacy); await legacy.start(); await legacy.tick();
  expect(f.sent).toHaveLength(1);
  expect((await f.stored())[0].notifiedKeys).toHaveProperty(approval.key);
});

it("skips subscriptions and snapshots without APNs even with a persisted push registration", async () => {
  const f = await needsFixture();
  await f.service.register("phone", unifiedRegistration);
  const subscribeNeedsYou = vi.fn(() => vi.fn());
  const snapshot = vi.fn(f.snapshot);
  const service = new MobileNotifications(f.directory, snapshot, undefined, () => 1_000_000, { needsYou: f.needsYou, subscribeNeedsYou });
  services.push(service); await service.start(); await service.tick();
  expect(subscribeNeedsYou).not.toHaveBeenCalled();
  expect(snapshot).not.toHaveBeenCalled(); expect(f.needsYou).not.toHaveBeenCalled();
});

it("subscribes from the first active alert or unified registration through the last revocation, expiry or APNs rejection", async () => {
  const f = await needsFixture([sessionCard]);
  const off = vi.fn(), subscribeNeedsYou = vi.fn(() => off);
  const snapshot = vi.fn(f.snapshot);
  let now = 1_000_000;
  const service = new MobileNotifications(f.directory, snapshot, f.sender, () => now, { needsYou: f.needsYou, subscribeNeedsYou });
  services.push(service); await service.start(); await service.tick();
  expect(snapshot).not.toHaveBeenCalled();
  await service.register("watch", { ...registration, kind: "activity" }); await service.tick();
  expect(subscribeNeedsYou).not.toHaveBeenCalled(); expect(f.needsYou).not.toHaveBeenCalled();
  await service.register("phone", registration);
  expect(subscribeNeedsYou).toHaveBeenCalledTimes(1);
  await service.register("other", unifiedRegistration);
  await service.revoke("phone"); expect(off).not.toHaveBeenCalled();
  await service.revoke("other"); expect(off).toHaveBeenCalledTimes(1);
  await service.tick(); expect(f.needsYou).not.toHaveBeenCalled();
  await service.register("phone", unifiedRegistration);
  expect(subscribeNeedsYou).toHaveBeenCalledTimes(2);
  now += 31 * 86_400_000; snapshot.mockClear(); await service.tick();
  expect(off).toHaveBeenCalledTimes(2); expect(snapshot).not.toHaveBeenCalled(); expect(f.needsYou).not.toHaveBeenCalled();
  await service.register("phone", registration);
  expect(subscribeNeedsYou).toHaveBeenCalledTimes(3);
  f.result(410); await service.tick(); expect(off).toHaveBeenCalledTimes(3);
  expect(await f.stored()).toEqual([]);
  service.stop(); expect(off).toHaveBeenCalledTimes(3);
});

it("coalesces immediate change events and unsubscribes on stop", async () => {
  const f = await needsFixture();
  vi.useFakeTimers();
  let notify!: () => void;
  const off = vi.fn();
  const service = new MobileNotifications(f.directory, f.snapshot, f.sender, () => 1_000_000, {
    needsYou: f.needsYou, subscribeNeedsYou(listener) { notify = listener; return off; },
  });
  await f.service.register("phone", unifiedRegistration);
  services.push(service); await service.start();
  const tick = vi.spyOn(service, "tick").mockResolvedValue(undefined);
  notify(); notify(); service.notifyNeedsYouNow();
  expect(tick).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(0); expect(tick).toHaveBeenCalledTimes(1);
  notify(); service.stop(); await vi.advanceTimersByTimeAsync(5_000);
  expect(tick).toHaveBeenCalledTimes(1); expect(off).toHaveBeenCalledTimes(1);
});

it("reruns immediately for a resolution during an in-flight send and respects revocation", async () => {
  const f = await needsFixture([approval, question]);
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const original = f.sender.send.getMockImplementation()!;
  f.sender.send.mockImplementationOnce(async (...args) => { entered(); await new Promise<void>((resolve) => { release = resolve; }); return original(...args); });
  await f.service.register("phone", unifiedRegistration);
  const tick = f.service.tick(); await started;
  f.rows([]); f.service.notifyNeedsYouNow(); f.service.notifyNeedsYouNow(); release(); await tick;
  await vi.waitFor(() => expect(f.sent.at(-1)).toMatchObject({ payload: { resolvedNeedsYouKeys: [approval.key, question.key] } }));
  await vi.waitFor(async () => expect((await f.stored())[0].notifiedKeys).toEqual({}));
  await f.service.revoke("phone"); f.rows([approval]); await f.service.tick();
  expect(await f.stored()).toEqual([]);
});

it("sends APNs alert, background and live-activity transport headers with per-send overrides", async () => {
  const f = await needsFixture();
  const keyPath = join(f.directory, "test.p8");
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  await writeFile(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }));
  const requests: Array<Record<string, unknown>> = [];
  vi.mocked(connect).mockImplementation(() => {
    const connection = new EventEmitter();
    return Object.assign(connection, { destroy: vi.fn(), close: vi.fn(), request: (headers: Record<string, unknown>) => {
      requests.push(headers);
      const stream = new EventEmitter();
      return Object.assign(stream, { end: () => queueMicrotask(() => { stream.emit("response", { ":status": 200 }); stream.emit("end"); }) });
    } }) as unknown as ReturnType<typeof connect>;
  });
  const push = new ApplePush({ keyPath, keyID: "ABCDEFGHIJ", teamID: "0123456789" });
  const target: PushRegistration = { ...unifiedRegistration, kind: "bot_needs_you", deviceID: "phone", expiresAt: 2_000_000 };
  await expect(push.send(target, {}, { collapseId: "card-a" })).resolves.toBe(200);
  await push.send(target, { aps: { "content-available": 1 } }, { pushType: "background", collapseId: "resolved-a" });
  await push.send({ ...target, kind: "activity", sessionID: "s" }, {});
  expect(requests).toMatchObject([
    { "apns-topic": registration.bundle, "apns-push-type": "alert", "apns-priority": "10", "apns-collapse-id": "card-a" },
    { "apns-topic": registration.bundle, "apns-push-type": "background", "apns-priority": "5", "apns-collapse-id": "resolved-a" },
    { "apns-topic": `${registration.bundle}.push-type.liveactivity`, "apns-push-type": "liveactivity", "apns-priority": "10", "apns-collapse-id": "session-s" },
  ]);
});
