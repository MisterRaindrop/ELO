import { homeOf, normalizeDirectory, sessionDirectory, type TerminalNotes } from "../../../shared/activity-session";
export { normalizeDirectory, projectName, sessionAgent, sessionDirectory, type TerminalNotes } from "../../../shared/activity-session";
import type {
  HostRecord,
  HostSnapshot,
  SessionDirectories,
  SessionRecord,
  SidebarProjectDirectory,
} from "../../../shared/contracts";
import { isChatWorking, type StructuredChatSummary } from "../../../shared/structured-chat";

/**
 * One directory on one host, with the sessions working there. Projects are derived from where each
 * session is (the directory its shell reported, else the one the host reported, else where its
 * terminal was found), plus the directories the user added; a session inside an added directory
 * belongs to it.
 */
export interface SidebarProject {
  key: string;
  host: HostRecord;
  /** "" when none of its sessions told where they are. */
  directory: string;
  added: boolean;
  sessions: SessionRecord[];
  /** Structured chats (Claude Code / Codex with no terminal) working in this directory, newest first. */
  chats: StructuredChatSummary[];
}

export type ProjectSort = "hosts" | "recent";

/** A project's key: the host, a NUL, then the directory. */
export function projectKey(hostId: string, directory: string): string {
  return `${hostId}\u0000${directory}`;
}

/** Checks path segments from a normalized directory up to its root. */
export function* directoryAncestors(path: string): IterableIterator<string> {
  while (path) {
    yield path;
    if (path === "/") return;
    const split = path.lastIndexOf("/");
    if (split === -1) return;
    path = split === 0 ? "/" : path.slice(0, split);
  }
}

function inside(path: string, root: string): boolean {
  return path === root || root === "/" || path.startsWith(`${root}/`);
}

/** The project directory a session belongs to: the deepest added directory holding it, else its own. */
export function sessionProjectDirectory(
  session: SessionRecord,
  added: readonly string[],
  notes?: TerminalNotes,
  found?: Readonly<SessionDirectories>,
): string {
  const directory = sessionDirectory(session, notes, found);
  if (!directory) return "";
  let best: string | undefined;
  for (const root of added) {
    if (inside(directory, root) && (!best || root.length > best.length)) best = root;
  }
  return best ?? directory;
}

/** The project directory a structured chat belongs to: the deepest added directory holding it, else its own. */
export function chatProjectDirectory(chat: Pick<StructuredChatSummary, "cwd">, added: readonly string[]): string {
  const directory = normalizeDirectory(chat.cwd);
  let best: string | undefined;
  for (const root of added) {
    if (directory && inside(directory, root) && (!best || root.length > best.length)) best = root;
  }
  return best ?? directory;
}

export function deriveProjects(
  hosts: readonly HostSnapshot[],
  directories: readonly SidebarProjectDirectory[],
  notes?: TerminalNotes,
  sort: ProjectSort = "hosts",
  found?: Readonly<SessionDirectories>,
  chats: readonly StructuredChatSummary[] = [],
): SidebarProject[] {
  const projects: SidebarProject[] = [];
  for (const snapshot of hosts) {
    const added = directories
      .filter((directory) => directory.hostId === snapshot.host.id)
      .map((directory) => normalizeDirectory(directory.path));
    const groups = new Map<string, SessionRecord[]>();
    for (const session of snapshot.sessions) {
      const directory = sessionProjectDirectory(session, added, notes, found);
      const list = groups.get(directory);
      if (list) list.push(session);
      else groups.set(directory, [session]);
    }
    // Structured chats join the project of their directory, with the same key as sessions there.
    const chatGroups = new Map<string, StructuredChatSummary[]>();
    for (const chat of chats) {
      if (chat.hostId !== snapshot.host.id) continue;
      const directory = chatProjectDirectory(chat, added);
      const list = chatGroups.get(directory);
      if (list) list.push(chat);
      else chatGroups.set(directory, [chat]);
      if (!groups.has(directory)) groups.set(directory, []);
    }
    const addedSet = new Set(added);
    const make = (directory: string, sessions: SessionRecord[]): SidebarProject => ({
      key: projectKey(snapshot.host.id, directory),
      host: snapshot.host,
      directory,
      added: addedSet.has(directory),
      sessions,
      chats: chatGroups.get(directory) ?? [],
    });
    // In the host's session order (which the user arranges by dragging), then added directories
    // nobody works in yet, and sessions that never said where they are last.
    for (const [directory, sessions] of groups) if (directory) projects.push(make(directory, sessions));
    for (const directory of added) if (!groups.has(directory)) projects.push(make(directory, []));
    const unknown = groups.get("");
    if (unknown) projects.push(make("", unknown));
  }
  if (sort === "recent") {
    const latest = (project: SidebarProject): number => Math.max(0, ...project.sessions.map((session) =>
      session.lastActivityAt ? Date.parse(session.lastActivityAt) || 0 : 0), ...project.chats.map((chat) =>
      Date.parse(chat.updatedAt ?? chat.createdAt) || 0));
    return projects
      .map((project, index) => ({ project, index, at: latest(project) }))
      .sort((left, right) => right.at - left.at || left.index - right.index)
      .map(({ project }) => project);
  }
  return projects;
}

/** Trailing path segments, expanding colliding basenames in Auto mode. */
export function formatDirectoryLabel(
  directory: string,
  host: HostRecord,
  depth: "auto" | 1 | 2 | 3 = 1,
  allDirectories: readonly string[] = [],
  unknownLabel = "",
): string {
  const path = normalizeDirectory(directory);
  const labelAt = (value: string, count: number): string => {
    if (!value) return unknownLabel;
    if (value === "~" || homeOf(host, value)) return "~";
    return value.split("/").filter((part) => part && part !== "~").slice(-count).join("/") || "/";
  };
  if (depth !== "auto" || !path || labelAt(path, 1) === "~") return labelAt(path, depth === "auto" ? 1 : depth);
  const others = [...new Set(allDirectories.map(normalizeDirectory))].filter((other) => other !== path);
  for (const count of [1, 2, 3]) {
    const label = labelAt(path, count);
    if (!others.some((other) => labelAt(other, count) === label)) return label;
  }
  // Deeply nested duplicates can still share three segments; keep Auto unambiguous.
  return path;
}

/** The sessions a user should look at: waiting for them, finished unseen, or ringing. */
export function attentionSessions(
  hosts: readonly HostSnapshot[],
  unread: ReadonlySet<string>,
  notes?: TerminalNotes,
): SessionRecord[] {
  const all = hosts.flatMap((snapshot) => snapshot.sessions);
  const rank = (session: SessionRecord): number => session.runtimeState === "waiting" ? 0
    : unread.has(session.id) ? 1
      : notes?.[session.id]?.bell ? 2 : 3;
  return all.filter((session) => rank(session) < 3)
    .map((session, index) => ({ session, index }))
    .sort((left, right) => rank(left.session) - rank(right.session) || left.index - right.index)
    .map(({ session }) => session);
}

export type ProjectState = "waiting" | "active" | "idle";

/** Orange when something waits for the user, green when a session works or finished unseen. */
export function projectState(project: Pick<SidebarProject, "sessions"> & Partial<Pick<SidebarProject, "chats">>, unread: ReadonlySet<string>): ProjectState {
  const chats = project.chats ?? [];
  if (project.sessions.some((session) => session.runtimeState === "waiting") || chats.some((chat) => chat.status === "waiting")) return "waiting";
  if (project.sessions.some((session) => session.runtimeState === "working" || unread.has(session.id)) || chats.some((chat) => isChatWorking(chat))) return "active";
  return "idle";
}
