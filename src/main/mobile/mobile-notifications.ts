import { createHash, createPrivateKey, sign } from "node:crypto";
import { connect } from "node:http2";
import { readFile, writeFile, rename, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_AGENT_COMPLETION_DEBOUNCE_MS, agentNotificationEvent } from "../../shared/activity";
import type { AppSnapshot, Language, SessionRecord } from "../../shared/contracts";
import { t } from "../../shared/i18n";
import type { NeedsYouRow } from "../../shared/needs-you";
import { unknownTurnCopy, withoutGuessedTurnState } from "../../shared/session-turn-state";
import { subagentAggregateState } from "../../shared/subagent-roster";
import { shouldDeliverMobileNotification, type MobileNotificationKind, type MobileNotificationPrefs } from "./mobile-notification-prefs";

interface DeliveryReceipt {
  at: number;
  kind: string;
  fingerprint?: string;
  awaitingTerminalState?: boolean;
}

interface PendingCompletion {
  since: number;
  eventId?: string;
}

export interface PushRegistration {
  deviceID: string; bundle: string; sandbox: boolean; sessionID?: string; hostID?: string;
  token: string; kind: "activity" | "alert" | "bot_needs_you"; expiresAt: number; state?: string; sentAt?: number; macFingerprint: string;
  notifiedKeys?: Record<string, DeliveryReceipt>;
}
export interface PushSendOptions { collapseId?: string; pushType?: "background" }
export interface MobileNotificationsOptions {
  language?: Language;
  getLanguage?: () => Language;
  getNotificationPrefs?: () => MobileNotificationPrefs;
  now?: () => Date;
  completionDebounceMs?: number;
  /** Additional bundle identifiers for explicitly authorized builds. */
  topics?: readonly string[];
  isAuthorized?: (deviceID: string) => boolean;
  needsYou?: () => readonly NeedsYouRow[];
  /** For example, (notify) => mobileBots.onNeedsYouChanged(notify). */
  subscribeNeedsYou?: (notify: () => void) => () => void;
  subscribeSessionChanges?: (notify: () => void) => () => void;
}
const defaultAPNsTopics = ["", ".dev", ".dev2", ".dev3"].map((suffix) => `com.misterraindrop.moshi.ios${suffix}`);
export interface APNsConfig { keyPath: string; keyID: string; teamID: string }
export function apnsConfig(env: NodeJS.ProcessEnv = process.env): APNsConfig | undefined {
  const keyPath = env.MOSHI_APNS_KEY_PATH, keyID = env.MOSHI_APNS_KEY_ID, teamID = env.MOSHI_APNS_TEAM_ID;
  return keyPath && /^[A-Z0-9]{10}$/u.test(keyID ?? "") && /^[A-Z0-9]{10}$/u.test(teamID ?? "")
    ? { keyPath, keyID: keyID!, teamID: teamID! } : undefined;
}
export class ApplePush {
  private jwt?: { value: string; at: number };
  constructor(private config: APNsConfig) {}
  async send(target: PushRegistration, payload: unknown, options: PushSendOptions = {}): Promise<number> {
    const now = Math.floor(Date.now() / 1000);
    if (!this.jwt || now - this.jwt.at > 1_200) {
      const header = Buffer.from(JSON.stringify({ alg: "ES256", kid: this.config.keyID })).toString("base64url");
      const body = Buffer.from(JSON.stringify({ iss: this.config.teamID, iat: now })).toString("base64url");
      const key = createPrivateKey(await readFile(this.config.keyPath));
      const signature = sign("sha256", Buffer.from(`${header}.${body}`), { key, dsaEncoding: "ieee-p1363" }).toString("base64url");
      this.jwt = { value: `${header}.${body}.${signature}`, at: now };
    }
    const jwt = this.jwt.value;
    return new Promise((resolve, reject) => {
      const connection = connect(target.sandbox ? "https://api.sandbox.push.apple.com" : "https://api.push.apple.com");
      const timer = setTimeout(() => { connection.destroy(); reject(new Error("APNs timeout")); }, 10_000);
      connection.once("error", (error) => { clearTimeout(timer); reject(error); });
      const stream = connection.request({
        ":method": "POST", ":path": `/3/device/${target.token}`, authorization: `bearer ${jwt}`,
        "apns-topic": target.bundle + (target.kind === "activity" ? ".push-type.liveactivity" : ""),
        "apns-push-type": options.pushType ?? (target.kind === "activity" ? "liveactivity" : "alert"),
        "apns-priority": options.pushType === "background" ? "5" : "10",
        "apns-expiration": String(now + 300), "apns-collapse-id": options.collapseId ?? `session-${target.sessionID}`.slice(0, 64),
      });
      let status = 500;
      stream.on("response", (headers) => { status = Number(headers[":status"]) || 500; });
      stream.on("data", () => {}); // Do not log device tokens or private payloads.
      stream.on("error", (error) => { clearTimeout(timer); connection.destroy(); reject(error); });
      stream.on("end", () => { clearTimeout(timer); connection.close(); resolve(status); });
      stream.end(JSON.stringify(payload));
    });
  }
}

/** APNs sends happen on the Mac even while the phone is suspended. No mobile
 * background polling or phantom task-completion state is needed. */
export class MobileNotifications {
  private records: PushRegistration[] = [];
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  private writing = Promise.resolve();
  private dirty = false;
  private revision = 0;
  private immediate?: ReturnType<typeof setTimeout>;
  private completionWake?: ReturnType<typeof setTimeout>;
  private pendingCompletions = new WeakMap<PushRegistration, PendingCompletion>();
  private readonly completionDebounceMs: number;
  private pushGeneration = 0;
  private rerun = false;
  private unsubscribeNeedsYou?: () => void;
  private unsubscribeSessions?: () => void;
  private readonly options: MobileNotificationsOptions;
  private readonly topics: ReadonlySet<string>;
  constructor(private directory: string, private snapshot: () => AppSnapshot,
    private sender?: { send(target: PushRegistration, payload: unknown, options?: PushSendOptions): Promise<number> }, private now = Date.now,
    options: MobileNotificationsOptions | (() => readonly NeedsYouRow[]) = {}) {
    this.options = typeof options === "function" ? { needsYou: options } : options;
    this.completionDebounceMs = this.options.completionDebounceMs ?? DEFAULT_AGENT_COMPLETION_DEBOUNCE_MS;
    const configured = this.options.topics ?? (process.env.ELO_APNS_TOPICS ?? process.env.MOSHI_APNS_TOPICS ?? "").split(/[,\s]+/u);
    this.topics = new Set([...defaultAPNsTopics, ...configured.map((topic) => topic.trim()).filter((topic) =>
      /^(?:[a-z0-9-]+\.)+[a-z0-9-]+$/iu.test(topic))]);
  }
  async start() {
    this.stop();
    const generation = this.pushGeneration;
    try {
      const data = JSON.parse(await readFile(join(this.directory, "mobile-push.json"), "utf8"));
      if (Array.isArray(data)) {
        const stored: PushRegistration[] = data.filter((r) => valid(r, this.topics));
        // A legacy receipt can live on a sibling that expired while the Mac was stopped.
        for (const r of stored) {
          if (r.notifiedKeys) linkReceipts(r, stored);
        }
        this.records = stored.filter((r) => r.expiresAt > this.now());
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.records = []; }
    if (!this.sender || generation !== this.pushGeneration) return;
    this.timer = setInterval(() => this.update(), 5_000); this.timer.unref();
    this.syncSubscriptions();
  }
  stop() {
    this.pushGeneration++;
    clearInterval(this.timer); this.timer = undefined;
    clearTimeout(this.immediate); this.immediate = undefined; this.rerun = false;
    clearTimeout(this.completionWake); this.completionWake = undefined;
    this.pendingCompletions = new WeakMap();
    this.unsubscribeNeedsYou?.(); this.unsubscribeNeedsYou = undefined;
    this.unsubscribeSessions?.(); this.unsubscribeSessions = undefined;
  }
  private syncSubscriptions() {
    const now = this.now();
    if (this.timer && this.sender && this.records.some((r) => r.kind !== "activity" && r.expiresAt > now)) {
      this.unsubscribeNeedsYou ??= this.options.subscribeNeedsYou?.(() => this.notifyNeedsYouNow());
    } else {
      this.unsubscribeNeedsYou?.(); this.unsubscribeNeedsYou = undefined;
    }
    if (this.timer && this.records.some((r) => r.kind !== "bot_needs_you" && r.expiresAt > now)) {
      this.unsubscribeSessions ??= this.options.subscribeSessionChanges?.(() => {
        const sessions = onlineSessions(this.snapshot());
        for (const r of this.records) {
          const pending = this.pendingCompletions.get(r);
          if (!pending) continue;
          const session = sessions.get(`session:${r.hostID}:${r.sessionID}`);
          const state = sessionPushState(r, session);
          if ((state !== "idle" && state !== "completed") || pending.eventId !== (session && agentNotificationEvent(session)?.id)) {
            this.pendingCompletions.delete(r);
          }
        }
        this.notifyNeedsYouNow();
      });
    } else {
      this.unsubscribeSessions?.(); this.unsubscribeSessions = undefined;
    }
  }
  /** Coalesce synchronous changes, and never lose a change arriving during an APNs request. */
  notifyNeedsYouNow(): void {
    if (this.running) { this.rerun = true; return; }
    if (this.immediate) return;
    this.immediate = setTimeout(() => { this.immediate = undefined; this.update(); }, 0);
    this.immediate.unref();
  }
  private update() {
    void this.tick().catch((error: unknown) => {
      console.warn("Mobile push registration update failed:", error instanceof Error ? error.message : "unknown error");
    });
  }
  status() { return { configured: !!this.sender, provider: "APNs" }; }
  async revoke(deviceID?: string) {
    this.records = deviceID ? this.records.filter((r) => r.deviceID !== deviceID) : [];
    this.syncSubscriptions();
    await this.save();
  }
  async revokeFingerprint(macFingerprint: string) {
    this.records = this.records.filter((record) => record.macFingerprint !== macFingerprint);
    this.syncSubscriptions();
    await this.save();
  }
  async register(deviceID: string, input: Record<string, unknown>) {
    if (!this.sender) throw new Error("Mac 尚未配置 APNs 推送密钥，锁屏后台更新暂不可用。");
    const r = { deviceID, bundle: input.bundle, sandbox: input.sandbox, sessionID: input.sessionID, hostID: input.hostID,
      token: input.token, kind: input.kind, macFingerprint: input.macFingerprint,
      expiresAt: this.now() + (input.kind === "activity" ? 8 * 3_600_000 : 30 * 86_400_000) } as PushRegistration;
    if (!valid(r, this.topics)) throw new Error("通知注册信息无效");
    if (r.kind !== "bot_needs_you" && !this.snapshot().hosts.some((h) => h.host.id === r.hostID && h.sessions.some((s) => s.id === r.sessionID))) throw new Error("通知关联会话不存在");
    const own = this.records.filter((x) => x.deviceID === deviceID && x.expiresAt > this.now());
    if (own.length >= 20 && !own.some((x) => x.token === r.token)) throw new Error("通知会话过多，请关闭不用的锁屏状态");
    linkReceipts(r, own);
    // The phone follows one selected session. Stop notifying older sessions.
    this.records = this.records.filter((x) => x.expiresAt > this.now() && !(x.deviceID === deviceID && x.kind === r.kind));
    this.records.push(r);
    this.syncSubscriptions();
    await this.save();
    return { registered: true };
  }
  async tick() {
    if (this.running || !this.sender) return;
    clearTimeout(this.immediate); this.immediate = undefined;
    this.running = true;
    const generation = this.pushGeneration;
    const now = this.now();
    try {
      // Written only when this tick changed something: most ticks send nothing and change nothing.
      const before = JSON.stringify(this.records);
      this.records = this.records.filter((r) => r.expiresAt > now);
      this.syncSubscriptions();
      if (this.records.length) await this.pushUpdates(now, generation);
      if (JSON.stringify(this.records) !== before || this.dirty) await this.save();
    } finally {
      this.running = false;
      if (this.timer && generation === this.pushGeneration) this.scheduleCompletionWake(now);
      if (this.rerun) { this.rerun = false; this.notifyNeedsYouNow(); }
    }
  }
  private scheduleCompletionWake(tickStartedAt: number) {
    clearTimeout(this.completionWake); this.completionWake = undefined;
    const now = this.now();
    let next = Infinity;
    for (const r of this.records) {
      const pending = this.pendingCompletions.get(r);
      if (!pending) continue;
      const due = pending.since + this.completionDebounceMs;
      if (due > tickStartedAt && due < r.expiresAt) next = Math.min(next, due);
    }
    if (Number.isFinite(next)) {
      this.completionWake = setTimeout(() => { this.completionWake = undefined; this.update(); }, Math.max(0, next - now));
      this.completionWake.unref();
    }
  }
  private async pushUpdates(now: number, generation: number) {
    const sessions = onlineSessions(this.snapshot());
    const rows = this.records.some((r) => r.kind !== "activity") ? this.options.needsYou?.() : undefined;
    const currentKeys = rows && new Set(rows.map((row) => row.key));
    const isResolved = (key: string, receipt: DeliveryReceipt) => {
      const listed = currentKeys?.has(key);
      if (!key.startsWith("session:")) return currentKeys !== undefined && !listed;
      const state = sessions.get(key)?.runtimeState;
      if (state === "working" || state === "idle" || (state === "waiting" && listed)) {
        delete receipt.awaitingTerminalState;
        return !listed;
      }
      // The list can supersede an online waiting card. After an outage, its absence alone cannot resolve it.
      if (state === "waiting") return currentKeys !== undefined && !receipt.awaitingTerminalState;
      receipt.awaitingTerminalState = true;
      return false;
    };
    const checked = new Set<NonNullable<PushRegistration["notifiedKeys"]>>();
    for (const r of [...this.records]) {
      if (generation !== this.pushGeneration || this.rerun) return;
      if (!this.records.includes(r)) continue;
      const session = sessions.get(`session:${r.hostID}:${r.sessionID}`);
      if (r.notifiedKeys && !checked.has(r.notifiedKeys) && (r.kind === "alert" || (r.kind === "bot_needs_you" && rows))) {
        checked.add(r.notifiedKeys);
        await this.invalidate(r, isResolved, rows?.length ?? Number(session?.runtimeState === "waiting"));
        if (generation !== this.pushGeneration || this.rerun) return;
        if (!this.records.includes(r)) continue;
      }
      if (r.kind === "bot_needs_you") {
        if (rows) await this.pushNeedsYou(r, rows, now);
      } else await this.pushSession(r, session, rows, now);
    }
  }
  private async pushSession(r: PushRegistration, session: SessionRecord | undefined, rows: readonly NeedsYouRow[] | undefined, now: number) {
    const state = sessionPushState(r, session);
    const previous = r.state;
    const language = this.options.getLanguage?.() ?? this.options.language ?? "zh-CN";
    const completed = (state === "idle" || state === "completed") && (previous === "working" || previous === "waiting");
    const deliverCompletion = completed && (r.kind === "activity" || this.allowsAlert("completed"));
    if (deliverCompletion) {
      // A newer Stop can reveal a turn that started and finished between polls.
      const eventId = session && agentNotificationEvent(session)?.id;
      let pending = this.pendingCompletions.get(r);
      if (!pending || pending.eventId !== eventId) {
        pending = { since: now, eventId };
        this.pendingCompletions.set(r, pending);
      }
      if (now - pending.since < this.completionDebounceMs) return;
    } else {
      this.pendingCompletions.delete(r);
    }
    const statusName = state === "working" || state === "waiting" ? state
      : completed || state === "completed" ? "completed" : state === "idle" ? "idle" : "offline";
    const status = state === "unknown" ? unknownTurnCopy[language].label
      : t(language, `notifications.session.${statusName}`);
    let payload: unknown;
    let row: NeedsYouRow | undefined;
    if (r.kind === "activity") {
      if (previous === state && now - (r.sentAt ?? 0) < 30_000) return;
      const timestamp = Math.floor(now / 1000);
      payload = { aps: { timestamp, event: "update", "content-state": { status, state, updatedAt: now / 1000 }, "stale-date": timestamp + 45 } };
    } else {
      if (state === "waiting") {
        row = rows?.find((card) => card.hostId === r.hostID && card.sessionId === r.sessionID);
        const unifiedOwnsCard = row && row.kind !== "session" && this.records.some((other) => other.kind === "bot_needs_you" && sameRecipient(r, other));
        const delivered = row ? this.wasNotified(r, row) : r.notifiedKeys?.[`session:${r.hostID}:${r.sessionID}`];
        if ((rows && !row) || unifiedOwnsCard || delivered) { r.state = state; return; }
        // Older snapshots omit the attention type and have always treated waiting as an approval.
        const approval = row?.approval ?? this.isApproval(session);
        if (!this.allowsAlert(approval ? "approval" : undefined)) { r.state = state; return; }
      } else if (!deliverCompletion) {
        // Consume a muted completion at the transition so it won't be replayed later.
        r.state = state;
        return;
      }
      const title = session?.displayName ?? session?.remoteSessionId ?? t(language, "notifications.session.title");
      const alert = row && rows ? needsYouPayload(r, row, rows.length)
        : { aps: { alert: { title, body: status }, sound: "default", "thread-id": r.sessionID }, macFingerprint: r.macFingerprint };
      payload = { ...alert, sessionID: r.sessionID, hostID: r.hostID };
    }
    const accepted = r.kind === "alert" && state === "waiting"
      ? await this.deliverWaitingAlert(r, payload, row, now)
      : (await this.send(r, payload)) === 200;
    if (accepted) {
      this.pendingCompletions.delete(r);
      r.state = state;
      r.sentAt = now;
    }
  }
  private async pushNeedsYou(r: PushRegistration, rows: readonly NeedsYouRow[], now: number) {
    for (const row of rows) {
      if (!this.records.includes(r)) return;
      if (this.wasNotified(r, row)) continue;
      if (row.kind === "session" && this.records.some((other) => other.kind === "alert" && sameRecipient(r, other)
        && other.hostID === row.hostId && other.sessionID === row.sessionId)) continue;
      if (!this.allowsAlert(row.approval ? "approval" : undefined)) continue;
      await this.deliverWaitingAlert(r, needsYouPayload(r, row, rows.length), row, now);
    }
  }
  private allowsAlert(kind?: MobileNotificationKind): boolean {
    const prefs = this.options.getNotificationPrefs?.();
    if (!prefs) return true;
    const date = this.options.now?.() ?? new Date(this.now());
    return shouldDeliverMobileNotification(prefs, kind, date);
  }

  private isApproval(session: SessionRecord | undefined): boolean {
    return (session?.attentionType ?? session?.programStatus?.kind ?? "permission") === "permission";
  }

  async notifyTerminal(hostId: string, sessionId: string, kind: "bell" | "long-command", detail?: string): Promise<void> {
    if (!this.sender || !this.allowsAlert(kind)) return;
    const now = this.now();
    const session = onlineSessions(this.snapshot()).get(`session:${hostId}:${sessionId}`);
    if (!session) return;
    const zh = (this.options.getLanguage?.() ?? this.options.language ?? "zh-CN") === "zh-CN";
    const body = detail ?? (kind === "bell" ? (zh ? "终端响铃" : "Terminal bell") : (zh ? "长命令执行结束" : "Long command finished"));
    await Promise.all(this.records.filter((record) => record.kind === "alert" && record.expiresAt > now &&
      record.hostID === hostId && record.sessionID === sessionId).map((record) => this.send(record, {
      aps: { alert: { title: session.displayName ?? session.remoteSessionId, body }, sound: "default", "thread-id": sessionId },
      sessionID: sessionId, hostID: hostId, macFingerprint: record.macFingerprint,
    })));
  }
  private async deliverWaitingAlert(r: PushRegistration, payload: unknown, row: NeedsYouRow | undefined, at: number) {
    // A replacement registration can inherit this table while APNs is processing the request.
    if (!r.notifiedKeys) {
      r.notifiedKeys = {};
      linkReceipts(r, this.records);
    }
    const status = await this.send(r, payload, row ? { collapseId: collapseId(row.key) } : undefined);
    if (status !== 200) return false;
    if (row) r.notifiedKeys[row.key] = { at, kind: row.kind, fingerprint: needsYouFingerprint(row) };
    else r.notifiedKeys[`session:${r.hostID}:${r.sessionID}`] = { at, kind: "session" };
    return true;
  }
  private wasNotified(r: PushRegistration, row: NeedsYouRow): boolean {
    const receipt = r.notifiedKeys?.[row.key];
    if (!receipt) return false;
    const fingerprint = needsYouFingerprint(row);
    // Adopt legacy receipts without replaying all existing cards on upgrade.
    receipt.fingerprint ??= fingerprint;
    return receipt.fingerprint === fingerprint;
  }
  private async invalidate(r: PushRegistration, isResolved: (key: string, receipt: DeliveryReceipt) => boolean, count: number) {
    const receipts = r.notifiedKeys!;
    const resolved = Object.keys(receipts).filter((key) => isResolved(key, receipts[key])).sort();
    if (!resolved.length) return;
    const payload = { aps: { "content-available": 1, badge: count }, resolvedNeedsYouKeys: [] as string[], macFingerprint: r.macFingerprint };
    const sendBatch = async (keys: string[]): Promise<void> => {
      if (!this.records.includes(r)) return;
      const status = await this.send(r, { ...payload, resolvedNeedsYouKeys: keys },
        { pushType: "background", collapseId: collapseId(`resolved:${JSON.stringify(keys)}`) });
      if (status === 200) {
        for (const key of keys) delete receipts[key];
      } else if (status === 413 && keys.length > 1) {
        const middle = Math.ceil(keys.length / 2);
        await sendBatch(keys.slice(0, middle));
        await sendBatch(keys.slice(middle));
      }
    };
    for (const keys of resolvedBatches(resolved, Buffer.byteLength(JSON.stringify(payload)))) {
      await sendBatch(keys);
    }
  }
  private async send(r: PushRegistration, payload: unknown, options?: PushSendOptions): Promise<number | undefined> {
    if (!this.records.includes(r) || this.options.isAuthorized?.(r.deviceID) === false) return;
    try {
      const result = await this.sender!.send(r, payload, options);
      if ([400, 403, 410].includes(result)) {
        this.records = this.records.filter((x) => x !== r);
        this.syncSubscriptions();
      }
      return result;
    } catch { return undefined; } // Retry transient transport failures on a later tick.
  }
  private save() {
    this.dirty = true;
    const revision = ++this.revision;
    this.writing = this.writing.catch(() => {}).then(async () => {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const destination = join(this.directory, "mobile-push.json");
      await writeFile(`${destination}.tmp`, JSON.stringify(this.records), { mode: 0o600 });
      await rename(`${destination}.tmp`, destination);
      // A newer save may have been queued while this one was writing.
      if (revision === this.revision) this.dirty = false;
    });
    return this.writing;
  }
}

function sessionPushState(registration: PushRegistration, session: SessionRecord | undefined): string {
  const state = session?.runtimeState ?? "offline";
  if (!subagentAggregateState(session)) return state;
  // The Live Activity tracks ongoing work while the alert route can still report a parent's request.
  return state === "idle" || state === "completed" || state === "unknown" || state === "ready"
    || (state === "waiting" && registration.kind === "activity") ? "working" : state;
}

function onlineSessions(snapshot: AppSnapshot): Map<string, SessionRecord> {
  const sessions = new Map<string, SessionRecord>();
  for (const host of snapshot.hosts) {
    if (host.runtimeState !== "online") continue;
    for (const session of host.sessions) sessions.set(`session:${host.host.id}:${session.id}`, withoutGuessedTurnState(session));
  }
  return sessions;
}

function sameRecipient(a: PushRegistration, b: PushRegistration): boolean {
  return a.deviceID === b.deviceID && a.bundle === b.bundle && a.macFingerprint === b.macFingerprint;
}

/** Both alert routes on one installation acknowledge the same cards. Older files can have receipts on either route. */
function linkReceipts(r: PushRegistration, records: PushRegistration[]) {
  if (r.kind === "activity") return;
  const peers = records.filter((other) => other !== r && other.kind !== "activity" && sameRecipient(r, other));
  const shared = peers.find((peer) => peer.notifiedKeys)?.notifiedKeys ?? r.notifiedKeys;
  if (!shared) return;
  for (const peer of [r, ...peers]) {
    if (peer.notifiedKeys === shared) continue;
    for (const [key, receipt] of Object.entries(peer.notifiedKeys ?? {})) {
      if (!shared[key] || shared[key].at < receipt.at) shared[key] = receipt;
    }
    peer.notifiedKeys = shared;
  }
}

function* resolvedBatches(keys: string[], emptyPayloadBytes: number): Generator<string[]> {
  const limit = 3_500;
  let batch: string[] = [], bytes = emptyPayloadBytes;
  for (const key of keys) {
    const keyBytes = Buffer.byteLength(JSON.stringify(key));
    // An unrepresentable key keeps its receipt without blocking the other keys.
    if (emptyPayloadBytes + keyBytes >= limit) continue;
    if (batch.length && bytes + 1 + keyBytes >= limit) {
      yield batch;
      batch = []; bytes = emptyPayloadBytes;
    }
    bytes += keyBytes + (batch.length ? 1 : 0);
    batch.push(key);
  }
  if (batch.length) yield batch;
}

function valid(r: PushRegistration, topics: ReadonlySet<string>): boolean {
  return !!r && typeof r.deviceID === "string"
    && (r.kind === "bot_needs_you" ? (r.sessionID === undefined || typeof r.sessionID === "string") && (r.hostID === undefined || typeof r.hostID === "string")
      : typeof r.sessionID === "string" && typeof r.hostID === "string")
    && typeof r.token === "string" && /^[a-f0-9]{32,512}$/iu.test(r.token) && typeof r.sandbox === "boolean"
    && ["activity", "alert", "bot_needs_you"].includes(r.kind) && Number.isFinite(r.expiresAt)
    && (r.notifiedKeys === undefined || (!!r.notifiedKeys && typeof r.notifiedKeys === "object" && !Array.isArray(r.notifiedKeys)
      && Object.values(r.notifiedKeys).every((entry) => !!entry && Number.isFinite(entry.at) && typeof entry.kind === "string"
        && (entry.fingerprint === undefined || typeof entry.fingerprint === "string")
        && (entry.awaitingTerminalState === undefined || typeof entry.awaitingTerminalState === "boolean"))))
    && typeof r.macFingerprint === "string" && /^[a-f0-9]{64}$/u.test(r.macFingerprint)
    && topics.has(r.bundle);
}

function collapseId(key: string): string { return createHash("sha256").update(key).digest("hex"); }

function needsYouFingerprint(row: NeedsYouRow): string {
  return createHash("sha256").update(JSON.stringify([
    row.kind, row.title, row.detail, row.at, row.approvalId, row.executionId, row.itemUid, row.conversationId,
  ])).digest("hex");
}

function needsYouPayload(r: PushRegistration, row: NeedsYouRow, count: number) {
  return {
    aps: { alert: { title: row.botName || row.title, body: row.detail }, sound: "default", badge: count,
      "thread-id": row.conversationId || row.key, category: row.approval ? "BOT_APPROVAL" : "BOT_NEEDS_YOU" },
    needsYou: { key: row.key, kind: row.kind, conversationId: row.conversationId, executionId: row.executionId,
      approvalId: row.approvalId, itemUid: row.itemUid, hostId: row.hostId, sessionId: row.sessionId },
    macFingerprint: r.macFingerprint,
  };
}
