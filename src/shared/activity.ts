// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// The activity view's channels (Orca's Agents feed and its notifications): a short preview of an
// Agent's latest reply for a thread's hover card, the Dock badge, and session notifications whose
// click opens the session they are about.

import type { Language, SessionRecord } from "./contracts";
import { hasReportedTurnState, hasUnknownTurnState } from "./session-turn-state";
import { subagentAggregateState } from "./subagent-roster";

export const activityChannels = {
  /** The latest reply of the Agent in a terminal session, read from its own record (hover card / card view). */
  preview: "activity:preview",
  /** Read inbox AI summary settings + live provider readiness (never returns API keys). */
  aiSummarySettingsGet: "activity:ai-summary-settings-get",
  /** Save inbox AI summary settings and return the updated readiness snapshot. */
  aiSummarySettingsSave: "activity:ai-summary-settings-save",
  /** Read cached/resolved semantic sidebar titles keyed by session id. */
  sessionTitlesGet: "activity:session-titles-get",
  /** Set or clear a manual custom sidebar title for a session. */
  sessionTitleSet: "activity:session-title-set",
  /** The Dock icon's badge: what the sidebar's bell counts. */
  badge: "activity:badge",
  /** The saved Agent notification switch and the sessions exposed by the unread tracking rule. */
  agentContext: "activity:agent-context",
  /** A notification about a session; clicking it opens that session. */
  notify: "activity:notify",
  /** The session a clicked notification names, taken once from main (null when none waits). */
  focusTake: "activity:focus-take",
} as const;

/** Main → window: a session notification was clicked; take its target (`focusTake`). */
export const activityFocusChannel = "activity:focus-session";
/** Main → window: resolved or customized sidebar session titles changed. */
export const activitySessionTitlesChannel = "activity:session-titles-updated";

export type SessionTitleSource = "custom" | "native" | "llm" | "rule";

export interface SessionTitleEntry {
  title: string;
  source: SessionTitleSource;
  conversationId?: string;
  language?: Language;
  updatedAt: number;
}

export type SessionTitlesSnapshot = Readonly<Record<string, SessionTitleEntry>>;

export interface SetSessionTitleInput {
  sessionId: string;
  /** Empty or omitted clears the manual title and restores automatic summarization. */
  title?: string;
}

export interface ActivityFocusTarget {
  hostId: string;
  sessionId: string;
}

export interface ActivityPreviewInput {
  hostId: string;
  sessionId: string;
  /** Optional turn event identifier used for per-turn AI summary caching. */
  eventId?: string;
  /** When true and AI summary is enabled & configured, enrich the preview via the configured LLM. */
  useAiSummary?: boolean;
}

/** The Agent's latest reply, clipped, plus optional card context metadata, or why there is none. */
export type ActivityPreview =
  | {
      available: true;
      text: string;
      at?: string;
      /** Semantic task title extracted from the session transcript (first meaningful user ask or LLM summary). */
      title?: string;
      /** Concise plain-text summary stripped of markdown noise, emitted when cleaner than raw text. */
      summary?: string;
      /** Latest model identifier observed in the session record. */
      model?: string;
      /** Latest tool/progress clue observed near the tail of the session record. */
      progress?: string;
      /** Whether title/summary came from local rules or the configured AI summary model. */
      summarySource?: "rule" | "llm";
    }
  | { available: false; reason: string };

export const activityAiSummaryProviders = ["follow-default", "deepseek", "openai", "custom"] as const;
export type ActivityAiSummaryProvider = (typeof activityAiSummaryProviders)[number];
export type ActivityAiSummaryConcreteProvider = "deepseek" | "openai" | "custom";

export interface ActivityAiSummarySettings {
  enabled: boolean;
  /** "follow-default" uses the active PluginModelSettings provider & model; otherwise overrides. */
  provider: ActivityAiSummaryProvider;
  /** Optional explicit model override per provider; "" falls back to that provider's saved/default model. */
  models: Record<ActivityAiSummaryConcreteProvider, string>;
}

export const DEFAULT_ACTIVITY_AI_SUMMARY_SETTINGS: Readonly<ActivityAiSummarySettings> = {
  enabled: false,
  provider: "follow-default",
  models: { deepseek: "", openai: "", custom: "" },
};

export interface ActivityAiSummaryResolvedTarget {
  ready: boolean;
  provider: ActivityAiSummaryConcreteProvider;
  providerLabel: string;
  model: string;
  /** Human-readable reason when ready is false (e.g. missing API key / missing model / missing base URL). */
  reason?: string;
}

export interface ActivityAiSummarySettingsSnapshot {
  settings: ActivityAiSummarySettings;
  /** Live readiness of the currently selected provider + model. */
  resolved: ActivityAiSummaryResolvedTarget;
  /** Which providers currently have a saved API key (Keychain or env). */
  availableProviders: Record<ActivityAiSummaryConcreteProvider, boolean>;
}

export function isActivityAiSummaryProvider(value: unknown): value is ActivityAiSummaryProvider {
  return typeof value === "string" && (activityAiSummaryProviders as readonly string[]).includes(value);
}

export function normalizeActivityAiSummarySettings(value: unknown): ActivityAiSummarySettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {
      ...DEFAULT_ACTIVITY_AI_SUMMARY_SETTINGS,
      models: { ...DEFAULT_ACTIVITY_AI_SUMMARY_SETTINGS.models },
    };
  }
  const raw = value as Record<string, unknown>;
  const rawModels = raw.models && typeof raw.models === "object" && !Array.isArray(raw.models)
    ? (raw.models as Record<string, unknown>)
    : {};
  const cleanModel = (v: unknown): string => (typeof v === "string" ? v.trim().slice(0, 200) : "");
  return {
    enabled: raw.enabled === true,
    provider: isActivityAiSummaryProvider(raw.provider) ? raw.provider : "follow-default",
    models: {
      deepseek: cleanModel(rawModels.deepseek),
      openai: cleanModel(rawModels.openai),
      custom: cleanModel(rawModels.custom),
    },
  };
}

/** Format a raw provider model ID (e.g. "claude-sonnet-4-6-20260101") into a compact display label. */
export function formatActivityModelLabel(raw?: string): string {
  const value = raw?.trim();
  if (!value) return "";
  const claude = /^claude-(opus|sonnet|haiku)-(\d+)(?:[.-](\d+))?/iu.exec(value);
  if (claude) {
    const family = claude[1][0].toUpperCase() + claude[1].slice(1).toLowerCase();
    return claude[3] ? `${family} ${claude[2]}.${claude[3]}` : `${family} ${claude[2]}`;
  }
  const gemini = /^gemini-([0-9.]+)-([a-z0-9-]+?)(?:-(?:preview|exp|latest|\d{4,}))*$/iu.exec(value);
  if (gemini) {
    const variant = gemini[2].split("-").map((part) => part ? part[0].toUpperCase() + part.slice(1) : "").join(" ");
    return `Gemini ${gemini[1]} ${variant}`.trim();
  }
  const gpt = /^(gpt-[0-9.]+[a-z0-9-]*)$/iu.exec(value);
  if (gpt) return gpt[1].replace(/^gpt/iu, "GPT");
  return value.length > 28 ? `${value.slice(0, 27)}…` : value;
}

export type ActivityNotificationKind = "approval" | "completed" | "long-command" | "bell";

export const DEFAULT_AGENT_COMPLETION_DEBOUNCE_MS = 8_000;

export interface ActivityNotifyInput {
  title: string;
  body: string;
  focus?: ActivityFocusTarget;
  kind?: ActivityNotificationKind;
  localRuleEnabled?: boolean;
}

/** How much of the end of an Agent's record a preview reads. */
export const ACTIVITY_PREVIEW_TAIL_BYTES = 128 * 1024;
/** How much of the beginning of an Agent's record a preview reads when the file exceeds the tail window. */
export const ACTIVITY_PREVIEW_HEAD_BYTES = 64 * 1024;
/** The longest preview the window is sent. */
export const ACTIVITY_PREVIEW_MAX_CHARS = 800;
/** What a line that looks like it holds a key shows in a preview or a notification instead. */
export const ACTIVITY_REDACTED = "[已隐藏：看起来含有密钥]";

export function isActivityFocusTarget(value: unknown): value is ActivityFocusTarget {
  if (!value || typeof value !== "object") return false;
  const { hostId, sessionId } = value as Record<string, unknown>;
  return typeof hostId === "string" && hostId.length > 0 && hostId.length <= 200
    && typeof sessionId === "string" && sessionId.length > 0 && sessionId.length <= 200;
}

/** The Dock badge's text for a count: nothing at 0, "99+" past 99. */
export function activityBadgeText(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "";
  return count > 99 ? "99+" : String(Math.floor(count));
}

/** Window → main: no separate visibility rule for notifications and reading terminal turns. */
export interface AgentNotificationContext {
  enabled: boolean;
  language: Language;
  exposedSessions: ActivityFocusTarget[];
}

/** Only hook-owned stops and requests count; terminal output is not an Agent event. */
export function agentNotificationEvent(session: SessionRecord): { id: string; kind: "finished" | "needs-input" } | undefined {
  const canFinish = session.runtimeState !== "working" && session.runtimeState !== "waiting"
    && !subagentAggregateState(session);
  if (hasReportedTurnState(session)) {
    const report = session.programStatus!;
    const id = `program:${report.app ?? ""}:${report.seq}:${report.stateSince}`;
    if (report.state === "blocked") return { id, kind: "needs-input" };
    if (canFinish && (report.state === "done" || report.state === "error")) return { id, kind: "finished" };
    return undefined;
  }
  if (hasUnknownTurnState(session)) return undefined;
  const hook = session.hookState;
  if (!hook) return undefined;
  if (canFinish && hook.state === "idle" && hook.event === "Stop") {
    return { id: `stop:${hook.paneId}:${hook.seq}:${session.lastActivityAt ?? ""}`, kind: "finished" };
  }
  if (hook.state === "waiting_permission") {
    // Parallel tools advance seq but leave the same request open. Older hooks have only seq.
    if (hook.permissionSeq === undefined && hook.event !== "PermissionRequest") return undefined;
    return { id: `permission:${hook.paneId}:${hook.permissionSeq ?? hook.seq}`, kind: "needs-input" };
  }
  if (session.runtimeState === "waiting" && session.attentionType === "question") {
    return { id: `question:${hook.paneId}:${hook.seq}`, kind: "needs-input" };
  }
  return undefined;
}
