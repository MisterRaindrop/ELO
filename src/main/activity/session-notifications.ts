// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// Notifications about a terminal session (Orca's native notification delivery): clicking one brings
// the window forward and opens the session it is about. A notification is kept alive until it is
// clicked or closed, or its click would be lost once the object is collected.
import { ACTIVITY_REDACTED, DEFAULT_AGENT_COMPLETION_DEBOUNCE_MS, agentNotificationEvent, type ActivityFocusTarget, type ActivityNotifyInput, type ActivityPreview, type AgentNotificationContext } from "../../shared/activity";
import { hasReportedTurnState } from "../../shared/session-turn-state";
import { programStatusAttentionLabel, programStatusCopy } from "../../shared/program-status/presentation";
import type { SessionRecord } from "../../shared/contracts";
import { terminalExecutionStates, type ExecutionRecord } from "../../shared/execution-contracts";
import { redactSecretLines } from "../../shared/bot-text-scan";

export interface NotificationLike {
  on(event: "click" | "close" | "failed", listener: () => void): unknown;
  show(): void;
}

export interface SessionNotifierDeps {
  isSupported(): boolean;
  create(options: { title: string; body: string }): NotificationLike;
  /** Shows the window and opens the session. */
  focus(target: ActivityFocusTarget): void;
  /** How many notifications are kept for their clicks; the oldest is let go past it. */
  keep?: number;
}

export interface SessionNotifier {
  show(input: ActivityNotifyInput): void;
  /** Notifications still waiting for a click (for tests). */
  readonly pending: number;
}

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export function createSessionNotifier(deps: SessionNotifierDeps): SessionNotifier {
  const kept = new Set<NotificationLike>();
  const keep = Math.max(1, deps.keep ?? 50);
  return {
    get pending() {
      return kept.size;
    },
    show(input: ActivityNotifyInput): void {
      if (!deps.isSupported()) return;
      const notification = deps.create({ title: clip(input.title, 200), body: clip(input.body, 500) });
      const release = (): void => void kept.delete(notification);
      const target = input.focus;
      if (target) {
        kept.add(notification);
        if (kept.size > keep) kept.delete(kept.values().next().value!);
        notification.on("click", () => {
          release();
          deps.focus(target);
        });
        notification.on("close", release);
        notification.on("failed", release);
      }
      notification.show();
    },
  };
}

export interface AgentSessionNotificationDeps {
  /** Restored by main before a login launch has any window. */
  preferences?: Pick<AgentNotificationContext, "enabled" | "language">;
  completionDebounceMs?: number;
  preview(input: ActivityFocusTarget): Promise<ActivityPreview>;
  notify(input: ActivityNotifyInput): void;
  /** Active executions plus recent finished ones, whose hook timeline owns their final Stop. */
  executions(): readonly Pick<ExecutionRecord, "hostId" | "sessionId" | "target" | "paneId" | "state" | "transport" | "activities">[];
  /** Also checked in main: a blur can arrive before the window reports its new exposure. */
  windowFocused(): boolean;
}

export interface MutedWorktreePath {
  hostId: string;
  path: string;
}

export interface ExtendedAgentNotificationContext extends AgentNotificationContext {
  mutedSessions?: ActivityFocusTarget[];
  mutedWorktreePaths?: MutedWorktreePath[];
}

export interface AgentSessionNotifications {
  /** Retained OSC deduplication entries (main-process diagnostics). */
  readonly rememberedProgramEvents: number;
  configure(context: ExtendedAgentNotificationContext): void;
  observe(sessions: readonly SessionRecord[]): Promise<void>;
  stop(): void;
}

const PROGRAM_NOTIFICATION_HISTORY_LIMIT = 20;
const PROGRAM_NOTIFICATION_HISTORY_AGE_MS = 5 * 60_000;
const PROGRAM_NOTIFICATION_COOLDOWN_MS = 5000;
const PROGRAM_NOTIFICATION_PANE_LIMIT = 256;

/**
 * Watches the same hook state main publishes for local and SSH terminals. The first snapshot of a
 * session is a baseline, not news from before Moshi opened. Every later event is consumed once,
 * even while disabled, visible or Bot-owned; changing those conditions never replays old events.
 */
export function createAgentSessionNotifications(deps: AgentSessionNotificationDeps): AgentSessionNotifications {
  type Event = NonNullable<ReturnType<typeof agentNotificationEvent>>;
  type PendingCompletion = { eventId: string; timer: ReturnType<typeof setTimeout> };
  type Seen = {
    session: SessionRecord;
    event?: Event;
    events: Set<string>;
    programEvents: Map<string, number>;
    completion?: PendingCompletion;
  };
  const completionDebounceMs = deps.completionDebounceMs ?? DEFAULT_AGENT_COMPLETION_DEBOUNCE_MS;
  const known = new Map<string, Seen>();
  const programNotifications = new Map<string, number>();
  let context: ExtendedAgentNotificationContext = { enabled: true, language: "en", ...deps.preferences, exposedSessions: [], mutedSessions: [], mutedWorktreePaths: [] };
  const key = (hostId: string, sessionId: string): string => `${hostId}\0${sessionId}`;
  const isMuted = (session: SessionRecord): boolean => {
    if (context.mutedSessions?.some((target) => target.hostId === session.hostId && target.sessionId === session.id)) return true;
    const rawCwd = session.cwd?.trim();
    if (!rawCwd || !context.mutedWorktreePaths?.length) return false;
    const cwd = rawCwd.length > 1 ? rawCwd.replace(/\/+$/u, "") || "/" : rawCwd;
    return context.mutedWorktreePaths.some((entry) => {
      if (entry.hostId !== session.hostId) return false;
      const base = entry.path.length > 1 ? entry.path.replace(/\/+$/u, "") || "/" : entry.path;
      return cwd === base || cwd.startsWith(base === "/" ? "/" : `${base}/`);
    });
  };
  const allowed = (entry: Seen, event: Event): boolean => {
    if (!context.enabled || entry.event?.id !== event.id) return false;
    const session = entry.session;
    if (isMuted(session)) return false;
    if (deps.windowFocused() && context.exposedSessions.some((target) => target.hostId === session.hostId && target.sessionId === session.id)) return false;
    return !deps.executions().some((execution) => {
      const ownsSession = execution.hostId === session.hostId
        && (execution.sessionId === session.id || (execution.transport !== "native"
          && (execution.paneId === session.hookState?.paneId || (!execution.sessionId && execution.target === (session.tmuxPane ?? session.remoteSessionId)))));
      if (!ownsSession) return false;
      if (!terminalExecutionStates.includes(execution.state)) return true;
      // The supervisor can finish and send its own notice before the next host sync. Its exact
      // Stop remains Bot-owned; a later turn the user starts in this session notifies normally.
      return event.kind === "finished" && Boolean(session.lastActivityAt) && Boolean(execution.activities?.some((activity) =>
        activity.event === "Stop" && activity.seq === session.hookState?.seq
        && Date.parse(activity.at) === Date.parse(session.lastActivityAt!)));
    });
  };
  const deliver = async (entry: Seen, event: Event, completion?: PendingCompletion): Promise<void> => {
    if (completion && !allowed(entry, event)) return;
    const session = entry.session;
    const focus = { hostId: session.hostId, sessionId: session.id };
    let preview: ActivityPreview;
    if (hasReportedTurnState(session)) preview = { available: false, reason: "program-status" };
    else try { preview = await deps.preview(focus); } catch { preview = { available: false, reason: "" }; }
    // Reading a remote transcript can take time: the user or the Bot may have taken over meanwhile.
    if (known.get(key(session.hostId, session.id)) !== entry || !allowed(entry, event)
      || (completion && entry.completion !== completion)) return;
    const zh = context.language === "zh-CN";
    const redactedLabel = zh ? ACTIVITY_REDACTED : "[Redacted: looks like a secret]";
    const name = redactSecretLines(session.displayName || session.remoteSessionId, redactedLabel);
    const fallback = hasReportedTurnState(session)
      ? session.programStatus!.state === "error" ? programStatusCopy[context.language].failed
        : event.kind === "finished" ? programStatusCopy[context.language].done : programStatusAttentionLabel(session.programStatus!.kind, context.language)
      : event.kind === "finished" ? (zh ? "可以查看结果。" : "Review the result.")
      : (zh ? "Agent 正在等你确认或回答。" : "The Agent is waiting for your approval or answer.");
    if (hasReportedTurnState(session)) {
      const at = Date.now();
      const paneKey = `${session.hostId}\0${session.provider}\0${session.tmuxPane ?? session.remoteSessionId}`;
      const last = programNotifications.get(paneKey);
      if (last !== undefined && at - last < PROGRAM_NOTIFICATION_COOLDOWN_MS) return;
      programNotifications.delete(paneKey);
      programNotifications.set(paneKey, at);
      while (programNotifications.size > PROGRAM_NOTIFICATION_PANE_LIMIT) programNotifications.delete(programNotifications.keys().next().value!);
    }
    deps.notify({
      ...(event.kind === "finished" ? { kind: "completed" as const } :
        (session.attentionType === "permission" || session.programStatus?.kind === "permission" ||
          session.hookState?.state === "waiting_permission") ? { kind: "approval" as const } : {}),
      title: `${name}${event.kind === "finished" ? (zh ? " 完成了" : " finished") : (zh ? " 等你确认" : " needs you")}`,
      // Redact the whole reply before the notifier clips it, just like activity previews.
      body: preview.available ? redactSecretLines(preview.text, redactedLabel) : fallback,
      focus,
    });
  };
  const cancelCompletion = (entry: Seen): void => {
    const completion = entry.completion;
    if (!completion) return;
    clearTimeout(completion.timer);
    entry.completion = undefined;
    // A child can extend the same Stop. Let it settle from scratch when all work ends.
    entry.events.delete(completion.eventId);
    entry.programEvents.delete(completion.eventId);
  };
  const scheduleCompletion = (entry: Seen, event: Event): void => {
    const completion = {
      eventId: event.id,
      timer: setTimeout(() => {
        void deliver(entry, event, completion).catch((error) => console.error("Agent notification failed", error)).finally(() => {
          if (entry.completion === completion) entry.completion = undefined;
        });
      }, completionDebounceMs),
    };
    entry.completion = completion;
    completion.timer.unref();
  };
  return {
    get rememberedProgramEvents() { return [...known.values()].reduce((count, entry) => count + entry.programEvents.size, 0); },
    stop() {
      for (const entry of known.values()) cancelCompletion(entry);
      known.clear();
      programNotifications.clear();
    },
    configure(next) {
      context = {
        ...next,
        exposedSessions: next.exposedSessions.map((target) => ({ ...target })),
        mutedSessions: (next.mutedSessions ?? []).map((target) => ({ ...target })),
        mutedWorktreePaths: (next.mutedWorktreePaths ?? []).map((entry) => ({ ...entry })),
      };
    },
    async observe(sessions) {
      const at = Date.now();
      for (const [pane, stamp] of programNotifications) if (at - stamp >= PROGRAM_NOTIFICATION_COOLDOWN_MS) programNotifications.delete(pane);
      const present = new Set<string>();
      const pending: Promise<void>[] = [];
      for (const session of sessions) {
        const id = key(session.hostId, session.id);
        present.add(id);
        const event = agentNotificationEvent(session);
        const previous = known.get(id);
        const sameEvent = previous?.event?.id === event?.id;
        const entry: Seen = previous ?? { session, events: new Set(), programEvents: new Map() };
        if (!sameEvent) cancelCompletion(entry);
        for (const [eventId, stamp] of entry.programEvents) if (at - stamp >= PROGRAM_NOTIFICATION_HISTORY_AGE_MS) entry.programEvents.delete(eventId);
        entry.session = session;
        entry.event = event;
        known.set(id, entry);
        if (!event) continue;
        if (hasReportedTurnState(session)) {
          if (sameEvent || entry.programEvents.has(event.id)) continue;
          entry.programEvents.set(event.id, at);
          while (entry.programEvents.size > PROGRAM_NOTIFICATION_HISTORY_LIMIT) entry.programEvents.delete(entry.programEvents.keys().next().value!);
        } else {
          if (entry.events.has(event.id)) continue;
          entry.events.add(event.id);
        }
        if (previous && allowed(entry, event)) {
          if (event.kind === "finished" && completionDebounceMs > 0) scheduleCompletion(entry, event);
          else pending.push(deliver(entry, event));
        }
      }
      for (const [id, entry] of known) if (!present.has(id)) {
        cancelCompletion(entry);
        known.delete(id);
      }
      await Promise.all(pending);
    },
  };
}
