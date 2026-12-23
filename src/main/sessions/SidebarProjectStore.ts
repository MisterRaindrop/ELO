import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { SidebarFolder, SidebarProjectDirectory, SidebarProjectsState } from "../../shared/contracts";

const STORE_VERSION = 1;
const maxDirectories = 500;
const maxExpanded = 2_000;
const maxIdLength = 200;
const maxPathLength = 4_096;
const maxFolders = 200;
const maxFolderItems = 2_000;
const maxFolderName = 80;
const maxShownWorktrees = 500;

interface PersistedSidebarProjects extends SidebarProjectsState {
  version: typeof STORE_VERSION;
}

/**
 * The sidebar's 会话 list as the user shaped it: the folders they made and what is in them, the
 * names they gave machine folders, the folders they opened by hand, and the project directories
 * added before folders existed. Interface state, kept next to terminal-layouts.json rather than in
 * the database.
 */
export class SidebarProjectStore {
  readonly filePath: string;
  private state: SidebarProjectsState | undefined;
  private operationQueue: Promise<void> = Promise.resolve();

  constructor(options: { dataDirectory?: string; fileName?: string } = {}) {
    const dataDirectory = options.dataDirectory ?? path.join(homedir(), "Library", "Application Support", "Moshi Hub");
    this.filePath = path.join(dataDirectory, options.fileName ?? "sidebar-projects.json");
  }

  get(): Promise<SidebarProjectsState> {
    return this.exclusive(async () => {
      await this.ensureLoaded();
      return structuredClone(this.state!);
    });
  }

  /** Replaces the whole state with a cleaned copy of `value` and returns what was kept. */
  save(value: unknown): Promise<SidebarProjectsState> {
    const clean = sanitizeSidebarProjects(value);
    return this.exclusive(async () => {
      await this.ensureLoaded();
      await this.persist(clean);
      this.state = clean;
      return structuredClone(clean);
    });
  }

  /** Forgets a deleted host's directories, opened and folded folders, folder name and shown worktrees. */
  removeHost(hostId: string): Promise<void> {
    return this.exclusive(async () => {
      await this.ensureLoaded();
      const current = this.state!;
      const { [hostId]: removedName, ...hostFolderNames } = current.hostFolderNames ?? {};
      const { collapsed: _collapsed, shownWorktrees: _shown, directoryOrders: _directories, sessionOrders: _sessions, ...rest } = current;
      const directoryOrders = Object.fromEntries(Object.entries(current.directoryOrders ?? {}).filter(([id]) => id !== hostId));
      const sessionOrders = Object.fromEntries(Object.entries(current.sessionOrders ?? {}).filter(([key]) => projectKeyHost(key) !== hostId));
      const collapsed = (current.collapsed ?? []).filter((key) => projectKeyHost(key) !== hostId);
      const shownWorktrees = (current.shownWorktrees ?? []).filter((entry) => entry.hostId !== hostId);
      const next: SidebarProjectsState = {
        ...rest,
        ...(Object.keys(directoryOrders).length ? { directoryOrders } : {}),
        ...(Object.keys(sessionOrders).length ? { sessionOrders } : {}),
        directories: current.directories.filter((directory) => directory.hostId !== hostId),
        expanded: current.expanded.filter((key) => projectKeyHost(key) !== hostId && key !== `host:${hostId}`),
        ...(collapsed.length ? { collapsed } : {}),
        ...(current.hostFolderNames ? { hostFolderNames } : {}),
        ...(shownWorktrees.length ? { shownWorktrees } : {}),
      };
      if (next.directories.length === current.directories.length && next.expanded.length === current.expanded.length
        && collapsed.length === (current.collapsed?.length ?? 0) && removedName === undefined
        && shownWorktrees.length === (current.shownWorktrees?.length ?? 0)
        && Object.keys(directoryOrders).length === Object.keys(current.directoryOrders ?? {}).length
        && Object.keys(sessionOrders).length === Object.keys(current.sessionOrders ?? {}).length) return;
      await this.persist(next);
      this.state = next;
    });
  }

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operationQueue.then(operation);
    this.operationQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.state !== undefined) return;
    let contents: string;
    try {
      contents = await fs.readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.state = emptyState();
        return;
      }
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(contents);
    } catch {
      parsed = undefined;
    }
    if (!isRecord(parsed) || parsed.version !== STORE_VERSION) {
      // Losing the added directories beats never keeping one again. The file is set aside, not deleted.
      await fs.rename(this.filePath, `${this.filePath}.damaged`).catch(() => undefined);
      this.state = emptyState();
      return;
    }
    this.state = sanitizeSidebarProjects(parsed);
  }

  private async persist(state: SidebarProjectsState): Promise<void> {
    const temporaryPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    const payload: PersistedSidebarProjects = { version: STORE_VERSION, ...state };
    await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    try {
      await fs.writeFile(temporaryPath, JSON.stringify(payload, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
      await fs.rename(temporaryPath, this.filePath);
    } catch (error) {
      await fs.unlink(temporaryPath).catch(() => undefined);
      throw error;
    }
  }
}

function emptyState(): SidebarProjectsState {
  return { directories: [], expanded: [] };
}

/**
 * What may be kept: directories on a named host with an absolute (or `~`) path, each once; expanded
 * project keys as plain text, each once. One bad entry is dropped, not the whole list.
 */
export function sanitizeSidebarProjects(value: unknown): SidebarProjectsState {
  if (!isRecord(value)) throw new Error("Invalid sidebar projects");
  const directories: SidebarProjectDirectory[] = [];
  const seenDirectories = new Set<string>();
  for (const entry of Array.isArray(value.directories) ? value.directories : []) {
    if (!isRecord(entry)) continue;
    const hostId = cleanText(entry.hostId, maxIdLength);
    const directory = cleanDirectory(entry.path);
    if (!hostId || !directory) continue;
    const key = `${hostId}\u0000${directory}`;
    if (seenDirectories.has(key)) continue;
    seenDirectories.add(key);
    directories.push({ hostId, path: directory });
    if (directories.length >= maxDirectories) break;
  }
  const keys = (list: unknown): string[] => {
    const kept: string[] = [];
    const seen = new Set<string>();
    for (const entry of Array.isArray(list) ? list : []) {
      if (typeof entry !== "string" || entry.length === 0 || entry.length > maxIdLength + maxPathLength + 1) continue;
      if (/[\r\n]/u.test(entry) || seen.has(entry)) continue;
      seen.add(entry);
      kept.push(entry);
    }
    return kept;
  };
  const expanded = keys(value.expanded);
  const collapsed = keys(value.collapsed);
  const folders: SidebarFolder[] = [];
  const seenFolders = new Set<string>();
  const filed = new Set<string>();
  for (const entry of Array.isArray(value.folders) ? value.folders : []) {
    if (!isRecord(entry)) continue;
    const id = cleanText(entry.id, maxIdLength);
    const name = cleanText(entry.name, maxFolderName);
    if (!id || !name || seenFolders.has(id)) continue;
    seenFolders.add(id);
    // A session is in one folder at most: the first that names it keeps it.
    const items: string[] = [];
    for (const item of Array.isArray(entry.items) ? entry.items : []) {
      const itemId = cleanText(item, maxIdLength + 5);
      if (!itemId || filed.has(itemId) || filed.size >= maxFolderItems) continue;
      filed.add(itemId);
      items.push(itemId);
    }
    folders.push({ id, name, items });
    if (folders.length >= maxFolders) break;
  }
  const hostFolderNames: Record<string, string> = {};
  if (isRecord(value.hostFolderNames)) {
    for (const [hostId, name] of Object.entries(value.hostFolderNames)) {
      const cleanHost = cleanText(hostId, maxIdLength);
      const cleanName = cleanText(name, maxFolderName);
      if (cleanHost && cleanName) hostFolderNames[cleanHost] = cleanName;
    }
  }
  const shownWorktrees: SidebarProjectDirectory[] = [];
  const seenShown = new Set<string>();
  for (const entry of Array.isArray(value.shownWorktrees) ? value.shownWorktrees : []) {
    if (!isRecord(entry)) continue;
    const hostId = cleanText(entry.hostId, maxIdLength);
    const worktree = cleanDirectory(entry.path);
    if (!hostId || !worktree?.startsWith("/") || seenShown.has(`${hostId}\u0000${worktree}`)) continue;
    seenShown.add(`${hostId}\u0000${worktree}`);
    shownWorktrees.push({ hostId, path: worktree });
  }
  const directoryOrders = cleanOrders(value.directoryOrders, false);
  const sessionOrders = cleanOrders(value.sessionOrders, true);
  // The newest are at the end; past the limit the oldest go.
  return {
    directories,
    ...(Object.keys(directoryOrders).length ? { directoryOrders } : {}),
    ...(Object.keys(sessionOrders).length ? { sessionOrders } : {}),
    expanded: expanded.slice(-maxExpanded),
    ...(collapsed.length ? { collapsed: collapsed.slice(-maxExpanded) } : {}),
    ...(folders.length ? { folders } : {}),
    ...(Object.keys(hostFolderNames).length ? { hostFolderNames } : {}),
    ...(shownWorktrees.length ? { shownWorktrees: shownWorktrees.slice(-maxShownWorktrees) } : {}),
  };
}

/** Scoped order maps accept only normalized directory keys and typed item ids, with bounded size. */
function cleanOrders(value: unknown, sessions: boolean): Record<string, string[]> {
  if (!isRecord(value)) return {};
  const entries: Array<[string, string[]]> = [];
  for (const [rawKey, rawOrder] of Object.entries(value).slice(0, maxExpanded)) {
    if (!Array.isArray(rawOrder)) continue;
    let key: string | undefined;
    if (sessions) {
      const parts = rawKey.split("\u0000");
      const host = cleanText(parts[0], maxIdLength);
      const directory = parts[1]?.trim() === "" ? "" : cleanDirectory(parts[1]);
      if (parts.length === 2 && host && directory !== undefined) key = `${host}\u0000${directory}`;
    } else key = cleanText(rawKey, maxIdLength);
    if (!key || ["__proto__", "constructor", "prototype"].includes(key)) continue;
    const order = new Set<string>();
    for (const raw of rawOrder.slice(0, maxFolderItems)) {
      const item = sessions ? cleanText(raw, maxIdLength + 8)
        : typeof raw === "string" && raw.trim() === "" ? "" : cleanDirectory(raw);
      if (item === undefined || (sessions && !/^(?:session|chat):.+$/u.test(item))) continue;
      order.add(item);
    }
    entries.push([key, [...order]]);
  }
  // Equivalent normalized scopes are merged rather than losing items from the first spelling.
  const merged = new Map<string, string[]>();
  for (const [key, order] of entries) merged.set(key, [...new Set([...(merged.get(key) ?? []), ...order])].slice(0, maxFolderItems));
  return Object.fromEntries(merged);
}

function cleanText(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!text || text.length > limit || /[\0\r\n]/u.test(text)) return undefined;
  return text;
}

function cleanDirectory(value: unknown): string | undefined {
  const text = cleanText(value, maxPathLength);
  if (!text || !(text.startsWith("/") || text === "~" || text.startsWith("~/"))) return undefined;
  // "/srv/app/" and "/srv/app" are one directory.
  return text.length > 1 ? text.replace(/\/+$/u, "") || "/" : text;
}

/** The host part of a project key (`hostId` NUL `directory`). */
function projectKeyHost(key: string): string {
  const separator = key.indexOf("\u0000");
  return separator === -1 ? key : key.slice(0, separator);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
