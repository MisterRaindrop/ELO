import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ChatAttachmentPayload, MessageAttachmentSummary } from "../../shared/attachments";
import { checkChatAttachments } from "./connection";
import { MeasuredDatabase } from "../health/measured-database";
import type { NewSessionEffort, NewSessionPermission } from "../../shared/contracts";
import type {
  ChatContextUsage,
  ChatImage,
  ChatSlashCommand,
  ChatStopReason,
  ChatTargetSelection,
  StructuredChatAgent,
} from "../../shared/structured-chat";

export type TranscriptSource = "native" | "local-jsonl";
export type SubmissionStatus = "not_sent" | "sent_unknown" | "accepted" | "completed" | "rejected";

export interface LedgerSegment {
  chatId: string;
  seq: number;
  hostId: string;
  agent: StructuredChatAgent;
  accountId?: string;
  providerSessionId?: string;
  transcriptSource: TranscriptSource;
  nativeHint?: string;
  startedAt: string;
  endedAt?: string;
}

export interface LedgerSubmission {
  chatId: string;
  clientMessageId: string;
  segmentSeq: number;
  displayText: string;
  handoffPending: boolean;
  status: SubmissionStatus;
  createdAt: string;
  updatedAt: string;
}

export interface LedgerQueueItem {
  id: string;
  chatId: string;
  position: number;
  text: string;
  images: ChatImage[];
  attachments?: ChatAttachmentPayload[];
  target?: ChatTargetSelection;
  createdAt: string;
}

export interface RelayPlacement {
  relayId: string;
  operationId: string;
  agent: StructuredChatAgent;
  segmentSeq: number;
  daemonVersion?: string;
  handshakeMeta?: Record<string, unknown>;
  updatedAt: string;
}

export interface LedgerChatState {
  chatId: string;
  model?: string;
  effort?: NewSessionEffort | "auto";
  permission?: NewSessionPermission;
  lastContextUsage?: ChatContextUsage;
  availableCommands?: readonly ChatSlashCommand[];
  pendingHandoff?: string;
  stopReason?: ChatStopReason;
  queuePaused: boolean;
  queuePauseReason?: string;
  relayPlacement?: RelayPlacement;
  lastAckedSeq: number;
  deletedAt?: string;
  updatedAt: string;
}

const SCHEMA_V1_SQL = `
CREATE TABLE IF NOT EXISTS chat_segments (
  chat_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  host_id TEXT NOT NULL,
  agent TEXT NOT NULL,
  account_id TEXT,
  provider_session_id TEXT,
  transcript_source TEXT NOT NULL CHECK (transcript_source IN ('native', 'local-jsonl')),
  native_hint TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  PRIMARY KEY (chat_id, seq)
);

CREATE TABLE IF NOT EXISTS chat_submissions (
  chat_id TEXT NOT NULL,
  client_message_id TEXT NOT NULL,
  segment_seq INTEGER NOT NULL,
  display_text TEXT NOT NULL,
  handoff_pending INTEGER NOT NULL DEFAULT 0 CHECK (handoff_pending IN (0, 1)),
  status TEXT NOT NULL CHECK (status IN ('not_sent', 'sent_unknown', 'accepted', 'completed', 'rejected')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (chat_id, client_message_id)
);

CREATE INDEX IF NOT EXISTS idx_chat_submissions_status
  ON chat_submissions (chat_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS chat_queue_items (
  chat_id TEXT NOT NULL,
  id TEXT NOT NULL,
  position INTEGER NOT NULL,
  text TEXT NOT NULL,
  images_json TEXT NOT NULL DEFAULT '[]',
  target_json TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (chat_id, id)
);

CREATE INDEX IF NOT EXISTS idx_chat_queue_items_order
  ON chat_queue_items (chat_id, position ASC);

CREATE TABLE IF NOT EXISTS chat_state (
  chat_id TEXT PRIMARY KEY,
  model TEXT,
  effort TEXT,
  permission TEXT,
  last_context_usage_json TEXT,
  stop_reason TEXT,
  queue_paused INTEGER NOT NULL DEFAULT 0 CHECK (queue_paused IN (0, 1)),
  queue_pause_reason TEXT,
  deleted_at TEXT,
  updated_at TEXT NOT NULL
);
`;

const SCHEMA_V2_SQL = `
ALTER TABLE chat_state ADD COLUMN relay_placement_json TEXT;
ALTER TABLE chat_state ADD COLUMN last_acked_seq INTEGER NOT NULL DEFAULT 0;
`;

const POSITION_STEP = 1024;
const SCHEMA_V3_SQL = `
CREATE TABLE chat_attachments (
  content_hash TEXT PRIMARY KEY,
  data_base64 TEXT NOT NULL
);
CREATE TABLE chat_queue_attachments (
  chat_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  content_hash TEXT NOT NULL REFERENCES chat_attachments(content_hash),
  PRIMARY KEY (chat_id, item_id, ordinal),
  FOREIGN KEY (chat_id, item_id) REFERENCES chat_queue_items(chat_id, id) ON DELETE CASCADE
);
CREATE INDEX chat_queue_attachment_hash ON chat_queue_attachments (content_hash);
CREATE TRIGGER chat_queue_attachment_cleanup AFTER DELETE ON chat_queue_attachments
BEGIN
  DELETE FROM chat_attachments WHERE content_hash = OLD.content_hash
    AND NOT EXISTS (SELECT 1 FROM chat_queue_attachments WHERE content_hash = OLD.content_hash);
END;
`;

// Source queue rows disappear on merge. Keep their ordered ids for the lifetime of the chat,
// including after the combined message has been accepted or combined again.
const SCHEMA_V4_SQL = `
CREATE TABLE chat_queue_merge_sources (
  chat_id TEXT NOT NULL,
  combined_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  source_id TEXT NOT NULL,
  PRIMARY KEY (chat_id, combined_id, ordinal)
);
`;

// Keep file descriptors separate from the legacy content-addressed inline image store.
// Native transcripts only echo wire text. Match that echo within a chat to recover the original bubble.
const SCHEMA_V5_SQL = `
ALTER TABLE chat_queue_items ADD COLUMN attachments_json TEXT;
CREATE TABLE chat_message_attachments (
  chat_id TEXT NOT NULL,
  wire_hash TEXT NOT NULL,
  client_message_id TEXT NOT NULL,
  summaries_json TEXT NOT NULL,
  PRIMARY KEY (chat_id, wire_hash)
);
`;

const SCHEMA_V6_SQL = `
ALTER TABLE chat_state ADD COLUMN available_commands_json TEXT;
ALTER TABLE chat_state ADD COLUMN pending_handoff TEXT;
`;

const migrations: readonly string[] = [SCHEMA_V1_SQL, SCHEMA_V2_SQL, SCHEMA_V3_SQL, SCHEMA_V4_SQL, SCHEMA_V5_SQL, SCHEMA_V6_SQL];

function wireHash(text: string): string {
  return createHash("sha256").update(text.trim()).digest("hex");
}

function parseJson<T>(raw: unknown): T | undefined {
  if (typeof raw !== "string" || !raw) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

/**
 * Independent versioned SQLite ledger (`structured-chat-ledger.sqlite`) for Structured Chat
 * segments, durable submission receipts, persistent queues, and tombstones.
 * Kept strictly separate from the legacy 0.7.3 main database and `structured-chats.json`.
 */
export class StructuredChatLedger {
  readonly db: DatabaseSync;
  private transactionDepth = 0;

  constructor(readonly filePath: string) {
    if (filePath !== ":memory:") {
      mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
      closeSync(openSync(filePath, "a", 0o600));
    }
    this.db = new MeasuredDatabase(filePath, "chat");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec("PRAGMA busy_timeout = 5000");
    if (filePath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL");
      this.db.exec("PRAGMA synchronous = NORMAL");
    }
    try {
      this.migrate();
    } catch (error) {
      this.close();
      throw error;
    }
  }

  transaction<T>(work: () => T): T {
    const depth = this.transactionDepth;
    const savepoint = `moshi_sc_sp_${depth}`;
    this.db.exec(depth === 0 ? "BEGIN IMMEDIATE" : `SAVEPOINT ${savepoint}`);
    this.transactionDepth += 1;
    try {
      const result = work();
      this.db.exec(depth === 0 ? "COMMIT" : `RELEASE ${savepoint}`);
      return result;
    } catch (error) {
      // Some I/O errors (including SQLITE_FULL) roll back the transaction themselves.
      if (this.db.isTransaction !== false) {
        if (depth === 0) this.db.exec("ROLLBACK");
        else this.db.exec(`ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
      }
      throw error;
    } finally {
      this.transactionDepth -= 1;
    }
  }

  close(): void {
    if (this.db.isOpen) this.db.close();
  }

  private migrate(): void {
    const row = this.db.prepare("PRAGMA user_version").get() as { user_version: number };
    const current = row.user_version;
    if (current > migrations.length) {
      throw new Error(`Structured chat ledger schema version ${current} requires a newer version of ELO.`);
    }
    for (let version = current; version < migrations.length; version += 1) {
      this.transaction(() => {
        this.db.exec(migrations[version]!);
        if (version + 1 === 3) this.migrateQueueImages();
        this.db.exec(`PRAGMA user_version = ${version + 1}`);
      });
    }
  }

  // ---- State & Tombstones -----------------------------------------------------------------------

  getState(chatId: string): LedgerChatState | undefined {
    const row = this.db.prepare(
      `SELECT chat_id, model, effort, permission, last_context_usage_json, available_commands_json, pending_handoff, stop_reason,
              queue_paused, queue_pause_reason, relay_placement_json, last_acked_seq, deleted_at, updated_at
       FROM chat_state WHERE chat_id = ?`,
    ).get(chatId) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    const commands = parseJson<ChatSlashCommand[]>(row.available_commands_json);
    const relayPlacement = parseJson<RelayPlacement>(row.relay_placement_json);
    return {
      chatId: String(row.chat_id),
      ...(typeof row.model === "string" ? { model: row.model } : {}),
      ...(typeof row.effort === "string" ? { effort: row.effort as NewSessionEffort | "auto" } : {}),
      ...(typeof row.permission === "string" ? { permission: row.permission as NewSessionPermission } : {}),
      ...(parseJson<ChatContextUsage>(row.last_context_usage_json) ? { lastContextUsage: parseJson<ChatContextUsage>(row.last_context_usage_json) } : {}),
      ...(Array.isArray(commands) && commands.every((cmd) => typeof cmd?.name === "string"
        && (cmd.description == null || typeof cmd.description === "string") && (cmd.inputHint == null || typeof cmd.inputHint === "string"))
        ? { availableCommands: commands } : {}),
      ...(typeof row.pending_handoff === "string" ? { pendingHandoff: row.pending_handoff } : {}),
      ...(typeof row.stop_reason === "string" ? { stopReason: row.stop_reason as ChatStopReason } : {}),
      queuePaused: Number(row.queue_paused) === 1,
      ...(typeof row.queue_pause_reason === "string" ? { queuePauseReason: row.queue_pause_reason } : {}),
      ...(relayPlacement ? { relayPlacement } : {}),
      lastAckedSeq: Number(row.last_acked_seq ?? 0),
      ...(typeof row.deleted_at === "string" ? { deletedAt: row.deleted_at } : {}),
      updatedAt: String(row.updated_at),
    };
  }

  isDeleted(chatId: string): boolean {
    const row = this.db.prepare("SELECT deleted_at FROM chat_state WHERE chat_id = ?").get(chatId) as { deleted_at?: unknown } | undefined;
    return typeof row?.deleted_at === "string" && row.deleted_at.length > 0;
  }

  upsertState(chatId: string, patch: Partial<Omit<LedgerChatState, "chatId" | "updatedAt">> & { updatedAt?: string }): LedgerChatState {
    const now = patch.updatedAt ?? new Date().toISOString();
    const existing = this.getState(chatId);
    const next: LedgerChatState = {
      chatId,
      model: "model" in patch ? patch.model : existing?.model,
      effort: "effort" in patch ? patch.effort : existing?.effort,
      permission: "permission" in patch ? patch.permission : existing?.permission,
      lastContextUsage: "lastContextUsage" in patch ? patch.lastContextUsage : existing?.lastContextUsage,
      availableCommands: "availableCommands" in patch ? patch.availableCommands : existing?.availableCommands,
      pendingHandoff: "pendingHandoff" in patch ? patch.pendingHandoff : existing?.pendingHandoff,
      stopReason: "stopReason" in patch ? patch.stopReason : existing?.stopReason,
      queuePaused: patch.queuePaused ?? existing?.queuePaused ?? false,
      queuePauseReason: "queuePauseReason" in patch ? patch.queuePauseReason : existing?.queuePauseReason,
      relayPlacement: "relayPlacement" in patch ? patch.relayPlacement : existing?.relayPlacement,
      lastAckedSeq: patch.lastAckedSeq ?? existing?.lastAckedSeq ?? 0,
      deletedAt: "deletedAt" in patch ? patch.deletedAt : existing?.deletedAt,
      updatedAt: now,
    };
    this.db.prepare(
      `INSERT INTO chat_state (
         chat_id, model, effort, permission, last_context_usage_json, available_commands_json, pending_handoff, stop_reason,
         queue_paused, queue_pause_reason, relay_placement_json, last_acked_seq, deleted_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(chat_id) DO UPDATE SET
         model = excluded.model,
         effort = excluded.effort,
         permission = excluded.permission,
         last_context_usage_json = excluded.last_context_usage_json,
         available_commands_json = excluded.available_commands_json,
         pending_handoff = excluded.pending_handoff,
         stop_reason = excluded.stop_reason,
         queue_paused = excluded.queue_paused,
         queue_pause_reason = excluded.queue_pause_reason,
         relay_placement_json = excluded.relay_placement_json,
         last_acked_seq = excluded.last_acked_seq,
         deleted_at = excluded.deleted_at,
         updated_at = excluded.updated_at`,
    ).run(
      next.chatId,
      next.model ?? null,
      next.effort ?? null,
      next.permission ?? null,
      next.lastContextUsage ? JSON.stringify(next.lastContextUsage) : null,
      next.availableCommands ? JSON.stringify(next.availableCommands) : null,
      next.pendingHandoff ?? null,
      next.stopReason ?? null,
      next.queuePaused ? 1 : 0,
      next.queuePauseReason ?? null,
      next.relayPlacement ? JSON.stringify(next.relayPlacement) : null,
      next.lastAckedSeq,
      next.deletedAt ?? null,
      next.updatedAt,
    );
    return next;
  }

  setRelayPlacement(chatId: string, placement: RelayPlacement): void {
    this.upsertState(chatId, { relayPlacement: placement, updatedAt: placement.updatedAt });
  }

  clearRelayPlacement(chatId: string, now = new Date().toISOString()): void {
    this.upsertState(chatId, { relayPlacement: undefined, lastAckedSeq: 0, updatedAt: now });
  }

  updateLastAckedSeq(chatId: string, seq: number, now = new Date().toISOString()): void {
    const existing = this.getState(chatId);
    if (existing && seq <= existing.lastAckedSeq) return;
    this.upsertState(chatId, { lastAckedSeq: seq, updatedAt: now });
  }

  listRelayPlacements(): Array<{ chatId: string; placement: RelayPlacement; lastAckedSeq: number }> {
    const rows = this.db.prepare(
      `SELECT chat_id, relay_placement_json, last_acked_seq
       FROM chat_state
       WHERE relay_placement_json IS NOT NULL AND deleted_at IS NULL`,
    ).all() as Array<Record<string, unknown>>;
    const results: Array<{ chatId: string; placement: RelayPlacement; lastAckedSeq: number }> = [];
    for (const row of rows) {
      const placement = parseJson<RelayPlacement>(row.relay_placement_json);
      if (!placement) continue;
      results.push({
        chatId: String(row.chat_id),
        placement,
        lastAckedSeq: Number(row.last_acked_seq ?? 0),
      });
    }
    return results;
  }

  markDeleted(chatId: string, deletedAt = new Date().toISOString()): void {
    this.transaction(() => {
      this.upsertState(chatId, {
        deletedAt,
        availableCommands: undefined,
        pendingHandoff: undefined,
        queuePaused: false,
        queuePauseReason: undefined,
        relayPlacement: undefined,
        lastAckedSeq: 0,
        updatedAt: deletedAt,
      });
      this.db.prepare("DELETE FROM chat_queue_items WHERE chat_id = ?").run(chatId);
      this.db.prepare("DELETE FROM chat_queue_merge_sources WHERE chat_id = ?").run(chatId);
      this.db.prepare("DELETE FROM chat_message_attachments WHERE chat_id = ?").run(chatId);
    });
  }

  // ---- Ordered Segments -------------------------------------------------------------------------

  listSegments(chatId: string): LedgerSegment[] {
    const rows = this.db.prepare(
      `SELECT chat_id, seq, host_id, agent, account_id, provider_session_id,
              transcript_source, native_hint, started_at, ended_at
       FROM chat_segments WHERE chat_id = ? ORDER BY seq ASC`,
    ).all(chatId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      chatId: String(row.chat_id),
      seq: Number(row.seq),
      hostId: String(row.host_id),
      agent: String(row.agent) as StructuredChatAgent,
      ...(typeof row.account_id === "string" ? { accountId: row.account_id } : {}),
      ...(typeof row.provider_session_id === "string" ? { providerSessionId: row.provider_session_id } : {}),
      transcriptSource: String(row.transcript_source) as TranscriptSource,
      ...(typeof row.native_hint === "string" ? { nativeHint: row.native_hint } : {}),
      startedAt: String(row.started_at),
      ...(typeof row.ended_at === "string" ? { endedAt: row.ended_at } : {}),
    }));
  }

  getActiveSegment(chatId: string): LedgerSegment | undefined {
    const segments = this.listSegments(chatId);
    for (let i = segments.length - 1; i >= 0; i -= 1) {
      if (!segments[i]!.endedAt) return segments[i];
    }
    return segments.at(-1);
  }

  ensureInitialSegment(input: {
    chatId: string;
    hostId: string;
    agent: StructuredChatAgent;
    accountId?: string;
    providerSessionId?: string;
    startedAt: string;
  }): LedgerSegment {
    const existing = this.getActiveSegment(input.chatId);
    if (existing) {
      if (!existing.providerSessionId && input.providerSessionId) {
        this.updateSegmentSessionId(input.chatId, existing.seq, input.providerSessionId);
        return { ...existing, providerSessionId: input.providerSessionId };
      }
      return existing;
    }
    const transcriptSource: TranscriptSource = input.agent === "claude" || input.agent === "codex" ? "native" : "local-jsonl";
    return this.openSegment({ ...input, transcriptSource });
  }

  openSegment(input: {
    chatId: string;
    hostId: string;
    agent: StructuredChatAgent;
    accountId?: string;
    providerSessionId?: string;
    transcriptSource: TranscriptSource;
    nativeHint?: string;
    startedAt?: string;
  }): LedgerSegment {
    const startedAt = input.startedAt ?? new Date().toISOString();
    return this.transaction(() => {
      const row = this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM chat_segments WHERE chat_id = ?").get(input.chatId) as { max_seq: number };
      const seq = Number(row.max_seq) + 1;
      this.db.prepare("UPDATE chat_segments SET ended_at = ? WHERE chat_id = ? AND ended_at IS NULL").run(startedAt, input.chatId);
      this.db.prepare(
        `INSERT INTO chat_segments (
           chat_id, seq, host_id, agent, account_id, provider_session_id,
           transcript_source, native_hint, started_at, ended_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      ).run(
        input.chatId,
        seq,
        input.hostId,
        input.agent,
        input.accountId ?? null,
        input.providerSessionId ?? null,
        input.transcriptSource,
        input.nativeHint ?? null,
        startedAt,
      );
      return {
        chatId: input.chatId,
        seq,
        hostId: input.hostId,
        agent: input.agent,
        ...(input.accountId ? { accountId: input.accountId } : {}),
        ...(input.providerSessionId ? { providerSessionId: input.providerSessionId } : {}),
        transcriptSource: input.transcriptSource,
        ...(input.nativeHint ? { nativeHint: input.nativeHint } : {}),
        startedAt,
      };
    });
  }

  updateSegmentSessionId(chatId: string, seq: number, providerSessionId: string): void {
    this.db.prepare(
      "UPDATE chat_segments SET provider_session_id = ? WHERE chat_id = ? AND seq = ?",
    ).run(providerSessionId, chatId, seq);
  }

  // ---- Durable Submissions ----------------------------------------------------------------------

  getSubmission(chatId: string, clientMessageId: string): LedgerSubmission | undefined {
    const row = this.db.prepare(
      `SELECT chat_id, client_message_id, segment_seq, display_text, handoff_pending, status, created_at, updated_at
       FROM chat_submissions WHERE chat_id = ? AND client_message_id = ?`,
    ).get(chatId, clientMessageId) as Record<string, unknown> | undefined;
    return row ? this.mapSubmission(row) : undefined;
  }

  createSubmission(input: {
    chatId: string;
    clientMessageId: string;
    segmentSeq: number;
    displayText: string;
    handoffPending?: boolean;
    status?: SubmissionStatus;
    now?: string;
  }): { submission: LedgerSubmission; created: boolean } {
    const existing = this.getSubmission(input.chatId, input.clientMessageId);
    const now = input.now ?? new Date().toISOString();
    const status: SubmissionStatus = input.status ?? "not_sent";
    const handoffPending = input.handoffPending === true;
    if (existing) {
      if (status !== "not_sent" || (existing.status !== "rejected" && existing.status !== "not_sent")) {
        return { submission: existing, created: false };
      }
      const updated = this.db.prepare(`
        UPDATE chat_submissions SET segment_seq = ?, display_text = ?, handoff_pending = ?,
          status = 'not_sent', updated_at = ?
        WHERE chat_id = ? AND client_message_id = ? AND status IN ('rejected', 'not_sent')
        RETURNING *`).get(input.segmentSeq, input.displayText, handoffPending ? 1 : 0, now,
        input.chatId, input.clientMessageId);
      return { submission: updated ? this.mapSubmission(updated) : this.getSubmission(input.chatId, input.clientMessageId)!, created: false };
    }
    this.db.prepare(
      `INSERT INTO chat_submissions (
         chat_id, client_message_id, segment_seq, display_text, handoff_pending, status, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.chatId,
      input.clientMessageId,
      input.segmentSeq,
      input.displayText,
      handoffPending ? 1 : 0,
      status,
      now,
      now,
    );
    return {
      created: true,
      submission: {
        chatId: input.chatId,
        clientMessageId: input.clientMessageId,
        segmentSeq: input.segmentSeq,
        displayText: input.displayText,
        handoffPending,
        status,
        createdAt: now,
        updatedAt: now,
      },
    };
  }

  updateSubmissionStatus(
    chatId: string,
    clientMessageId: string,
    status: SubmissionStatus,
    options: { clearHandoff?: boolean; now?: string } = {},
  ): void {
    const now = options.now ?? new Date().toISOString();
    if (options.clearHandoff) {
      this.db.prepare(
        "UPDATE chat_submissions SET status = ?, handoff_pending = 0, updated_at = ? WHERE chat_id = ? AND client_message_id = ?",
      ).run(status, now, chatId, clientMessageId);
    } else {
      this.db.prepare(
        "UPDATE chat_submissions SET status = ?, updated_at = ? WHERE chat_id = ? AND client_message_id = ?",
      ).run(status, now, chatId, clientMessageId);
    }
  }

  getLatestUnfinishedSubmission(chatId: string): LedgerSubmission | undefined {
    const row = this.db.prepare(
      `SELECT chat_id, client_message_id, segment_seq, display_text, handoff_pending, status, created_at, updated_at
       FROM chat_submissions
       WHERE chat_id = ? AND status IN ('not_sent', 'sent_unknown', 'accepted')
       ORDER BY status = 'accepted', updated_at DESC, rowid DESC LIMIT 1`,
    ).get(chatId) as Record<string, unknown> | undefined;
    return row ? this.mapSubmission(row) : undefined;
  }

  hasPendingHandoff(chatId: string): LedgerSubmission | undefined {
    const row = this.db.prepare(
      `SELECT chat_id, client_message_id, segment_seq, display_text, handoff_pending, status, created_at, updated_at
       FROM chat_submissions
       WHERE chat_id = ? AND handoff_pending = 1
       ORDER BY updated_at DESC LIMIT 1`,
    ).get(chatId) as Record<string, unknown> | undefined;
    return row ? this.mapSubmission(row) : undefined;
  }

  private mapSubmission(row: Record<string, unknown>): LedgerSubmission {
    return {
      chatId: String(row.chat_id),
      clientMessageId: String(row.client_message_id),
      segmentSeq: Number(row.segment_seq),
      displayText: String(row.display_text),
      handoffPending: Number(row.handoff_pending) === 1,
      status: String(row.status) as SubmissionStatus,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  saveMessageAttachments(chatId: string, clientMessageId: string, wireText: string, summaries: MessageAttachmentSummary[]): void {
    this.db.prepare(`INSERT OR REPLACE INTO chat_message_attachments (chat_id, wire_hash, client_message_id, summaries_json)
      VALUES (?, ?, ?, ?)`).run(chatId, wireHash(wireText), clientMessageId, JSON.stringify(summaries));
  }

  messageAttachments(chatId: string, wireText: string): { text: string; attachments: MessageAttachmentSummary[] } | undefined {
    const row = this.db.prepare(`SELECT display_text, summaries_json FROM chat_message_attachments
      JOIN chat_submissions USING (chat_id, client_message_id) WHERE chat_id = ? AND wire_hash = ?`).get(chatId, wireHash(wireText));
    if (!row) return undefined;
    const attachments = parseJson<MessageAttachmentSummary[]>(row.summaries_json);
    return Array.isArray(attachments) ? { text: String(row.display_text), attachments } : undefined;
  }

  // ---- Persistent Queue -------------------------------------------------------------------------

  private migrateQueueImages(): void {
    // Bound migration memory to one message even if multiple chats have large pending queues.
    const read = this.db.prepare(`SELECT rowid, chat_id, id, images_json FROM chat_queue_items
      WHERE rowid > ? AND images_json <> '[]' ORDER BY rowid LIMIT 1`);
    let after = 0;
    while (true) {
      const row = read.get(after);
      if (!row) break;
      const images = parseJson<ChatImage[]>(row.images_json);
      if (!Array.isArray(images)) throw new Error("无法迁移聊天队列中的图片");
      this.linkImages(String(row.chat_id), String(row.id), images);
      after = Number(row.rowid);
    }
    this.db.exec(`ALTER TABLE chat_queue_items DROP COLUMN images_json;
      UPDATE chat_queue_items SET position = position * ${POSITION_STEP}`);
  }

  private linkImages(chatId: string, id: string, images: readonly ChatImage[]): void {
    if (!images.length) return;
    // Preserve the original wire encoding, including legacy unpadded base64. Names and MIME
    // types belong to each reference, so two pastes of one image can have different filenames.
    const insert = this.db.prepare(`INSERT INTO chat_attachments (content_hash, data_base64)
      VALUES (?, ?) ON CONFLICT (content_hash) DO NOTHING`);
    const link = this.db.prepare(`INSERT INTO chat_queue_attachments
      (chat_id, item_id, ordinal, name, mime_type, content_hash) VALUES (?, ?, ?, ?, ?, ?)`);
    images.forEach((image, index) => {
      const hash = createHash("sha256").update(image.data).digest("hex");
      insert.run(hash, image.data);
      link.run(chatId, id, index, image.name, image.mimeType, hash);
    });
  }

  loadQueue(chatId: string): { items: LedgerQueueItem[]; paused: boolean; pauseReason?: string } {
    const state = this.getState(chatId);
    const rows = this.db.prepare(
      `SELECT chat_id, id, position, text, target_json, attachments_json, created_at
       FROM chat_queue_items WHERE chat_id = ? ORDER BY position ASC`,
    ).all(chatId);
    const items = new Map<string, LedgerQueueItem>();
    for (const row of rows) {
      const id = String(row.id);
      const target = parseJson<ChatTargetSelection>(row.target_json);
      const files = checkChatAttachments(parseJson(row.attachments_json));
      items.set(id, {
        chatId, id,
        position: Number(row.position),
        text: String(row.text),
        images: [],
        ...(files.length ? { attachments: files } : {}),
        ...(target ? { target } : {}),
        createdAt: String(row.created_at),
      });
    }
    if (items.size) {
      const attachments = this.db.prepare(`SELECT r.item_id, r.name, r.mime_type, a.data_base64
        FROM chat_queue_attachments r JOIN chat_attachments a USING (content_hash)
        WHERE r.chat_id = ? ORDER BY r.item_id, r.ordinal`);
      for (const row of attachments.iterate(chatId)) {
        items.get(String(row.item_id))!.images.push({
          name: String(row.name), mimeType: String(row.mime_type), data: String(row.data_base64),
        });
      }
    }
    return {
      items: [...items.values()],
      paused: state?.queuePaused ?? false,
      ...(state?.queuePauseReason ? { pauseReason: state.queuePauseReason } : {}),
    };
  }

  enqueueItem(chatId: string, item: Omit<LedgerQueueItem, "chatId" | "position">): void {
    this.transaction(() => {
      if (this.isDeleted(chatId)) return;
      const files = item.attachments?.length ? JSON.stringify(checkChatAttachments(item.attachments)) : null;
      this.db.prepare(`INSERT INTO chat_queue_items (chat_id, id, position, text, target_json, attachments_json, created_at)
        SELECT ?, ?, COALESCE(MAX(position), 0) + ?, ?, ?, ?, ? FROM chat_queue_items WHERE chat_id = ?`)
        .run(chatId, item.id, POSITION_STEP, item.text, item.target ? JSON.stringify(item.target) : null, files, item.createdAt, chatId);
      this.linkImages(chatId, item.id, item.images);
    });
  }

  /** Consolidate the existing queue by copying only the original references in FIFO order. */
  combineItems(chatId: string, item: Omit<LedgerQueueItem, "chatId" | "position">): void {
    this.transaction(() => {
      if (this.isDeleted(chatId)) return;
      const sourceCount = Number(
        (this.db.prepare(`SELECT COUNT(*) AS count
          FROM chat_queue_items q JOIN chat_queue_attachments r ON q.chat_id = r.chat_id AND q.id = r.item_id
          WHERE q.chat_id = ?`).get(chatId) as { count: number } | undefined)?.count ?? 0,
      );
      if (sourceCount !== item.images.length) {
        throw new Error(`合并队列附件数量不一致（源队列 ${sourceCount} 张，合并结果 ${item.images.length} 张）`);
      }
      this.db.prepare(`INSERT INTO chat_queue_merge_sources (chat_id, combined_id, ordinal, source_id)
        SELECT chat_id, ?, ROW_NUMBER() OVER (ORDER BY position) - 1, id
        FROM chat_queue_items WHERE chat_id = ?`).run(item.id, chatId);
      this.enqueueItem(chatId, { ...item, images: [] });
      const copied = this.db.prepare(`INSERT INTO chat_queue_attachments (chat_id, item_id, ordinal, name, mime_type, content_hash)
        SELECT r.chat_id, ?, ROW_NUMBER() OVER (ORDER BY q.position, r.ordinal) - 1, r.name, r.mime_type, r.content_hash
        FROM chat_queue_items q JOIN chat_queue_attachments r ON q.chat_id = r.chat_id AND q.id = r.item_id
        WHERE q.chat_id = ? AND q.id <> ? ORDER BY q.position, r.ordinal`)
        .run(item.id, chatId, item.id);
      if (Number(copied.changes) !== sourceCount) {
        throw new Error(`合并队列附件复制不完整（预期 ${sourceCount} 张，实际 ${copied.changes} 张）`);
      }
      this.db.prepare("DELETE FROM chat_queue_items WHERE chat_id = ? AND id <> ?").run(chatId, item.id);
      this.updateQueueState(chatId, false);
    });
  }

  removeItem(chatId: string, id: string): void {
    this.db.prepare("DELETE FROM chat_queue_items WHERE chat_id = ? AND id = ?").run(chatId, id);
  }

  updateItemText(chatId: string, id: string, text: string): void {
    this.db.prepare("UPDATE chat_queue_items SET text = ? WHERE chat_id = ? AND id = ?").run(text, chatId, id);
  }

  moveItem(chatId: string, id: string, toIndex: number): void {
    if (!Number.isFinite(toIndex)) throw new Error("无效的目标位置");
    this.transaction(() => {
      const rows = this.db.prepare("SELECT id, position FROM chat_queue_items WHERE chat_id = ? ORDER BY position").all(chatId);
      const from = rows.findIndex((row) => row.id === id);
      const to = Math.max(0, Math.min(rows.length - 1, Math.trunc(toIndex)));
      if (from < 0 || from === to) return;
      const [moved] = rows.splice(from, 1);
      const before = rows[to - 1];
      const after = rows[to];
      const position = !before ? Number(after!.position) - POSITION_STEP
        : !after ? Number(before.position) + POSITION_STEP
          : Math.floor((Number(before.position) + Number(after.position)) / 2);
      const update = this.db.prepare("UPDATE chat_queue_items SET position = ? WHERE chat_id = ? AND id = ?");
      if (Number.isSafeInteger(position) && before?.position !== position && after?.position !== position) {
        update.run(position, chatId, id);
        return;
      }
      // Repeated insertions in the same gap can exhaust it. Re-space just the integer keys.
      rows.splice(to, 0, moved!);
      rows.forEach((row, index) => update.run((index + 1) * POSITION_STEP, chatId, row.id));
    });
  }

  updateQueueState(chatId: string, paused: boolean, pauseReason?: string): void {
    this.db.prepare(`INSERT INTO chat_state (chat_id, queue_paused, queue_pause_reason, updated_at)
      VALUES (?, ?, ?, ?) ON CONFLICT (chat_id) DO UPDATE SET
        queue_paused = excluded.queue_paused, queue_pause_reason = excluded.queue_pause_reason,
        updated_at = excluded.updated_at WHERE chat_state.deleted_at IS NULL
        AND (chat_state.queue_paused <> excluded.queue_paused OR chat_state.queue_pause_reason IS NOT excluded.queue_pause_reason)`)
      .run(chatId, paused ? 1 : 0, paused ? pauseReason ?? null : null, new Date().toISOString());
  }
}
