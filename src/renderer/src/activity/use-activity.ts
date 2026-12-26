// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// The activity threads as the sidebar shows them (Orca's useAgentPaneThreads): built from the hosts'
// sessions, the Bots' asks and what the user read or settled, with the bell's count. The marks are
// brought up to date after each change, never while rendering.
import { useEffect, useMemo, useState } from "react";
import { connectActivityInbox, observeActivityTerminals, reconcileActivity, useActivityState, type ActivityState } from "./activity-store";
import { activityAttentionCount, buildActivityThreads, type ActivitySources, type ActivityTerminalObservations, type ActivityThread } from "./activity-threads";

import { createSessionThreadSelector } from "./session-threads";

export interface ActivityThreads {
  threads: ActivityThread[];
  /** The bell's count: what waits, and what is unread or rang. */
  attention: number;
  state: ActivityState;
}

const noRuntimes = {};

export function useActivityThreads(
  sources: Omit<ActivitySources, "marks">, runtimes: ActivityTerminalObservations["runtimes"] = noRuntimes,
): ActivityThreads {
  const state = useActivityState();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const interval = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(interval);
  }, []);
  const { hosts, botRows, chats, dailyChatNeeds, accessRequests, unreadCompleted, notes, found, localUser, language } = sources;
  useEffect(connectActivityInbox, []);
  useEffect(() => {
    observeActivityTerminals({ notes, runtimes, unreadCompleted: [...unreadCompleted], completions: state.completions });
  }, [notes, runtimes, unreadCompleted, state.completions]);
  const selectSessions = useMemo(() => createSessionThreadSelector({
    hosts, found, localUser, language, now,
  }), [hosts, found, localUser, language, now]);
  const hostLabels = useMemo(() => hosts.map(host => ({ ...host, sessions: [] })), [hosts]);
  const otherThreads = useMemo(() => buildActivityThreads({
    hosts: hostLabels, localUser, botRows, chats, dailyChatNeeds, accessRequests, language, marks: state.marks, now, unreadCompleted: new Set(),
  }), [hostLabels, localUser, botRows, chats, dailyChatNeeds, accessRequests, language, state.marks, now]);
  const sessionThreads = useMemo(() => {
    const authority = state.authoritative;
    const combinedNotes = { ...authority?.notes, ...notes };
    for (const [id, note] of Object.entries(authority?.notes ?? {})) {
      if ((note.bellAt ?? 0) > (notes?.[id]?.bellAt ?? 0)) combinedNotes[id] = note;
    }
    return selectSessions({
      runtimes, reported: authority?.runtimes,
      unreadCompleted: authority ? new Set([...unreadCompleted, ...authority.unreadCompleted]) : unreadCompleted,
      notes: combinedNotes, marks: state.marks,
      completions: authority ? { ...state.completions, ...authority.completions } : state.completions,
    });
  }, [selectSessions, unreadCompleted, notes, state, runtimes]);
  const threads = useMemo(() => otherThreads.concat(sessionThreads).sort((a, b) => b.at - a.at), [otherThreads, sessionThreads]);
  useEffect(() => reconcileActivity(threads), [threads]);
  const attention = useMemo(() => activityAttentionCount(threads), [threads]);
  return { threads, attention, state };
}
