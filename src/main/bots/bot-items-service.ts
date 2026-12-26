// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// The user's side of Bot items, for the window and the phone: reads, comments, status moves and
// snoozes, a linked PR's live state, and Needs you. A comment or a move on an item tells its Bot (Orca's
// item mail): Moshi notes it in the item's conversation and has the Bot reply there.
import type { BotConversationRecord, BotRecord, MessageAttachment } from "../../shared/bot-contracts";
import {
  BOT_ITEM_DEFAULT_STALE_DAYS,
  botItemActivityAt,
  botItemChannels,
  boardCompletionCopy,
  botItemStatusName,
  botItemWaitReasonName,
  formatBotItemNumber,
  isBotItemStatus,
  isBotItemWaitReason,
  type BotItem,
  type BotItemOwnerCommentInput,
  type BotItemOwnerSnoozeInput,
  type BotItemOwnerStatusInput,
} from "../../shared/bot-items";
import type { Language, SessionRecord } from "../../shared/contracts";
import type { ApprovalRecord, ExecutionRecord } from "../../shared/execution-contracts";
import { buildNeedsYou, type NeedsYouRow, type NeedsYouSources } from "../../shared/needs-you";
import { parseAttachments, type BotRepository } from "./BotRepository";
import type { BotItemOwnerActor, BotItemStore } from "./BotItemStore";
import type { BotItemPullRequests } from "./bot-item-pull-requests";

export interface BotItemsServiceOptions {
  store: BotItemStore;
  getLanguage?: () => Language;
  bots: {
    getBot(id: string): BotRecord | undefined;
    getConversation(id: string): BotConversationRecord | undefined;
    snapshot(): { bots: BotRecord[] };
    needsYouSources?: BotRepository["needsYouSources"];
    appendMessage(input: { conversationId: string; sender: "me" | "system"; text: string; meta?: { kind: "attachments"; items: MessageAttachment[] } }): unknown;
  };
  executions: {
    active(): ExecutionRecord[];
    pendingApproval(executionId: string): (ApprovalRecord & { paneSeq?: number }) | undefined;
  };
  pullRequests?: Pick<BotItemPullRequests, "read">;
  board?: { hasDoneStage?(): Promise<boolean>; markDone(taskId: string): Promise<unknown> };
  /** Has the item's Bot reply in its conversation, with Moshi's note of what the user did. */
  wake?(conversationId: string, botId: string, note: string): void;
  now?: () => number;
}

type Handler = (input: unknown) => unknown;

export class BotItemsService {
  private boardAnswers: Promise<void> = Promise.resolve();
  constructor(private readonly options: BotItemsServiceOptions) {}

  /** The window's IPC handlers. */
  handlers(): Record<string, Handler> {
    return {
      [botItemChannels.list]: (input) => this.list(input),
      [botItemChannels.show]: (input) => this.show(input),
      [botItemChannels.comment]: (input) => this.comment(input, "desktop"),
      [botItemChannels.status]: (input) => this.status(input, "desktop"),
      [botItemChannels.snooze]: (input) => this.snooze(input, "desktop"),
      [botItemChannels.seen]: (input) => this.seen(input),
      [botItemChannels.pullRequest]: (input) => this.pullRequest(input),
      [botItemChannels.needsYou]: () => this.needsYou(),
      [botItemChannels.boardAnswer]: (input) => this.answerBoardCompletion(input),
    };
  }

  list(input: unknown) {
    const botIds = record(input).botIds;
    if (!Array.isArray(botIds) || botIds.length > 100 || !botIds.every((id) => typeof id === "string" && id.length <= 200)) throw new Error("无效的 Bot 列表");
    return this.options.store.list(botIds as string[]);
  }

  show(input: unknown) {
    const value = record(input);
    return this.options.store.show(id(value.uid), value.before === undefined ? undefined : id(value.before));
  }

  seen(input: unknown): void {
    this.options.store.markSeen(id(record(input).botId));
  }

  comment(input: unknown, device: "desktop" | "phone") {
    const value = record(input);
    const comment: BotItemOwnerCommentInput = {
      uid: id(value.uid),
      text: typeof value.text === "string" ? value.text : "",
      ...(value.attachments === undefined ? {} : { attachments: parseAttachments(value.attachments) }),
      ...(value.answers === undefined ? {} : { answers: id(value.answers) }),
      ...(value.plain === true ? { plain: true } : {}),
      ...(value.requestId === undefined ? {} : { requestId: id(value.requestId) }),
    };
    const before = this.options.store.get(comment.uid);
    const outcome = this.options.store.ownerComment(comment, owner(device));
    // A retried comment the store already had wakes nobody a second time.
    const fresh = before && before.lastEventId !== this.options.store.get(comment.uid)?.lastEventId;
    if (before && fresh) {
      const words = comment.text.trim();
      const attachments = comment.attachments ?? [];
      const english = this.options.getLanguage?.() === "en";
      const number = formatBotItemNumber(before.number);
      const where = english ? `item ${number} "${before.title}"` : `事项 ${number}「${before.title}」`;
      const note = english
        ? outcome.answered
          ? `The last user message answers your question on ${where}. The item is in progress again. Continue based on the answer and update it with item_set or item_comment.`
          : `The last user message is a comment on ${where}. Update the item with item_set or item_comment if needed.`
        : outcome.answered
          ? `上面最后一条是用户对你在${where}里的问题的回答，事项已回到「进行中」。按回答继续，并用 item_set / item_comment 更新这个事项。`
          : `上面最后一条是用户在${where}里的留言。需要时用 item_set / item_comment 更新这个事项。`;
      // The user's words go in the chat as theirs, so the Bot reads them (and their pictures) with the rest.
      this.tell(before, note, {
        sender: "me",
        text: english
          ? `${outcome.answered ? "Answer on" : "Comment on"} ${where}: ${words || "(see attachments)"}`
          : `${outcome.answered ? "回答" : "关于"}${where}：${words || "（见附件）"}`,
        ...(attachments.length ? { meta: { kind: "attachments", items: attachments } } : {}),
      });
    }
    return outcome;
  }

  status(input: unknown, device: "desktop" | "phone") {
    const value = record(input);
    if (!isBotItemStatus(value.to)) throw new Error("无效的状态");
    const uids = Array.isArray(value.uids) ? value.uids.map(id) : [];
    const move: BotItemOwnerStatusInput = {
      uids,
      to: value.to,
      ...(typeof value.reason === "string" ? { reason: value.reason } : {}),
      ...(isBotItemWaitReason(value.waitReason) ? { waitReason: value.waitReason } : {}),
      ...(typeof value.note === "string" ? { note: value.note } : {}),
    };
    const items = uids.map((uid) => this.options.store.get(uid));
    const result = this.options.store.ownerStatus(move, owner(device));
    const language = this.options.getLanguage?.();
    const english = language === "en";
    const waitReason = botItemWaitReasonName(move.waitReason ?? "other", language);
    const extra = move.to === "waiting"
      ? english ? ` (waiting for ${waitReason}: ${move.note?.trim() ?? ""})` : `（在等${waitReason}：${move.note?.trim() ?? ""}）`
      : move.to === "canceled" ? english ? ` (reason: ${move.reason?.trim() ?? ""})` : `（原因：${move.reason?.trim() ?? ""}）` : "";
    for (const [index, entry] of result.items.entries()) {
      const item = items[index];
      if (!item || entry.eventId === null) continue;
      const number = formatBotItemNumber(item.number);
      const from = botItemStatusName(entry.from, language);
      const to = botItemStatusName(move.to, language);
      const [change, instruction] = english
        ? [`moved item ${number} "${item.title}" from "${from}" to "${to}"${extra}`, "Adjust your work accordingly and keep any reply brief."]
        : [`事项 ${number}「${item.title}」从「${from}」改为「${to}」${extra}`, "按这个调整你的工作，不需要的话不用回复太多。"];
      this.tell(item, english ? `The user ${change}. ${instruction}` : `用户把${change}。${instruction}`,
        { sender: "system", text: english ? `You ${change}` : `你把${change}` }, move.to === "waiting" || move.to === "needs_you" || move.to === "done");
    }
    return result;
  }

  snooze(input: unknown, device: "desktop" | "phone") {
    const value = record(input);
    const items = Array.isArray(value.items) ? value.items.map((entry) => {
      const item = record(entry);
      return { uid: id(item.uid), othersLastEventId: id(item.othersLastEventId) };
    }) : [];
    const until = value.until === null ? null : typeof value.until === "number" ? value.until : Number.NaN;
    const snooze: BotItemOwnerSnoozeInput = { items, until };
    // A snooze is the user's own view: the Bot is not told.
    return this.options.store.ownerSnooze(snooze, owner(device));
  }

  pullRequest(input: unknown) {
    const reader = this.options.pullRequests;
    if (!reader) return { ok: false, reason: "unavailable", message: "这台 Mac 不能读取 PR。" };
    return reader.read(record(input).url);
  }

  private answerBoardCompletion(input: unknown): Promise<void> {
    const value = record(input);
    const eventId = id(value.eventId);
    const taskId = id(value.taskId);
    const language = value.language === "en" || value.language === "zh-CN" ? value.language : this.options.getLanguage?.() ?? "zh-CN";
    const t = boardCompletionCopy[language];
    if (typeof value.markDone !== "boolean") throw new Error(t.invalidDecision);
    const markDone = value.markDone;
    const answer = this.boardAnswers.then(async () => {
      const prompt = this.options.store.boardCompletions().find((entry) => entry.eventId === eventId && entry.taskId === taskId);
      if (!prompt) return;
      if (markDone) {
        if (!this.options.board || await this.options.board.hasDoneStage?.() === false) throw new Error(t.unavailable);
        await this.options.board.markDone(prompt.taskId);
      }
      this.options.store.answerBoardCompletion(prompt, markDone);
    });
    this.boardAnswers = answer.catch(() => undefined);
    return answer;
  }

  /** Everything waiting on the user from Bots; `sessions` adds terminal sessions waiting for an answer (the phone's list). */
  needsYou(
    sessions?: readonly SessionRecord[],
    language = this.options.getLanguage?.() ?? "zh-CN",
    known?: Pick<NeedsYouSources, "bots" | "executions" | "approvals"> & { expiresAt: number },
  ): NeedsYouRow[] {
    const executions = known?.executions ?? this.options.executions.active();
    const waitingIds = executions.filter((execution) => execution.state === "waiting_approval").map((execution) => execution.id);
    const { bots, approvals } = known ?? this.options.bots.needsYouSources?.(waitingIds) ?? {
      bots: this.options.bots.snapshot().bots,
      approvals: waitingIds.flatMap((id) => this.options.executions.pendingApproval(id) ?? []),
    };
    const liveBots = new Set(bots.map((bot) => bot.id));
    const items = this.options.store.openItems().filter((item) => !item.chat.gone && liveBots.has(item.owner.botId));
    const now = this.options.now?.() ?? Date.now();
    // Staleness and snooze expiry need no database write. Never cache
    // a version past the next time-driven transition.
    if (known) for (const item of items) {
      if (item.status !== "needs_you") continue;
      const expires = item.snoozedUntil !== null && item.snoozedUntil > now ? item.snoozedUntil
        : botItemActivityAt(item, now) + BOT_ITEM_DEFAULT_STALE_DAYS * 86_400_000;
      if (expires > now) known.expiresAt = Math.min(known.expiresAt, expires);
    }
    const rows = buildNeedsYou({
      language,
      executions,
      approvals,
      bots,
      // A deleted Bot's items, or those of a deleted chat, have nowhere to be answered.
      items,
      ...(sessions ? { sessions } : {}),
      now,
    });
    // Board confirmations are desktop actions. Phone Needs you keeps its existing answer contract.
    if (!sessions) for (const prompt of this.options.store.boardCompletions()) {
      if (prompt.source !== "activity") continue;
      rows.push({ key: `board:${prompt.eventId}:${prompt.taskId}`, kind: "item", approval: false,
        title: prompt.title, detail: boardCompletionCopy[language].question(prompt.title), at: prompt.at,
        botId: prompt.botId, conversationId: prompt.conversationId, itemUid: prompt.uid, itemNumber: prompt.number,
        boardCompletion: prompt });
    }
    return rows.sort((left, right) => Number(right.approval) - Number(left.approval) || right.at - left.at);
  }

  /** Notes in the item's conversation what the user did, and has its Bot reply there knowing it. */
  private tell(item: BotItem, note: string, shown: { sender: "me" | "system"; text: string; meta?: { kind: "attachments"; items: MessageAttachment[] } }, shouldWake = true): void {
    const { bots, wake } = this.options;
    const conversation = bots.getConversation(item.chat.id);
    if (!conversation || !bots.getBot(item.owner.botId)) return;
    bots.appendMessage({ conversationId: conversation.id, ...shown });
    if (shouldWake) wake?.(conversation.id, item.owner.botId, note);
  }
}

function owner(device: "desktop" | "phone"): BotItemOwnerActor {
  return { kind: "owner", device };
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("无效的请求");
  return value as Record<string, unknown>;
}

function id(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 300) throw new Error("无效的编号");
  return value;
}
