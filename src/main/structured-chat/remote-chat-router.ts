import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type {
  ChatHostEvent, ChatHostResults, ImportedChat, RemoteChatSummary,
} from "../../chat-host/chat-host-protocol";
import type { HostRecord, HostSnapshot } from "../../shared/contracts";
import { hasActiveRunningItems, type ChatSnapshot, type CreateStructuredChatResult, type StructuredChatPatch,
  type StructuredChatRecord, type StructuredChatRuntimeSettings, type StructuredChatSnapshotResult,
  type StructuredChatSummary } from "../../shared/structured-chat";
import { targetSignature } from "../hosts/host-binding";
import type { ChatHostTransport } from "../hosts/remote-chat-transport";
import { startInWorktree } from "../worktrees/worktree-guard";
import {
  classifyChange, requireChatId, StructuredChatService, type StructuredChatServiceOptions,
} from "./structured-chat-service";
import { sanitizeStructuredChat } from "./structured-chat-store";

interface RouterOptions extends StructuredChatServiceOptions {
  transport: ChatHostTransport;
  chatTitleFor?(chatId: string): string | undefined;
}

interface HostState {
  host: HostRecord;
  available: boolean;
  syncing?: Promise<void>;
  listing?: Promise<void>;
  retry?: NodeJS.Timeout;
  unsubscribe?: () => void;
  runtime?: Promise<void>;
  refreshedAt: number;
}

const migration = z.object({ hostId: z.string().min(1), migratedAt: z.string() });
const flags = z.object({ archived: z.boolean(), pinned: z.boolean() });

function readMap<T>(path: string, schema: z.ZodType<T>): Map<string, T> {
  try {
    return new Map(Object.entries(z.record(z.string(), schema).parse(JSON.parse(readFileSync(path, "utf8")))));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    // Losing ownership information could resurrect a deleted or still-running chat.
    throw error;
  }
}

// Only on migration or explicit archive, never on a timeline delta. Serialize the
// read-modify-rename across hosts so simultaneous imports cannot lose a receipt.
function saveMap(path: string, rows: ReadonlyMap<string, unknown>) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(tmp, JSON.stringify(Object.fromEntries(rows)) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

function input(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("无效的聊天请求");
  return value as Record<string, unknown>;
}

function summaryHead(chat: StructuredChatSummary): StructuredChatPatch["head"] {
  const { agent, model, effort, permission, status, reason, recovery, lastTurn, runningSummary, prompt } = chat;
  return { agent, model, effort, permission, status, reason, recovery, lastTurn, runningSummary,
    hasEarlier: false, ...(prompt ? { prompt: { ...prompt, options: [] } } : {}) };
}

function summaryChange(previous: RemoteChatSummary | undefined, chat: RemoteChatSummary) {
  const before = previous && { ...previous, backgroundWorking: hasActiveRunningItems(previous.runningSummary) };
  const after = { ...chat, backgroundWorking: hasActiveRunningItems(chat.runningSummary) };
  // RPC makes new objects even for an unchanged turn. The local classifier compares identities.
  if (previous?.lastTurn?.endedAt === chat.lastTurn?.endedAt && previous?.lastTurn?.status === chat.lastTurn?.status) {
    after.lastTurn = previous?.lastTurn;
  }
  if (JSON.stringify(previous?.recovery) === JSON.stringify(chat.recovery)) after.recovery = previous?.recovery;
  return classifyChange(before, after, !previous || previous.title !== chat.title || previous.archived !== chat.archived ||
    previous.pinned !== chat.pinned || previous.agentSessionId !== chat.agentSessionId || previous.updatedAt !== chat.updatedAt ||
    previous.agent !== chat.agent || previous.model !== chat.model || previous.permission !== chat.permission);
}

const SETTLE_MS = 10_000;

/** What can start an Agent on the host, and so not in a worktree that is being deleted. */
const startsAgent: ReadonlySet<string> = new Set(["send", "answer", "compact", "clear", "rewind", "options", "recover"]);

/** The inherited service owns only local and legacy SSH processes. The remote
 * side is a projection of the host's list, never a second StructuredChatStore. */
export class RemoteChatRouter extends StructuredChatService {
  private readonly hosts = new Map<string, HostState>();
  private readonly inactive = new Set<string>();
  private readonly rows = new Map<string, RemoteChatSummary>();
  private readonly localOwners = new Map<string, string>();
  private readonly transferring = new Set<string>();
  private readonly ledgerPath: string;
  private readonly migrated: Map<string, z.infer<typeof migration>>;
  private readonly flagsPath: string;
  private readonly localFlags: Map<string, z.infer<typeof flags>>;
  private readonly versions = new Map<string, number>();
  private readonly firstEvent = new Map<string, string>();
  private readonly opened = new Set<string>();
  private stopped = false;

  constructor(private readonly router: RouterOptions) {
    super(router);
    const directory = dirname(router.store.filePath);
    this.ledgerPath = join(directory, "migrated-remote-chats.json");
    this.migrated = readMap(this.ledgerPath, migration);
    this.flagsPath = join(directory, "structured-chat-flags.json");
    this.localFlags = readMap(this.flagsPath, flags);
    this.onRuntimeSettingsChange((settings) => {
      for (const state of this.hosts.values()) if (state.available) this.syncRuntime(state, settings);
    });
  }

  protected override managedRemotely(id: string) {
    return this.transferring.has(id) || this.migrated.has(id) || this.rows.has(id);
  }

  private current(state: HostState) {
    return !this.stopped && this.hosts.get(state.host.id) === state;
  }

  /** Called on coordinator business changes. A periodic tmux sync isn't a reconnect. */
  async observeHosts(entries: readonly HostSnapshot[]) {
    if (this.stopped) return;
    const next = new Map(entries.filter(({ host }) => host.id !== "local" && !this.router.isLocal(host))
      .map((entry) => [entry.host.id, entry]));
    for (const [id, state] of this.hosts) {
      const entry = next.get(id);
      if (!entry || entry.runtimeState === "offline" || entry.runtimeState === "disconnected" ||
          targetSignature(entry.host) !== targetSignature(state.host)) this.disconnectHost(id);
    }
    await Promise.all([...next.values()].map(({ host, runtimeState }) => {
      if (runtimeState !== "online") {
        if (!this.hosts.has(host.id)) this.inactive.add(host.id);
        return;
      }
      this.inactive.delete(host.id);
      return this.ensureHost(host);
    }));
  }

  disconnectHost(id: string) {
    this.inactive.add(id);
    const state = this.hosts.get(id);
    if (!state) return;
    this.hosts.delete(id);
    clearTimeout(state.retry);
    state.unsubscribe?.();
    this.router.transport.invalidate(id);
    for (const row of this.rows.values()) {
      if (row.hostId === id) this.remember({ ...row, status: "unavailable", reason: "远程主机离线", prompt: undefined });
    }
  }

  // A create or a models request can arrive before the first coordinator snapshot.
  private async target(id: string) {
    if (id === "local" || this.stopped || this.inactive.has(id)) return;
    if (!this.hosts.has(id)) {
      const host = await this.router.host(id);
      if (host?.id === id && !this.inactive.has(id)) await this.ensureHost(host);
    }
    const state = this.hosts.get(id);
    await state?.syncing;
    return state;
  }

  private async ensureHost(host: HostRecord, refresh = false) {
    if (this.stopped || host.id === "local" || this.router.isLocal(host)) return;
    const id = host.id;
    let state = this.hosts.get(id);
    if (!state) {
      state = { host, available: false, refreshedAt: 0 };
      this.hosts.set(id, state);
    }
    if (state.syncing) return state.syncing;
    if (!refresh && (state.available || state.retry)) return;
    clearTimeout(state.retry);
    state.retry = undefined;
    const active = state;
    active.syncing = this.synchronize(active).catch(() => {
      if (this.current(active)) this.retry(active);
    }).finally(() => { active.syncing = undefined; });
    return active.syncing;
  }

  private retry(state: HostState) {
    clearTimeout(state.retry);
    state.retry = setTimeout(() => {
      if (this.current(state)) void this.ensureHost(state.host, true);
    }, 30_000);
    state.retry.unref?.();
  }

  private async synchronize(state: HostState) {
    const { host } = state;
    const capability = await this.router.transport.probeHost(host);
    if (!this.current(state)) return;
    if (!capability.available) {
      this.retry(state);
      return;
    }
    state.available = true;
    const records = await super.list();
    if (!this.current(state)) return;
    for (const row of records) this.localOwners.set(row.id, row.hostId);
    state.unsubscribe ??= this.router.transport.subscribe(host.id,
      (event) => { if (this.current(state)) this.receive(host.id, event); },
      () => { if (this.current(state)) void this.ensureHost(host, true); });
    await this.syncRuntime(state, this.getRuntimeSettings());
    if (!this.current(state)) return;
    const legacy = records.filter((row) => row.hostId === host.id && !this.migrated.has(row.id));
    // A lost import receipt must not hide unrelated chats on the same host.
    await this.migrate(state, legacy).catch(() => { if (this.current(state)) this.retry(state); });
    if (!this.current(state)) return;
    await this.refreshList(state);
    // Restore any renderer that missed a delta during the disconnect.
    for (const chatId of this.opened) {
      if (this.rows.get(chatId)?.hostId !== host.id || !this.current(state)) continue;
      void this.snapshot({ chatId }).then(({ snapshot, version }) => {
        if (this.current(state)) this.publish({ chatId, version, reset: snapshot, head: withoutEvents(snapshot) });
      }).catch(() => undefined);
    }
  }

  private syncRuntime(state: HostState, settings: StructuredChatRuntimeSettings) {
    const { idleStopMinutes = 0, inheritShellEnvironment, autoName, queueFollowUps = false } = settings;
    state.runtime = Promise.resolve(state.runtime).then(async () => {
      if (!this.current(state)) return;
      await this.rpc(state, "runtime-settings", { idleStopMinutes, inheritShellEnvironment, autoName, queueFollowUps });
    }).catch(() => { if (this.current(state)) this.retry(state); });
    return state.runtime;
  }

  private async rpc<M extends keyof ChatHostResults>(state: HostState, method: M, params: unknown): Promise<ChatHostResults[M]> {
    if (!this.current(state) || !state.available) throw new Error("远程聊天主机离线");
    const result = await this.router.transport.call(state.host.id, method, params);
    if (!this.current(state)) throw new Error("远程聊天主机连接已变更");
    return result as ChatHostResults[M];
  }

  private async migrate(state: HostState, legacy: StructuredChatRecord[]) {
    if (!legacy.length) return;
    const chats: (ImportedChat & { id: string })[] = [];
    const hostId = state.host.id;
    for (const row of legacy) {
      if (!this.current(state)) return;
      this.transferring.add(row.id);
      const record = await this.releaseForMigration(row.id).catch(() => { this.retry(state); return undefined; });
      if (!record || record.hostId !== hostId) continue;
      const { id, cwd, agent, agentSessionId, createdAt, updatedAt, model, effort, permission } = record;
      const title = this.router.chatTitleFor?.(id)?.trim() || record.title || "聊天";
      chats.push({ id, cwd, agent, agentSessionId, title, createdAt, updatedAt, model, effort, permission, archived: false });
    }
    if (chats.length) await this.importBatch(state, chats);
  }

  private async importBatch(state: HostState, chats: (ImportedChat & { id: string })[]): Promise<void> {
    const hostId = state.host.id;
    let result: ChatHostResults["import"];
    try {
      result = await this.rpc(state, "import", { chats });
    } catch (error) {
      // The host validates the whole batch before writing. A missing workspace
      // should not prevent every other record on that machine from migrating.
      if ((error as NodeJS.ErrnoException).code !== "invalid_argument" || !this.current(state)) throw error;
      if (chats.length === 1) { this.retry(state); return; }
      const mid = Math.floor(chats.length / 2);
      await this.importBatch(state, chats.slice(0, mid));
      await this.importBatch(state, chats.slice(mid));
      return;
    }
    const { imported, skipped } = result;
    // A crash between remote commit and local rename produces "skipped".
    // Verify the remote owner before treating such a row as an acknowledgement.
    const confirmed = new Map(imported.map((chat) => [chat.id, chat]));
    if (skipped.length) {
      const { chats: existing } = await this.rpc(state, "list", { includeArchived: true });
      for (const row of existing) confirmed.set(row.id, row);
    }
    const next = new Map(this.migrated);
    const owners = new Map<string, RemoteChatSummary>();
    const migratedAt = new Date().toISOString();
    for (const row of chats) {
      // Another desktop can have imported the same provider session under a
      // different id. Keep the receipt on our old id and show only its canonical row.
      const remote = confirmed.get(row.id) ?? (row.agentSessionId && skipped.includes(row.id)
        ? [...confirmed.values()].find((entry) => entry.agent === row.agent && entry.agentSessionId === row.agentSessionId)
        : undefined);
      if (!remote || !sanitizeStructuredChat(remote) || remote.agent !== row.agent ||
          (row.agentSessionId && row.agentSessionId !== remote.agentSessionId) ||
          (row.id !== remote.id && this.localOwners.has(remote.id) && this.localOwners.get(remote.id) !== hostId)) {
        this.retry(state);
        continue;
      }
      next.set(row.id, { hostId, migratedAt });
      owners.set(row.id, remote);
    }
    if (!owners.size) return;
    saveMap(this.ledgerPath, next);
    for (const [id, remote] of owners) {
      this.migrated.set(id, next.get(id)!);
      this.transferring.delete(id);
      if (this.accepts(hostId, remote.id)) this.remember({ ...remote, hostId });
      if (id !== remote.id) this.publishActivity({ chatId: id, type: "metadata-changed" });
    }
  }

  private async refreshList(state: HostState) {
    const hostId = state.host.id;
    const previous = new Map([...this.rows].filter(([, row]) => row.hostId === hostId));
    const { chats } = await this.rpc(state, "list", { includeArchived: true });
    const seen = new Set<string>();
    for (const chat of chats) {
      if (!sanitizeStructuredChat(chat) || !this.accepts(hostId, chat.id)) continue;
      seen.add(chat.id);
      if (previous.get(chat.id) === this.rows.get(chat.id)) this.remember({ ...chat, hostId });
    }
    for (const [id, row] of previous) {
      if (!seen.has(id) && this.rows.get(id) === row) this.removeRemote(id);
    }
    state.refreshedAt = Date.now();
  }

  private accepts(hostId: string, id: string) {
    if (!id || typeof id !== "string" || id.length > 200) return false;
    const owner = this.migrated.get(id)?.hostId ?? this.rows.get(id)?.hostId;
    return owner ? owner === hostId : !this.localOwners.has(id);
  }

  private remember(chat: RemoteChatSummary, patch?: StructuredChatPatch) {
    const prior = this.rows.get(chat.id);
    const change = summaryChange(prior, chat);
    this.rows.set(chat.id, chat);
    const removed = chat.archived && !prior?.archived;
    if (change !== "timeline-delta") this.publishActivity({ chatId: chat.id, type: change });
    if (patch) {
      this.versions.set(chat.id, patch.version);
      if (!chat.archived) this.publish(patch);
    } else if (removed || (!chat.archived && change !== "timeline-delta")) {
      // Summary-only notifications (archive, rename, newly discovered chat)
      // have no timeline version. Don't replace the feed with partial data.
      this.publish({ chatId: chat.id, version: this.versions.get(chat.id) ?? 0, head: summaryHead(chat),
        record: { title: chat.title, agent: chat.agent, agentSessionId: chat.agentSessionId, updatedAt: chat.updatedAt },
        ...(removed ? { removed: true } : {}) });
    }
  }

  private removeRemote(chatId: string, patch?: StructuredChatPatch) {
    const prior = this.rows.get(chatId);
    this.rows.delete(chatId);
    this.opened.delete(chatId);
    this.firstEvent.delete(chatId);
    if (prior) {
      this.publish(patch ?? { chatId, version: (this.versions.get(chatId) ?? 0) + 1, removed: true, head: summaryHead(prior) });
      this.publishActivity({ chatId, type: "metadata-changed" });
    }
    this.versions.delete(chatId);
    // A migrated chat's receipt intentionally outlives remote deletion.
  }

  private receive(hostId: string, event: ChatHostEvent) {
    if (event.event === "chat.summary") {
      if (sanitizeStructuredChat(event.data) && this.accepts(hostId, event.data.id)) this.remember({ ...event.data, hostId });
      return;
    }
    const { chatId, version } = event.data;
    if (!this.accepts(hostId, chatId) || !Number.isSafeInteger(version)) return;
    const previous = this.rows.get(chatId);
    if (event.event === "chat.patch" && event.data.removed) return this.removeRemote(chatId, event.data);
    if (!previous) return; // create/import also publishes the full summary.
    // Companion prompt/turn notifications carry the same revision as their patch.
    if (version <= (this.versions.get(chatId) ?? -1)) return;
    const patch: StructuredChatPatch = event.event === "chat.patch" ? event.data : {
      chatId, version, head: { ...summaryHead(previous), ...(event.event === "chat.prompt"
        ? { prompt: event.data.prompt, status: "waiting" as const }
        : { prompt: undefined, lastTurn: event.data.lastTurn, status: "idle" as const }) },
    };
    const { head, record } = patch;
    const { status, prompt, reason, recovery, lastTurn, runningSummary } = head;
    const next: RemoteChatSummary = { ...previous, ...record, id: chatId, hostId, status, reason, recovery, lastTurn, runningSummary,
      prompt: prompt && { id: prompt.id, kind: prompt.kind, title: prompt.title } };
    if (record?.clearAgentSessionId) delete next.agentSessionId;
    if (record?.clearEffort) delete next.effort;
    this.remember(next, patch);
  }

  isArchived(id: string) {
    return this.rows.get(id)?.archived ?? this.localFlags.get(id)?.archived ?? false;
  }

  override async list(options: { includeArchived?: boolean; cached?: boolean } = {}): Promise<StructuredChatSummary[]> {
    const local = await super.list();
    for (const chat of local) this.localOwners.set(chat.id, chat.hostId);
    if (!options.cached) await Promise.all([...this.hosts.values()].map((state) => {
      if (!state.available) return;
      if (state.syncing) return state.syncing;
      if (state.retry || Date.now() - state.refreshedAt < 5_000) return;
      return state.listing ??= this.refreshList(state).catch(() => {
        if (this.current(state)) this.retry(state);
      }).finally(() => { state.listing = undefined; });
    }));
    const combined = local.filter((row) => !this.migrated.has(row.id) && !this.rows.has(row.id))
      .map((row) => this.localFlags.has(row.id) ? { ...row, ...this.localFlags.get(row.id) } : row);
    combined.push(...this.rows.values());
    const visible = options.includeArchived ? combined : combined.filter((row) => !this.isArchived(row.id));
    if (this.rows.size) visible.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return visible;
  }

  /** For deleting worktrees: archived chats that still run count too, and one on a host that
   *  cannot be asked may be running, so it is not listed as stopped. */
  async worktreeChats(): Promise<StructuredChatSummary[]> {
    await Promise.all([...this.hosts.values()].map((state) => state.syncing));
    const chats = (await this.list({ includeArchived: true })).map((chat): StructuredChatSummary =>
      this.rows.get(chat.id)?.status === "unavailable" ? { ...chat, status: "idle" } : chat);
    return chats.filter((chat) => !this.isArchived(chat.id) || (chat.status !== "stopped" && chat.status !== "unavailable"));
  }

  private async owner(id: string, expectedHost?: unknown) {
    const local = await super.getRecord(id);
    if (!local && !this.managedRemotely(id)) {
      if (typeof expectedHost === "string") await this.target(expectedHost);
      else await Promise.all([...this.hosts.values()].map((state) => state.syncing));
    }
    const hostId = this.migrated.get(id)?.hostId ?? this.rows.get(id)?.hostId ?? local?.hostId;
    if (expectedHost !== undefined && expectedHost !== hostId) throw new Error("聊天不属于指定主机");
    if (!hostId || hostId === "local") return;
    const state = this.managedRemotely(id) ? this.hosts.get(hostId) : await this.target(hostId);
    await state?.syncing;
    if (!this.managedRemotely(id)) return;
    if (!state?.available || !this.current(state)) throw new Error("远程聊天主机离线");
    if (this.transferring.has(id)) throw new Error("聊天迁移尚未完成");
    return state;
  }

  override async getRecord(chatId: string): Promise<StructuredChatRecord | undefined> {
    const owner = await this.owner(chatId);
    if (owner) return this.rows.get(chatId);
    return super.getRecord(chatId);
  }

  async models(hostId: string, refresh = false) {
    const state = await this.target(hostId);
    return state?.available ? this.rpc(state, "models", { refresh }) : undefined;
  }

  override async create(value: unknown): Promise<CreateStructuredChatResult> {
    const params = input(value);
    const state = typeof params.hostId === "string" ? await this.target(params.hostId) : undefined;
    if (!state?.available) {
      const result = await super.create(value);
      this.localOwners.set(result.chat.id, result.chat.hostId);
      return result;
    }
    // As in the inherited service: until it is listed, a deletion cannot see that it starts there.
    return startInWorktree(state.host, typeof params.directory === "string" ? params.directory : undefined, async () => {
      const result = await this.rpc(state, "create", { ...params, hostId: "local" });
      const chat = { ...result.chat, hostId: state.host.id };
      if (!this.accepts(chat.hostId, chat.id)) throw new Error("聊天 ID 冲突");
      this.remember(chat);
      return { ...result, chat };
    });
  }

  /** Preserve v1 receipts (queued, alreadyResolved, unchanged) for the phone.
   * Undefined is a local/legacy operation. An RPC failure never falls through. */
  async remoteCommand<M extends "snapshot" | "send" | "answer" | "stop" | "compact" | "clear" | "rewind" | "options" | "rename" | "archive" | "delete" | "recover">(
    method: M, value: unknown,
  ): Promise<ChatHostResults[M] | undefined> {
    const params = input(value);
    const chatId = requireChatId(params);
    const state = await this.owner(chatId, params.hostId);
    if (!state) return;
    const { hostId: _, ...wire } = params;
    return startInWorktree(state.host, startsAgent.has(method) ? this.rows.get(chatId)?.cwd : undefined, async () => {
      const result = await this.rpc(state, method, wire);
      if ("chat" in result && result.chat) {
        if (result.chat.id !== chatId) throw new Error("远程聊天 ID 不匹配");
        const chat = { ...result.chat, hostId: state.host.id };
        this.remember(chat);
        return { ...result, chat };
      }
      if (method === "delete") this.removeRemote(chatId);
      return result;
    });
  }

  open(value: unknown) { return this.snapshot(value); }

  override async snapshot(value: unknown, options?: { waitForHistory?: boolean }): Promise<StructuredChatSnapshotResult> {
    const chatId = requireChatId(value);
    const result = await this.remoteCommand("snapshot", { chatId });
    if (!result) return super.snapshot(value, options);
    if (result.unchanged) throw new Error("未收到完整聊天记录");
    this.opened.add(chatId);
    this.versions.set(chatId, Math.max(result.version, this.versions.get(chatId) ?? 0));
    if (result.snapshot.events.length) this.firstEvent.set(chatId, result.snapshot.events[0].id);
    return { chatId, version: result.version, snapshot: result.snapshot };
  }

  override async loadEarlier(value: unknown) {
    const chatId = requireChatId(value);
    const beforeEventId = this.firstEvent.get(chatId);
    const page = await this.remoteCommand("snapshot", { chatId, beforeEventId });
    if (!page) return super.loadEarlier(value);
    if (page.unchanged) return;
    if (page.snapshot.events.length) this.firstEvent.set(chatId, page.snapshot.events[0].id);
    if (page.version <= (this.versions.get(chatId) ?? -1)) return;
    this.versions.set(chatId, page.version);
    this.publish({ chatId, version: page.version, head: withoutEvents(page.snapshot), prepend: [...page.snapshot.events] });
  }

  override async send(value: unknown) {
    const params = input(value);
    if (!await this.remoteCommand("send", { ...params, text: params.text ?? "" })) return super.send(value);
  }

  override async answer(value: unknown) {
    const { chatId, promptId, optionIds, text, structured, answer } = input(value);
    if (!await this.remoteCommand("answer", { chatId, promptId, answer: answer ?? { optionIds, text, structured } })) {
      return super.answer(value);
    }
  }

  override async interrupt(value: unknown) {
    if (!await this.remoteCommand("stop", value)) return super.interrupt(value);
  }

  stop(value: unknown) { return this.interrupt(value); }

  override async compactContext(value: unknown) {
    if (!await this.remoteCommand("compact", value)) return super.compactContext(value);
  }

  override async clearContext(value: unknown) {
    if (!await this.remoteCommand("clear", value)) return super.clearContext(value);
  }

  override async rewind(value: unknown) {
    if (!await this.remoteCommand("rewind", value)) return super.rewind(value);
  }

  override async setOptions(value: unknown) {
    const result = await this.remoteCommand("options", value);
    if (!result) return super.setOptions(value);
    const { model, effort, optionState } = result;
    return { model, effort, optionState };
  }

  override async setPermission(value: unknown) {
    const result = await this.remoteCommand("options", value);
    if (!result) return super.setPermission(value);
    return { applied: result.permissionPendingRestart ? "next_restart" as const : "immediate" as const };
  }

  async rename(value: unknown) {
    const { title } = input(value);
    if (typeof title !== "string") throw new Error("无效的标题");
    const result = await this.remoteCommand("rename", value);
    return result?.chat ?? this.renameLocalChat(requireChatId(value), title);
  }

  async archive(value: unknown) {
    const chatId = requireChatId(value);
    const result = await this.remoteCommand("archive", value);
    if (result) return result.chat;
    const chat = (await super.list()).find((item) => item.id === chatId);
    if (!chat) throw new Error("找不到这段聊天");
    const { archived, pinned } = input(value);
    const prior = this.localFlags.get(chatId);
    const next = flags.parse({ archived: archived ?? prior?.archived ?? false, pinned: pinned ?? prior?.pinned ?? false });
    this.localFlags.set(chatId, next);
    saveMap(this.flagsPath, this.localFlags);
    this.publishActivity({ chatId, type: "metadata-changed" });
    this.publish({ chatId, version: 0, head: summaryHead(chat), ...(next.archived ? { removed: true } : {}) });
    return { ...chat, ...next };
  }

  override async recover(value: unknown) {
    if (!await this.remoteCommand("recover", value)) return super.recover(value);
  }

  override async close(value: unknown) {
    const { forget: forgotten, waitExit } = input(value);
    const forget = forgotten === true;
    if (!forget && waitExit === true ? await this.settle(value) : await this.remoteCommand(forget ? "delete" : "stop", value)) return;
    await super.close(value);
    if (forget) {
      const id = requireChatId(value);
      this.localOwners.delete(id);
      if (this.localFlags.delete(id)) saveMap(this.flagsPath, this.localFlags);
    }
  }

  /** The host's "stop" only interrupts, and misses an Agent that is still starting: asked again until no
   *  turn runs, which the worktree's deletion relies on. Twice in a row, as a queued message may be about to
   *  follow a turn that just ended. Undefined: a local or legacy chat. */
  private async settle(value: unknown): Promise<true | undefined> {
    const chatId = requireChatId(value);
    let quiet = 0;
    for (const deadline = Date.now() + SETTLE_MS; ;) {
      if (!await this.remoteCommand("stop", value)) return;
      const status = this.rows.get(chatId)?.status;
      quiet = status === "starting" || status === "working" || status === "waiting" ? 0 : quiet + 1;
      if (quiet === 2) return true;
      if (Date.now() > deadline) throw new Error("远程主机上的这段聊天还没有停下来，请稍后再试");
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  delete(value: unknown) { return this.close({ ...input(value), forget: true, waitExit: true }); }

  override async configureRuntimeAndPersist(value: unknown) {
    const saved = await super.configureRuntimeAndPersist(value);
    await Promise.all([...this.hosts.values()].map((state) => state.runtime));
    return saved;
  }

  override resumeAfterRestart(hostReady?: (hostId: string) => Promise<void> | undefined) {
    return super.resumeAfterRestart((id) => {
      const pending = hostReady?.(id);
      if (pending) return pending.then(() => this.hosts.get(id)?.syncing);
      return this.hosts.get(id)?.syncing;
    });
  }

  override closeAll(timeoutMs?: number) {
    this.stopped = true;
    for (const state of this.hosts.values()) {
      clearTimeout(state.retry);
      state.unsubscribe?.();
    }
    this.hosts.clear();
    this.router.transport.close();
    return super.closeAll(timeoutMs);
  }
}

function withoutEvents({ events: _, ...head }: ChatSnapshot): StructuredChatPatch["head"] { return head; }
