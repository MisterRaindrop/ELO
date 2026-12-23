// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// What a Bot's side panel reads besides its items: its chats with their workers, its recent activity
// and background runs, what comes up next, and its look-around; and handing work to a Bot. Core
// builds each at read time; the window and the phone read the same shapes.
import type { BotItemEventKind, BotItemStatus } from "./bot-items";
import type { BotScheduleRunState } from "./bot-contracts";
import type { BotChatWorkerState } from "./bot-chat-tree";
import type { LookAroundView } from "./bot-look-around";
import type { TakeoverTarget } from "./execution-contracts";

export const botViewChannels = {
  /** `{ botId, chatId?, finishedAfter?: { at, key }, query? }` → `BotChatTreeRead`. */
  chatTree: "bot:chat-tree",
  /** `{ botId }` → `BotActivityRead`. */
  activity: "bot:activity",
  /** `{ botId, patch }` → `LookAroundView`: changes the Bot's look-around setting. */
  lookAroundSave: "bot:look-around-save",
  /** `{ botId }`: the Bot looks around now; `{ started }` or `{ refused }`. */
  lookAroundNow: "bot:look-around-now",
  /** `HandToBotInput` → `HandToBotResult`. */
  handToBot: "bot:hand-to-bot",
} as const;

/** One row of a Bot's recent activity, newest first. */
export type BotActivityEntry =
  /** An Agent execution the Bot started: when it started, or how it finished. */
  | {
    kind: "worker";
    key: string;
    executionId: string;
    conversationId: string;
    title: string;
    state: BotChatWorkerState;
    agent?: string;
    /** Started by an automation (自动推进). */
    automation?: string;
    at: number;
  }
  /** One run of an automation in one of the Bot's chats. */
  | {
    kind: "run";
    key: string;
    scheduleId: string;
    name: string;
    conversationId: string;
    state: BotScheduleRunState;
    trigger: "schedule" | "manual" | "retry";
    error?: string;
    at: number;
  }
  /** Something done on one of its items: made, a status move, a comment, a snooze. */
  | {
    kind: "item";
    key: string;
    uid: string;
    number: number;
    title: string;
    conversationId: string;
    event: BotItemEventKind;
    /** Who did it: the Bot, the user, or Moshi. */
    by: "bot" | "owner" | "moshi";
    /** A status move's new status. */
    to?: BotItemStatus;
    at: number;
  }
  /** One of its looks around. */
  | {
    kind: "look";
    key: string;
    changes: number;
    posted: boolean;
    baseline?: true;
    error?: string;
    conversationId?: string;
    at: number;
  };

/** Something the Bot will do or that comes back to it, soonest first. */
export type BotUpcomingRow =
  /** An automation's next run, or a failed run's retry. */
  | { kind: "schedule"; key: string; scheduleId: string; name: string; conversationId: string; at: number; retry?: true }
  /** An item the user snoozed comes back. */
  | { kind: "snooze"; key: string; uid: string; number: number; title: string; conversationId: string; at: number }
  /** Its next look around. */
  | { kind: "look-around"; key: string; at: number };

/** A background run of the Bot: an automation run, a look around, or a memory tidy-up draft. */
export type BotBackgroundRun = {
  key: string;
  kind: "automation" | "look-around" | "tidy-up";
  name: string;
  state: "running" | "succeeded" | "failed" | "skipped" | "waiting";
  at: number;
  endedAt?: number;
  detail?: string;
  conversationId?: string;
};

export type BotAutomationSource = "schedule" | "repo_rule" | "webhook";

export interface BotAutomationRow {
  id: string;
  source: BotAutomationSource;
  name: string;
  target: string;
  enabled: boolean;
  conversationId?: string;
  triggerLabel: string;
  nextRunAt?: number;
  lastRunAt?: number;
  lastState?: "running" | "succeeded" | "failed" | "skipped" | "waiting" | "idle";
  lastError?: string;
}

export type BotActivityRead = {
  botId: string;
  /** Newest first, `BOT_ACTIVITY_LIMIT` at most. */
  feed: BotActivityEntry[];
  /** Soonest first. */
  upcoming: BotUpcomingRow[];
  /** Newest first. */
  history: BotBackgroundRun[];
  lookAround: LookAroundView;
  /** Automations in its chats, enabled or not, so the panel can say when there are none. */
  automations: number;
  /** Unified projection of schedules, repo watch rules, and webhooks with latest status receipts. */
  automationRows?: BotAutomationRow[];
};

export const BOT_ACTIVITY_LIMIT = 30;
export const BOT_HISTORY_LIMIT = 20;

/** Hand to bot: these sessions (a session row, or a sidebar folder's sessions) go to the Bot's chat. */
export type HandToBotInput = {
  botId: string;
  /** What is being handed over, as the sidebar names it. */
  label: string;
  targets: TakeoverTarget[];
  /** What the Bot should do with it; optional. */
  goal?: string;
  /** Board tasks linked to these sessions, linked to the item too. */
  taskIds?: string[];
};

export type HandToBotResult = {
  conversationId: string;
  item: { uid: string; number: number } | null;
  /** Sessions newly linked to the chat (the rest were linked already). */
  linked: number;
};

export const HAND_TO_BOT_GOAL_MAX = 500;
