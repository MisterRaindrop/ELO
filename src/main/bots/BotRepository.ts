import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, parse, posix, resolve } from "node:path";
import type { Language } from "../../shared/contracts";
import type { NeedsYouSources } from "../../shared/needs-you";
import {
  IMAGE_ATTACHMENT_ID,
  isAvatarImage,
  isBrainProvider,
  MAX_CONVERSATION_MESSAGES,
  MAX_IMAGES_PER_MESSAGE,
  MAX_MESSAGE_TEXT,
  type BotAvatarKind,
  type BrainProvider,
  type BotConversationRecord,
  type BotDraftInput,
  type BotMessageMeta,
  type BotMessageRecord,
  type BotMessageReplyTo,
  type BotRecord,
  type BotRules,
  type BotWorkspaceSnapshot,
  type ConversationWorkspace,
  type ConversationWorktree,
  type LeadLevel,
  type MessageAttachment,
  type ReasoningEffort,
  reasoningEfforts,
} from "../../shared/bot-contracts";
import { coreHostId, isAgentBackendId, type TakeoverTarget } from "../../shared/execution-contracts";
import { botAnimalFor, isBotAnimal } from "../../shared/bot-animals";
import type { CoreDatabase } from "../core/database";
import { mergeBotAgentModels } from "../executions/BotLaunchResolver";

const LEGACY_IMPORT_KEY = "legacy_bot_workspace_import";
/** Set once every Bot was given an animal picture; holds the avatars they had before. */
const ANIMAL_AVATARS_KEY = "bot_animal_avatars";
/** Placeholder greetings from the pre-Core UI; they describe features that now exist. */
const LEGACY_PLACEHOLDER_MESSAGE_IDS = new Set(["welcome-1", "welcome-2"]);

interface BotRow {
  id: string;
  name: string;
  avatar: string;
  avatar_kind: string;
  avatar_color: string | null;
  responsibility: string;
  environment: string;
  run_host_id: string | null;
  host_ids_json: string | null;
  default_agent: string | null;
  model: string | null;
  agent_models_json?: string | null;
  reasoning_effort: string | null;
  rules_json?: string | null;
  created_at: string;
  updated_at: string;
}

interface ConversationRow {
  id: string;
  kind: "direct" | "group";
  name: string;
  lead_bot_id: string | null;
  lead_level: string;
  reasoning_effort: string;
  approval_level: string;
  brain_provider: string;
  brain_model: string | null;
  linked_targets_json: string;
  workspace_json: string | null;
  parent_id: string | null;
  task_id: string | null;
  review_state: "queued" | "closed" | null;
  review_queued_at: string | null;
  read_at: string | null;
  created_at: string;
  updated_at: string;
  message_count: number;
}

/** A task thread as stored: its own fields, before the parent's settings are applied. */
export interface ThreadRow {
  id: string;
  parentId: string;
  taskId: string;
  title: string;
  reviewState?: "queued" | "closed";
  queuedAt?: string;
  readAt?: string;
  createdAt: string;
  updatedAt: string;
}

interface MessageRow {
  id: string;
  conversation_id: string;
  sender: "me" | "bot" | "system";
  sender_bot_id: string | null;
  text: string | Uint8Array;
  meta_json: string | null;
  reply_to_json?: string | null;
  created_at: string;
}

// node:sqlite TEXT reads can stop at an embedded NUL. Read message text with its byte length.
const messageColumns = "m.id, m.conversation_id, m.sender, m.sender_bot_id, CAST(m.text AS BLOB) AS text, m.meta_json, m.reply_to_json, m.created_at";
const messageTextDecoder = new TextDecoder("utf-8", { ignoreBOM: true });

export interface AppendMessageInput {
  conversationId: string;
  sender: "me" | "bot" | "system";
  text: string;
  senderBotId?: string;
  clientMessageId?: string;
  meta?: BotMessageMeta;
  replyTo?: BotMessageReplyTo;
  createdAt?: string;
}

export interface AppendMessageResult {
  message: BotMessageRecord;
  /** False when `clientMessageId` was already stored and the existing message is returned. */
  created: boolean;
}

export type BotChangeListener = (conversationIds: string[]) => void;

export interface BotSettingsChangeEvent {
  conversationId: string;
  workspaceChanged?: boolean;
  permissionChanged?: boolean;
  leadChanged?: boolean;
  modelChanged?: boolean;
}

export type BotSettingsChangeListener = (event: BotSettingsChangeEvent) => void;

/** Most threads one conversation may have open; a whole column is linked in one go only up to this. */
export const MAX_THREADS_PER_CONVERSATION = 50;

/** Cards that leave a thread waiting for the user, so it joins the review queue. */
function waitsForUser(meta: BotMessageMeta | undefined): boolean {
  if (!meta) return false;
  switch (meta.kind) {
    case "plan": case "question": case "choice": case "report": return true;
    case "approval": return meta.decision === undefined;
    case "work_offer": return meta.state === "open";
    default: return false;
  }
}

export class BotRepository {
  private readonly listeners = new Set<BotChangeListener>();
  private readonly settingsListeners = new Set<BotSettingsChangeListener>();

  constructor(
    private readonly core: CoreDatabase,
    private readonly now: () => Date = () => new Date(),
    private readonly maxMessages = MAX_CONVERSATION_MESSAGES,
  ) {
    // Match the guarded optional-JSON migrations used by CoreDatabase. Kept here so
    // older databases can use this repository without changing the frozen core schema.
    this.core.transaction(() => {
      const columns = this.core.db.prepare("PRAGMA table_info(bots)").all() as Array<{ name: string }>;
      if (!columns.some((column) => column.name === "agent_models_json")) {
        this.core.db.exec("ALTER TABLE bots ADD COLUMN agent_models_json TEXT");
      }
    });
  }

  onChange(listener: BotChangeListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onSettingsChange(listener: BotSettingsChangeListener): () => void {
    this.settingsListeners.add(listener);
    return () => this.settingsListeners.delete(listener);
  }

  private emitSettings(event: BotSettingsChangeEvent): void {
    for (const listener of this.settingsListeners) listener(event);
  }

  snapshot(): BotWorkspaceSnapshot {
    const bots = (this.core.db.prepare(
      "SELECT * FROM bots WHERE archived_at IS NULL ORDER BY created_at, rowid",
    ).all() as unknown as BotRow[]).map(toBot);
    const rows = this.core.db.prepare(`
      SELECT c.*, (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count
      FROM conversations c WHERE c.archived_at IS NULL AND c.parent_id IS NULL
      ORDER BY c.updated_at DESC, c.rowid DESC
    `).all() as unknown as ConversationRow[];
    const members = this.core.db.prepare(`
      SELECT cm.conversation_id, cm.bot_id FROM conversation_members cm
      JOIN conversations c ON c.id = cm.conversation_id
      WHERE c.archived_at IS NULL AND c.parent_id IS NULL
      ORDER BY cm.conversation_id, cm.position
    `).all() as Array<{ conversation_id: string; bot_id: string }>;
    const memberIds = new Map<string, string[]>();
    for (const { conversation_id, bot_id } of members) {
      const ids = memberIds.get(conversation_id);
      if (ids) ids.push(bot_id);
      else memberIds.set(conversation_id, [bot_id]);
    }
    // Seek the last seq in messages_by_conversation without materializing older message bodies.
    const latest = this.core.db.prepare(`
      SELECT ${messageColumns} FROM conversations c
      JOIN messages m ON m.seq = (
        SELECT seq FROM messages WHERE conversation_id = c.id ORDER BY seq DESC LIMIT 1
      )
      WHERE c.archived_at IS NULL AND c.parent_id IS NULL
    `).all() as unknown as MessageRow[];
    const lastMessages = new Map(latest.map((row) => [row.conversation_id, toMessage(row)]));
    const conversations = rows.map((row) => toConversation(row, memberIds.get(row.id) ?? [], lastMessages.get(row.id)));
    return { bots, conversations };
  }

  /** Only the live names and pending requests used by the Needs you projection. */
  needsYouSources(waitingIds: readonly string[]): Pick<NeedsYouSources, "bots" | "approvals"> {
    const bots = this.core.db.prepare("SELECT id, name FROM bots WHERE archived_at IS NULL").all() as Array<{ id: string; name: string }>;
    if (!waitingIds.length) return { bots, approvals: [] };
    // Match ExecutionStore.pendingApproval's choice, including multiple attempts for one execution.
    const approvals = this.core.db.prepare(`
      SELECT a.id, a.execution_id AS executionId, a.command, a.risk, a.requested_at AS requestedAt
      FROM json_each(?) e JOIN approvals a ON a.rowid = (
        SELECT rowid FROM approvals WHERE execution_id = e.value AND decision IS NULL
        ORDER BY requested_at DESC LIMIT 1
      )
    `).all(JSON.stringify(waitingIds)) as unknown as NeedsYouSources["approvals"];
    return { bots, approvals };
  }

  getBot(id: string): BotRecord | undefined {
    const row = this.core.db.prepare("SELECT * FROM bots WHERE id = ? AND archived_at IS NULL").get(id) as unknown as BotRow | undefined;
    return row ? toBot(row) : undefined;
  }

  listLiveConversationIds(ids: string[]): Set<string> {
    if (!ids.length) return new Set();
    const rows = this.core.db.prepare(`
      SELECT c.id FROM json_each(?) input
      JOIN conversations c ON c.id = input.value
      LEFT JOIN conversations p ON p.id = c.parent_id
      WHERE c.archived_at IS NULL AND (c.parent_id IS NULL OR (p.id IS NOT NULL AND p.archived_at IS NULL))
    `).all(JSON.stringify([...new Set(ids)]));
    return new Set(rows.map((row) => row.id as string));
  }

  getConversation(id: string): BotConversationRecord | undefined {
    const row = this.conversationRow(id);
    if (!row) return undefined;
    if (!row.parent_id) return toConversation(row, this.memberIds(row.id));
    const parentRow = this.conversationRow(row.parent_id);
    return parentRow ? toThread(row, parentRow, this.memberIds(parentRow.id)) : undefined;
  }

  botIdsForConversation(id: string): string[] {
    const rows = this.core.db.prepare(`
      SELECT bot_id FROM conversation_members
      WHERE conversation_id = (SELECT COALESCE(parent_id, id) FROM conversations WHERE id = ?)
    `).all(id) as Array<{ bot_id: string }>;
    return rows.map((row) => row.bot_id);
  }

  /** Core stores share one connection. total_changes covers its own writes
   * (including schedules and approvals), data_version covers other writers. */
  snapshotRevision(): string | undefined {
    if (this.core.db.isTransaction) return undefined;
    const row = this.core.db.prepare("SELECT total_changes() AS local, data_version AS external FROM pragma_data_version").get()!;
    return `${row.local}:${row.external}`;
  }

  /** One indexed last-message and latest-execution seek per thread. Avoid
   * hydrating the execution JSON, message metadata or turn model switches. */
  threadPreviews(parentIds: readonly string[]) {
    if (!parentIds.length) return [];
    const rows = this.core.db.prepare(`
      SELECT c.id, c.parent_id, c.name, c.task_id, c.review_state, c.review_queued_at,
             c.read_at, c.created_at, c.updated_at, e.bot_id, e.host_id, e.agent,
             m.sender, substr(CAST(m.text AS BLOB), 1, 1203) AS preview, m.created_at AS message_at
      FROM conversations c
      LEFT JOIN executions e ON e.rowid = (
        SELECT rowid FROM executions WHERE conversation_id = c.id ORDER BY created_at DESC, rowid DESC LIMIT 1
      )
      LEFT JOIN messages m ON m.seq = (
        SELECT seq FROM messages WHERE conversation_id = c.id ORDER BY seq DESC LIMIT 1
      )
      WHERE c.parent_id IN (SELECT value FROM json_each(?)) AND c.task_id IS NOT NULL AND c.archived_at IS NULL
      ORDER BY c.created_at, c.rowid
    `).all(JSON.stringify(parentIds)) as unknown as Array<ConversationRow & {
      bot_id: string | null; host_id: string; agent: string | null;
      sender: MessageRow["sender"] | null; preview: Uint8Array; message_at: string;
    }>;
    return rows.map((row) => ({
      thread: toThreadRow(row),
      latest: row.bot_id ? { botId: row.bot_id, hostId: row.host_id, ...(isAgentBackendId(row.agent) ? { agent: row.agent } : {}) } : undefined,
      // TEXT truncates at embedded NULs. 3 UTF-8 bytes per UTF-16 unit
      // covers 400 units plus one to distinguish an ellipsis from an exact fit.
      last: row.sender ? { sender: row.sender, text: messageTextDecoder.decode(row.preview).slice(0, 401), createdAt: row.message_at } : undefined,
    }));
  }

  /** A conversation's task threads, oldest first. */
  threads(parentId: string): ThreadRow[] {
    return (this.core.db.prepare(
      "SELECT * FROM conversations WHERE parent_id = ? AND task_id IS NOT NULL AND archived_at IS NULL ORDER BY created_at, rowid",
    ).all(parentId) as unknown as ConversationRow[]).map(toThreadRow);
  }

  /** Task threads of any conversation that work on a board task. */
  threadsForTask(taskId: string): ThreadRow[] {
    return (this.core.db.prepare(
      "SELECT * FROM conversations WHERE task_id = ? AND parent_id IS NOT NULL AND archived_at IS NULL ORDER BY created_at, rowid",
    ).all(taskId) as unknown as ConversationRow[]).map(toThreadRow);
  }

  /** Messages of every live conversation and thread whose text contains `query`, newest first. */
  searchMessages(query: string, limit = 20): BotMessageRecord[] {
    const pattern = `%${query.replace(/[\\%_]/gu, (char) => `\\${char}`)}%`;
    return (this.core.db.prepare(`
      SELECT ${messageColumns} FROM messages m JOIN conversations c ON c.id = m.conversation_id
      WHERE c.archived_at IS NULL AND m.text LIKE ? ESCAPE '\\' ORDER BY m.created_at DESC, m.seq DESC LIMIT ?
    `).all(pattern, Math.min(Math.max(Math.trunc(limit), 1), 100)) as unknown as MessageRow[]).map(toMessage);
  }

  thread(id: string): ThreadRow | undefined {
    const row = this.conversationRow(id);
    return row?.parent_id && row.task_id !== null ? toThreadRow(row) : undefined;
  }

  /**
   * Gives `task` its own thread under `parentId`; the existing one when the task already has one.
   * `created` tells the caller whether to start the work.
   */
  createThread(parentId: string, task: { id: string; title: string }): { thread: BotConversationRecord; created: boolean } {
    const parent = this.requireConversation(parentId);
    if (parent.parentId) throw new Error("任务对话里不能再关联任务");
    const taskId = requiredText(task.id, "任务", 200);
    const title = requiredText(task.title, "任务名称", 200).slice(0, 80);
    const result = this.core.transaction(() => {
      const existing = this.core.db.prepare("SELECT id FROM conversations WHERE parent_id = ? AND task_id = ? AND archived_at IS NULL")
        .get(parentId, taskId) as { id: string } | undefined;
      if (existing) return { id: existing.id, created: false };
      const open = this.core.db.prepare("SELECT COUNT(*) AS n FROM conversations WHERE parent_id = ? AND task_id IS NOT NULL AND archived_at IS NULL").get(parentId) as { n: number };
      if (open.n >= MAX_THREADS_PER_CONVERSATION) throw new Error(`一个对话最多关联 ${MAX_THREADS_PER_CONVERSATION} 个任务，请先收尾或移除一些。`);
      const timestamp = this.timestamp();
      const id = `thread-${randomUUID()}`;
      this.core.db.prepare(
        "INSERT INTO conversations (id, kind, name, parent_id, task_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run(id, parent.kind, title, parentId, taskId, timestamp, timestamp);
      return { id, created: true };
    });
    if (result.created) this.emit([result.id]);
    return { thread: this.getConversation(result.id)!, created: result.created };
  }

  /** The user acted on a thread from the task switcher; see `ThreadReviewAction`. */
  reviewThread(id: string, action: "read" | "skip" | "close" | "reopen"): ThreadRow {
    const thread = this.thread(id);
    if (!thread) throw new Error("任务对话不存在");
    const at = this.timestamp();
    const statement = {
      read: "UPDATE conversations SET read_at = ? WHERE id = ?",
      // Skipping keeps it waiting but behind everything that is waiting now; it was seen.
      skip: "UPDATE conversations SET review_queued_at = ?1, read_at = ?1 WHERE id = ?2 AND review_state = 'queued'",
      close: "UPDATE conversations SET review_state = 'closed', review_queued_at = NULL, read_at = ? WHERE id = ?",
      reopen: "UPDATE conversations SET review_state = NULL, review_queued_at = NULL, read_at = ? WHERE id = ? AND review_state = 'closed'",
    }[action];
    this.core.db.prepare(statement).run(at, id);
    this.emit([id]);
    return this.thread(id)!;
  }

  /** A thread waits for the user: it joins the review queue, or keeps its place if it already waits. */
  queueReview(id: string, at = this.timestamp()): void {
    const changed = this.core.db.prepare(`
      UPDATE conversations SET review_queued_at = CASE WHEN review_state = 'queued' THEN review_queued_at ELSE ? END, review_state = 'queued'
      WHERE id = ? AND parent_id IS NOT NULL AND task_id IS NOT NULL AND archived_at IS NULL AND review_state IS NOT 'queued'
    `).run(at, id);
    if (Number(changed.changes) > 0) this.emit([id]);
  }

  /** The user answered what a thread waited for (a card, an offer); it leaves the queue. */
  clearReview(id: string): void {
    const changed = this.core.db.prepare(
      "UPDATE conversations SET review_state = NULL, review_queued_at = NULL WHERE id = ? AND parent_id IS NOT NULL AND task_id IS NOT NULL AND review_state = 'queued'",
    ).run(id);
    if (Number(changed.changes) > 0) this.emit([id]);
  }

  /** Removes a thread: its chat is cleared and it leaves the switcher. Refused while work runs in it. */
  removeThread(id: string): void {
    if (!this.thread(id)) throw new Error("任务对话不存在");
    this.refuseWithActiveWork("conversation_id", id);
    this.core.transaction(() => this.archiveConversation(id, this.timestamp()));
    this.emit([id]);
  }

  /** Returns up to `limit` messages in chronological order, ending before `beforeId` when given. */
  messages(conversationId: string, options: { beforeId?: string; limit?: number } = {}): BotMessageRecord[] {
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 500);
    let beforeSeq = Number.MAX_SAFE_INTEGER;
    if (options.beforeId) {
      const anchor = this.core.db.prepare("SELECT seq FROM messages WHERE id = ? AND conversation_id = ?")
        .get(options.beforeId, conversationId) as { seq: number } | undefined;
      if (!anchor) return [];
      beforeSeq = anchor.seq;
    }
    const rows = this.core.db.prepare(
      `SELECT ${messageColumns} FROM messages m WHERE m.conversation_id = ? AND m.seq < ? ORDER BY m.seq DESC LIMIT ?`,
    ).all(conversationId, beforeSeq, limit) as unknown as MessageRow[];
    return rows.reverse().map(toMessage);
  }

  createBot(input: BotDraftInput, operationKey?: string, display?: { language?: Language; responsibility?: string; defaultBrainProvider?: BrainProvider; defaultApprovalLevel?: LeadLevel }): { bot: BotRecord; conversation: BotConversationRecord } {
    const draft = parseBotDraft(input);
    const english = display?.language === "en";
    const environment = english && !input.environment?.trim() ? "Local" : draft.environment;
    const responsibility = display?.responsibility ?? (english && !input.responsibility?.trim() ? "" : draft.responsibility);
    const saved = mergeBotAgentModels(undefined, draft.defaultAgent, input.model === undefined ? undefined : draft.model ?? "", draft.agentModels);
    const initialProvider: BrainProvider | undefined = isBrainProvider(draft.defaultAgent)
      ? draft.defaultAgent
      : isBrainProvider(display?.defaultBrainProvider) ? display?.defaultBrainProvider : undefined;
    const initialModel = isBrainProvider(draft.defaultAgent) ? saved.model : undefined;
    const initialApproval: LeadLevel | undefined = display?.defaultApprovalLevel === "readonly"
      || display?.defaultApprovalLevel === "auto"
      || display?.defaultApprovalLevel === "full"
      ? display.defaultApprovalLevel : undefined;
    if (operationKey !== undefined && !/^[a-f0-9]{64}$/u.test(operationKey)) throw new Error("Bot 创建编号无效");
    const draftHash = createHash("sha256").update(JSON.stringify(draft)).digest("hex");
    const timestamp = this.timestamp();
    const id = `bot-${randomUUID()}`;
    let created = false;
    const result = this.core.transaction(() => {
      if (operationKey) {
        const receipt = this.core.db.prepare("SELECT draft_hash, bot_id, conversation_id FROM mobile_bot_creations WHERE operation_key = ?")
          .get(operationKey) as { draft_hash: string; bot_id: string; conversation_id: string } | undefined;
        if (receipt) {
          if (receipt.draft_hash !== draftHash) throw new Error("创建编号已用于另一位 Bot");
          const bot = this.getBot(receipt.bot_id);
          const conversation = this.getConversation(receipt.conversation_id);
          if (!bot || !conversation) throw new Error("原 Bot 已删除，请刷新列表后重新创建");
          return { bot, conversation };
        }
      }
      this.core.db.prepare(`
        INSERT INTO bots (id, name, avatar, avatar_kind, avatar_color, responsibility, environment, run_host_id, host_ids_json, default_agent, model, agent_models_json, reasoning_effort, rules_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, draft.name, draft.avatar, draft.avatarKind, draft.avatarColor ?? null, responsibility,
        environment, draft.runHostId ?? null, draft.hostIds?.length ? JSON.stringify(draft.hostIds) : null, draft.defaultAgent ?? null,
        legacyModel(saved.model), saved.agentModels ? JSON.stringify(saved.agentModels) : null,
        draft.reasoningEffort ?? null, draft.rules ? JSON.stringify(draft.rules) : null, timestamp, timestamp);
      const conversationId = this.insertConversation("direct", draft.name, [id], timestamp, {
        ...(initialProvider ? { brainProvider: initialProvider } : {}),
        ...(initialModel ? { brainModel: initialModel } : {}),
        ...(initialApproval ? { approvalLevel: initialApproval } : {}),
      });
      this.insertMessage({ conversationId, sender: "system", text: english
        ? `${draft.name} is ready. You can chat or assign tasks directly. When needed, the Bot will start an agent in this conversation's workspace with the current permissions. You can also link an existing agent session using the button to the left of the message box.`
        : `${draft.name} 已创建。你可以直接聊天或派活。需要动手时，它会在这个对话的工作区里按当前权限启动 Agent。也可以在输入框左侧关联已有的 Agent 会话。` });
      if (operationKey) this.core.db.prepare("INSERT INTO mobile_bot_creations (operation_key, draft_hash, bot_id, conversation_id) VALUES (?, ?, ?, ?)")
        .run(operationKey, draftHash, id, conversationId);
      created = true;
      return { bot: this.getBot(id)!, conversation: this.getConversation(conversationId)! };
    });
    if (created) this.emit([result.conversation.id]);
    return result;
  }

  updateBot(id: string, input: BotDraftInput): BotRecord {
    const draft = parseBotDraft(input);
    const current = this.getBot(id);
    if (!current) throw new Error("Bot 不存在");
    const saved = mergeBotAgentModels(current, draft.defaultAgent, input.model === undefined ? undefined : draft.model ?? "", draft.agentModels);
    const timestamp = this.timestamp();
    const conversations = this.core.transaction(() => {
      this.core.db.prepare(`
        UPDATE bots SET name = ?, avatar = ?, avatar_kind = ?, avatar_color = ?, responsibility = ?, environment = ?, run_host_id = ?, host_ids_json = ?, default_agent = ?, model = ?, agent_models_json = ?, reasoning_effort = ?, rules_json = ?, updated_at = ?
        WHERE id = ?
      `).run(draft.name, draft.avatar, draft.avatarKind, draft.avatarColor ?? null, draft.responsibility,
        draft.environment, draft.runHostId ?? null, draft.hostIds?.length ? JSON.stringify(draft.hostIds) : null, draft.defaultAgent ?? null,
        legacyModel(saved.model), saved.agentModels ? JSON.stringify(saved.agentModels) : null,
        draft.reasoningEffort ?? null, draft.rules ? JSON.stringify(draft.rules) : null, timestamp, id);
      return this.core.db.prepare(`
        UPDATE conversations SET name = ? WHERE kind = 'direct' AND archived_at IS NULL
          AND id IN (SELECT conversation_id FROM conversation_members WHERE bot_id = ?)
        RETURNING id
      `).all(draft.name, id) as Array<{ id: string }>;
    });
    const updated = this.getBot(id)!;
    const modelChanged = current.defaultAgent !== updated.defaultAgent
      || current.model !== updated.model
      || current.reasoningEffort !== updated.reasoningEffort
      || JSON.stringify(current.agentModels ?? null) !== JSON.stringify(updated.agentModels ?? null);
    this.emit(conversations.map((conversation) => conversation.id));
    if (modelChanged) {
      for (const conversation of conversations) this.emitSettings({ conversationId: conversation.id, modelChanged: true });
    }
    return updated;
  }

  /**
   * Removes the Bot from the workspace. Its row is archived rather than deleted
   * so execution records and group history keep a resolvable sender.
   */
  deleteBot(id: string): void {
    if (!this.getBot(id)) throw new Error("Bot 不存在");
    this.refuseWithActiveWork("bot_id", id);
    const timestamp = this.timestamp();
    const demotedGroups: string[] = [];
    this.core.transaction(() => {
      this.core.db.prepare("UPDATE bots SET archived_at = ? WHERE id = ?").run(timestamp, id);
      const direct = this.core.db.prepare(`
        SELECT c.id FROM conversations c JOIN conversation_members m ON m.conversation_id = c.id
        WHERE c.kind = 'direct' AND m.bot_id = ? AND c.archived_at IS NULL
      `).all(id) as { id: string }[];
      for (const { id: conversationId } of direct) this.archiveConversation(conversationId, timestamp);
      const groups = this.core.db.prepare(`
        SELECT c.id FROM conversations c JOIN conversation_members m ON m.conversation_id = c.id
        WHERE c.kind = 'group' AND m.bot_id = ? AND c.archived_at IS NULL
      `).all(id) as { id: string }[];
      for (const { id: conversationId } of groups) {
        this.core.db.prepare("DELETE FROM conversation_members WHERE conversation_id = ? AND bot_id = ?").run(conversationId, id);
        const cleared = this.core.db.prepare("UPDATE conversations SET lead_bot_id = NULL WHERE id = ? AND lead_bot_id = ?").run(conversationId, id);
        if (this.memberIds(conversationId).length === 0) this.archiveConversation(conversationId, timestamp);
        else if (cleared.changes > 0) demotedGroups.push(conversationId);
      }
    });
    this.emit([]);
    for (const conversationId of demotedGroups) {
      this.emitSettings({ conversationId, leadChanged: true, permissionChanged: true });
    }
  }

  findDirectConversationId(botId: string): string | undefined {
    const existing = this.core.db.prepare(`
      SELECT c.id FROM conversations c JOIN conversation_members m ON m.conversation_id = c.id
      WHERE c.kind = 'direct' AND m.bot_id = ? AND c.archived_at IS NULL LIMIT 1
    `).get(botId) as { id: string } | undefined;
    return existing?.id;
  }

  openDirect(botId: string): BotConversationRecord {
    const bot = this.getBot(botId);
    if (!bot) throw new Error("Bot 不存在");
    const existingId = this.findDirectConversationId(botId);
    if (existingId) return this.getConversation(existingId)!;
    const id = this.core.transaction(() => this.insertConversation("direct", bot.name, [botId], this.timestamp()));
    this.emit([id]);
    return this.getConversation(id)!;
  }

  /** External threads inherit membership from the owner's chat and keep their own history. */
  openExternalConversation(input: { botId: string; source: string; connectionId: string; externalId: string; place: string }): BotConversationRecord {
    const parent = this.openDirect(input.botId);
    const key = `${input.botId}\0${input.source}\0${input.connectionId}\0${input.externalId}`;
    const id = `ext:${createHash("sha256").update(key).digest("hex").slice(0, 24)}`;
    const existing = this.getConversation(id);
    if (existing) return existing;

    this.core.transaction(() => {
      const timestamp = this.timestamp();
      // Archived conversations retain their primary key. Reopen that row without replacing it.
      this.core.db.prepare(`
        INSERT INTO conversations (id, kind, name, parent_id, task_id, created_at, updated_at)
        VALUES (?, 'direct', ?, ?, NULL, ?, ?)
        ON CONFLICT(id) DO UPDATE SET name = excluded.name, parent_id = excluded.parent_id,
          archived_at = NULL, updated_at = excluded.updated_at
        WHERE conversations.archived_at IS NOT NULL
      `).run(id, input.place, parent.id, timestamp, timestamp);
    });
    this.emit([id]);
    return this.getConversation(id)!;
  }

  createGroup(input: { name?: unknown; memberIds: unknown }): BotConversationRecord {
    const memberIds = parseIdList(input.memberIds);
    if (memberIds.length < 2) throw new Error("群聊至少需要两个 Bot");
    const bots = memberIds.map((id) => this.getBot(id));
    if (bots.some((bot) => !bot)) throw new Error("群聊成员中有不存在的 Bot");
    const name = optionalText(input.name, 80) || `${bots.slice(0, 2).map((bot) => bot!.name).join("、")}协作组`;
    const id = this.core.transaction(() => {
      const created = this.insertConversation("group", name, memberIds, this.timestamp());
      this.insertMessage({ conversationId: created, sender: "system", text: `群聊已创建，共 ${memberIds.length} 个 Bot。你默认担任主管。` });
      return created;
    });
    this.emit([id]);
    return this.getConversation(id)!;
  }

  renameConversation(id: string, name: unknown): BotConversationRecord {
    const conversation = this.requireConversation(id);
    if (conversation.parentId) throw new Error("任务对话用任务的名称");
    if (conversation.kind !== "group") throw new Error("只能修改群聊名称");
    const value = requiredText(name, "群聊名称", 80);
    this.core.db.prepare("UPDATE conversations SET name = ? WHERE id = ?").run(value, id);
    this.emit([id]);
    return this.getConversation(id)!;
  }

  /** Clears the chat history and hides the conversation; execution records keep their reference. */
  deleteConversation(id: string): void {
    const conversation = this.requireConversation(id);
    if (conversation.parentId) throw new Error("任务对话请从任务列表里移除");
    if (conversation.kind !== "group") throw new Error("只能删除群聊");
    this.refuseWithActiveWork("conversation_id", id);
    this.core.transaction(() => this.archiveConversation(id, this.timestamp()));
    this.emit([id]);
  }

  setLead(id: string, leadBotId: unknown, level: unknown): BotConversationRecord {
    const conversation = this.requireConversation(id);
    // A thread's settings are its conversation's.
    if (conversation.parentId) {
      this.setLead(conversation.parentId, leadBotId, level);
      return this.getConversation(id)!;
    }
    if (conversation.kind !== "group") throw new Error("只有群聊可以设置主管");
    const lead = leadBotId === undefined || leadBotId === null || leadBotId === "" ? undefined : requiredText(leadBotId, "主管", 200);
    if (lead && !conversation.memberIds.includes(lead)) throw new Error("主管必须是群聊成员");
    const leadLevel = parseLeadLevel(level ?? "auto");
    this.core.db.prepare("UPDATE conversations SET lead_bot_id = ?, lead_level = ? WHERE id = ?").run(lead ?? null, leadLevel, id);
    this.emit([]);
    this.emitSettings({ conversationId: id, leadChanged: true, permissionChanged: true });
    return this.getConversation(id)!;
  }

  /**
   * A group's members in the order given, and its lead: a lead no longer a member gives the room back
   * to the user. Returns who joined and who left, for the room's own lines.
   */
  setGroupMembers(id: string, memberIds: unknown, leadBotId: unknown, level: unknown): { conversation: BotConversationRecord; added: string[]; removed: string[] } {
    const conversation = this.requireConversation(id);
    if (conversation.parentId) throw new Error("任务对话的成员跟随所属群聊");
    if (conversation.kind !== "group") throw new Error("只有群聊可以管理成员");
    const next = parseIdList(memberIds);
    if (next.length < 2) throw new Error("群聊至少需要两个 Bot");
    if (next.some((botId) => !this.getBot(botId))) throw new Error("群聊成员中有不存在的 Bot");
    const lead = leadBotId === undefined ? conversation.leadBotId
      : leadBotId === null || leadBotId === "" ? undefined : requiredText(leadBotId, "主管", 200);
    if (lead && leadBotId !== undefined && !next.includes(lead)) throw new Error("主管必须是群聊成员");
    const keptLead = lead && next.includes(lead) ? lead : undefined;
    const leadLevel = level === undefined ? conversation.leadLevel : parseLeadLevel(level);
    const added = next.filter((botId) => !conversation.memberIds.includes(botId));
    const removed = conversation.memberIds.filter((botId) => !next.includes(botId));
    this.core.transaction(() => {
      this.core.db.prepare("DELETE FROM conversation_members WHERE conversation_id = ?").run(id);
      next.forEach((botId, position) => this.core.db.prepare(
        "INSERT INTO conversation_members (conversation_id, bot_id, position) VALUES (?, ?, ?)",
      ).run(id, botId, position));
      this.core.db.prepare("UPDATE conversations SET lead_bot_id = ?, lead_level = ? WHERE id = ?").run(keptLead ?? null, leadLevel, id);
    });
    this.emit([id]);
    const leadChanged = conversation.leadBotId !== keptLead || conversation.leadLevel !== leadLevel;
    if (leadChanged) this.emitSettings({ conversationId: id, leadChanged: true, permissionChanged: true });
    return { conversation: this.getConversation(id)!, added, removed };
  }

  /** Model, thinking depth, approval level, durable session links and workspace of one conversation. */
  setConversationOptions(id: string, options: {
    reasoningEffort?: unknown;
    approvalLevel?: unknown;
    brainProvider?: unknown;
    brainModel?: unknown;
    linkedTargets?: unknown;
    workspace?: unknown;
  }): BotConversationRecord {
    const conversation = this.requireConversation(id);
    if (conversation.parentId) {
      this.setConversationOptions(conversation.parentId, options);
      return this.getConversation(id)!;
    }
    const approval = options.approvalLevel === undefined ? conversation.approvalLevel : parseLeadLevel(options.approvalLevel);
    const provider = options.brainProvider === undefined ? conversation.brainProvider : parseBrainProvider(options.brainProvider);
    const changedProvider = provider !== conversation.brainProvider;
    const effort = options.reasoningEffort === undefined
      ? changedProvider ? "auto" : conversation.reasoningEffort
      : parseReasoningEffort(options.reasoningEffort);
    const model = options.brainModel === undefined
      ? changedProvider ? undefined : conversation.brainModel
      : optionalText(options.brainModel, 160) || undefined;
    const linkedTargets = options.linkedTargets === undefined ? conversation.linkedTargets : parseLinkedTargets(options.linkedTargets);
    if (options.approvalLevel !== undefined && conversation.kind !== "direct") throw new Error("群聊的权限由主管设置决定");
    const parsedWorkspace = options.workspace === undefined ? conversation.workspace : options.workspace === null ? undefined : parseWorkspace(options.workspace);
    // Re-selecting the same local project path (e.g. from WorkspacePicker) preserves the existing worktree binding and base.
    const workspace = parsedWorkspace?.kind === "project"
      && parsedWorkspace.hostId === coreHostId
      && !parsedWorkspace.worktree
      && conversation.workspace?.kind === "project"
      && conversation.workspace.hostId === coreHostId
      && conversation.workspace.path === parsedWorkspace.path
      && conversation.workspace.worktree
      ? { ...parsedWorkspace, worktree: conversation.workspace.worktree }
      : parsedWorkspace;
    this.core.db.prepare(`
      UPDATE conversations SET reasoning_effort = ?, approval_level = ?, brain_provider = ?, brain_model = ?, linked_targets_json = ?, workspace_json = ? WHERE id = ?
    `).run(effort, approval, provider, model ?? null, JSON.stringify(linkedTargets), workspace ? JSON.stringify(workspace) : null, id);
    this.emit([]);
    const workspaceChanged = options.workspace !== undefined;
    const permissionChanged = options.approvalLevel !== undefined;
    const modelChanged = options.brainProvider !== undefined || options.brainModel !== undefined || options.reasoningEffort !== undefined;
    if (workspaceChanged || permissionChanged || modelChanged) {
      this.emitSettings({ conversationId: id, workspaceChanged, permissionChanged, modelChanged });
    }
    return this.getConversation(id)!;
  }

  /**
   * Records the workspace Core resolved (a temporary directory it created, or a worktree it made)
   * only if the stored one is still `expected`, so a change the user made meanwhile wins.
   */
  updateWorkspace(id: string, expected: ConversationWorkspace | undefined, next: ConversationWorkspace): boolean {
    const conversation = this.requireConversation(id);
    if (JSON.stringify(conversation.workspace ?? null) !== JSON.stringify(expected ?? null)) return false;
    const parsed = parseWorkspace(next);
    this.core.transaction(() => {
      this.core.db.prepare("UPDATE conversations SET workspace_json = ? WHERE id = ?").run(JSON.stringify(parsed), id);
      // A thread keeps only its worktree; the rest (a temporary directory made now) is the conversation's.
      if (conversation.parentId) {
        const { worktree: _worktree, ...shared } = parsed;
        const { worktree: _own, ...current } = conversation.workspace ?? { kind: shared.kind, hostId: shared.hostId };
        if (JSON.stringify(shared) !== JSON.stringify(current)) {
          const parent = this.getConversation(conversation.parentId);
          this.core.db.prepare("UPDATE conversations SET workspace_json = ? WHERE id = ?")
            .run(JSON.stringify(parent?.workspace?.worktree ? { ...shared, worktree: parent.workspace.worktree } : shared), conversation.parentId);
        }
      }
    });
    this.emit([]);
    return true;
  }

  /** Replaces a message's card payload (a work offer that was answered). */
  updateMessageMeta(id: string, meta: BotMessageMeta): BotMessageRecord {
    const message = this.findMessage(id);
    if (!message) throw new Error("消息不存在");
    this.core.db.prepare("UPDATE messages SET meta_json = ? WHERE id = ?").run(JSON.stringify(meta), id);
    this.emit([message.conversationId]);
    return this.findMessage(id)!;
  }

  appendMessage(input: AppendMessageInput): AppendMessageResult {
    this.requireConversation(input.conversationId);
    const result = this.core.transaction(() => this.insertMessage(input));
    if (result.created) this.emit([input.conversationId]);
    return result;
  }

  findMessage(id: string): BotMessageRecord | undefined {
    const row = this.core.db.prepare(`SELECT ${messageColumns} FROM messages m WHERE m.id = ?`).get(id) as unknown as MessageRow | undefined;
    return row ? toMessage(row) : undefined;
  }

  findMessageByClientId(conversationId: string, clientMessageId: string): BotMessageRecord | undefined {
    const row = this.core.db.prepare(`SELECT ${messageColumns} FROM messages m WHERE m.conversation_id = ? AND m.client_message_id = ?`)
      .get(conversationId, clientMessageId) as unknown as MessageRow | undefined;
    return row ? toMessage(row) : undefined;
  }

  /**
   * Imports the renderer's pre-Core localStorage workspace exactly once. When
   * there is nothing to import on a fresh install, seeds the personal assistant.
   * Returns true when this call performed the one-time initialisation.
   */
  initialize(legacy: unknown, language?: Language): boolean {
    const done = this.core.db.prepare("SELECT value FROM meta WHERE key = ?").get(LEGACY_IMPORT_KEY);
    if (done) return false;
    this.core.transaction(() => {
      const imported = this.importLegacy(legacy);
      const hasBots = this.core.db.prepare("SELECT 1 FROM bots LIMIT 1").get();
      if (!hasBots) this.seedPersonalAssistant(language);
      this.core.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)")
        .run(LEGACY_IMPORT_KEY, JSON.stringify({ at: this.timestamp(), ...imported }));
    });
    this.emit([]);
    return true;
  }

  /**
   * Once per database: every Bot, archived ones too, wears an animal picture instead of its emoji,
   * symbol, initial or own picture (the user chose this on 2026-11-23). Each gets the animal its id
   * picks, avoiding animals another Bot already wears. What they had before is kept in `meta`
   * (pictures by kind only, they are large). Bots created later choose their own look.
   */
  adoptAnimalAvatars(): number {
    if (this.core.db.prepare("SELECT 1 FROM meta WHERE key = ?").get(ANIMAL_AVATARS_KEY)) return 0;
    const timestamp = this.timestamp();
    const previous: Record<string, { avatar?: string; avatarKind: string }> = {};
    this.core.transaction(() => {
      const rows = this.core.db.prepare("SELECT id, avatar, avatar_kind FROM bots ORDER BY created_at, rowid").all() as unknown as Array<Pick<BotRow, "id" | "avatar" | "avatar_kind">>;
      const taken = new Set(rows.filter((row) => row.avatar_kind === "animal" && isBotAnimal(row.avatar)).map((row) => row.avatar));
      const update = this.core.db.prepare("UPDATE bots SET avatar = ?, avatar_kind = 'animal', updated_at = ? WHERE id = ?");
      for (const row of rows) {
        if (row.avatar_kind === "animal" && isBotAnimal(row.avatar)) continue;
        const animal = botAnimalFor(row.id, taken);
        taken.add(animal);
        previous[row.id] = row.avatar_kind === "image" ? { avatarKind: "image" } : { avatar: row.avatar, avatarKind: row.avatar_kind };
        update.run(animal, timestamp, row.id);
      }
      this.core.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run(ANIMAL_AVATARS_KEY, JSON.stringify({ at: timestamp, previous }));
    });
    const changed = Object.keys(previous).length;
    if (changed) this.emit([]);
    return changed;
  }

  private importLegacy(legacy: unknown): { bots: number; conversations: number; messages: number } {
    const counts = { bots: 0, conversations: 0, messages: 0 };
    if (!isRecord(legacy) || !Array.isArray(legacy.bots) || !Array.isArray(legacy.conversations)) return counts;
    const timestamp = this.timestamp();
    const botIds = new Set<string>();
    for (const value of legacy.bots) {
      if (!isRecord(value) || typeof value.id !== "string" || !value.id || typeof value.name !== "string" || !value.name.trim()) continue;
      if (botIds.has(value.id)) continue;
      const imported = parseAvatarKindLenient(value.avatarKind);
      const kind = imported === "image" && !isAvatarImage(value.avatar) ? "emoji" : imported;
      this.core.db.prepare(`
        INSERT INTO bots (id, name, avatar, avatar_kind, avatar_color, responsibility, environment, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(value.id, value.name.trim().slice(0, 80), kind === "image" ? value.avatar as string : typeof value.avatar === "string" ? value.avatar.slice(0, 40) : "",
        kind, typeof value.avatarColor === "string" ? value.avatarColor.slice(0, 40) : null,
        typeof value.responsibility === "string" ? value.responsibility.slice(0, 2000) : "",
        typeof value.environment === "string" && value.environment.trim() ? value.environment.slice(0, 200) : "本机",
        timestamp, timestamp);
      botIds.add(value.id);
      counts.bots += 1;
    }
    const conversationIds = new Set<string>();
    for (const value of legacy.conversations) {
      if (!isRecord(value) || typeof value.id !== "string" || !value.id || conversationIds.has(value.id)) continue;
      if (value.kind !== "direct" && value.kind !== "group") continue;
      if (typeof value.name !== "string" || !Array.isArray(value.memberIds)) continue;
      const memberIds = [...new Set(value.memberIds.filter((id): id is string => typeof id === "string" && botIds.has(id)))];
      if (memberIds.length === 0 || (value.kind === "direct" && memberIds.length !== 1)) continue;
      const messages = Array.isArray(value.messages) ? value.messages.filter(isLegacyMessage) : [];
      const createdAt = messages[0]?.createdAt ?? (typeof value.updatedAt === "string" ? value.updatedAt : timestamp);
      const updatedAt = typeof value.updatedAt === "string" ? value.updatedAt : createdAt;
      this.core.db.prepare(
        "INSERT INTO conversations (id, kind, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      ).run(value.id, value.kind, value.name.trim().slice(0, 80) || "对话", createdAt, updatedAt);
      memberIds.forEach((botId, position) => this.core.db.prepare(
        "INSERT INTO conversation_members (conversation_id, bot_id, position) VALUES (?, ?, ?)",
      ).run(value.id as string, botId, position));
      conversationIds.add(value.id);
      counts.conversations += 1;
      for (const message of messages.slice(-this.maxMessages)) {
        if (LEGACY_PLACEHOLDER_MESSAGE_IDS.has(message.id)) continue;
        const result = this.insertMessage({
          conversationId: value.id,
          clientMessageId: `legacy:${message.id}`,
          sender: message.sender,
          senderBotId: message.sender === "bot" && typeof message.senderId === "string" ? message.senderId : undefined,
          text: message.text.slice(0, MAX_MESSAGE_TEXT),
          createdAt: message.createdAt,
        }, { touchConversation: false });
        if (result.created) counts.messages += 1;
      }
    }
    return counts;
  }

  private seedPersonalAssistant(language?: Language): void {
    const timestamp = this.timestamp();
    const english = language === "en";
    const name = english ? "Personal Assistant" : "个人助手";
    const responsibility = english ? "Chat with agents, move work forward, and flag decisions you need to make" : "和 Agent 对话、推进任务并提醒需要你决策的事项";
    const environment = english ? "Local" : "本机";
    this.core.db.prepare(`
      INSERT INTO bots (id, name, avatar, avatar_kind, responsibility, environment, created_at, updated_at)
      VALUES ('personal-assistant', ?, 'owl', 'animal', ?, ?, ?, ?)
    `).run(name, responsibility, environment, timestamp, timestamp);
    const conversationId = this.insertConversation("direct", name, ["personal-assistant"], timestamp);
    this.insertMessage({
      conversationId,
      sender: "bot",
      senderBotId: "personal-assistant",
      text: english
        ? "You can chat with me here or give me a task. When needed, I'll start an agent in this conversation's workspace with the current permissions. If you link an existing agent session, messages go directly to it and queue in order while it's busy."
        : "我在。你可以直接和我聊天或派活。需要动手时，我会在这个对话的工作区里按当前权限启动 Agent。关联已有的 Agent 会话后，消息会直接转过去，忙碌时按顺序排队。",
    });
  }

  private insertConversation(
    kind: "direct" | "group",
    name: string,
    memberIds: string[],
    timestamp: string,
    initial: { brainProvider?: BrainProvider; brainModel?: string; approvalLevel?: LeadLevel } = {},
  ): string {
    const id = `${kind === "group" ? "group" : "chat"}-${randomUUID()}`;
    if (initial.brainProvider || initial.brainModel || initial.approvalLevel) {
      this.core.db.prepare(
        "INSERT INTO conversations (id, kind, name, brain_provider, brain_model, approval_level, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(id, kind, name, initial.brainProvider ?? "codex", initial.brainModel ?? null, initial.approvalLevel ?? "readonly", timestamp, timestamp);
    } else {
      this.core.db.prepare(
        "INSERT INTO conversations (id, kind, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      ).run(id, kind, name, timestamp, timestamp);
    }
    memberIds.forEach((botId, position) => this.core.db.prepare(
      "INSERT INTO conversation_members (conversation_id, bot_id, position) VALUES (?, ?, ?)",
    ).run(id, botId, position));
    return id;
  }

  private insertMessage(input: AppendMessageInput, options: { touchConversation?: boolean } = {}): AppendMessageResult {
    const text = typeof input.text === "string" ? input.text.trim() : "";
    if (!text) throw new Error("消息不能为空");
    if (text.length > MAX_MESSAGE_TEXT) throw new Error("消息过长");
    if (input.clientMessageId) {
      const existing = this.core.db.prepare(
        `SELECT ${messageColumns} FROM messages m WHERE m.conversation_id = ? AND m.client_message_id = ?`,
      ).get(input.conversationId, input.clientMessageId) as unknown as MessageRow | undefined;
      if (existing) return { message: toMessage(existing), created: false };
    }
    const id = `msg-${randomUUID()}`;
    const createdAt = input.createdAt ?? this.timestamp();
    this.core.db.prepare(`
      INSERT INTO messages (id, conversation_id, client_message_id, sender, sender_bot_id, text, meta_json, reply_to_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, input.conversationId, input.clientMessageId ?? null, input.sender, input.senderBotId ?? null,
      text, input.meta ? JSON.stringify(input.meta) : null, input.replyTo ? JSON.stringify(input.replyTo) : null, createdAt);
    if (options.touchConversation !== false) {
      this.core.db.prepare("UPDATE conversations SET updated_at = ? WHERE id = ?").run(createdAt, input.conversationId);
    }
    // A thread joins the review queue when something waits for the user, keeping its place if it
    // already waits; whatever the user says there takes it out again.
    if (input.sender === "me") {
      this.core.db.prepare("UPDATE conversations SET review_state = NULL, review_queued_at = NULL WHERE id = ? AND parent_id IS NOT NULL AND task_id IS NOT NULL")
        .run(input.conversationId);
    } else if (waitsForUser(input.meta)) {
      this.core.db.prepare(`
        UPDATE conversations SET review_queued_at = CASE WHEN review_state = 'queued' THEN review_queued_at ELSE ? END, review_state = 'queued'
        WHERE id = ? AND parent_id IS NOT NULL AND task_id IS NOT NULL
      `).run(createdAt, input.conversationId);
    }
    // Retention (B-12): prune the oldest messages beyond the cap in the same transaction.
    this.core.db.prepare(`
      DELETE FROM messages WHERE conversation_id = ? AND seq <= (
        SELECT seq FROM messages WHERE conversation_id = ? ORDER BY seq DESC LIMIT 1 OFFSET ?
      )
    `).run(input.conversationId, input.conversationId, this.maxMessages);
    const row = this.core.db.prepare(`SELECT ${messageColumns} FROM messages m WHERE m.id = ?`).get(id) as unknown as MessageRow;
    return { message: toMessage(row), created: true };
  }

  private archiveConversation(id: string, timestamp: string): void {
    // A conversation's threads go with it.
    for (const { id: thread } of this.core.db.prepare("SELECT id FROM conversations WHERE parent_id = ? AND archived_at IS NULL").all(id) as { id: string }[]) {
      this.archiveConversation(thread, timestamp);
    }
    this.core.db.prepare("DELETE FROM messages WHERE conversation_id = ?").run(id);
    this.core.db.prepare("UPDATE conversations SET archived_at = ? WHERE id = ?").run(timestamp, id);
  }

  /** Deleting would hide work the supervisor is still driving; ask the user to cancel it first. */
  private refuseWithActiveWork(column: "bot_id" | "conversation_id", id: string): void {
    // A conversation's threads count as its own work.
    const scope = column === "conversation_id"
      ? "(conversation_id = ?1 OR conversation_id IN (SELECT id FROM conversations WHERE parent_id = ?1))"
      : "bot_id = ?1";
    const row = this.core.db.prepare(
      `SELECT 1 FROM executions WHERE ${scope} AND state NOT IN ('done', 'failed', 'cancelled') LIMIT 1`,
    ).get(id);
    if (row) throw new Error("还有正在推进的任务，请先在对话中取消它们。");
  }

  private requireConversation(id: unknown): BotConversationRecord {
    const conversation = typeof id === "string" ? this.getConversation(id) : undefined;
    if (!conversation) throw new Error("对话不存在");
    return conversation;
  }

  private conversationRow(id: string): ConversationRow | undefined {
    return this.core.db.prepare(`
      SELECT c.*, (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count
      FROM conversations c WHERE c.id = ? AND c.archived_at IS NULL
    `).get(id) as unknown as ConversationRow | undefined;
  }

  private memberIds(conversationId: string): string[] {
    return (this.core.db.prepare(
      "SELECT bot_id FROM conversation_members WHERE conversation_id = ? ORDER BY position",
    ).all(conversationId) as { bot_id: string }[]).map((row) => row.bot_id);
  }

  private timestamp(): string {
    return this.now().toISOString();
  }

  private emit(conversationIds: string[]): void {
    // A thread's change also changes its conversation's task switcher.
    const parents = conversationIds.map((id) => (this.core.db.prepare("SELECT parent_id FROM conversations WHERE id = ?").get(id) as { parent_id: string | null } | undefined)?.parent_id)
      .filter((id): id is string => Boolean(id));
    const ids = [...new Set([...conversationIds, ...parents])];
    for (const listener of this.listeners) listener(ids);
  }
}

function toBot(row: BotRow): BotRecord {
  const rules = parseBotRulesJson(row.rules_json);
  const agentModels = parseAgentModelsJson(row.agent_models_json);
  const model = row.model || (row.default_agent && agentModels && Object.hasOwn(agentModels, row.default_agent) ? agentModels[row.default_agent] : undefined);
  return {
    id: row.id,
    name: row.name,
    // A picture that no longer reads as one shows the name's initial instead of a broken image.
    ...((row.avatar_kind === "image" && !isAvatarImage(row.avatar)) || (row.avatar_kind === "animal" && !isBotAnimal(row.avatar))
      ? { avatar: "", avatarKind: "monogram" as const }
      : { avatar: row.avatar, avatarKind: parseAvatarKindLenient(row.avatar_kind) }),
    ...(row.avatar_color ? { avatarColor: row.avatar_color } : {}),
    responsibility: row.responsibility,
    environment: row.environment,
    ...(row.run_host_id ? { runHostId: row.run_host_id } : {}),
    ...(parseHostIds(row.host_ids_json).length ? { hostIds: parseHostIds(row.host_ids_json) } : {}),
    ...(row.default_agent && isAgentBackendId(row.default_agent) ? { defaultAgent: row.default_agent } : {}),
    ...(model ? { model } : {}),
    ...(agentModels ? { agentModels } : {}),
    ...(row.reasoning_effort && reasoningEfforts.includes(row.reasoning_effort as ReasoningEffort) ? { reasoningEffort: row.reasoning_effort as ReasoningEffort } : {}),
    ...(rules ? { rules } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toConversation(row: ConversationRow, memberIds: string[], lastMessage?: BotMessageRecord): BotConversationRecord {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    memberIds,
    ...(row.lead_bot_id ? { leadBotId: row.lead_bot_id } : {}),
    leadLevel: parseLeadLevel(row.lead_level),
    reasoningEffort: reasoningEfforts.includes(row.reasoning_effort as ReasoningEffort) ? row.reasoning_effort as ReasoningEffort : "auto",
    brainProvider: isBrainProvider(row.brain_provider) ? row.brain_provider : "codex",
    ...(row.brain_model ? { brainModel: row.brain_model } : {}),
    approvalLevel: row.approval_level === "auto" || row.approval_level === "full" ? row.approval_level : "readonly",
    linkedTargets: parseLinkedTargetsJson(row.linked_targets_json),
    ...(parseWorkspaceJson(row.workspace_json) ? { workspace: parseWorkspaceJson(row.workspace_json) } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(lastMessage ? { lastMessage } : {}),
    messageCount: row.message_count,
  };
}

/** A thread: its own id, name, task and history, everything else from its conversation. */
function toThread(row: ConversationRow, parent: ConversationRow, parentMemberIds: string[]): BotConversationRecord {
  const base = toConversation(parent, parentMemberIds);
  const own = parseWorkspaceJson(row.workspace_json);
  // Its worktree counts only while the conversation still works in the same place.
  const worktree = own?.worktree && base.workspace && own.kind === base.workspace.kind && own.hostId === base.workspace.hostId && own.path === base.workspace.path
    ? own.worktree : undefined;
  const { worktree: _parentWorktree, ...shared } = base.workspace ?? { kind: "temp" as const, hostId: "" };
  return {
    ...base,
    id: row.id,
    name: row.name,
    ...(base.workspace ? { workspace: { ...shared, ...(worktree ? { worktree } : {}) } } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    messageCount: row.message_count,
    parentId: parent.id,
    ...(row.task_id ? { taskId: row.task_id } : {}),
  };
}

function toThreadRow(row: ConversationRow): ThreadRow {
  return {
    id: row.id,
    parentId: row.parent_id!,
    taskId: row.task_id ?? "",
    title: row.name,
    ...(row.review_state ? { reviewState: row.review_state } : {}),
    ...(row.review_queued_at ? { queuedAt: row.review_queued_at } : {}),
    ...(row.read_at ? { readAt: row.read_at } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toMessage(row: MessageRow): BotMessageRecord {
  let meta: BotMessageMeta | undefined;
  if (row.meta_json) {
    try {
      meta = JSON.parse(row.meta_json) as BotMessageMeta;
    } catch {
      meta = undefined;
    }
  }
  let replyTo: BotMessageReplyTo | undefined;
  if (row.reply_to_json) {
    try {
      replyTo = JSON.parse(row.reply_to_json) as BotMessageReplyTo;
    } catch {
      replyTo = undefined;
    }
  }
  return {
    id: row.id,
    conversationId: row.conversation_id,
    sender: row.sender,
    ...(row.sender_bot_id ? { senderBotId: row.sender_bot_id } : {}),
    text: typeof row.text === "string" ? row.text : messageTextDecoder.decode(row.text),
    ...(meta ? { meta } : {}),
    ...(replyTo ? { replyTo } : {}),
    createdAt: row.created_at,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isLegacyMessage(value: unknown): value is { id: string; sender: "me" | "bot" | "system"; senderId?: unknown; text: string; createdAt: string } {
  return isRecord(value)
    && typeof value.id === "string"
    && (value.sender === "me" || value.sender === "bot" || value.sender === "system")
    && typeof value.text === "string" && value.text.trim().length > 0
    && typeof value.createdAt === "string";
}

function parseAvatarKindLenient(value: unknown): BotAvatarKind {
  return value === "symbol" || value === "monogram" || value === "image" || value === "animal" ? value : "emoji";
}

export function parseReasoningEffort(value: unknown): ReasoningEffort {
  if (reasoningEfforts.includes(value as ReasoningEffort)) return value as ReasoningEffort;
  throw new Error("无效的思考深度");
}

function parseHostIds(json: string | null): string[] {
  if (!json) return [];
  try {
    const value = JSON.parse(json) as unknown;
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
  } catch {
    return [];
  }
}

/** Attachments sent with a message: bounded, typed, and only what the Bot needs. */
export function parseAttachments(value: unknown): MessageAttachment[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 50) throw new Error("无效的关联内容");
  const items = value.map((entry): MessageAttachment => {
    if (!isRecord(entry) || (entry.kind !== "task" && entry.kind !== "stage" && entry.kind !== "host" && entry.kind !== "file" && entry.kind !== "image")) throw new Error("无效的关联内容");
    if (entry.kind === "image") {
      if (typeof entry.id !== "string" || !IMAGE_ATTACHMENT_ID.test(entry.id)) throw new Error("无效的图片");
      return { kind: "image", id: entry.id, label: typeof entry.label === "string" && entry.label.trim() ? entry.label.trim().slice(0, 200) : "图片" };
    }
    // A file's text is kept exactly (indentation matters); other context is trimmed.
    const context = entry.kind === "file" ? verbatimText(entry.context, 20_000) : optionalText(entry.context, 20_000);
    const taskIds = Array.isArray(entry.taskIds) ? entry.taskIds.filter((id): id is string => typeof id === "string") : [];
    // Refuse rather than silently link only part of a huge column.
    if (taskIds.length > 2_000) throw new Error("关联的任务太多（超过 2000 个），请分批关联");
    return {
      kind: entry.kind,
      id: requiredText(entry.id, "关联", 200),
      // Board titles have no length limit; the label is only for display.
      label: typeof entry.label === "string" && entry.label.trim() ? entry.label.trim().slice(0, 200) : requiredText(entry.label, "关联名称", 200),
      ...(context ? { context } : {}),
      ...(taskIds.length ? { taskIds } : {}),
    };
  });
  if (items.filter((item) => item.kind === "image").length > MAX_IMAGES_PER_MESSAGE) throw new Error(`一条消息最多带 ${MAX_IMAGES_PER_MESSAGE} 张图片`);
  // One budget for everything attached to a message, so later steps never have to cut it.
  if (items.reduce((total, item) => total + (item.context?.length ?? 0), 0) > ATTACHMENTS_CONTEXT_LIMIT) {
    throw new Error("关联的内容太长，请少关联一些再发送");
  }
  return items;
}

/** Total task content accepted with one message; the composer keeps attachments within 16,000. */
export const ATTACHMENTS_CONTEXT_LIMIT = 20_000;

export function parseLeadLevel(value: unknown): LeadLevel {
  if (value === "readonly" || value === "auto" || value === "full") return value;
  throw new Error("无效的主管权限级别");
}

function parseBrainProvider(value: unknown): BrainProvider {
  if (isBrainProvider(value)) return value;
  throw new Error("无效的模型提供方");
}

function parseLinkedTargets(value: unknown): TakeoverTarget[] {
  if (!Array.isArray(value) || value.length > 50) throw new Error("关联会话最多 50 个");
  const result: TakeoverTarget[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!isRecord(item)) throw new Error("无效的关联会话");
    const hostId = requiredText(item.hostId, "主机", 200);
    const sessionId = requiredText(item.sessionId, "会话", 300);
    const key = `${hostId}\n${sessionId}`;
    if (item.transport === "native") {
      if (!isAgentBackendId(item.provider)) throw new Error("无效的原生 Agent 提供方");
      const rawCwd = requiredText(item.cwd, "工作目录", 4_000);
      const localTarget = hostId === coreHostId || /^[A-Za-z]:[\\/]/u.test(rawCwd);
      if (localTarget ? !isAbsolute(rawCwd) : !posix.isAbsolute(rawCwd)) throw new Error("原生 Agent 工作目录必须是绝对路径");
      const cwd = localTarget ? resolve(rawCwd) : posix.normalize(rawCwd).replace(/\/+$/u, "") || "/";
      if ((localTarget ? parse(cwd).root : "/") === cwd) throw new Error("不能把磁盘根目录交给 Agent");
      const label = optionalText(item.label, 200) || undefined;
      if (!seen.has(key)) result.push({ hostId, sessionId, transport: "native", provider: item.provider, cwd, ...(label ? { label } : {}), ...(item.worktree === true ? { worktree: true } : {}) });
    } else {
      if (item.transport !== undefined && item.transport !== "tmux") throw new Error("无效的 Agent 连接方式");
      if (!seen.has(key)) result.push({ hostId, sessionId, ...(item.transport === "tmux" ? { transport: "tmux" as const } : {}) });
    }
    seen.add(key);
  }
  return result;
}

/** A workspace path: absolute, normalized, never a disk root. Remote paths are POSIX. */
export function parseWorkspacePath(value: unknown, hostId: string): string {
  const raw = requiredText(value, "工作区路径", 4_000);
  if (/[\0\n]/u.test(raw)) throw new Error("工作区路径无效");
  const local = hostId === coreHostId || /^[A-Za-z]:[\\/]/u.test(raw);
  if (local ? !isAbsolute(raw) : !posix.isAbsolute(raw)) throw new Error("工作区路径必须是绝对路径");
  const path = local ? resolve(raw) : posix.normalize(raw).replace(/\/+$/u, "") || "/";
  if ((local ? parse(path).root : "/") === path) throw new Error("不能把磁盘根目录作为工作区");
  return path;
}

function parseWorkspace(value: unknown): ConversationWorkspace {
  if (!isRecord(value) || (value.kind !== "project" && value.kind !== "temp")) throw new Error("无效的工作区");
  const hostId = requiredText(value.hostId ?? coreHostId, "主机", 200);
  if (value.kind === "temp" && hostId !== coreHostId) throw new Error("临时工作区只能在本机");
  const path = value.path === undefined || value.path === null ? undefined : parseWorkspacePath(value.path, hostId);
  if (value.kind === "project" && !path) throw new Error("请指定项目路径");
  const worktree = value.kind === "project" && hostId === coreHostId && isRecord(value.worktree) ? parseWorktree(value.worktree) : undefined;
  return {
    kind: value.kind, hostId,
    ...(path ? { path } : {}),
    ...(value.kind === "project" && value.isolate === false ? { isolate: false } : {}),
    ...(worktree ? { worktree } : {}),
  };
}

/** Keep future worktree metadata across settings edits, including nested JSON from IPC. */
function worktreeJsonValue(value: unknown, ancestors = new Set<object>()): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean" || Number.isFinite(value)) return value;
  if (typeof value !== "object" || ancestors.has(value)) return undefined;
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => worktreeJsonValue(item, ancestors) ?? null);
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
      const parsed = worktreeJsonValue(item, ancestors);
      if (parsed !== undefined) result[key] = parsed;
    }
    return result;
  } finally {
    ancestors.delete(value);
  }
}

function parseWorktree(value: Record<string, unknown>): ConversationWorktree | undefined {
  const worktree = worktreeJsonValue(value);
  if (!isRecord(worktree) || Array.isArray(worktree)) return undefined;
  const fields = ["repo", "path", "branch", "base", "cwd"] as const;
  if (!fields.every((key) => typeof worktree[key] === "string" && worktree[key].trim())) return undefined;
  for (const key of ["leaseNonce", "gitAdminDir", "claimedAt"]) {
    if (typeof worktree[key] !== "string") delete worktree[key];
  }
  return worktree as ConversationWorktree;
}

function parseWorkspaceJson(value: string | null): ConversationWorkspace | undefined {
  if (!value) return undefined;
  try {
    return parseWorkspace(JSON.parse(value));
  } catch {
    return undefined;
  }
}

function parseLinkedTargetsJson(value: string): TakeoverTarget[] {
  try {
    return parseLinkedTargets(JSON.parse(value));
  } catch {
    return [];
  }
}

function verbatimText(value: unknown, max: number): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string" || value.length > max) throw new Error("关联的内容太长，请少关联一些再发送");
  return value;
}

function requiredText(value: unknown, label: string, max: number): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label}不能为空`);
  const text = value.trim();
  if (text.length > max) throw new Error(`${label}过长`);
  return text;
}

function optionalText(value: unknown, max: number): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw new Error("无效的文本");
  const text = value.trim();
  if (text.length > max) throw new Error("文本过长");
  return text;
}

function parseIdList(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 50 || !value.every((id) => typeof id === "string" && id.length > 0 && id.length <= 200)) {
    throw new Error("无效的成员列表");
  }
  return [...new Set(value as string[])];
}

function parseBotRules(value: unknown): BotRules | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) throw new Error("无效的 Bot 校验与约束设置");
  const next: BotRules = {};
  if (typeof value.inspectConclusions === "boolean") next.inspectConclusions = value.inspectConclusions;
  if (typeof value.crossReview === "boolean") next.crossReview = value.crossReview;
  if (typeof value.reviewSpec === "string") {
    const trimmed = value.reviewSpec.trim();
    if (trimmed.length > 20_000) throw new Error("交叉审核规范过长");
    if (trimmed) next.reviewSpec = value.reviewSpec;
  }
  if (typeof value.dispatchRules === "string") {
    if (value.dispatchRules.length > 4_000) throw new Error("操作红线过长");
    next.dispatchRules = value.dispatchRules;
  }
  return Object.keys(next).length ? next : undefined;
}

function parseBotRulesJson(json: string | null | undefined): BotRules | undefined {
  if (!json) return undefined;
  try {
    return parseBotRules(JSON.parse(json));
  } catch {
    return undefined;
  }
}

// The legacy model column is limited to 160 characters; longer per-Agent choices
// live losslessly in agent_models_json and are restored by toBot.
function legacyModel(model: string | undefined): string | null {
  return model && model.length <= 160 ? model : null;
}

function parseAgentModels(value: unknown, allowCleared = false): BotRecord["agentModels"] {
  if (value === undefined) return undefined;
  if (!isRecord(value) || Array.isArray(value)) throw new Error("无效的 Agent 模型设置");
  const entries = Object.entries(value).map(([agent, model]) => {
    if (!isAgentBackendId(agent)) throw new Error("无效的 Agent 模型编号");
    if (typeof model !== "string" || (!allowCleared && !model.trim()) || model.trim().length > 200) throw new Error("Agent 模型必须是 1 到 200 字符的文本");
    return [agent, model.trim()];
  });
  return entries.length ? Object.fromEntries(entries) : undefined;
}

function parseAgentModelsJson(json: string | null | undefined): BotRecord["agentModels"] {
  if (!json) return undefined;
  try { return parseAgentModels(JSON.parse(json)); } catch { return undefined; }
}

export function parseBotDraft(value: unknown): BotDraftInput {
  if (!isRecord(value)) throw new Error("无效的 Bot 设置");
  const avatarKind = value.avatarKind;
  if (avatarKind !== "emoji" && avatarKind !== "symbol" && avatarKind !== "monogram" && avatarKind !== "image" && avatarKind !== "animal") throw new Error("无效的形象类型");
  if (avatarKind === "image" && !isAvatarImage(value.avatar)) throw new Error("自定义形象必须是 PNG、JPEG 或 WebP 图片，且不超过 200KB");
  if (avatarKind === "animal" && !isBotAnimal(value.avatar)) throw new Error("没有这个动物形象");
  const avatar = avatarKind === "image" ? value.avatar as string : optionalText(value.avatar, 40);
  if (avatarKind !== "monogram" && !avatar) throw new Error("请选择形象");
  const avatarColor = optionalText(value.avatarColor, 40) || undefined;
  const runHostId = optionalText(value.runHostId, 200) || undefined;
  const hostIds = Array.isArray(value.hostIds)
    ? [...new Set(value.hostIds.filter((id): id is string => typeof id === "string" && id.trim() !== "" && id.length <= 200))]
    : [];
  if (hostIds.length > 500) throw new Error("默认主机最多 500 台");
  if (value.allowAllHosts !== undefined && typeof value.allowAllHosts !== "boolean") throw new Error("无效的主机访问范围设置");
  if (value.allowAllHosts === false && hostIds.length === 0) throw new Error("关闭「允许访问全部主机」时请至少选择一台主机");
  if (value.defaultAgent !== undefined && value.defaultAgent !== null && value.defaultAgent !== "" && !isAgentBackendId(value.defaultAgent)) throw new Error("无效的默认 Agent");
  const defaultAgent = typeof value.defaultAgent === "string" && value.defaultAgent ? value.defaultAgent : undefined;
  const model = defaultAgent ? optionalText(value.model, 200) || undefined : undefined;
  const agentModels = parseAgentModels(value.agentModels, true);
  const reasoningEffort = value.reasoningEffort === undefined || value.reasoningEffort === null || value.reasoningEffort === "" ? undefined : parseReasoningEffort(value.reasoningEffort);
  const rules = parseBotRules(value.rules);
  return {
    name: requiredText(value.name, "Bot 名称", 80),
    avatar,
    avatarKind,
    ...(avatarColor ? { avatarColor } : {}),
    responsibility: optionalText(value.responsibility, 2000) || "等待你分配职责",
    environment: optionalText(value.environment, 200) || "本机",
    ...(runHostId ? { runHostId } : {}),
    ...(hostIds.length ? { hostIds } : {}),
    ...(defaultAgent ? { defaultAgent } : {}),
    ...(model ? { model } : {}),
    ...(agentModels ? { agentModels } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(rules ? { rules } : {}),
  };
}
