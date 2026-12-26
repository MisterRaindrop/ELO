import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { isTerminalAgentId } from "../../shared/agent-catalog";
import type { CreateSessionInput, HostRecord, SessionRecord, SessionWorktreeOrigin } from "../../shared/contracts";

const STORE_VERSION = 1;

interface PersistedManualSessions {
  version: typeof STORE_VERSION;
  sessions: SessionRecord[];
}

/**
 * Daemon terminal connections ("moshi") live in a file of their own: Moshi before the daemon reads
 * connections.json strictly and throws on a provider it does not know, which would lose every
 * connection after a downgrade. `order` keeps the list order across both files.
 */
interface PersistedDaemonSessions {
  version: typeof STORE_VERSION;
  sessions: SessionRecord[];
  order: string[];
}

export interface ManualSessionStoreOptions {
  dataDirectory?: string;
  fileName?: string;
  createId?: () => string;
  now?: () => number;
}

export class ManualSessionStore {
  readonly filePath: string;
  /** Where daemon terminal connections are kept (see `PersistedDaemonSessions`). */
  readonly daemonFilePath: string;
  private readonly createId: () => string;
  private readonly now: () => number;
  private sessions: SessionRecord[] | undefined;
  private operationQueue: Promise<void> = Promise.resolve();

  constructor(options: ManualSessionStoreOptions = {}) {
    const dataDirectory =
      options.dataDirectory ??
      path.join(homedir(), "Library", "Application Support", "Moshi Hub");
    this.filePath = path.join(dataDirectory, options.fileName ?? "connections.json");
    this.daemonFilePath = this.filePath.replace(/(\.json)?$/u, "-daemon.json");
    this.createId = options.createId ?? randomUUID;
    this.now = options.now ?? Date.now;
  }

  list(): Promise<SessionRecord[]> {
    return this.exclusive(async () => {
      await this.ensureLoaded();
      return this.sessions!.map((session) => ({ ...session }));
    });
  }

  create(host: HostRecord, input: CreateSessionInput): Promise<SessionRecord> {
    return this.mutate((sessions) => {
      const kind = input.kind;
      if (kind !== "tmux" && kind !== "shell" && kind !== "moshi") {
        throw new Error("Manual connection type must be tmux, moshi or shell");
      }
      if (input.hostId !== host.id) throw new Error("Connection host does not match");

      const suffix = this.createId();
      const name = requireText(input.name, "Connection name");
      const cwd = optionalText(input.cwd);
      // A kept session (tmux, or a daemon terminal) is named by its target.
      const tmuxTarget =
        kind === "shell" ? undefined : requireText(input.tmuxTarget, `${kind} target`);
      if (tmuxTarget) {
        const existing = sessions.find(
          (session) =>
            session.hostId === host.id &&
            session.provider === kind &&
            (session.tmuxPane === tmuxTarget || session.remoteSessionId === tmuxTarget),
        );
        // A remote tmux session is one durable logical connection in the Hub.
        // Re-selecting it after a transport interruption must not create a new
        // Hub id, otherwise persisted Task links would point at the old id.
        if (existing) return existing;
      }
      const worktree = parseWorktreeOrigin(input.worktree);
      const createdAt = new Date(this.now()).toISOString();
      const session: SessionRecord = {
        id:
          "manual:" +
          encodeURIComponent(host.id) +
          ":" +
          encodeURIComponent(suffix),
        provider: kind,
        hostId: host.id,
        remoteSessionId: tmuxTarget ?? "shell:" + suffix,
        displayName: name,
        createdAt,
        ...(cwd ? { cwd } : {}),
        ...(tmuxTarget ? { tmuxPane: tmuxTarget } : {}),
        ...(agentTypeOf(input.agentType) ? { agentType: input.agentType } : {}),
        ...(worktree ? { worktree } : {}),
        runtimeState: "ready",
      };
      sessions.push(session);
      return session;
    });
  }

  remove(sessionId: string): Promise<boolean> {
    return this.mutate((sessions) => {
      const index = sessions.findIndex((session) => session.id === sessionId);
      if (index === -1) return false;
      sessions.splice(index, 1);
      return true;
    });
  }

  move(sessionId: string, beforeSessionId?: string): Promise<void> {
    const safeSessionId = requireText(sessionId, "Connection id");
    const safeBeforeSessionId = beforeSessionId === undefined
      ? undefined
      : requireText(beforeSessionId, "target connection id");

    return this.mutate((sessions) => {
      const sourceIndex = sessions.findIndex((session) => session.id === safeSessionId);
      if (sourceIndex === -1) throw new Error("Connection not found");
      if (safeBeforeSessionId === safeSessionId) return;

      const source = sessions[sourceIndex];
      const target = safeBeforeSessionId === undefined
        ? undefined
        : sessions.find((session) => session.id === safeBeforeSessionId);
      if (safeBeforeSessionId !== undefined && !target) {
        throw new Error("Target connection not found");
      }
      if (target && target.hostId !== source.hostId) {
        throw new Error("Connections cannot be moved between hosts");
      }

      sessions.splice(sourceIndex, 1);
      if (target) {
        const targetIndex = sessions.findIndex((session) => session.id === target.id);
        sessions.splice(targetIndex, 0, source);
        return;
      }

      let insertAt = sessions.length;
      for (let index = sessions.length - 1; index >= 0; index -= 1) {
        if (sessions[index].hostId === source.hostId) {
          insertAt = index + 1;
          break;
        }
      }
      sessions.splice(insertAt, 0, source);
    });
  }

  removeHost(hostId: string): Promise<number> {
    const safeHostId = requireText(hostId, "Host id");
    return this.mutate((sessions) => {
      const previousLength = sessions.length;
      const remaining = sessions.filter((session) => session.hostId !== safeHostId);
      sessions.splice(0, sessions.length, ...remaining);
      return previousLength - remaining.length;
    });
  }

  private mutate<T>(operation: (sessions: SessionRecord[]) => T): Promise<T> {
    return this.exclusive(async () => {
      await this.ensureLoaded();
      const next = this.sessions!.map((session) => ({ ...session }));
      const result = operation(next);
      await this.persist(next);
      this.sessions = next;
      return typeof result === "object" && result !== null ? ({ ...result } as T) : result;
    });
  }

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operationQueue.then(operation);
    this.operationQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.sessions !== undefined) return;
    // connections.json may still hold daemon connections written by an earlier build of this
    // version; they move to the daemon file with the next change.
    const legacy = await readStore(this.filePath);
    const daemon = await readStore(this.daemonFilePath);
    if (daemon?.sessions.some((session) => session.provider !== "moshi")) {
      throw new Error("Unsupported or invalid Moshi Hub connection store");
    }
    const seen = new Set<string>();
    const all = [...(legacy?.sessions ?? []), ...(daemon?.sessions ?? [])].filter((session) => {
      if (seen.has(session.id)) return false;
      seen.add(session.id);
      return true;
    });
    // The saved order, across both files; a connection it does not name (one an older Moshi
    // added meanwhile) keeps its place after the ones it names.
    const order = new Map((daemon?.order ?? []).map((id, index) => [id, index]));
    this.sessions = all
      .map((session, index) => ({ session, rank: order.get(session.id) ?? order.size + index }))
      .sort((a, b) => a.rank - b.rank)
      .map(({ session }) => session);
  }

  private async persist(sessions: SessionRecord[]): Promise<void> {
    const daemon = sessions.filter((session) => session.provider === "moshi");
    // The daemon file goes first: should the second write fail, a daemon connection is never
    // left only in a file an older Moshi cannot read.
    const daemonPayload: PersistedDaemonSessions = { version: STORE_VERSION, sessions: daemon, order: sessions.map((session) => session.id) };
    await writeStore(this.daemonFilePath, daemonPayload);
    const payload: PersistedManualSessions = { version: STORE_VERSION, sessions: sessions.filter((session) => session.provider !== "moshi") };
    await writeStore(this.filePath, payload);
  }
}

/** A store file's connections, validated; undefined when the file does not exist. */
async function readStore(filePath: string): Promise<{ sessions: SessionRecord[]; order?: string[] } | undefined> {
  let contents: string;
  try {
    contents = await fs.readFile(filePath, "utf8");
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return undefined;
    throw error;
  }
  const parsed: unknown = JSON.parse(contents);
  if (!isRecord(parsed) || parsed.version !== STORE_VERSION || !Array.isArray(parsed.sessions)) {
    throw new Error("Unsupported or invalid Moshi Hub connection store");
  }
  const order = Array.isArray(parsed.order) ? parsed.order.filter((id): id is string => typeof id === "string") : undefined;
  return { sessions: parsed.sessions.map(validateManualSession), ...(order ? { order } : {}) };
}

async function writeStore(filePath: string, payload: PersistedManualSessions | PersistedDaemonSessions): Promise<void> {
  const temporaryPath = filePath + "." + process.pid + "." + randomUUID() + ".tmp";
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  try {
    await fs.writeFile(temporaryPath, JSON.stringify(payload, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    await fs.rename(temporaryPath, filePath);
  } catch (error) {
    await fs.unlink(temporaryPath).catch(() => undefined);
    throw error;
  }
}

function validateManualSession(value: unknown): SessionRecord {
  // Daemon terminals ("moshi") are kept like tmux sessions; anything else is not a manual connection.
  if (!isRecord(value) || (value.provider !== "tmux" && value.provider !== "shell" && value.provider !== "moshi")) {
    throw new Error("Invalid manual connection");
  }
  const session: SessionRecord = {
    id: requireText(value.id, "Connection id"),
    provider: value.provider,
    hostId: requireText(value.hostId, "Host id"),
    remoteSessionId: requireText(value.remoteSessionId, "Remote session id"),
    displayName: requireText(value.displayName, "Connection name"),
    runtimeState: "ready",
  };
  const cwd = optionalText(value.cwd);
  const tmuxPane = optionalText(value.tmuxPane);
  if (cwd) session.cwd = cwd;
  if (value.provider === "tmux" || value.provider === "moshi") {
    session.tmuxPane = tmuxPane ?? session.remoteSessionId;
  }
  if (agentTypeOf(value.agentType)) session.agentType = value.agentType as string;
  const createdAt = parseIsoTimestamp(value.createdAt);
  if (createdAt) session.createdAt = createdAt;
  const worktree = parseWorktreeOrigin(value.worktree);
  if (worktree) session.worktree = worktree;
  return session;
}

function parseIsoTimestamp(value: unknown): string | undefined {
  const text = optionalSafeText(value);
  if (!text) return undefined;
  return Number.isFinite(Date.parse(text)) ? text : undefined;
}

function parseWorktreeOrigin(value: unknown): SessionWorktreeOrigin | undefined {
  if (!isRecord(value)) return undefined;
  const repo = optionalSafeText(value.repo);
  const wtPath = optionalSafeText(value.path);
  if (!repo || !wtPath) return undefined;
  const branch = optionalSafeText(value.branch);
  const connectionKey = optionalSafeText(value.connectionKey);
  const createdAt = typeof value.createdAt === "number" && Number.isFinite(value.createdAt) && value.createdAt > 0
    ? value.createdAt
    : undefined;
  return {
    repo,
    path: wtPath,
    ...(branch ? { branch } : {}),
    ...(connectionKey ? { connectionKey } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
  };
}

function optionalSafeText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 4_096 || /[\0\r\n]/u.test(trimmed)) return undefined;
  return trimmed;
}

const CUSTOM_AGENT_TYPE_PATTERN = /^custom:[a-z0-9][a-z0-9-]{1,47}$/u;

/** A catalog or registered custom Agent the session was started with; anything else is not kept. */
function agentTypeOf(value: unknown): boolean {
  return typeof value === "string" && (isTerminalAgentId(value) || CUSTOM_AGENT_TYPE_PATTERN.test(value));
}

function requireText(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    value.trim() === "" ||
    value.length > 4_096 ||
    /[\0\r\n]/u.test(value)
  ) {
    throw new Error("Invalid " + label);
  }
  return value.trim();
}

function optionalText(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  return requireText(value, "working directory");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
