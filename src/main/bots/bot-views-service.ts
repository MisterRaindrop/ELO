// A Bot's side-panel reads and actions for the window and the phone: its chats with their workers,
// its activity and what comes up next, its look around (setting, 现在看看, and the runner on its
// hours), and handing work to it. One place wires them to Core's stores.
import type { BotConversationRecord, BotMessageRecord, BotRecord, BotScheduleRecord, BotScheduleRunRecord } from "../../shared/bot-contracts";
import type { BotChatTreeRead } from "../../shared/bot-chat-tree";
import { LOOK_AROUND_EVERY_CHOICES, type BotLookAround, type LookAroundView } from "../../shared/bot-look-around";
import { botViewChannels, type BotActivityRead, type HandToBotResult } from "../../shared/bot-views";
import type { BoardStageRecord, HostSnapshot, Language, TaskRecord } from "../../shared/contracts";
import type { ExecutionRecord } from "../../shared/execution-contracts";
import type { CoreDatabase } from "../core/database";
import { BotActivity, type BotActivityDeps } from "./bot-activity";
import { BotChatTree, type BotChatTreeRequest } from "./bot-chat-tree";
import { handToBot } from "./bot-hand-to-bot";
import { lookAroundFacts, type LookFacts } from "./bot-look-around-check";
import { BotLookAroundRunner, lookAroundNote, type LookNowOutcome } from "./bot-look-around-runner";
import { BotLookAroundStore } from "./bot-look-around-store";
import type { BotItemStore } from "./BotItemStore";

export interface BotViewsDeps extends Pick<BotActivityDeps, "repoRules" | "webhooks"> {
  core: CoreDatabase;
  getLanguage?: () => Language;
  bots: {
    getBot(id: string): BotRecord | undefined;
    snapshot(): { bots: BotRecord[]; conversations: BotConversationRecord[] };
    threads(parentId: string): Array<{ id: string; taskId: string; title: string; reviewState?: "queued" | "closed"; updatedAt: string }>;
    messages(conversationId: string, options?: { limit?: number }): BotMessageRecord[];
    openDirect(botId: string): BotConversationRecord;
    setConversationOptions(id: string, options: { linkedTargets?: unknown }): BotConversationRecord;
    appendMessage(input: { conversationId: string; sender: "system"; text: string; clientMessageId?: string }): unknown;
  };
  executions: { get(id: string): ExecutionRecord | undefined };
  schedules: {
    list(conversationId?: string): BotScheduleRecord[];
    runs(options: { scheduleId?: string; limit?: number }): BotScheduleRunRecord[];
  };
  items?: Pick<BotItemStore, "botItems" | "add">;
  replying(): ReadonlyArray<{ conversationId: string; botId: string }>;
  /** The hosts with their sessions, and the board. */
  hosts(): readonly HostSnapshot[];
  board(): { tasks: readonly TaskRecord[]; stages: readonly BoardStageRecord[] };
  /** Has the Bot reply in a conversation with Moshi's note. */
  wake?(conversationId: string, botId: string, note: { from: string; text: string }): void;
  now?(): number;
}

type Handler = (input: unknown) => unknown;

const timeFormat: Record<Language, Intl.DateTimeFormat> = {
  en: new Intl.DateTimeFormat("en-US", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }),
  "zh-CN": new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }),
};

export class BotViews {
  readonly chatTree: BotChatTree;
  readonly activity: BotActivity;
  readonly lookStore: BotLookAroundStore;
  readonly lookRunner: BotLookAroundRunner;
  private readonly listeners = new Set<(botId: string) => void>();
  private readonly now: () => number;

  constructor(private readonly deps: BotViewsDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.chatTree = new BotChatTree({ core: deps.core, bots: deps.bots, executions: deps.executions, replying: deps.replying });
    this.lookStore = new BotLookAroundStore(deps.core, this.now);
    this.lookRunner = new BotLookAroundRunner({
      store: this.lookStore,
      botExists: (botId) => deps.bots.getBot(botId) !== undefined,
      facts: (botId, language) => this.facts(botId, language),
      post: (botId, lines, focus, language) => this.post(botId, lines, focus, language),
      getLanguage: deps.getLanguage,
      now: this.now,
      onChange: (botId) => this.listeners.forEach((listener) => listener(botId)),
    });
    this.activity = new BotActivity({
      core: deps.core,
      bots: deps.bots,
      executions: deps.executions,
      schedules: deps.schedules,
      repoRules: deps.repoRules,
      webhooks: deps.webhooks,
      lookAround: { store: this.lookStore, running: (botId) => this.lookRunner.isRunning(botId) },
      now: this.now,
    });
  }

  /** A Bot's looks started or ended. */
  onChange(listener: (botId: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  start(): void { this.lookRunner.start(); }

  stop(): void { this.lookRunner.stop(); }

  handlers(): Record<string, Handler> {
    return {
      [botViewChannels.chatTree]: (input) => this.readChatTree(input),
      [botViewChannels.activity]: (input) => this.readActivity(input),
      [botViewChannels.lookAroundSave]: (input) => this.saveLookAround(input),
      [botViewChannels.lookAroundNow]: (input) => this.lookNow(input),
      [botViewChannels.handToBot]: (input) => this.handToBot(input),
    };
  }

  readChatTree(input: unknown): BotChatTreeRead {
    const value = record(input);
    const request: BotChatTreeRequest = { botId: id(value.botId) };
    if (value.chatId !== undefined) request.chatId = id(value.chatId);
    if (value.finishedAfter !== undefined) {
      const after = record(value.finishedAfter);
      if (typeof after.at !== "number" || !Number.isFinite(after.at)) throw new Error("无效的翻页位置");
      request.finishedAfter = { at: after.at, key: id(after.key) };
    }
    if (typeof value.query === "string" && value.query.trim()) request.query = value.query.trim().slice(0, 200);
    return this.chatTree.read(request);
  }

  readActivity(input: unknown): BotActivityRead {
    return this.activity.read(id(record(input).botId));
  }

  saveLookAround(input: unknown): LookAroundView {
    const value = record(input);
    const botId = this.requireBot(value.botId);
    const patch = record(value.patch);
    const next: Partial<Omit<BotLookAround, "since">> = {};
    if (patch.on !== undefined) next.on = bool(patch.on);
    if (patch.weekdaysOnly !== undefined) next.weekdaysOnly = bool(patch.weekdaysOnly);
    if (patch.every !== undefined) {
      const every = LOOK_AROUND_EVERY_CHOICES.find((choice) => choice === patch.every);
      if (!every) throw new Error("无效的查看频率");
      next.every = every;
    }
    if (patch.focus !== undefined) {
      if (typeof patch.focus !== "string" || patch.focus.length > 500) throw new Error("关注点最多 500 个字");
      next.focus = patch.focus;
    }
    this.lookStore.saveSetting(botId, next);
    return this.lookStore.view(botId, this.lookRunner.isRunning(botId));
  }

  lookNow(input: unknown): LookNowOutcome {
    return this.lookRunner.lookNow(this.requireBot(record(input).botId));
  }

  handToBot(input: unknown): HandToBotResult {
    return handToBot({ bots: this.deps.bots, items: this.deps.items, wake: this.deps.wake, language: this.deps.getLanguage?.() }, input);
  }

  /** What the Bot keeps an eye on: its items, the board tasks of its threads and items, and the sessions linked to its chats. */
  facts(botId: string, language = this.deps.getLanguage?.()): LookFacts {
    const items = this.deps.items?.botItems(botId, { closed: true, limit: 100 }) ?? [];
    const own = this.deps.bots.snapshot().conversations.filter((conversation) => !conversation.parentId && conversation.memberIds.includes(botId));
    const taskIds = new Set<string>();
    for (const conversation of own) {
      for (const thread of this.deps.bots.threads(conversation.id)) if (thread.taskId && thread.reviewState !== "closed") taskIds.add(thread.taskId);
    }
    for (const item of items) for (const link of item.links) if (link.kind === "task" && item.status !== "done" && item.status !== "canceled") taskIds.add(link.ref);
    const board = this.deps.board();
    const stages = new Map(board.stages.map((stage) => [stage.id, stage]));
    const tasks = board.tasks.filter((task) => taskIds.has(task.id)).map((task) => {
      const stage = stages.get(task.stage);
      return { id: task.id, title: task.title, stage: task.stage, stageName: stage?.labelZh ?? task.stage,
        stageNameEn: stage?.labelEn ?? task.stage, completed: task.completed === true };
    });
    const hosts = this.deps.hosts();
    const seen = new Set<string>();
    const sessions = own.flatMap((conversation) => conversation.linkedTargets).filter((target) => target.transport !== "native").flatMap((target) => {
      const key = `${target.hostId}/${target.sessionId}`;
      if (seen.has(key)) return [];
      seen.add(key);
      const host = hosts.find((candidate) => candidate.host.id === target.hostId);
      const session = host?.sessions.find((candidate) => candidate.id === target.sessionId);
      return [{
        hostId: target.hostId,
        sessionId: target.sessionId,
        label: session?.displayName ?? target.label ?? session?.remoteSessionId ?? target.sessionId,
        session,
        hostOnline: host !== undefined && host.runtimeState !== "offline" && host.runtimeState !== "disconnected",
      }];
    });
    return lookAroundFacts({ items, tasks, sessions, now: this.now() }, language);
  }

  /** A look found changes: noted in the Bot's own chat, and the Bot told so it speaks up there. */
  private post(botId: string, lines: readonly string[], focus: string, language: Language = "zh-CN"): string | undefined {
    if (!this.deps.wake || !this.deps.bots.getBot(botId)) return undefined;
    const conversation = this.deps.bots.openDirect(botId);
    const last = this.lookStore.state(botId).lastLookedAt;
    const english = language === "en";
    const check = english ? "the last check" : "上次查看";
    const since = last ? english ? `${check} (${timeFormat[language].format(last)})` : `${check}（${timeFormat[language].format(last)}）` : check;
    const text = english ? `Look around: found ${lines.length} change${lines.length === 1 ? "" : "s"}` : `四处看看：发现 ${lines.length} 处变化`;
    this.deps.bots.appendMessage({ conversationId: conversation.id, sender: "system", text });
    this.deps.wake(conversation.id, botId, { from: english ? "ELO (Look around)" : "Moshi（四处看看）", text: lookAroundNote(lines, focus, since, language) });
    return conversation.id;
  }

  private requireBot(value: unknown): string {
    const botId = id(value);
    if (!this.deps.bots.getBot(botId)) throw new Error("Bot 不存在");
    return botId;
  }
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("无效的请求");
  return value as Record<string, unknown>;
}

function id(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 300) throw new Error("无效的编号");
  return value;
}

function bool(value: unknown): boolean {
  if (typeof value !== "boolean") throw new Error("无效的开关");
  return value;
}
