import type { HostSnapshot, SessionRecord, SessionRuntimeState } from "../../../shared/contracts";
import { withTerminalActivity } from "../../../shared/session-turn-state";

/** Overlay inferred activity once per source record and reuse it across the sidebar, tabs and pane headers. */
export function createDisplayHostSelector() {
  const bySession = new WeakMap<SessionRecord, { state?: SessionRuntimeState; value: SessionRecord }>();
  const byHost = new WeakMap<HostSnapshot, HostSnapshot>();
  return (hosts: HostSnapshot[], states: Record<string, SessionRuntimeState>): HostSnapshot[] => hosts.map((host) => {
    const previous = byHost.get(host) ?? host;
    let next: SessionRecord[] | undefined;
    for (const [index, session] of host.sessions.entries()) {
      const state = states[session.id];
      let cached = bySession.get(session);
      if (!cached || cached.state !== state) {
        cached = { state, value: withTerminalActivity(session, state) };
        bySession.set(session, cached);
      }
      if (cached.value !== previous.sessions[index]) {
        next ??= previous.sessions.slice();
        next[index] = cached.value;
      }
    }
    if (!next) return previous;
    const display = { ...host, sessions: next };
    byHost.set(host, display);
    return display;
  });
}
