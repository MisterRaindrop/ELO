import type { HostSnapshot, SessionRecord } from "../../../shared/contracts";
import { savedSessionNames } from "../../../shared/session-keeper";

export { buildSessionDisplayNameMap, sessionDisplayName } from "../../../shared/activity-session";

export function sessionHostName(
  session: SessionRecord,
  hosts: readonly HostSnapshot[],
): string {
  return hosts.find((snapshot) => snapshot.host.id === session.hostId)?.host.displayName ?? session.hostId;
}

export function nextShellDisplayName(
  sessions: readonly SessionRecord[],
  hostId: string,
): string {
  const names = new Set(
    sessions
      .filter((session) => session.hostId === hostId && session.provider === "shell")
      .map((session) => session.displayName),
  );
  let sequence = 1;
  while (names.has(`moshi-${sequence}`)) sequence += 1;
  return `moshi-${sequence}`;
}

/**
 * The name of a new daemon terminal opened on a host: `moshi-<n>` with the smallest n no session
 * the host lists (tmux or daemon) and no kept connection on it uses, so a tmux and a daemon
 * session never share a name.
 */
export function nextDaemonTerminalName(
  listed: readonly { name: string }[],
  sessions: readonly SessionRecord[],
  hostId: string,
): string {
  const taken = new Set([
    ...listed.map((item) => item.name),
    ...sessions
      .filter((session) => session.hostId === hostId && (session.provider === "tmux" || session.provider === "moshi"))
      .flatMap(savedSessionNames),
  ]);
  let sequence = 1;
  while (taken.has(`moshi-${sequence}`)) sequence += 1;
  return `moshi-${sequence}`;
}
