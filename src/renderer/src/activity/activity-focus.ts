// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// A clicked session notification (Orca's ui:focusTerminal with its ackPaneKeyOnSuccess): the session
// it names, if the window still has it, and its activity thread read; and the terminals in front of
// the user, whose events are read as they come.
import type { ActivityFocusTarget } from "../../../shared/activity";
import type { SessionRecord } from "../../../shared/contracts";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import { acknowledgeActivity, markActivityRead, readActivityState } from "./activity-store";
import { activitySessionEvent, sessionActivityState, structuredChatEvent } from "./activity-threads";

const none: ReadonlySet<string> = new Set();

/** The session a notification names: the same host and session, or nothing (it was removed since). */
export function focusTargetSession(target: ActivityFocusTarget, sessions: readonly SessionRecord[]): SessionRecord | undefined {
  return sessions.find((session) => session.id === target.sessionId && session.hostId === target.hostId);
}

/** Reads the session's thread at the event it has now. */
export function markSessionThreadRead(session: SessionRecord, note?: { bellAt?: number }): void {
  const state = readActivityState();
  const { event: turn } = sessionActivityState(session, none, Math.max(
    state.completions[session.id] ?? 0, state.authoritative?.completions[session.id] ?? 0,
  ));
  const event = activitySessionEvent(turn, Math.max(note?.bellAt ?? 0, state.authoritative?.notes[session.id]?.bellAt ?? 0));
  markActivityRead([{ key: `session:${session.id}`, ...(event !== undefined ? { event } : {}) }]);
}

/**
 * The terminals the user is looking at have their Agents' events read: a finished turn or a question
 * seen in front of a focused window is not news. The window's own "finished unseen" guess (event
 * "t:<n>") has its own flag and is left to it.
 */
export function acknowledgeVisibleSessions(sessions: readonly SessionRecord[]): void {
  acknowledgeActivity(sessions.flatMap((session) => {
    const { event } = sessionActivityState(session, none);
    return event !== undefined && !event.startsWith("t:") ? [{ key: `session:${session.id}`, event }] : [];
  }));
}

/** Reads an opened chat's thread, a hand-made unread mark included. */
export function markChatThreadRead(chat: StructuredChatSummary): void {
  const event = structuredChatEvent(chat, readActivityState().marks);
  markActivityRead([{ key: `chat:${chat.id}`, ...(event !== undefined ? { event } : {}) }]);
}

/** The chat in front of the user has its events read as they come, like a terminal's. */
export function acknowledgeVisibleChat(chat: StructuredChatSummary): void {
  const event = structuredChatEvent(chat, readActivityState().marks);
  if (event !== undefined) acknowledgeActivity([{ key: `chat:${chat.id}`, event }]);
}
