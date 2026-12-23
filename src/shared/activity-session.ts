import { isTerminalAgentId, type TerminalAgentId } from "./agent-catalog";
import type { HostRecord, SessionDirectories, SessionRecord } from "./contracts";

function sessionBaseName(session: SessionRecord): string {
  if (session.displayName?.trim()) return session.displayName.trim();
  const directoryName = session.cwd?.split("/").filter(Boolean).at(-1);
  return directoryName || session.remoteSessionId;
}

export function buildSessionDisplayNameMap(
  sessions: readonly SessionRecord[],
): Map<string, string> {
  const counts = new Map<string, number>();
  const entries = new Array<{ id: string; baseName: string; key: string; remoteSessionId: string }>(sessions.length);
  for (let i = 0; i < sessions.length; i += 1) {
    const session = sessions[i]!;
    const baseName = sessionBaseName(session);
    const key = `${session.hostId}\0${baseName}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    entries[i] = { id: session.id, baseName, key, remoteSessionId: session.remoteSessionId };
  }
  const result = new Map<string, string>();
  for (const entry of entries) {
    result.set(
      entry.id,
      (counts.get(entry.key) ?? 0) > 1 ? `${entry.baseName} · ${entry.remoteSessionId}` : entry.baseName,
    );
  }
  return result;
}

export function sessionDisplayName(
  session: SessionRecord,
  siblingSessions: readonly SessionRecord[] = [],
): string {
  const baseName = sessionBaseName(session);
  const duplicate = siblingSessions.some(
    (candidate) =>
      candidate.id !== session.id &&
      candidate.hostId === session.hostId &&
      sessionBaseName(candidate) === baseName,
  );
  return duplicate ? `${baseName} · ${session.remoteSessionId}` : baseName;
}

/** What a terminal's shell reported about itself (shell integration): its directory, and a bell. */
export type TerminalNotes = Readonly<Record<string, { cwd?: string; bell?: boolean; bellAt?: number }>>;

export function normalizeDirectory(path: string | undefined): string {
  const text = path?.trim() ?? "";
  if (!text) return "";
  return text.length > 1 ? text.replace(/\/+$/u, "") || "/" : text;
}

/**
 * Where a session is: what its shell said last, else what its host reported, else where tmux or the
 * daemon last found its terminal.
 */
export function sessionDirectory(session: SessionRecord, notes?: TerminalNotes, found?: Readonly<SessionDirectories>): string {
  return normalizeDirectory(notes?.[session.id]?.cwd)
    || normalizeDirectory(session.cwd)
    || normalizeDirectory(found?.[session.id]);
}

/** The home directory of the host's user, by the usual places; "~" in a project's name. */
export function homeOf(host: HostRecord, directory: string): boolean {
  const user = host.username?.trim();
  if (!user) return false;
  return directory === `/home/${user}` || directory === `/Users/${user}` || (user === "root" && directory === "/root");
}

export function projectName(project: { host: HostRecord; directory: string }, unknownLabel: string): string {
  if (!project.directory) return unknownLabel;
  if (project.directory === "~" || homeOf(project.host, project.directory)) return "~";
  return project.directory.split("/").filter(Boolean).at(-1) ?? "/";
}

/**
 * Which agent a session runs, for its glyph: Claude or Codex as their hooks name them, another
 * catalog Agent as the new-session page recorded it (`gemini`, `qwen-code`), else a terminal.
 */
export function sessionAgent(session: SessionRecord): "claude" | "codex" | "terminal" | TerminalAgentId {
  const agent = session.agentType?.toLowerCase() ?? "";
  if (agent === "agy") return "antigravity";
  if (isTerminalAgentId(agent)) return agent;
  if (agent.includes("claude")) return "claude";
  if (agent.includes("codex")) return "codex";
  return "terminal";
}
