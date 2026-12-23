import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { NewSessionEffort, NewSessionPermission } from "../../shared/contracts";
import { isSafeAccountId, SYSTEM_ACCOUNT_ID } from "../../shared/provider-accounts";
import { isStructuredChatAgentId } from "../../shared/agent-catalog";
import { isChatTurnActivity } from "./turn-activity";
import type { ChatTurnActivity } from "../../shared/chat-turn-activity";
import type { StructuredChatRecord } from "../../shared/structured-chat";

const STORE_VERSION = 1;
const maxChats = 500;
const maxIdLength = 200;
const maxPathLength = 4_096;
const maxTitleLength = 200;
const EFFORTS: readonly NewSessionEffort[] = ["low", "medium", "high", "xhigh", "max"];
const PERMISSIONS: readonly NewSessionPermission[] = ["default", "read-only", "auto", "full"];
/** Claude Code's session ids and Codex's thread ids (the record reader takes the same). */
export const AGENT_SESSION_ID = /^[A-Za-z0-9_-]{8,160}$/u;
const MODEL = /^[A-Za-z0-9._:/-]{1,160}$/u;

export interface StoredTurnCheckpoint {
  eventId?: string;
  checkpointId: string;
  textHash: string;
  at: string;
}

const MAX_STORED_TURN_CHECKPOINTS = 100;

function isStoredTurnCheckpoint(value: unknown): value is StoredTurnCheckpoint {
  if (!isRecord(value)) return false;
  return typeof value.checkpointId === "string"
    && value.checkpointId.length > 0
    && value.checkpointId.length <= 128
    && typeof value.textHash === "string"
    && value.textHash.length > 0
    && value.textHash.length <= 128
    && typeof value.at === "string"
    && (value.eventId === undefined || typeof value.eventId === "string");
}

interface PersistedStructuredChats {
  version: typeof STORE_VERSION;
  chats: StructuredChatRecord[];
}

/**
 * The structured chats Moshi made: which host and directory, which Agent, and the Agent's own id
 * for the conversation, so a chat can be shown and continued after Moshi restarts. A JSON file
 * next to sidebar-projects.json, not the database: the database stays as 0.7.3 reads it.
 */
export class StructuredChatStore {
  readonly filePath: string;
  private chats: StructuredChatRecord[] | undefined;
  private operationQueue: Promise<void> = Promise.resolve();

  constructor(options: { dataDirectory?: string; fileName?: string } = {}) {
    const dataDirectory = options.dataDirectory ?? path.join(homedir(), "Library", "Application Support", "Moshi Hub");
    this.filePath = path.join(dataDirectory, options.fileName ?? "structured-chats.json");
  }

  list(): Promise<StructuredChatRecord[]> {
    return this.exclusive(async () => structuredClone(await this.load()));
  }

  get(id: string): Promise<StructuredChatRecord | undefined> {
    return this.exclusive(async () => {
      const found = (await this.load()).find((chat) => chat.id === id);
      return found ? structuredClone(found) : undefined;
    });
  }

  /** Adds a chat or replaces the one with its id; the newest are kept past the limit. */
  put(record: StructuredChatRecord): Promise<StructuredChatRecord> {
    const clean = sanitizeStructuredChat(record);
    if (!clean) throw new Error("Invalid structured chat");
    return this.exclusive(async () => {
      const chats = (await this.load()).filter((chat) => chat.id !== clean.id);
      chats.push(clean);
      const kept = chats.slice(-maxChats);
      await this.persist(kept);
      this.chats = kept;
      return structuredClone(clean);
    });
  }

  /** Changes a kept chat; undefined when it is gone. */
  update(id: string, change: (record: StructuredChatRecord) => StructuredChatRecord): Promise<StructuredChatRecord | undefined> {
    return this.exclusive(async () => {
      const chats = await this.load();
      const at = chats.findIndex((chat) => chat.id === id);
      if (at === -1) return undefined;
      const clean = sanitizeStructuredChat(change(structuredClone(chats[at])));
      if (!clean || clean.id !== id) throw new Error("Invalid structured chat");
      const next = [...chats];
      next[at] = clean;
      await this.persist(next);
      this.chats = next;
      return structuredClone(clean);
    });
  }

  // One private file per evidenced turn. Agent rollouts may omit the actual patch or change
  // tool item ids on replay. The provider's stable turn / final assistant id survives a restart.
  private activityDirectory(id: string): string {
    return path.join(path.dirname(this.filePath), "chat-turn-activity", createHash("sha256").update(id).digest("hex"));
  }

  private activityFile(anchor: string): string {
    return createHash("sha256").update(anchor).digest("hex") + ".json";
  }

  saveTurnActivity(id: string, anchor: string, activity: ChatTurnActivity): Promise<void> {
    return this.exclusive(async () => {
      if (!(await this.load()).some(chat => chat.id === id)) return;
      const directory = this.activityDirectory(id);
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      const file = path.join(directory, this.activityFile(anchor));
      const temporary = file + "." + randomUUID() + ".tmp";
      try {
        await fs.writeFile(temporary, JSON.stringify(activity), { mode: 0o600 });
        await fs.rename(temporary, file);
      } finally { await fs.rm(temporary, { force: true }); }
    });
  }

  async readTurnActivities(id: string, anchors: string[]): Promise<Map<string, ChatTurnActivity>> {
    const found = new Map<string, ChatTurnActivity>();
    if (!anchors.length) return found;
    await this.operationQueue;
    const directory = this.activityDirectory(id);
    const files = new Set(await fs.readdir(directory).catch(() => [] as string[]));
    for (const anchor of new Set(anchors)) {
      const filename = this.activityFile(anchor);
      if (!files.has(filename)) continue;
      try {
        const value: unknown = JSON.parse(await fs.readFile(path.join(directory, filename), "utf8"));
        if (isChatTurnActivity(value)) found.set(anchor, value);
      } catch { /* A missing receipt leaves the provider's own transcript readable. */ }
    }
    return found;
  }

  private checkpointFile(id: string): string {
    return path.join(path.dirname(this.filePath), "chat-turn-checkpoints", `${createHash("sha256").update(id).digest("hex")}.json`);
  }

  saveTurnCheckpoint(id: string, entry: StoredTurnCheckpoint): Promise<void> {
    if (!isStoredTurnCheckpoint(entry)) return Promise.resolve();
    return this.exclusive(async () => {
      if (!(await this.load()).some((chat) => chat.id === id)) return;
      const file = this.checkpointFile(id);
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      let existing: StoredTurnCheckpoint[] = [];
      try {
        const parsed: unknown = JSON.parse(await fs.readFile(file, "utf8"));
        if (Array.isArray(parsed)) existing = parsed.filter(isStoredTurnCheckpoint);
      } catch { /* First checkpoint for this chat. */ }
      const next = [...existing.filter((item) => item.checkpointId !== entry.checkpointId || item.eventId !== entry.eventId), entry].slice(-MAX_STORED_TURN_CHECKPOINTS);
      const temporary = `${file}.${randomUUID()}.tmp`;
      try {
        await fs.writeFile(temporary, JSON.stringify(next), { mode: 0o600 });
        await fs.rename(temporary, file);
      } finally {
        await fs.rm(temporary, { force: true });
      }
    });
  }

  async readTurnCheckpoints(id: string): Promise<StoredTurnCheckpoint[]> {
    await this.operationQueue;
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(this.checkpointFile(id), "utf8"));
      return Array.isArray(parsed) ? parsed.filter(isStoredTurnCheckpoint) : [];
    } catch {
      return [];
    }
  }

  remove(id: string): Promise<boolean> {
    return this.exclusive(async () => {
      const chats = await this.load();
      const next = chats.filter((chat) => chat.id !== id);
      if (next.length === chats.length) return false;
      await this.persist(next);
      this.chats = next;
      await Promise.all([
        fs.rm(this.activityDirectory(id), { recursive: true, force: true }),
        fs.rm(this.checkpointFile(id), { force: true }),
      ]);
      return true;
    });
  }

  async flush(): Promise<void> {
    await this.operationQueue;
  }

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operationQueue.then(operation);
    this.operationQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  private async load(): Promise<StructuredChatRecord[]> {
    if (this.chats !== undefined) return this.chats;
    let contents: string;
    try {
      contents = await fs.readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.chats = [];
        return this.chats;
      }
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(contents);
    } catch {
      parsed = undefined;
    }
    if (!isRecord(parsed) || parsed.version !== STORE_VERSION || !Array.isArray(parsed.chats)) {
      // The file is set aside, not deleted: the conversations themselves are in the Agents' records.
      await fs.rename(this.filePath, `${this.filePath}.damaged`).catch(() => undefined);
      this.chats = [];
      return this.chats;
    }
    const seen = new Set<string>();
    this.chats = parsed.chats.flatMap((entry) => {
      const chat = sanitizeStructuredChat(entry);
      if (!chat || seen.has(chat.id)) return [];
      seen.add(chat.id);
      return [chat];
    }).slice(-maxChats);
    return this.chats;
  }

  private async persist(chats: StructuredChatRecord[]): Promise<void> {
    const temporaryPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    const payload: PersistedStructuredChats = { version: STORE_VERSION, chats };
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

/** A kept chat as it may be stored; undefined for one that is not. Unknown fields are dropped. */
export function sanitizeStructuredChat(value: unknown): StructuredChatRecord | undefined {
  if (!isRecord(value)) return undefined;
  const id = cleanText(value.id, maxIdLength);
  const hostId = cleanText(value.hostId, maxIdLength);
  const cwd = cleanText(value.cwd, maxPathLength);
  const agent = isStructuredChatAgentId(value.agent) ? value.agent : undefined;
  const createdAt = cleanText(value.createdAt, 64);
  const isAbsCwd = cwd !== undefined && (cwd.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(cwd));
  if (!id || !hostId || !cwd || !isAbsCwd || !agent || !createdAt) return undefined;
  const title = cleanText(value.title, maxTitleLength) ?? path.posix.basename(cwd.replace(/\\/gu, "/")) ?? "聊天";
  const agentSessionId = typeof value.agentSessionId === "string" && AGENT_SESSION_ID.test(value.agentSessionId) ? value.agentSessionId : undefined;
  const updatedAt = cleanText(value.updatedAt, 64);
  const model = typeof value.model === "string" && MODEL.test(value.model) ? value.model : undefined;
  const effort = EFFORTS.includes(value.effort as NewSessionEffort) ? value.effort as NewSessionEffort : undefined;
  const permission = PERMISSIONS.includes(value.permission as NewSessionPermission) ? value.permission as NewSessionPermission : undefined;
  const accountId = value.accountId === SYSTEM_ACCOUNT_ID || isSafeAccountId(value.accountId) ? value.accountId : undefined;
  const turn = isRecord(value.turn) ? cleanText(value.turn.startedAt, 64) : undefined;
  const usageLimit = isRecord(value.usageLimit) ? cleanText(value.usageLimit.at, 64) : undefined;
  const resetsAt = isRecord(value.usageLimit) ? cleanText(value.usageLimit.resetsAt, 64) : undefined;
  return {
    id, hostId, cwd, agent, title, createdAt,
    ...(agentSessionId ? { agentSessionId } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(permission ? { permission } : {}),
    ...(accountId ? { accountId } : {}),
    ...(turn ? { turn: { startedAt: turn, ...(isRecord(value.turn) && value.turn.auto === true ? { auto: true as const } : {}) } } : {}),
    ...(usageLimit ? { usageLimit: { at: usageLimit, ...(resetsAt ? { resetsAt } : {}), ...(isRecord(value.usageLimit) && value.usageLimit.cancelled === true ? { cancelled: true as const } : {}),
      ...(isRecord(value.usageLimit) && value.usageLimit.autoSpent === true ? { autoSpent: true as const } : {}) } } : {}),
  };
}

function cleanText(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!text || text.length > limit || /[\0\r\n]/u.test(text)) return undefined;
  return text;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
