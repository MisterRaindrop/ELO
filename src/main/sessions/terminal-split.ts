import type { CreateSessionInput, HostRecord, SessionRecord } from "../../shared/contracts";
import { listedSessionTarget, savedSessionNames } from "../../shared/session-keeper";
import { startInWorktree } from "../worktrees/worktree-guard";
import { sessionBackendId, sessionTarget, type BackendSessionInfo, type CreateBackendSessionInput, type SessionBackend } from "./session-backend";

/** What a split needs of a session backend. */
export type SplitBackend = Pick<SessionBackend, "id" | "sessionName" | "currentProjectPath" | "listSessions" | "createSession">;

export interface SplitDependencies {
  backends: {
    forSession(session: SessionRecord): SplitBackend | undefined;
    forHost(host: HostRecord): SplitBackend;
    /** Every backend's sessions on the host: a split's name must be free in all of them. */
    listAllSessions?(host: HostRecord): Promise<Array<{ name: string }>>;
  };
  sessions: {
    list(): Promise<SessionRecord[]>;
    create(host: HostRecord, input: CreateSessionInput): Promise<SessionRecord>;
  };
  createKeeperSession?: (backend: SplitBackend, host: HostRecord, input: CreateBackendSessionInput) => Promise<BackendSessionInfo>;
}

const maxNameLength = 64;

/** A tmux session name made from `base`: tmux's own name rules, as TmuxService checks them. */
export function tmuxNameBase(base: string): string {
  const cleaned = base.replace(/[^\p{L}\p{N}\p{M}_-]+/gu, "-").replace(/^-+|-+$/gu, "");
  return cleaned || "moshi";
}

/** `<base>-<n>` with the smallest n no name in `taken` has, within tmux's length limit. */
export function nextSplitName(base: string, taken: ReadonlySet<string>): string {
  for (let sequence = 1; ; sequence += 1) {
    const suffix = `-${sequence}`;
    const name = `${[...base].slice(0, maxNameLength - suffix.length).join("")}${suffix}`;
    if (!taken.has(name)) return name;
  }
}

/**
 * Opens the session for a new pane next to `source`, of the same kind and on the same host: a tmux
 * session `<name>-<n>` started where the tmux pane is, or another plain shell started in `cwd`.
 */
export async function createSplitSession(
  dependencies: SplitDependencies,
  host: HostRecord,
  source: SessionRecord,
  cwd: string | undefined,
): Promise<SessionRecord> {
  if (source.provider === "shell") {
    const names = new Set((await dependencies.sessions.list())
      .filter((session) => session.hostId === host.id)
      .map((session) => session.displayName ?? ""));
    const directory = cwd ?? source.cwd;
    return dependencies.sessions.create(host, {
      hostId: host.id,
      kind: "shell",
      name: nextSplitName(source.displayName || "moshi", names),
      ...(directory ? { cwd: directory } : {}),
    });
  }
  // A session no backend keeps (a ccmux one) splits into a new session of the host's backend.
  const sourceBackend = dependencies.backends.forSession(source);
  const backend = sourceBackend ?? dependencies.backends.forHost(host);
  const target = sourceBackend ? sessionTarget(source) : undefined;
  let base = source.displayName || "moshi";
  let directory = cwd ?? source.cwd;
  if (target) {
    base = await backend.sessionName(host, target).catch(() => backend.id === "moshi" ? base : target);
    // The backend knows where the terminal is even when the shell never said so.
    directory = await backend.currentProjectPath(host, target).then((path) => path.cwd, () => directory);
  }
  // A connection kept for a session that has since ended still holds its name: reusing it
  // would hand back that connection, already a pane somewhere. A name the other backend keeps on
  // this host is taken too, so a tmux and a daemon session never share one.
  const kept = (await dependencies.sessions.list())
    .filter((session) => session.hostId === host.id && sessionBackendId(session) !== undefined)
    .flatMap(savedSessionNames);
  const listed = dependencies.backends.listAllSessions
    ? await dependencies.backends.listAllSessions(host)
    : await backend.listSessions(host);
  const taken = new Set([...listed.map((session) => session.name), ...kept]);
  const name = nextSplitName(tmuxNameBase(base), taken);
  const create = async (path?: string) => {
    const input = { hostId: host.id, name, ...(path ? { cwd: path } : {}) };
    return { path, ...await startInWorktree(host, path, () => dependencies.createKeeperSession?.(backend, host, input) ?? backend.createSession(host, input)) };
  };
  const created = await create(directory)
    // A directory that went away since is no reason not to open the pane.
    .catch((error: unknown) => {
      if (!directory || !/initial directory/u.test(error instanceof Error ? error.message : "")) throw error;
      return create();
    });
  return dependencies.sessions.create(host, {
    hostId: host.id, kind: backend.id, name: created.name,
    tmuxTarget: backend.id === "moshi" ? listedSessionTarget(created) : created.name,
    // Known before the first look at its terminal, to the deletion of a worktree too.
    ...(created.path ? { cwd: created.path } : {}),
  });
}
