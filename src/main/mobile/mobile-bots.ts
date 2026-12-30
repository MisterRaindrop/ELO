import { createHash } from "node:crypto";
import type { AppSnapshot } from "../../shared/contracts";
import { sessionCapabilities } from "../../shared/cloud-sessions";
import type { NeedsYouRow } from "../../shared/needs-you";
import type { RepoRuleDraft, RepoRuleRecord } from "../../shared/repo-rules";
import { botAnimalEmoji } from "../../shared/bot-animals";
import { IMAGE_ATTACHMENT_ID, isBrainProvider, type BotDraftInput, type BotRecord, type BrainModelOption, type MessageAttachment } from "../../shared/bot-contracts";
import { executionModeForMessage } from "../../shared/execution-contracts";
import { parseAttachments, parseBotDraft, type BotRepository } from "../bots/BotRepository";
import type { BotCore } from "../bots/bot-core";
import type { BotSupervisor } from "../executions/BotSupervisor";
import { publicExecution, type ExecutionStore } from "../executions/ExecutionStore";
import type { BotScheduleStore } from "../schedules/BotScheduleStore";
import type { BotItemsService } from "../bots/bot-items-service";
import type { ConnectorsService } from "../connectors/connectors-service";
import type { BotViews } from "../bots/bot-views-service";
import { sessionBackendId } from "../sessions/session-backend";
import { groupDeps, groupRoomActions } from "../bots/register-bot-group-ipc";
import { resolveReplyTo } from "../bots/bot-group-reply";

export interface MobileBotsOptions {
  /** Coordinated host/session revision, including language but not probe timestamps. */
  workspaceRevision?: () => string;
  repoRules?: {
    list(botId?: string): RepoRuleRecord[];
    save(draft: RepoRuleDraft): RepoRuleRecord;
    delete(id: string): void;
    runNow?(id: string): Promise<unknown> | unknown;
  };
  /** Optional item-store/workspace events, in addition to execution and Bot repository events. */
  subscribeNeedsYouChanges?: (notify: () => void) => () => void;
}

type UnchangedBotSnapshot = { unchanged: true; snapshotVersion: string };

export function unchangedBotSnapshot(input: unknown, snapshotVersion: unknown): UnchangedBotSnapshot | undefined {
  if (typeof snapshotVersion === "string" && snapshotVersion && input && typeof input === "object" &&
      "sinceVersion" in input && input.sinceVersion === snapshotVersion) return { unchanged: true, snapshotVersion };
}

/** The paired phone operates the Mac's Bot Core; no Bot or execution truth is kept on the phone. */
export class MobileBots {
  private readonly snapshotListeners = new Set<() => void>();
  private readonly needsYouListeners = new Set<(revision: string) => void>();
  private needsYouUnsubscribes: Array<() => void> = [];
  private lastNeedsYouRevision?: string;
  private needsYouQueued = false;
  private snapshotGeneration = 0;
  private cachedVersion?: { key: string; version: string; expiresAt: number; workspace?: AppSnapshot };
  constructor(
    private readonly bots: BotRepository,
    private readonly supervisor: BotSupervisor,
    private readonly executions: ExecutionStore,
    private readonly schedules: BotScheduleStore,
    private readonly workspace: () => AppSnapshot,
    private readonly defaultModel: () => Promise<string>,
    private readonly modelCatalog: () => Promise<BrainModelOption[]>,
    private readonly images?: { save(bytes: Uint8Array): string; path(id: string): string | undefined; dataUrl(id: string): string | undefined },
    /** Bot items and Needs you; a Mac without them answers the phone with none. */
    private readonly items?: BotItemsService,
    /** A Bot's soul, memory by topic, journal and skills; absent on a Mac without them. */
    private readonly core?: Pick<BotCore, "souls" | "memory" | "journal" | "skills" | "saveSoul" | "requireBot">,
    /** Bot connectors (who can ask, webhooks, access requests); absent on a Mac without them. */
    private readonly connectors?: Pick<ConnectorsService, "botView" | "webhooks" | "access" | "grantFacts" | "decide" | "chat">,
    /** A Bot's chats with their workers, its activity and what comes up next; absent on a Mac without them. */
    private readonly views?: Pick<BotViews, "readChatTree" | "readActivity">,
    private readonly options: MobileBotsOptions = {},
  ) {}

  // Connectors, read from the phone; approving an access request is the one thing it changes. No
  // secret or token is in any of these: a webhook's secret is shown once on the Mac, a token never.

  /** A Bot's connectors: who can ask it, its webhooks, its access requests and whether the listener is on. */
  botConnectors(value: unknown) {
    const view = this.requireConnectors().botView(record(value).botId);
    return { botId: view.botId, policy: view.policy, settings: view.settings, hooks: view.hooks, requests: view.requests, listening: view.server.listening, approvalLevel: view.approvalLevel };
  }

  /** A webhook's recent calls, newest first, each with why it was ignored or refused. */
  webhookCalls(value: unknown) { return this.requireConnectors().webhooks.calls(id(record(value).hookId)); }

  /** Requests waiting for the user, each with what the confirm spells out before a grant. */
  accessRequests() {
    const connectors = this.requireConnectors();
    return connectors.access.requests({ waitingOnly: true }).map((request) => ({ request, facts: connectors.grantFacts(request.id) }));
  }

  /** `{ requestId, grant }`: grants (adds them and passes what they held to the Bot) or declines. */
  accessDecide(value: unknown) { return this.requireConnectors().decide(value); }

  /**
   * Slack apps, Discord bots and Linear workspaces with their state, and the conversations linked to Bot
   * chats; `{ botId }` narrows to one Bot's. Read only, and no token is in it.
   */
  chatConnectors(value: unknown) {
    const botId = value === undefined || value === null ? undefined : record(value).botId;
    if (botId !== undefined && (typeof botId !== "string" || !this.bots.getBot(botId))) throw new Error("Bot 不存在");
    return this.requireConnectors().chat.mobileView(botId);
  }

  private requireConnectors(): NonNullable<MobileBots["connectors"]> {
    if (!this.connectors) throw new Error("当前 Mac 不支持 Bot 连接器");
    return this.connectors;
  }

  /**
   * Everything waiting on the user, approvals first (the bell's "等你处理"): Agent permission requests,
   * questions, choices and plans of Bot work, items a Bot flagged, and terminal sessions waiting for an answer.
   */
  needsYou() {
    return this.needsYouSnapshot();
  }

  needsYouRows(known?: Parameters<BotItemsService["needsYou"]>[2]): NeedsYouRow[] {
    return this.items?.needsYou(this.workspace().hosts.flatMap((host) => host.sessions), undefined, known) ?? [];
  }

  needsYouSnapshot(rows = this.needsYouRows()): { rows: NeedsYouRow[]; count: number; revision: string } {
    // Ignore list ordering and object property ordering, but include card content and targets.
    const state = [...rows].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
      .map((row) => Object.fromEntries(Object.entries(row).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)));
    return { rows, count: rows.length, revision: createHash("sha256").update(JSON.stringify(state)).digest("hex") };
  }

  onSnapshotChanged(listener: () => void): () => void {
    const notify = () => listener();
    const offBots = this.bots.onChange(notify);
    const offExecutions = this.executions.onChange(notify);
    const offNeedsYou = this.options.subscribeNeedsYouChanges?.(notify);
    this.snapshotListeners.add(notify);
    return () => {
      this.snapshotListeners.delete(notify);
      offBots();
      offExecutions();
      offNeedsYou?.();
    };
  }

  /** The caller owns the returned disposer; wire this to MobileNotifications.notifyNeedsYouNow. */
  onNeedsYouChanged(listener: (revision: string) => void): () => void {
    if (!this.needsYouListeners.size) {
      this.lastNeedsYouRevision = this.needsYouSnapshot().revision;
      const notify = () => this.notifyNeedsYouChanged();
      this.needsYouUnsubscribes = [this.executions.onChange?.(notify, { businessOnly: true }), this.bots.onChange(notify),
        this.options.subscribeNeedsYouChanges?.(notify)].filter((off): off is () => void => !!off);
    }
    this.needsYouListeners.add(listener);
    return () => {
      this.needsYouListeners.delete(listener);
      if (!this.needsYouListeners.size) {
        this.needsYouUnsubscribes.forEach((off) => off()); this.needsYouUnsubscribes = [];
      }
    };
  }

  /** Also usable by an item store or supervisor that owns the change event. */
  notifyNeedsYouChanged(): void {
    this.snapshotGeneration++;
    for (const listener of this.snapshotListeners) listener();
    if (this.needsYouQueued || !this.needsYouListeners.size) return;
    this.needsYouQueued = true;
    queueMicrotask(() => {
      this.needsYouQueued = false;
      if (!this.needsYouListeners.size) return;
      const { revision } = this.needsYouSnapshot();
      if (revision === this.lastNeedsYouRevision) return;
      this.lastNeedsYouRevision = revision;
      for (const listener of this.needsYouListeners) listener(revision);
    });
  }

  repoRules(input?: unknown): RepoRuleRecord[] {
    const botId = input === undefined ? undefined : record(input).botId;
    if (botId !== undefined && !this.bots.getBot(id(botId))) throw new Error("Bot 不存在");
    return this.requireRepoRules().list(botId === undefined ? undefined : id(botId));
  }

  setRepoRuleEnabled(input: unknown): RepoRuleRecord {
    const value = record(input);
    const ruleId = id(value.id);
    if (typeof value.enabled !== "boolean") throw new Error("规则启用状态无效");
    const rules = this.requireRepoRules();
    const rule = rules.list().find((rule) => rule.id === ruleId);
    if (!rule) throw new Error("仓库规则不存在");
    return rules.save({ id: rule.id, botId: rule.botId, conversationId: rule.conversationId, source: rule.source,
      host: rule.host, repo: rule.repo, triggers: [...rule.triggers], targetBranch: rule.targetBranch,
      autoReply: rule.autoReply, enabled: value.enabled });
  }

  runRepoRuleNow(input: unknown): Promise<unknown> | unknown {
    const ruleId = id(record(input).id);
    const rules = this.requireRepoRules();
    if (!rules.list().some((rule) => rule.id === ruleId)) throw new Error("仓库规则不存在");
    if (!rules.runNow) throw new Error("当前 Mac 不支持立即检查仓库规则");
    return rules.runNow(ruleId);
  }

  private requireRepoRules(): NonNullable<MobileBotsOptions["repoRules"]> {
    if (!this.options.repoRules) throw new Error("当前 Mac 不支持仓库规则");
    return this.options.repoRules;
  }

  /** One or more Bots' items: open ones and the latest closed, as the Mac's list shows them. */
  botItems(value: unknown) {
    const botIds = record(value).botIds;
    return this.requireItems().list({ botIds: botIds === undefined ? this.bots.snapshot().bots.map((bot) => bot.id) : botIds });
  }

  botItem(value: unknown) { return this.requireItems().show(value); }
  botItemComment(value: unknown) {
    const result = this.requireItems().comment(value, "phone"); this.notifyNeedsYouChanged(); return result;
  }
  botItemStatus(value: unknown) {
    const result = this.requireItems().status(value, "phone"); this.notifyNeedsYouChanged(); return result;
  }
  botItemSnooze(value: unknown) {
    const result = this.requireItems().snooze(value, "phone"); this.notifyNeedsYouChanged(); return result;
  }
  botItemSeen(value: unknown) { this.requireItems().seen(value); }

  // A Bot's chats panel and activity, read from the phone as the Mac's panel reads them.

  /** `{ botId, chatId?, finishedAfter?, query? }`: the Bot's chats with the workers each started. */
  chatTree(value: unknown) { return this.requireViews().readChatTree(value); }

  /** `{ botId }`: its recent activity, background runs, what comes up next and its look around. */
  activity(value: unknown) { return this.requireViews().readActivity(value); }

  /** `{ botId }`: only what comes up next, and its look around. */
  upNext(value: unknown) {
    const { botId, upcoming, lookAround } = this.requireViews().readActivity(value);
    return { botId, upcoming, lookAround };
  }

  private requireViews(): NonNullable<MobileBots["views"]> {
    if (!this.views) throw new Error("当前 Mac 不支持 Bot 动态");
    return this.views;
  }

  private requireItems(): BotItemsService {
    if (!this.items) throw new Error("当前 Mac 不支持 Bot 事项");
    return this.items;
  }

  // A Bot's identity and what it keeps, read and edited from the phone; the Mac stays the only truth.

  soul(value: unknown) { const core = this.botCore(); return core.souls.get(this.botOf(value)); }

  saveSoul(value: unknown) { return this.botCore().saveSoul(this.botOf(value), record(value).text); }

  memory(value: unknown) { const core = this.botCore(); return core.memory.topics(this.botOf(value)); }

  saveMemory(value: unknown) {
    const input = record(value);
    return this.botCore().memory.save(this.botOf(value), { ...(input.id === undefined ? {} : { id: id(input.id) }), text: input.text, ...(input.topic === undefined ? {} : { topic: input.topic }) });
  }

  moveMemory(value: unknown) { return this.botCore().memory.move(this.botOf(value), id(record(value).id), record(value).topic); }

  deleteMemory(value: unknown) { this.botCore().memory.delete(this.botOf(value), id(record(value).id)); }

  memoryHistory(value: unknown) {
    const limit = record(value).limit;
    return this.botCore().memory.history(this.botOf(value), typeof limit === "number" && Number.isFinite(limit) ? limit : 50);
  }

  undoMemoryHistory(value: unknown) { return this.botCore().memory.undoHistory(this.botOf(value), id(record(value).id)); }

  journal(value: unknown) {
    const input = record(value);
    return this.botCore().journal.list(this.botOf(value), {
      ...(typeof input.limit === "number" && Number.isFinite(input.limit) ? { limit: input.limit } : {}),
      ...(input.before === undefined ? {} : { before: id(input.before) }),
    });
  }

  /** The phone gets each skill's name and description; where it sits on the Mac stays there. */
  skills(value: unknown) {
    return this.botCore().skills.list(this.botOf(value)).map(({ path: _path, ...skill }) => skill);
  }

  skill(value: unknown) { return this.botCore().skills.read(this.botOf(value), record(value).name); }

  saveSkill(value: unknown) {
    const input = record(value);
    const { path: _path, ...saved } = this.botCore().skills.save(this.botOf(value), { name: input.name, text: input.text, ...(input.previousName === undefined ? {} : { previousName: input.previousName }) });
    return saved;
  }

  deleteSkill(value: unknown) { this.botCore().skills.delete(this.botOf(value), record(value).name); }

  private botCore(): NonNullable<MobileBots["core"]> {
    if (!this.core) throw new Error("当前 Mac 不支持 Bot 的灵魂、记忆和技能");
    return this.core;
  }

  private botOf(value: unknown): string {
    return this.botCore().requireBot(id(record(value).botId)).id;
  }

  /** A phone photo arrives as base64 inside a command, so it must fit the 1 MB request; the phone shrinks it first. */
  saveImage(value: unknown): MessageAttachment {
    if (!this.images) throw new Error("当前 Mac 不支持 Bot 图片");
    const data = record(value).data;
    if (typeof data !== "string" || !data || data.length > 960_000 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(data)) throw new Error("图片太大或格式无效");
    return { kind: "image", id: this.images.save(Buffer.from(data, "base64")), label: "图片" };
  }

  /** A stored image as a data URL, for the phone to draw in the chat. */
  image(value: unknown): { dataUrl: string } {
    const imageId = id(record(value).id);
    const dataUrl = IMAGE_ATTACHMENT_ID.test(imageId) ? this.images?.dataUrl(imageId) : undefined;
    if (!dataUrl) throw new Error("图片已不存在");
    return { dataUrl };
  }

  snapshot(): Promise<Omit<ReturnType<MobileBots["snapshotPayload"]>, "expiresAt"> & { snapshotVersion: string }>;
  snapshot(value: unknown): Promise<
    (Omit<ReturnType<MobileBots["snapshotPayload"]>, "expiresAt"> & { snapshotVersion: string }) |
    UnchangedBotSnapshot
  >;
  async snapshot(value?: unknown) {
    // Resolve external settings before taking a synchronous Core snapshot.
    // A matching client need not hydrate or hash any messages, avatars or activities.
    const defaultModelLabel = await this.defaultModel();
    const replying = this.supervisor.replying();
    const revision = this.bots.snapshotRevision();
    const workspace = this.items && !this.options.workspaceRevision ? this.workspace() : undefined;
    const key = JSON.stringify([revision, this.snapshotGeneration, this.options.workspaceRevision?.(), replying, defaultModelLabel]);
    const cached = this.cachedVersion;
    if (revision && cached?.key === key && cached.workspace === workspace && Date.now() < cached.expiresAt) {
      const unchanged = unchangedBotSnapshot(value, cached.version);
      if (unchanged) return unchanged;
    }
    const { expiresAt, ...payload } = this.snapshotPayload(defaultModelLabel, replying);
    const snapshotVersion = createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 24);
    if (revision) this.cachedVersion = { key, version: snapshotVersion, expiresAt, workspace };
    return unchangedBotSnapshot(value, snapshotVersion) ?? { ...payload, snapshotVersion };
  }

  private snapshotPayload(defaultModelLabel: string, replying: ReturnType<BotSupervisor["replying"]>) {
    const workspace = this.bots.snapshot();
    const active = this.executions.active();
    const working = this.supervisor.workingConversations(active, replying);
    const summaries = this.supervisor.threadSummariesByParent?.(workspace.conversations.map((c) => c.id), working);
    const pendingApprovals = active.some((e) => e.state === "waiting_approval") ? this.executions.pendingApprovals(active) : [];
    const sources = { bots: workspace.bots, executions: active, approvals: pendingApprovals, expiresAt: Infinity };
    const needsYou = this.needsYouSnapshot(this.needsYouRows(sources));
    return {
      ...workspace,
      bots: workspace.bots.map(phoneAvatar),
      // Every task thread with its status, so the phone can name, badge and open one from the list or a notification.
      threads: workspace.conversations.flatMap((conversation) =>
        (summaries ? summaries.get(conversation.id) ?? [] : this.supervisor.threadSummaries(conversation.id, working))
          .map((thread) => ({ ...thread, parentId: conversation.id }))),
      schedules: this.schedules.list(),
      scheduleRuns: this.schedules.runs({ limit: 100 }),
      replying,
      executions: this.executions.list({ limit: 100 }).map(publicExecution),
      pendingApprovals,
      defaultModelLabel,
      expiresAt: sources.expiresAt,
      needsYou: needsYou.rows,
      needsYouRevision: needsYou.revision,
    };
  }

  messages(value: unknown) {
    const input = record(value);
    const conversationId = id(input.conversationId);
    if (!this.bots.getConversation(conversationId)) throw new Error("Bot 对话不存在");
    const limit = typeof input.limit === "number" && Number.isFinite(input.limit) ? Math.min(Math.max(Math.trunc(input.limit), 1), 200) : 100;
    return this.bots.messages(conversationId, { limit, ...(input.beforeId === undefined ? {} : { beforeId: id(input.beforeId) }) });
  }

  /** Preserve provider, account, source and availability metadata from the Mac's unified catalog. */
  modelOptions(): Promise<BrainModelOption[]> { return this.modelCatalog(); }

  setOptions(value: unknown) {
    const input = record(value);
    const conversationId = id(input.conversationId);
    if (!this.bots.getConversation(conversationId)) throw new Error("Bot 对话不存在");
    if (input.brainProvider !== undefined && !isBrainProvider(input.brainProvider)) throw new Error("无效的模型提供方");
    return this.bots.setConversationOptions(conversationId, {
      ...(input.brainProvider === undefined ? {} : { brainProvider: input.brainProvider }),
      ...(input.brainModel === undefined ? {} : { brainModel: input.brainModel }),
      ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }),
      ...(input.approvalLevel === undefined ? {} : { approvalLevel: input.approvalLevel }),
    });
  }

  create(value: unknown) {
    const input = record(value);
    if (typeof input.operationKey !== "string") throw new Error("Bot 创建编号无效");
    const draft: BotDraftInput = parseBotDraft(input.draft);
    const hosts = this.workspace().hosts.map(({ host }) => host.id);
    if (draft.runHostId && !hosts.includes(draft.runHostId)) throw new Error("默认主机不存在");
    if (draft.hostIds?.some((hostId) => !hosts.includes(hostId))) throw new Error("可见主机不存在");
    return this.bots.createBot(draft, input.operationKey);
  }

  private botSession(workspace: AppSnapshot, hostId: string, sessionId: string) {
    const host = workspace.hosts.find(({ host }) => host.id === hostId);
    const session = host?.sessions.find((item) => item.id === sessionId);
    if (!sessionCapabilities(session).canAdoptByBot) throw new Error("云端会话只读，不能交给 Bot 接管");
    return session;
  }

  linkSession(value: unknown) {
    const input = record(value);
    const conversationId = id(input.conversationId);
    const hostId = id(input.hostId);
    const sessionId = id(input.sessionId);
    const conversation = this.bots.getConversation(conversationId);
    if (!conversation) throw new Error("Bot 对话不存在");
    const session = this.botSession(this.workspace(), hostId, sessionId);
    if (!session || !sessionBackendId(session)) throw new Error("只能关联 Mac 中已有的 tmux 会话");
    if (conversation.linkedTargets.some((target) => target.hostId === hostId && target.sessionId === sessionId)) return conversation;
    if (conversation.linkedTargets.length >= 4) throw new Error("一个 Bot 对话最多关联 4 个会话");
    return this.bots.setConversationOptions(conversationId, { linkedTargets: [...conversation.linkedTargets, { hostId, sessionId }] });
  }

  unlinkSession(value: unknown) {
    const input = record(value);
    const conversationId = id(input.conversationId);
    const hostId = id(input.hostId);
    const sessionId = id(input.sessionId);
    const conversation = this.bots.getConversation(conversationId);
    if (!conversation) throw new Error("Bot 对话不存在");
    return this.bots.setConversationOptions(conversationId, {
      linkedTargets: conversation.linkedTargets.filter((target) => target.hostId !== hostId || target.sessionId !== sessionId),
    });
  }

  send(value: unknown) {
    const input = record(value);
    const conversationId = id(input.conversationId);
    const clientMessageId = id(input.clientMessageId);
    const text = requiredText(input.text, 20_000);
    const conversation = this.bots.getConversation(conversationId);
    if (!conversation) throw new Error("Bot 对话不存在");
    const attachments = this.attachments(input.attachments);
    // A reply to one message keeps its quote and, in a group, addresses its author, as on the Mac.
    const replyTo = input.replyToMessageId === undefined ? undefined : resolveReplyTo(this.bots, conversationId, id(input.replyToMessageId));
    // An answer to a waiting plan, question or report goes to that execution,
    // as on the Mac, even when the conversation has linked sessions.
    if (input.replyToExecutionId !== undefined) {
      const executionReply = id(input.replyToExecutionId);
      this.supervisor.validateUserMessage(conversationId, executionReply, text);
      const result = this.bots.appendMessage({
        conversationId, clientMessageId, sender: "me", text,
        ...(attachments.length ? { meta: { kind: "attachments", items: attachments } } : {}),
        ...(replyTo ? { replyTo } : {}),
      });
      if (result.created) this.supervisor.onUserMessage(result.message, executionReply);
      return result.message;
    }
    if (conversation.linkedTargets.length && !replyTo) {
      // The link may predate the cloud metadata on a restored terminal.
      const workspace = this.workspace();
      for (const target of conversation.linkedTargets) this.botSession(workspace, target.hostId, target.sessionId);
      return this.supervisor.createExecutions({
        conversationId,
        clientMessageId,
        goal: text,
        mode: executionModeForMessage(text, attachments),
        targets: conversation.linkedTargets,
        ...(attachments.length ? { attachments } : {}),
      }).map(publicExecution);
    }
    const result = this.bots.appendMessage({
      conversationId, clientMessageId, sender: "me", text,
      ...(attachments.length ? { meta: { kind: "attachments", items: attachments } } : {}),
      ...(replyTo ? { replyTo } : {}),
    });
    if (result.created) this.supervisor.onUserMessage(result.message);
    return result.message;
  }

  // ---- Group rooms: Stop, members and lead, new thread, the approval dock ----------------------

  /** `{ conversationId, botId? }`: stops every member's running work in the room, or one member's. */
  groupStop(value: unknown) { return this.groupRoom().stop(value); }

  /** `{ conversationId, memberIds, leadBotId?, leadLevel? }`: the room's members and lead. */
  groupMembers(value: unknown) { return this.groupRoom().members(value); }

  /** `{ conversationId }`: a fresh room with the same members, lead and workspace. */
  groupNewThread(value: unknown) { return this.groupRoom().newThread(value); }

  /**
   * `{ conversationId }`: every member's pending permission requests in the room and its threads,
   * oldest first, for the phone's dock; each is answered with mobile:bot-execution-action.
   */
  groupApprovals(value: unknown) {
    const conversationId = id(record(value).conversationId);
    const conversation = this.bots.getConversation(conversationId);
    if (!conversation || conversation.kind !== "group") throw new Error("只有群聊有批准栏");
    const room = conversation.parentId ?? conversation.id;
    const ids = new Set([room, ...this.bots.threads(room).map((thread) => thread.id)]);
    const approvals = this.executions.active().flatMap((execution) => {
      if (!ids.has(execution.conversationId) || execution.state !== "waiting_approval") return [];
      const pending = this.executions.pendingApproval(execution.id);
      if (!pending) return [];
      const { paneSeq: _paneSeq, ...approval } = pending;
      return [{ ...approval, botId: execution.botId, botName: this.bots.getBot(execution.botId)?.name ?? null, conversationId: execution.conversationId, target: execution.target }];
    }).sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
    return { approvals };
  }

  private groupRoom() {
    return groupRoomActions(groupDeps(this.bots, this.executions, this.supervisor));
  }

  answerQuestion(value: unknown) {
    const input = record(value);
    const answers = record(input.answers);
    const entries = Object.entries(answers);
    if (!entries.length || entries.length > 20) throw new Error("回答无效");
    const parsed = Object.fromEntries(entries.map(([key, list]) => {
      if (!key || key.length > 300 || !Array.isArray(list) || !list.length || list.length > 20) throw new Error("回答无效");
      return [key, list.map((item) => requiredText(item, 4_000))];
    }));
    this.supervisor.answerNativeQuestion(id(input.executionId), parsed);
  }

  answerChoice(value: unknown) {
    const input = record(value);
    const options = input.optionIds;
    if (!Array.isArray(options) || !options.length || options.length > 20) throw new Error("选择无效");
    return this.supervisor.answerChoice(id(input.executionId), id(input.choiceId), options.map(id));
  }

  answerWorkOffer(value: unknown) {
    const input = record(value);
    if (typeof input.accept !== "boolean") throw new Error("无效的请求");
    return this.supervisor.answerWorkOffer(id(input.messageId), input.accept);
  }

  retryHandoff(value: unknown) {
    const conversationId = id(record(value).conversationId);
    if (!this.bots.getConversation(conversationId)) throw new Error("Bot 对话不存在");
    return this.supervisor.retryHeldHandoffs(conversationId);
  }

  undoMemory(value: unknown) { this.supervisor.undoMemory(id(record(value).messageId)); }

  updateBot(value: unknown) {
    const input = record(value);
    const botId = id(input.id);
    const existing = this.bots.getBot(botId);
    if (!existing) throw new Error("Bot 不存在");
    const draft = record(input.draft);
    // The phone was sent a picture avatar as an initial marked `avatarPicture`; an initial that comes
    // back unchanged keeps the picture. `avatarPicture: false` is the phone choosing the initial itself;
    // a phone that does not know the flag leaves it out and keeps the picture, as before.
    const keepPicture = existing.avatarKind === "image" && draft.avatarKind === "monogram" && !draft.avatar && draft.avatarPicture !== false;
    // An animal picture goes to the phone as its emoji; that emoji coming back unchanged keeps the picture.
    const keepAnimal = existing.avatarKind === "animal" && draft.avatarKind === "emoji" && draft.avatar === botAnimalEmoji(existing.avatar);
    const { avatarPicture: _avatarPicture, ...fields } = draft;
    const next = parseBotDraft(keepPicture ? { ...fields, avatar: existing.avatar, avatarKind: "image" }
      : keepAnimal ? { ...fields, avatar: existing.avatar, avatarKind: "animal" } : fields);
    const hosts = this.workspace().hosts.map(({ host }) => host.id);
    if (next.runHostId && !hosts.includes(next.runHostId)) throw new Error("默认主机不存在");
    if (next.hostIds?.some((hostId) => !hosts.includes(hostId))) throw new Error("可见主机不存在");
    return phoneAvatar(this.bots.updateBot(botId, next));
  }

  deleteBot(value: unknown) { this.bots.deleteBot(id(record(value).id)); }

  renameConversation(value: unknown) {
    const input = record(value);
    return this.bots.renameConversation(id(input.id), input.name);
  }

  /** Group chats only; a temporary workspace on the Mac is left in place. */
  deleteConversation(value: unknown) { this.bots.deleteConversation(id(record(value).id)); }

  private attachments(value: unknown): MessageAttachment[] {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > 50) throw new Error("一次最多关联 50 项");
    const snapshot = this.workspace();
    const items = value.map((item): MessageAttachment => {
      const reference = record(item);
      const kind = reference.kind;
      const resourceId = id(reference.id);
      if (kind === "task") {
        const task = snapshot.tasks.find((candidate) => candidate.id === resourceId);
        if (!task) throw new Error("任务已不存在，请刷新后重试");
        return { kind, id: resourceId, label: task.title, context: `${task.title}\n${task.description ?? ""}`.slice(0, 8_000), taskIds: [resourceId] };
      }
      if (kind === "stage") {
        const stage = snapshot.stages.find((candidate) => candidate.id === resourceId);
        if (!stage) throw new Error("任务列已不存在，请刷新后重试");
        const tasks = snapshot.tasks.filter((task) => task.stage === resourceId);
        if (tasks.length > 2_000) throw new Error("这一列任务太多，请逐项关联");
        return { kind, id: resourceId, label: stage.labelZh, context: tasks.map((task) => `${task.title}: ${task.description ?? ""}`).join("\n").slice(0, 8_000), taskIds: tasks.map((task) => task.id) };
      }
      if (kind === "host") {
        const host = snapshot.hosts.find((candidate) => candidate.host.id === resourceId);
        if (!host) throw new Error("主机已不存在，请刷新后重试");
        return { kind, id: resourceId, label: host.host.displayName };
      }
      if (kind === "file") return { kind, id: resourceId, label: requiredText(reference.label, 160), context: requiredText(reference.context, 64_000) };
      if (kind === "image") {
        if (!IMAGE_ATTACHMENT_ID.test(resourceId) || !this.images?.path(resourceId)) throw new Error("图片已不存在，请重新添加");
        return { kind, id: resourceId, label: typeof reference.label === "string" && reference.label.trim() ? reference.label.trim().slice(0, 200) : "图片" };
      }
      throw new Error("手机暂不支持这种附件");
    });
    return parseAttachments(items);
  }
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("无效的 Bot 请求");
  return value as Record<string, unknown>;
}

function id(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 300) throw new Error("无效的编号");
  return value;
}

function requiredText(value: unknown, maxLength: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > maxLength) throw new Error("消息内容无效");
  return value.trim();
}

const MAX_PHONE_AVATAR_URL_BYTES = 96 * 1024;
const phoneAvatarImagePattern = /^data:image\/(?:png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/u;

/** Keep the emoji and initial for older phones and include the picture for phones that draw it. */
function phoneAvatar(bot: BotRecord): BotRecord & { avatarPicture?: true; avatarAnimalId?: string; avatarDataUrl?: string } {
  if (bot.avatarKind === "animal") {
    const emoji = botAnimalEmoji(bot.avatar);
    return emoji ? { ...bot, avatar: emoji, avatarKind: "emoji", avatarAnimalId: bot.avatar }
      : { ...bot, avatar: "", avatarKind: "monogram", avatarAnimalId: bot.avatar };
  }
  if (bot.avatarKind === "image") {
    const base64 = bot.avatar.length <= MAX_PHONE_AVATAR_URL_BYTES ? phoneAvatarImagePattern.exec(bot.avatar)?.[1] : undefined;
    return {
      ...bot, avatar: "", avatarKind: "monogram", avatarPicture: true,
      ...(base64 && base64.length % 4 === 0 ? { avatarDataUrl: bot.avatar } : {}),
    };
  }
  return bot;
}
