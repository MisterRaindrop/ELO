// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// The activity threads as the sidebar shows them (Orca's useAgentPaneThreads): built from the hosts'
// sessions, the Bots' asks and what the user read or settled, with the bell's count. The marks are
// brought up to date after each change, never while rendering.
import { useEffect, useMemo, useState } from "react";
import { connectActivityInbox, observeActivityTerminals, reconcileActivity, useActivityState, type ActivityState } from "./activity-store";
import { activityAttentionCount, buildActivityThreads, type ActivitySources, type ActivityTerminalObservations, type ActivityThread } from "./activity-threads";

import { withTerminalActivity } from "../../../shared/session-turn-state";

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
  const threads = useMemo(() => {
    const authority = state.authoritative;
    const combinedNotes = { ...authority?.notes, ...notes };
    for (const [id, note] of Object.entries(authority?.notes ?? {})) {
      if ((note.bellAt ?? 0) > (notes?.[id]?.bellAt ?? 0)) combinedNotes[id] = note;
    }
    const combinedHosts = authority ? hosts.map((host) => ({
      ...host,
      sessions: host.sessions.map((session) => withTerminalActivity(session, authority.runtimes[session.id])),
    })) : hosts;
    return buildActivityThreads({
      hosts: combinedHosts, botRows, chats, dailyChatNeeds, accessRequests,
      unreadCompleted: new Set([...unreadCompleted, ...authority?.unreadCompleted ?? []]),
      notes: combinedNotes, found, localUser, language, marks: state.marks,
      completions: { ...state.completions, ...authority?.completions }, now,
    });
  }, [hosts, botRows, chats, dailyChatNeeds, accessRequests, unreadCompleted, notes, found, localUser, language, state, now]);
  useEffect(() => reconcileActivity(threads), [threads]);
  const attention = useMemo(() => activityAttentionCount(threads), [threads]);
  return { threads, attention, state };
}
