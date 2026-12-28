// 设置 › 聊天界面, after Orca's Chat UI settings (https://github.com/stablyai/orca,
// src/renderer/src/components/settings/chat and settings/agents/surfaces): whether new Agent sessions
// open as chat, each Agent's own choice, and how the chat looks and behaves.
// Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
import { useSyncExternalStore } from "react";
import { isStructuredChatAgentId, structuredChatAgentIds, type StructuredChatAgentId } from "../../../shared/agent-catalog";
import type { NewSessionAgent } from "../../../shared/contracts";
import { fontPresets, normalizeFontFamily } from "../display-settings";

/** What a new Agent session shows first: the chat view or its own CLI in the terminal. */
export type ChatSurface = "chat" | "cli";
/** All Agents Moshi supports in structured Chat UI (Claude Code, Codex, and Orca's ACP roster). */
export type ChatAgent = StructuredChatAgentId;
export const chatAgents: readonly ChatAgent[] = structuredChatAgentIds;
export type ChatWidthMode = "compact" | "standard" | "wide" | "full";

export const chatWidthPixels: Record<ChatWidthMode, number> = {
  compact: 560,
  standard: 720,
  wide: 920,
  full: 1400,
};

export interface ChatSettings {
  /** 聊天界面已开启: new Agent sessions open as chat, unless an Agent is set otherwise below. */
  enabled: boolean;
  /** Each Agent's own choice; absent, it follows `enabled`. */
  agents: Partial<Record<ChatAgent, ChatSurface>>;
  /** The chat takes the terminal's font and colours (设置 › 外观 › 终端). */
  matchTerminal: boolean;
  /** How bright chat text is: 50 softer … 100 Moshi's own colours … 150 sharpest. */
  contrast: number;
  /** A preset stack or custom family. Empty legacy values follow the default. */
  fontFamily: string;
  fontSize: number;
  codeFontSize: number;
  width: ChatWidthMode;
  /** Turn activity cards under assistant replies. */
  showTurnDiffSummary: boolean;
  showOpenedPullRequests: boolean;
  showCiResultLines: boolean;
  /** Inline visuals (Mermaid diagrams / rich cards). */
  inlineVisuals: boolean;
  /** Chat behavior switches (Orca ChatBehaviorSetting). */
  queueFollowUps: boolean;
  scrollToLatestOnSend: boolean;
  markNewMessages: boolean;
  linkPreviews: boolean;
  composerSpellcheck: boolean;
  promptSuggestions: boolean;
  /** Idle stop in minutes; 0 disables automatic idle stop. */
  idleStopMinutes: number;
  inheritShellEnvironment: boolean;
  /** Automatically name new chats from the first turn. */
  autoName: boolean;
}

export const CHAT_SETTINGS_STORAGE_KEY = "moshi-hub.chat-settings";
export const chatContrastRange = { min: 50, max: 150, step: 5 } as const;
export const chatFontSizeRange = { min: 12, max: 20, step: 1 } as const;
export const chatCodeFontSizeRange = { min: 10, max: 18, step: 1 } as const;
export const chatIdleStopRange = { min: 0, max: 525_600 } as const;
export const chatIdleStopChoices = [0, 15, 30, 60, 120, 1_440, 4_320, 10_080] as const;

/** A fresh install opens Agents in the terminal, as Orca's does. */
export const defaultChatSettings: ChatSettings = {
  enabled: false,
  agents: {},
  matchTerminal: false,
  contrast: 100,
  fontFamily: fontPresets["google-sans"],
  fontSize: 14,
  codeFontSize: 12,
  width: "standard",
  showTurnDiffSummary: true,
  showOpenedPullRequests: true,
  showCiResultLines: true,
  inlineVisuals: true,
  queueFollowUps: true,
  scrollToLatestOnSend: true,
  markNewMessages: true,
  linkPreviews: true,
  composerSpellcheck: true,
  promptSuggestions: true,
  idleStopMinutes: 0,
  inheritShellEnvironment: true,
  autoName: true,
};

type SettingsStorage = Pick<Storage, "getItem" | "setItem">;

function browserStorage(): SettingsStorage | undefined {
  try {
    return globalThis.window?.localStorage;
  } catch {
    return undefined;
  }
}

function clampInt(value: unknown, range: { min: number; max: number }, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(range.max, Math.max(range.min, Math.round(value)));
}

function normalize(value: unknown): ChatSettings {
  const input = value && typeof value === "object" ? value as Partial<ChatSettings> : {};
  const agents: ChatSettings["agents"] = {};
  const stored = input.agents && typeof input.agents === "object" ? input.agents as Record<string, unknown> : {};
  for (const agent of chatAgents) {
    if (stored[agent] === "chat" || stored[agent] === "cli") agents[agent] = stored[agent] as ChatSurface;
  }
  const width: ChatWidthMode = input.width === "compact" || input.width === "standard" || input.width === "wide" || input.width === "full"
    ? input.width : defaultChatSettings.width;
  const idleStopMinutes = clampInt(input.idleStopMinutes, chatIdleStopRange, defaultChatSettings.idleStopMinutes);
  return {
    enabled: input.enabled === true,
    agents,
    matchTerminal: input.matchTerminal === true,
    contrast: clampInt(input.contrast, chatContrastRange, defaultChatSettings.contrast),
    fontFamily: normalizeFontFamily(input.fontFamily),
    fontSize: clampInt(input.fontSize, chatFontSizeRange, defaultChatSettings.fontSize),
    codeFontSize: clampInt(input.codeFontSize, chatCodeFontSizeRange, defaultChatSettings.codeFontSize),
    width,
    showTurnDiffSummary: input.showTurnDiffSummary !== false,
    showOpenedPullRequests: input.showOpenedPullRequests !== false,
    showCiResultLines: input.showCiResultLines !== false,
    inlineVisuals: input.inlineVisuals !== false,
    queueFollowUps: input.queueFollowUps !== false,
    scrollToLatestOnSend: input.scrollToLatestOnSend !== false,
    markNewMessages: input.markNewMessages !== false,
    linkPreviews: input.linkPreviews !== false,
    composerSpellcheck: input.composerSpellcheck !== false,
    promptSuggestions: input.promptSuggestions !== false,
    idleStopMinutes,
    inheritShellEnvironment: input.inheritShellEnvironment !== false,
    autoName: input.autoName !== false,
  };
}

export function loadChatSettings(storage: SettingsStorage | undefined = browserStorage()): ChatSettings {
  try {
    const raw = storage?.getItem(CHAT_SETTINGS_STORAGE_KEY);
    return raw ? normalize(JSON.parse(raw)) : { ...defaultChatSettings, agents: {} };
  } catch {
    return { ...defaultChatSettings, agents: {} };
  }
}

export function saveChatSettings(settings: ChatSettings, storage: SettingsStorage | undefined = browserStorage()): void {
  try {
    storage?.setItem(CHAT_SETTINGS_STORAGE_KEY, JSON.stringify(normalize(settings)));
  } catch {
    // The settings still apply for this run when storage is unavailable.
  }
}

let current: ChatSettings | undefined;
const listeners = new Set<() => void>();
// Per-window only. Reapplying a choice (even the checked card) supersedes manual pane
// toggles for that agent. Track the edit at write time so batched round trips count too.
const modeVersions = new Map<ChatAgent, number>();

export function chatModeKey(agent: ChatAgent): string {
  return `${agent}:${modeVersions.get(agent) ?? 0}`;
}

/** The settings now, read from storage once. */
export function chatSettings(): ChatSettings {
  current ??= loadChatSettings();
  return current;
}

/** Saves and applies new settings everywhere they are shown. */
export function setChatSettings(next: ChatSettings, selected?: ChatAgent | "all"): void {
  const previous = chatSettings();
  current = normalize(next);
  for (const agent of chatAgents) {
    if (selected === "all" || selected === agent || previous.enabled !== current.enabled
      || previous.agents[agent] !== current.agents[agent]) {
      modeVersions.set(agent, (modeVersions.get(agent) ?? 0) + 1);
    }
  }
  saveChatSettings(current);
  for (const listener of [...listeners]) listener();
}

export function setGlobalChatSurface(surface: ChatSurface): void {
  setChatSettings({ ...chatSettings(), enabled: surface === "chat", agents: {} }, "all");
}

/** The two-way overview follows the default when its choice matches. Detail also offers explicit pins. */
export function setAgentSurface(agent: ChatAgent, choice: ChatSurface | "follow", explicit = false): void {
  const settings = chatSettings();
  const agents = { ...settings.agents };
  if (choice === "follow" || (!explicit && choice === (settings.enabled ? "chat" : "cli"))) delete agents[agent];
  else agents[agent] = choice;
  setChatSettings({ ...settings, agents }, agent);
}

export function subscribeChatSettings(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The settings, re-rendering when they change. */
export function useChatSettings(): ChatSettings {
  return useSyncExternalStore(subscribeChatSettings, chatSettings, chatSettings);
}

/** Whether 聊天界面 is on: new Agent sessions open as chat unless an Agent is set otherwise. */
export function chatUiEnabled(settings: ChatSettings = chatSettings()): boolean {
  return settings.enabled;
}

function chatAgent(agent: string): ChatAgent | undefined {
  if (isStructuredChatAgentId(agent)) return agent;
  const name = agent.toLowerCase();
  if (name === "agy") return "antigravity";
  if (isStructuredChatAgentId(name)) return name;
  return name.includes("claude") ? "claude" : name.includes("codex") ? "codex" : undefined;
}

/**
 * How a new session of `agent` opens: its own choice, else the 聊天界面 default. Agents with no
 * chat (a plain shell, anything Moshi cannot read) always open as CLI.
 */
export function agentDefaultSurface(agent: string, settings: ChatSettings = chatSettings()): ChatSurface {
  const known = chatAgent(agent);
  if (!known) return "cli";
  return settings.agents[known] ?? (settings.enabled ? "chat" : "cli");
}

/**
 * What the new-session page starts for an Agent, decided in this one place: "chat" is a structured
 * chat (Moshi runs Claude Code, Codex, or an ACP Agent with no terminal, as Orca's native chat),
 * "terminal" a session with the Agent's CLI in it.
 */
export function newSessionView(agent: NewSessionAgent, settings: ChatSettings = chatSettings()): "chat" | "terminal" {
  return agent !== "shell" && agentDefaultSurface(agent, settings) === "chat" ? "chat" : "terminal";
}
