// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// Hand to bot: the user gives a Bot some running work (a terminal session from its row, or the sessions
// of a sidebar folder). The sessions are linked to the Bot's own chat, an item records what it took on,
// and the Bot is told in that chat so it can look at the sessions and say what it will do.
import type { BotConversationRecord, BotRecord } from "../../shared/bot-contracts";
import { HAND_TO_BOT_GOAL_MAX, type HandToBotInput, type HandToBotResult } from "../../shared/bot-views";
import { formatBotItemNumber } from "../../shared/bot-items";
import { parseCloudSessionRef, sessionCapabilities } from "../../shared/cloud-sessions";
import type { Language, SessionRecord } from "../../shared/contracts";
import type { TakeoverTarget } from "../../shared/execution-contracts";
import type { BotItemAddInput, BotItemBotActor, BotItemWriteOutcome } from "./BotItemStore";

export interface HandToBotDeps {
  language?: Language;
  bots: {
    getBot(id: string): BotRecord | undefined;
    openDirect(botId: string): BotConversationRecord;
    setConversationOptions(id: string, options: { linkedTargets?: unknown }): BotConversationRecord;
    appendMessage(input: { conversationId: string; sender: "system"; text: string; clientMessageId?: string }): unknown;
  };
  items?: { add(input: BotItemAddInput, actor: BotItemBotActor): BotItemWriteOutcome };
  /** Has the Bot reply in the chat with Moshi's note of what it was handed. */
  wake?(conversationId: string, botId: string, note: { from: string; text: string }): void;
}

/** A conversation keeps at most this many linked sessions (as the repository allows). */
const MAX_LINKED = 50;
const LABEL_MAX = 200;
export const CLOUD_BOT_HANDOFF_ERROR = "云端会话暂不支持交给 Bot / Cloud sessions cannot be handed to a Bot yet";

// Bot views forward only the repository and target IDs. Share the supervisor's live
// session lookup per repository, without caching session records or trusting the window.
type SessionLookup = (hostId: string, sessionId: string) => SessionRecord | undefined;
const handoffSessions = new WeakMap<HandToBotDeps["bots"], SessionLookup>();
export function bindHandToBotSessions(bots: HandToBotDeps["bots"], lookup: SessionLookup): void {
  handoffSessions.set(bots, lookup);
}

const targetKey = (target: Pick<TakeoverTarget, "hostId" | "sessionId">): string => `${target.hostId}\n${target.sessionId}`;

/** Checks what the window sent; throws a plain message the dialog shows. */
export function parseHandToBot(value: unknown): HandToBotInput {
  const input = typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const botId = typeof input.botId === "string" ? input.botId.trim() : "";
  if (!botId) throw new Error("请选择一个 Bot");
  const label = typeof input.label === "string" ? input.label.trim().slice(0, LABEL_MAX) : "";
  if (!label) throw new Error("没有要交出去的会话");
  const goal = typeof input.goal === "string" ? input.goal.trim() : "";
  if (goal.length > HAND_TO_BOT_GOAL_MAX) throw new Error(`要做的事最多 ${HAND_TO_BOT_GOAL_MAX} 个字`);
  if (!Array.isArray(input.targets) || input.targets.length === 0) throw new Error("没有要交出去的会话");
  if (input.targets.length > MAX_LINKED) throw new Error(`一次最多交出 ${MAX_LINKED} 个会话`);
  const seen = new Set<string>();
  const targets: TakeoverTarget[] = [];
  for (const raw of input.targets) {
    const target = typeof raw === "object" && raw !== null ? raw as Record<string, unknown> : {};
    const hostId = typeof target.hostId === "string" ? target.hostId.trim() : "";
    const sessionId = typeof target.sessionId === "string" ? target.sessionId.trim() : "";
    if (!hostId || !sessionId || hostId.length > 200 || sessionId.length > 300) throw new Error("无效的会话");
    if (!sessionCapabilities({ cloud: parseCloudSessionRef(target.cloud) }).canAdoptByBot) throw new Error(CLOUD_BOT_HANDOFF_ERROR);
    const key = targetKey({ hostId, sessionId });
    if (seen.has(key)) continue;
    seen.add(key);
    const labelOf = typeof target.label === "string" && target.label.trim() ? target.label.trim().slice(0, LABEL_MAX) : undefined;
    targets.push({ hostId, sessionId, ...(labelOf ? { label: labelOf } : {}) });
  }
  const taskIds = Array.isArray(input.taskIds)
    ? [...new Set(input.taskIds.filter((taskId): taskId is string => typeof taskId === "string" && /^[\w:.-]{1,200}$/u.test(taskId)))].slice(0, 20)
    : [];
  return { botId, label, targets, ...(goal ? { goal } : {}), ...(taskIds.length ? { taskIds } : {}) };
}

export function handToBot(deps: HandToBotDeps, value: unknown): HandToBotResult {
  const input = parseHandToBot(value);
  const bot = deps.bots.getBot(input.botId);
  if (!bot) throw new Error("Bot 不存在");
  const lookup = handoffSessions.get(deps.bots);
  if (lookup) {
    for (const { hostId, sessionId } of input.targets) {
      const session = lookup(hostId, sessionId);
      if (!session) throw new Error("所选会话不存在，请刷新主机后重试 / Session not found. Refresh the host and try again.");
      if (!sessionCapabilities(session).canAdoptByBot) throw new Error(CLOUD_BOT_HANDOFF_ERROR);
    }
  }
  const conversation = deps.bots.openDirect(bot.id);
  const linkedKeys = new Set(conversation.linkedTargets.map(targetKey));
  const fresh = input.targets.filter((target) => !linkedKeys.has(targetKey(target)));
  if (conversation.linkedTargets.length + fresh.length > MAX_LINKED) {
    throw new Error(`${bot.name} 的对话最多关联 ${MAX_LINKED} 个会话，请先移除一些`);
  }
  if (fresh.length > 0) {
    // The repository keeps a tmux link by host and session; the name stays in the item and the note.
    deps.bots.setConversationOptions(conversation.id, {
      linkedTargets: [...conversation.linkedTargets, ...fresh.map(({ hostId, sessionId }) => ({ hostId, sessionId }))],
    });
  }
  const names = input.targets.map((target) => target.label ?? target.sessionId);
  const english = deps.language === "en";
  const shownNames = names.slice(0, 6).join(english ? ", " : "、") + (names.length > 6 ? "…" : "");
  const sessionsLine = english
    ? names.length === 1 ? `session "${names[0]}"` : `${names.length} sessions (${shownNames})`
    : names.length === 1 ? `会话「${names[0]}」` : ` ${names.length} 个会话（${shownNames}）`;
  const group = input.label === names[0] ? "" : english ? ` in "${input.label}"` : `「${input.label}」里的`;
  let item: HandToBotResult["item"] = null;
  if (deps.items) {
    const description = [
      english ? `The user handed you ${sessionsLine}${group}.` : `用户把${group}${sessionsLine}交给了你。`,
      ...(input.goal ? ["", english ? `Goal: ${input.goal}` : `要做的事：${input.goal}`] : []),
      "",
      english ? "Sessions:" : "会话：",
      ...input.targets.map((target) => english
        ? `- ${target.label ?? target.sessionId} (${target.hostId})` : `- ${target.label ?? target.sessionId}（${target.hostId}）`),
    ].join("\n");
    const title = english ? `Take over ${sessionsLine}${group}` : `接手${input.label === names[0] ? "" : `「${input.label}」的`}${sessionsLine}`;
    const outcome = deps.items.add({
      ownerBotId: bot.id,
      conversationId: conversation.id,
      title: (input.goal ?? title).slice(0, 200),
      description,
      status: "working",
      links: (input.taskIds ?? []).map((ref) => ({ kind: "task" as const, ref })),
    }, { kind: "bot", botId: bot.id, conversationId: conversation.id });
    item = { uid: outcome.uid, number: outcome.number };
  }
  const number = item ? formatBotItemNumber(item.number) : undefined;
  const itemText = number ? english ? ` and recorded as item ${number}` : `，记为事项 ${number}` : "";
  deps.bots.appendMessage({
    conversationId: conversation.id,
    sender: "system",
    text: english
      ? `You handed ${sessionsLine} to ${bot.name}${input.goal ? `: ${input.goal}` : ""}. The sessions ${fresh.length ? "were linked" : "are already linked"} to this conversation${itemText}.`
      : `你把${sessionsLine}交给了 ${bot.name}${input.goal ? `：${input.goal}` : ""}。${fresh.length ? `已关联到这个对话${itemText}。` : `这些会话已经关联在这个对话里${itemText}。`}`,
  });
  deps.wake?.(conversation.id, bot.id, {
    from: english ? "ELO (Handoff)" : "Moshi（交接）",
    text: (english ? [
      `The user just handed you ${sessionsLine}.${input.goal ? ` Goal: ${input.goal}` : " No specific goal was given."}`,
      number ? `ELO created item ${number} and linked the sessions to this conversation.` : "ELO linked the sessions to this conversation.",
      "Check the sessions first. Use read_agent_chat for Claude Code or Codex and read_session for other sessions. Use tool_search to find these tools by name. Briefly tell the user in English what you understand and what you will do next. Explain any proposed changes and wait for approval before making them.",
      number ? `Update item ${number} with item_set or item_comment as progress changes.` : "",
    ] : [
      `用户刚把${sessionsLine}交给你接手${input.goal ? `，要做的事：${input.goal}` : "，没有说具体要做什么"}。`,
      item ? `Moshi 已为它建了事项 ${formatBotItemNumber(item.number)}，并把会话关联到了这个对话。` : "Moshi 已把会话关联到了这个对话。",
      "先用 moshi 工具看看这些会话现在的进展（Claude Code / Codex 会话用 read_agent_chat，其他用 read_session；工具是延后加载的，先用 tool_search 按名字找到再调用），"
        + "然后简短告诉用户你的理解和下一步。要动手改东西时先说明，等用户同意。",
      item ? `进展变化时用 item_set / item_comment 更新事项 ${formatBotItemNumber(item.number)}。` : "",
    ]).filter(Boolean).join("\n"),
  });
  return { conversationId: conversation.id, item, linked: fresh.length };
}
