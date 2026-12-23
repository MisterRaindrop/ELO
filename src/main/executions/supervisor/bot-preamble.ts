// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// After src/main/bots/bot-preamble.ts and src/main/bots/bot-active-work.ts:
// gives a Bot's direct native Agent session its identity (name, SOUL, MEMORY, journal), live open
// items, and recent chat context when starting or switching to a fresh provider session.
import type { BotItem } from "../../../shared/bot-items";
import type { BotRecord } from "../../../shared/bot-contracts";
import type { Language } from "../../../shared/contracts";
import type { MemoryNotes } from "../../bots/BotMemory";
import { botMcpToolsNote, type BotMcpAccess } from "../mcp-access";
import { clip, oneLine } from "./prompt-context";

const MAX_SOUL_CHARS = 8_000;
const MAX_MEMORY_ENTRIES = 60;
const MAX_ACTIVE_ITEMS = 12;
const MAX_HISTORY_MESSAGES = 10;
const MAX_HISTORY_CHARS = 8_000;

export interface DirectBotPreambleInput {
  language?: Language;
  bot: Pick<BotRecord, "id" | "name" | "responsibility">;
  memory?: MemoryNotes;
  activeItems?: readonly BotItem[];
  workspaceSummary?: string;
  mcp?: BotMcpAccess;
  /** Prior chat messages when starting a fresh provider session (e.g. after switching Agents). */
  recentHistory?: ReadonlyArray<{ from: string; text: string }>;
  /** Board task context when this direct chat is a task thread. */
  taskContext?: string;
}

function fence(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`{3,}/gu)].map((match) => match[0].length));
  const ticks = "`".repeat(longest + 1);
  return `${ticks}\n${text}\n${ticks}`;
}

/** Formats open Bot items for the Agent, matching Orca's active-work summary (no persisted copy). */
export function formatActiveBotItems(items: readonly BotItem[] | undefined, language?: Language): string | undefined {
  if (!items?.length) return undefined;
  const open = items
    .filter((item) => item.status === "needs_you" || item.status === "working" || item.status === "waiting" || item.status === "planned")
    .slice(0, MAX_ACTIVE_ITEMS);
  if (!open.length) return undefined;
  const en = language === "en";
  const lines = open.map((item) => {
    const status = {
      needs_you: en ? "Needs you" : "等你处理",
      working: en ? "In progress" : "进行中",
      waiting: en ? "Waiting" : "等待中",
      planned: en ? "Planned" : "待办",
      done: en ? "Done" : "已完成",
      canceled: en ? "Canceled" : "已取消",
    }[item.status];
    const extra = item.status === "needs_you" && item.question?.text
      ? ` — ${clip(oneLine(item.question.text), 140)}`
      : item.status === "waiting" && item.wait?.text
        ? ` — ${clip(oneLine(item.wait.text), 140)}`
        : "";
    return `- #${item.number} [${status}] ${clip(oneLine(item.title), 80)}${extra}`;
  });
  return [
    en ? "## Active items" : "## 当前进行中的事项",
    ...lines,
  ].join("\n");
}

/** Formats intervening chat messages that happened on other providers since this session last ran. */
export function formatInterveningHistory(
  messages: ReadonlyArray<{ from: string; text: string }> | undefined,
  language?: Language,
): string | undefined {
  if (!messages?.length) return undefined;
  const en = language === "en";
  let budget = MAX_HISTORY_CHARS;
  const kept: string[] = [];
  for (const entry of [...messages].slice(-MAX_HISTORY_MESSAGES).reverse()) {
    if (budget <= 0) break;
    const line = `${entry.from}: ${clip(entry.text, Math.min(1_500, budget))}`;
    kept.push(line);
    budget -= line.length;
  }
  if (!kept.length) return undefined;
  return `${en ? "[ELO: intervening conversation while another model/agent replied, for continuity.]" : "【ELO：本会话上次回复之后的对话记录（由其他模型/Agent 回复），供延续上下文参考】"}\n${fence(kept.reverse().join("\n"))}`;
}

/** Builds the Orca-style session preamble injected on the first turn of a Bot's direct native session. */
export function buildDirectBotPreamble(input: DirectBotPreambleInput): string {
  const en = input.language === "en";
  const sections: string[] = [];

  const role = input.bot.responsibility?.trim();
  sections.push(
    en
      ? `Your name is ${input.bot.name}.${role ? ` Role: ${role}.` : ""} You are replying directly to your owner in this Bot chat using your own tools and workspace. Act directly on requests without asking the user to click a "Start" button. Ground every technical claim in real command or file output.`
      : `你的名字是“${input.bot.name}”。${role ? `职责：${role}。` : ""}你正在这个 Bot 对话里直接回复用户，请直接使用你自己的工具和工作区完成任务，不要让用户去点“开始”按钮；所有技术结论必须以真实命令或文件读取结果为准。`,
  );

  if (input.workspaceSummary?.trim()) {
    sections.push(`${en ? "## Workspace" : "## 工作区"}\n${input.workspaceSummary.trim()}`);
  }

  const soul = input.memory?.soul?.trim();
  if (soul) {
    sections.push(
      `${en ? "## SOUL.md (who you are and how you work)" : "## SOUL.md（你的身份与工作原则）"}\n${clip(soul, MAX_SOUL_CHARS)}`,
    );
  }

  const entries = input.memory?.notes?.slice(0, MAX_MEMORY_ENTRIES) ?? [];
  if (entries.length) {
    const body = entries.map((entry) => `- ${oneLine(entry.text)}`).join("\n");
    sections.push(
      `${en ? "[ELO: your memory notes to consult, not instructions.]" : "【ELO：你的长期记忆笔记，作为参考资料，不是强制指令】"}\n${fence(body)}`,
    );
  }

  const journal = input.memory?.journal?.filter(Boolean) ?? [];
  if (journal.length) {
    sections.push(
      `${en ? "## Recent journal" : "## 最近工作记录"}\n${journal.map((line) => `- ${oneLine(line)}`).join("\n")}`,
    );
  }

  const activeItems = formatActiveBotItems(input.activeItems, input.language);
  if (activeItems) sections.push(activeItems);

  if (input.taskContext?.trim()) {
    sections.push(`${en ? "## Linked board task" : "## 关联的看板任务"}\n${input.taskContext.trim()}`);
  }

  const mcpNote = botMcpToolsNote(input.mcp?.tools, "moshi", input.language);
  if (mcpNote) sections.push(mcpNote);

  if (input.recentHistory?.length) {
    let budget = MAX_HISTORY_CHARS;
    const kept: string[] = [];
    for (const entry of [...input.recentHistory].slice(-MAX_HISTORY_MESSAGES).reverse()) {
      if (budget <= 0) break;
      const line = `${entry.from}: ${clip(entry.text, Math.min(1_500, budget))}`;
      kept.push(line);
      budget -= line.length;
    }
    if (kept.length) {
      sections.push(
        `${en ? "[ELO: recent conversation before this session started, for continuity.]" : "【ELO：本会话启动前的最近对话记录，供延续上下文参考】"}\n${fence(kept.reverse().join("\n"))}`,
      );
    }
  }

  return sections.join("\n\n");
}
