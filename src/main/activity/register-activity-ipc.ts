// The activity view's IPC (the window's only, never the phone's): the hover card's latest reply,
// the Dock badge, and session notifications that open their session when clicked.
import { ipcMain } from "electron";
import {
  ACTIVITY_REDACTED,
  activityBadgeText,
  activityChannels,
  isActivityAiSummaryProvider,
  isActivityFocusTarget,
  normalizeActivityAiSummarySettings,
  type ActivityAiSummarySettingsSnapshot,
  type ActivityFocusTarget,
  type ActivityNotifyInput,
  type ActivityPreview,
  type ActivityPreviewInput,
  type AgentNotificationContext,
  type SessionTitlesSnapshot,
  type SetSessionTitleInput,
} from "../../shared/activity";
import { redactSecretLines } from "../../shared/bot-text-scan";
import { defaultPluginModelSettings, pluginModelNameProblem, pluginModelProviders } from "../../shared/plugins/plugin-model-settings";

import { resolveActivityAiSummaryTarget } from "./activity-ai-summary";
import type { ExtendedAgentNotificationContext, MutedWorktreePath } from "./session-notifications";

export interface ActivityIpcDeps {
  preview?: (input: ActivityPreviewInput) => Promise<ActivityPreview>;
  aiSummarySettingsGet?: () => Promise<ActivityAiSummarySettingsSnapshot>;
  aiSummarySettingsSave?: (input: unknown) => Promise<ActivityAiSummarySettingsSnapshot>;
  sessionTitlesGet?: () => Promise<SessionTitlesSnapshot>;
  sessionTitleSet?: (input: SetSessionTitleInput) => Promise<SessionTitlesSnapshot>;
  /** Sets the Dock badge text ("" clears it); absent where there is no Dock. */
  setBadge?: (text: string) => void;
  notify: (input: ActivityNotifyInput) => void;
  agentContext?: (input: ExtendedAgentNotificationContext) => void;
  /** The clicked notification's target waiting for the window, taken once. */
  takeFocus?: () => ActivityFocusTarget | undefined;
}

const isMutedWorktreePath = (value: unknown): value is MutedWorktreePath => {
  if (!value || typeof value !== "object") return false;
  const { hostId, path } = value as Record<string, unknown>;
  return typeof hostId === "string" && hostId.length > 0 && hostId.length <= 200
    && typeof path === "string" && path.length > 0 && path.length <= 4_096;
};

const text = (value: unknown, max: number): string | undefined =>
  typeof value === "string" && value.trim() ? value.slice(0, max) : undefined;

function defaultAiSummarySnapshot(): ActivityAiSummarySettingsSnapshot {
  const settings = normalizeActivityAiSummarySettings(undefined);
  const availableProviders = { deepseek: false, openai: false, custom: false };
  return { settings, availableProviders, resolved: resolveActivityAiSummaryTarget(settings, defaultPluginModelSettings, availableProviders) };
}

function validateAiSummarySettings(input: unknown): void {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("智能摘要设置无效");
  const { enabled, provider, models } = input as Record<string, unknown>;
  if (enabled !== undefined && typeof enabled !== "boolean") throw new Error("智能摘要开关无效");
  if (provider !== undefined && !isActivityAiSummaryProvider(provider)) throw new Error("智能摘要服务商无效");
  if (models === undefined) return;
  if (!models || typeof models !== "object" || Array.isArray(models)) throw new Error("智能摘要模型设置无效");
  for (const provider of pluginModelProviders) {
    const model = (models as Record<string, unknown>)[provider];
    if (model === undefined) continue;
    if (typeof model !== "string") throw new Error("智能摘要模型名无效");
    const problem = pluginModelNameProblem(model);
    if (problem) throw new Error(problem);
  }
}

export function activityHandlers(deps: ActivityIpcDeps): Record<string, (input: unknown) => unknown> {
  return {
    [activityChannels.preview]: async (input: unknown): Promise<ActivityPreview> => {
      if (!isActivityFocusTarget(input)) throw new Error("Invalid activity preview request");
      const { hostId, sessionId, eventId, useAiSummary } = input as ActivityFocusTarget & { eventId?: unknown; useAiSummary?: unknown };
      if (eventId !== undefined && (typeof eventId !== "string" || eventId.length > 512)) throw new Error("Invalid activity preview event ID");
      if (useAiSummary !== undefined && typeof useAiSummary !== "boolean") throw new Error("Invalid activity AI summary flag");
      if (!deps.preview) return { available: false, reason: "读不到 Agent 的会话记录" };
      return deps.preview({
        hostId, sessionId,
        ...(eventId !== undefined ? { eventId } : {}),
        ...(useAiSummary !== undefined ? { useAiSummary } : {}),
      });
    },
    [activityChannels.aiSummarySettingsGet]: async (): Promise<ActivityAiSummarySettingsSnapshot> =>
      deps.aiSummarySettingsGet?.() ?? defaultAiSummarySnapshot(),
    [activityChannels.aiSummarySettingsSave]: async (input: unknown): Promise<ActivityAiSummarySettingsSnapshot> => {
      validateAiSummarySettings(input);
      return deps.aiSummarySettingsSave?.(input) ?? defaultAiSummarySnapshot();
    },
    [activityChannels.sessionTitlesGet]: async (): Promise<SessionTitlesSnapshot> =>
      deps.sessionTitlesGet?.() ?? {},
    [activityChannels.sessionTitleSet]: async (input: unknown): Promise<SessionTitlesSnapshot> => {
      if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid session title request");
      const { sessionId, title } = input as Record<string, unknown>;
      if (typeof sessionId !== "string" || !sessionId.trim() || sessionId.length > 200) throw new Error("Invalid session ID");
      if (title !== undefined && (typeof title !== "string" || title.length > 200)) throw new Error("Invalid session title");
      return deps.sessionTitleSet?.({ sessionId, ...(title !== undefined ? { title } : {}) }) ?? {};
    },
    [activityChannels.badge]: (input: unknown): void => {
      const count = (input as { count?: unknown } | null)?.count;
      if (typeof count !== "number" || !Number.isFinite(count)) throw new Error("Invalid badge count");
      deps.setBadge?.(activityBadgeText(count));
    },
    [activityChannels.agentContext]: (input: unknown): void => {
      const value = (input ?? {}) as Partial<ExtendedAgentNotificationContext>;
      if (typeof value.enabled !== "boolean" || (value.language !== "zh-CN" && value.language !== "en")
        || !Array.isArray(value.exposedSessions) || value.exposedSessions.length > 1_000
        || !value.exposedSessions.every(isActivityFocusTarget)) throw new Error("Invalid Agent notification context");
      const mutedSessions = Array.isArray(value.mutedSessions)
        ? value.mutedSessions.slice(0, 1_000).filter(isActivityFocusTarget)
        : undefined;
      const mutedWorktreePaths = Array.isArray(value.mutedWorktreePaths)
        ? value.mutedWorktreePaths.slice(0, 1_000).filter(isMutedWorktreePath)
        : undefined;
      deps.agentContext?.({
        enabled: value.enabled,
        language: value.language,
        exposedSessions: value.exposedSessions,
        ...(mutedSessions ? { mutedSessions } : {}),
        ...(mutedWorktreePaths ? { mutedWorktreePaths } : {}),
      });
    },
    [activityChannels.focusTake]: (): ActivityFocusTarget | null => deps.takeFocus?.() ?? null,
    [activityChannels.notify]: (input: unknown): void => {
      const value = (input ?? {}) as Record<string, unknown>;
      const title = text(value.title, 400);
      // A body never carries a key to the notification centre, whatever a caller puts in it.
      const raw = text(value.body, 1_000);
      const body = raw === undefined ? undefined : redactSecretLines(raw, ACTIVITY_REDACTED);
      if (!title || !body) throw new Error("Invalid notification");
      const focus = value.focus === undefined ? undefined : isActivityFocusTarget(value.focus) ? value.focus : null;
      if (focus === null) throw new Error("Invalid notification target");
      const { kind } = value;
      deps.notify({
        title, body, ...(focus ? { focus: { hostId: focus.hostId, sessionId: focus.sessionId } } : {}),
        ...(kind === "completed" || kind === "long-command" || kind === "bell" ? { kind } : {}),
        ...(typeof value.localRuleEnabled === "boolean" ? { localRuleEnabled: value.localRuleEnabled } : {}),
      });
    },
  };
}

export function registerActivityIpc(
  deps: ActivityIpcDeps,
  trustedSender: (event: Electron.IpcMainInvokeEvent) => boolean,
): () => void {
  const handlers = activityHandlers(deps);
  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, (event, input) => {
      if (event.senderFrame !== event.sender.mainFrame || !trustedSender(event)) throw new Error("Untrusted activity request");
      return handler(input);
    });
  }
  return () => Object.keys(handlers).forEach((channel) => ipcMain.removeHandler(channel));
}
