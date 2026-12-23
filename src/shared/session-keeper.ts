// Which session keeper a host uses, shared by the main process and the window.
import type { HostRecord, SessionKeeper, SessionProvider, SessionRecord, TmuxSessionInfo } from "./contracts";

const LOCAL_ADDRESSES = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/** What says whether a host record is this Mac. */
export type LocalHostFields = Pick<HostRecord, "address"> & Partial<Pick<HostRecord, "sshPort" | "username">>;

/** Host records keep their IDs when their SSH destinations change. */
export function hostConnectionKey(host: Pick<HostRecord, "id"> & LocalHostFields): string {
  return JSON.stringify([host.id, host.username, host.address?.toLowerCase(), host.sshPort]);
}

/**
 * This Mac, as the user Moshi runs as: a loopback address, ssh port 22 (or none given), and the
 * username `localUser` (the OS user; the window gets it from the main process). Anything else on
 * a loopback address is another machine or another account behind it (a port forward to a VM on
 * 127.0.0.1:2222, another user over ssh) and counts as remote. Without a known `localUser`
 * nothing is this Mac.
 */
export function isLocalHost(host: LocalHostFields, localUser: string | undefined): boolean {
  if (!LOCAL_ADDRESSES.has((host.address ?? "").trim().toLowerCase())) return false;
  if (host.sshPort !== undefined && host.sshPort !== 22) return false;
  return !!localUser && (host.username ?? "").trim() === localUser;
}

/**
 * The keeper new sessions on `host` use: the Moshi daemon when its record says so (on this Mac it
 * runs here; on another host Moshi deploys it there over ssh), tmux otherwise. A record without the
 * field (every host saved before the daemon existed, this Mac's 127.0.0.1 included) stays on tmux,
 * exactly as before the upgrade (DESIGN decision 6).
 */
export function hostSessionKeeper(host: LocalHostFields & Pick<HostRecord, "sessionKeeper">, _localUser: string | undefined): SessionKeeper {
  return host.sessionKeeper === "daemon" ? "daemon" : "tmux";
}

/**
 * The keeper the host dialog preselects: the daemon for a host being added that is this Mac (it is
 * then saved explicitly), and what the record says, tmux when it says nothing, for one being edited
 * or for another host being added.
 */
export function proposedSessionKeeper(
  host: LocalHostFields & Pick<HostRecord, "sessionKeeper">,
  localUser: string | undefined,
  adding: boolean,
): SessionKeeper {
  if (!isLocalHost(host, localUser)) return host.sessionKeeper ?? "tmux";
  return host.sessionKeeper ?? (adding ? "daemon" : "tmux");
}

/** Whether the daemon may be chosen for this host: every host (a remote one gets it deployed over ssh). */
export function daemonKeeperAvailable(_host: LocalHostFields, _localUser: string | undefined): boolean {
  return true;
}

/** Sessions whose terminal outlives the connection (tmux or the daemon), as opposed to a plain shell. */
export function isKeptSession(session: { provider: SessionProvider }): boolean {
  return session.provider === "tmux" || session.provider === "moshi";
}

export function listedSessionTarget(listed: TmuxSessionInfo): string {
  return listed.terminalId ?? listed.name;
}

/** Names reserved by a saved connection. A daemon terminal id does not encode its name. */
export function savedSessionNames(session: Pick<SessionRecord, "provider" | "remoteSessionId" | "tmuxPane" | "displayName">): string[] {
  const names = [session.remoteSessionId, session.tmuxPane ?? ""];
  if (session.provider === "moshi" && session.displayName) names.push(session.displayName);
  return names;
}

export function listedSessionLabel(listed: TmuxSessionInfo): string {
  return listed.nameCollision && listed.terminalId ? `${listed.name} · ${listed.terminalId.slice(-6)}` : listed.name;
}

export function matchesListedSession(session: SessionRecord, listed: TmuxSessionInfo): boolean {
  if (session.provider !== (listed.backend ?? "tmux")) return false;
  if (session.provider === "moshi") {
    const target = session.tmuxPane || session.remoteSessionId;
    return target === listedSessionTarget(listed) || (listed.nameCollision !== "secondary" && target === listed.name);
  }
  return session.tmuxPane === listed.name || session.remoteSessionId === listed.name;
}
