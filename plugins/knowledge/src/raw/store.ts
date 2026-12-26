// index.sqlite: sessions, their summaries, per-file collection cursors, the records' search text
// (FTS5 trigram), files the agents wrote, and stored documents. Everything in here is redacted.
//
// The record text lives in `records` (FTS5 external content), the full records in raw/*.jsonl.gz.
// `records.idx` is the record's position in its session's gz file; both are written in the same
// order and a session's `raw_bytes` is only advanced after the gz member is on disk, so an
// interrupted pass leaves a gz tail that the next append cuts off (see rawfiles.ts).

import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { AgentKind, DocumentOrigin, SessionOutcome, SessionSummary } from "../raw-api";

export interface SessionRow {
  id: string;
  host_id: string;
  agent: AgentKind;
  agent_session_id: string;
  project: string | null;
  cwd: string | null;
  git_branch: string | null;
  remote_key: string | null;
  title: string | null;
  title_custom: number;
  first_user: string | null;
  started_at: number | null;
  ended_at: number | null;
  last_activity: number;
  ended: number;
  needs_summary: number;
  summary_failures: number;
  needs_draft: number;
  raw_evicted: number;
  /** Some of the session's raw text was evicted at some point (it may have new raw text since). */
  evicted_before: number;
  raw_path: string;
  raw_bytes: number;
  raw_members: number;
  record_count: number;
  text_bytes: number;
  doc_bytes: number;
  updated_at: number;
}

export interface CursorRow {
  host_id: string;
  path: string;
  agent: AgentKind;
  /** main | sub | skip */
  kind: string;
  session_id: string | null;
  subagent: string | null;
  offset: number;
  line: number;
  /** Highest line ever stored from this file: lines up to it are checked for duplicates. */
  max_line: number;
  /** 1 while inside an over-long line that is being skipped (offset is then mid-line). */
  mid_line: number;
  /** The last characters before `offset` (up to 32), checked before resuming to notice a rewrite. */
  tail: string | null;
  size: number;
  mtime: number;
  inode: number | null;
  context_json: string | null;
  updated_at: number;
}

export interface SummaryRow {
  session_id: string;
  title: string;
  did: string;
  outcome: SessionOutcome;
  problems: string;
  key_commands: string;
  created_at: number;
}

export interface DocumentRow {
  id: string;
  session_id: string | null;
  source_host_id: string | null;
  origin: DocumentOrigin;
  name: string;
  rel_path: string;
  source_path: string | null;
  size: number;
  created_at: number;
  updated_at: number;
}

export interface ListedDocumentRow extends DocumentRow {
  session_title: string | null;
  host_id: string | null;
}

export interface DocumentFilter {
  limit?: number;
  offset?: number;
  origin?: DocumentOrigin;
  hostId?: string;
  ownedOnly?: boolean;
  minCreatedAt?: number;
}

export interface RecordIndexRow {
  session_id: string;
  idx: number;
  ts: number;
  role: string;
  src_path: string;
  src_line: number;
  part: number;
  hash: string;
  text: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  host_id TEXT NOT NULL,
  agent TEXT NOT NULL,
  agent_session_id TEXT NOT NULL,
  project TEXT,
  cwd TEXT,
  git_branch TEXT,
  remote_key TEXT,
  title TEXT,
  title_custom INTEGER NOT NULL DEFAULT 0,
  first_user TEXT,
  started_at INTEGER,
  ended_at INTEGER,
  last_activity INTEGER NOT NULL DEFAULT 0,
  ended INTEGER NOT NULL DEFAULT 0,
  needs_summary INTEGER NOT NULL DEFAULT 0,
  summary_failures INTEGER NOT NULL DEFAULT 0,
  needs_draft INTEGER NOT NULL DEFAULT 0,
  raw_evicted INTEGER NOT NULL DEFAULT 0,
  evicted_before INTEGER NOT NULL DEFAULT 0,
  raw_path TEXT NOT NULL,
  raw_bytes INTEGER NOT NULL DEFAULT 0,
  raw_members INTEGER NOT NULL DEFAULT 0,
  record_count INTEGER NOT NULL DEFAULT 0,
  text_bytes INTEGER NOT NULL DEFAULT 0,
  doc_bytes INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS sessions_time ON sessions (ended_at);
CREATE INDEX IF NOT EXISTS sessions_activity ON sessions (COALESCE(ended_at, last_activity) DESC);
CREATE INDEX IF NOT EXISTS sessions_host_activity ON sessions (host_id, COALESCE(ended_at, last_activity) DESC);
CREATE INDEX IF NOT EXISTS sessions_host ON sessions (host_id, ended);
CREATE TABLE IF NOT EXISTS summaries (
  session_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  did TEXT NOT NULL,
  outcome TEXT NOT NULL,
  problems TEXT NOT NULL,
  key_commands TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS summaries_fts USING fts5 (session_id UNINDEXED, text, tokenize = "trigram");
CREATE TABLE IF NOT EXISTS cursors (
  host_id TEXT NOT NULL,
  path TEXT NOT NULL,
  agent TEXT NOT NULL,
  kind TEXT NOT NULL,
  session_id TEXT,
  subagent TEXT,
  offset INTEGER NOT NULL DEFAULT 0,
  line INTEGER NOT NULL DEFAULT 0,
  max_line INTEGER NOT NULL DEFAULT 0,
  mid_line INTEGER NOT NULL DEFAULT 0,
  tail TEXT,
  size INTEGER NOT NULL DEFAULT 0,
  mtime INTEGER NOT NULL DEFAULT 0,
  inode INTEGER,
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (host_id, path)
);
CREATE INDEX IF NOT EXISTS cursors_session ON cursors (session_id);
CREATE TABLE IF NOT EXISTS records (
  id INTEGER PRIMARY KEY,
  session_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  ts INTEGER NOT NULL,
  role TEXT NOT NULL,
  src_path TEXT NOT NULL,
  src_line INTEGER NOT NULL,
  part INTEGER NOT NULL,
  hash TEXT NOT NULL,
  text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS records_session ON records (session_id, idx);
CREATE INDEX IF NOT EXISTS records_source ON records (session_id, src_path, src_line, part);
CREATE INDEX IF NOT EXISTS records_time ON records (ts);
CREATE VIRTUAL TABLE IF NOT EXISTS records_fts USING fts5 (text, content = 'records', content_rowid = 'id', tokenize = "trigram");
CREATE TABLE IF NOT EXISTS writes (
  session_id TEXT NOT NULL,
  path TEXT NOT NULL,
  transcript_path TEXT NOT NULL,
  content TEXT,
  ts INTEGER NOT NULL,
  PRIMARY KEY (session_id, path)
);
CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  session_id TEXT,
  source_host_id TEXT,
  origin TEXT NOT NULL DEFAULT 'collected',
  name TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  source_path TEXT,
  size INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS documents_session ON documents (session_id);
CREATE TABLE IF NOT EXISTS project_remotes (
  host_id TEXT NOT NULL,
  cwd TEXT NOT NULL,
  remote_key TEXT NOT NULL,
  PRIMARY KEY (host_id, cwd)
);
`;

const SESSION_TIME = "COALESCE(ended_at, last_activity)";
const DOCUMENT_HOST = "COALESCE(d.source_host_id, s.host_id)";
const DOCUMENT_SESSIONS = "documents d LEFT JOIN sessions s ON s.id = d.session_id";

function documentFilters({ origin, hostId, ownedOnly, minCreatedAt }: DocumentFilter) {
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (origin !== undefined) {
    clauses.push("d.origin = ?");
    params.push(origin);
  }
  if (hostId !== undefined) {
    clauses.push(`${DOCUMENT_HOST} = ?`);
    params.push(hostId);
  } else if (ownedOnly) {
    clauses.push(`${DOCUMENT_HOST} IS NOT NULL`);
  }
  if (minCreatedAt !== undefined) {
    clauses.push("d.created_at >= ?");
    params.push(minCreatedAt);
  }
  return { clauses, params };
}
export const SUMMARY_FAILURE_LIMIT = 3;
const NEEDS_SUMMARY = `ended = 1 AND needs_summary = 1 AND raw_evicted = 0 AND summary_failures < ${SUMMARY_FAILURE_LIMIT}`;
// One- and two-character terms cannot use the trigram index. Bound the input to LIKE as well as its output.
const SHORT_SEARCH_RECORDS = 4096;
const SHORT_SEARCH_SUMMARIES = 2048;

export interface SessionFilter {
  from?: number;
  to?: number;
  hostId?: string;
  project?: string;
  limit?: number;
}

export class RawStore {
  readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA busy_timeout = 5000");
    // Must precede the first table: lets eviction hand freed pages back to the disk.
    this.db.exec("PRAGMA auto_vacuum = INCREMENTAL");
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA synchronous = NORMAL");
    this.db.exec(SCHEMA);
    this.transaction(() => {
      if (!this.db.prepare("PRAGMA table_info(cursors)").all().some((column) => column.name === "context_json")) {
        this.db.exec("ALTER TABLE cursors ADD COLUMN context_json TEXT");
      }
      // A downgraded collector writes cursor positions without writing parse context.
      this.db.exec(`CREATE TRIGGER IF NOT EXISTS cursors_clear_context
        AFTER UPDATE OF offset, inode, tail ON cursors
        WHEN NEW.offset IS NOT OLD.offset OR NEW.inode IS NOT OLD.inode OR NEW.tail IS NOT OLD.tail
        BEGIN
          UPDATE cursors SET context_json = NULL WHERE host_id = NEW.host_id AND path = NEW.path;
        END`);
      if (!this.db.prepare("PRAGMA table_info(sessions)").all().some((column) => column.name === "needs_draft")) {
        this.db.exec("ALTER TABLE sessions ADD COLUMN needs_draft INTEGER NOT NULL DEFAULT 0");
      }
      if (!this.db.prepare("PRAGMA table_info(sessions)").all().some((column) => column.name === "draft_failures")) {
        this.db.exec("ALTER TABLE sessions ADD COLUMN draft_failures INTEGER NOT NULL DEFAULT 0");
      }
      if (!this.db.prepare("PRAGMA table_info(documents)").all().some((column) => column.name === "origin")) {
        this.db.exec("ALTER TABLE documents ADD COLUMN origin TEXT NOT NULL DEFAULT 'collected'");
        // The old saveDocument also wrote linked handoffs with no source_path.
        this.db.exec("UPDATE documents SET origin = 'saved' WHERE session_id IS NULL OR source_path IS NULL");
      }
      this.db.exec("CREATE INDEX IF NOT EXISTS documents_updated ON documents (updated_at, id)");
      if (!this.db.prepare("PRAGMA table_info(summaries)").all().some((column) => column.name === "fts_rowid")) {
        // FTS5 cannot index session_id. Backfill the integer document keys in one scan.
        this.db.exec(`ALTER TABLE summaries ADD COLUMN fts_rowid INTEGER;
          UPDATE summaries SET fts_rowid = f.rowid FROM summaries_fts AS f WHERE summaries.session_id = f.session_id`);
      }
      const userVersion = Number(this.db.prepare("PRAGMA user_version").get()?.user_version);
      if (userVersion < 2) {
        // Older versions incremented summary_failures on missing API keys with no cap; reset pending rows once.
        this.db.exec("UPDATE sessions SET summary_failures = 0 WHERE needs_summary = 1 AND summary_failures >= 3");
      }
      if (userVersion < 3) {
        if (!this.db.prepare("PRAGMA table_info(documents)").all().some((column) => column.name === "source_host_id")) {
          this.db.exec("ALTER TABLE documents ADD COLUMN source_host_id TEXT");
        }
        this.db.exec(`UPDATE documents SET source_host_id = (SELECT s.host_id FROM sessions s WHERE s.id = documents.session_id)
          WHERE session_id IS NOT NULL AND source_host_id IS NULL`);
        this.db.exec("PRAGMA user_version = 3");
      }
    });
  }

  close(): void {
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
      this.db.close();
    }
  }

  prepare(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getMeta(key: string): string | undefined {
    const row = this.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value;
  }

  setMeta(key: string, value: string): void {
    this.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  // ---- cursors

  getCursor(hostId: string, path: string): CursorRow | undefined {
    return this.prepare("SELECT * FROM cursors WHERE host_id = ? AND path = ?").get(hostId, path) as CursorRow | undefined;
  }

  /** Files of a host not yet read to their known end (a budget ran out, or never listed again). */
  pendingCursors(hostId: string): Pick<CursorRow, "agent" | "path">[] {
    return this.prepare("SELECT agent, path FROM cursors WHERE host_id = ? AND kind != 'skip' AND offset < size").all(hostId) as unknown as Pick<CursorRow, "agent" | "path">[];
  }

  saveCursor(cursor: CursorRow): void {
    this.prepare(`INSERT INTO cursors (host_id, path, agent, kind, session_id, subagent, offset, line, max_line, mid_line, tail, size, mtime, inode, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (host_id, path) DO UPDATE SET agent = excluded.agent, kind = excluded.kind, session_id = excluded.session_id,
        subagent = excluded.subagent, offset = excluded.offset, line = excluded.line, max_line = excluded.max_line, mid_line = excluded.mid_line, tail = excluded.tail, size = excluded.size,
        mtime = excluded.mtime, inode = excluded.inode, updated_at = excluded.updated_at`).run(
      cursor.host_id, cursor.path, cursor.agent, cursor.kind, cursor.session_id, cursor.subagent, cursor.offset, cursor.line,
      cursor.max_line, cursor.mid_line, cursor.tail, cursor.size, cursor.mtime, cursor.inode, cursor.updated_at);
    this.prepare("UPDATE cursors SET context_json = ? WHERE host_id = ? AND path = ?")
      .run(cursor.context_json, cursor.host_id, cursor.path);
  }

  sessionHasPendingFiles(sessionId: string): boolean {
    return Boolean(this.prepare("SELECT 1 FROM cursors WHERE session_id = ? AND kind != 'skip' AND offset < size LIMIT 1").get(sessionId));
  }

  transcriptPaths(sessionId: string): { path: string; kind: string }[] {
    return this.prepare("SELECT path, kind FROM cursors WHERE session_id = ? ORDER BY kind = 'main' DESC").all(sessionId) as unknown as { path: string; kind: string }[];
  }

  // ---- sessions

  getSession(id: string, hostId?: string): SessionRow | undefined {
    return (hostId === undefined
      ? this.prepare("SELECT * FROM sessions WHERE id = ?").get(id)
      : this.prepare("SELECT * FROM sessions WHERE id = ? AND host_id = ?").get(id, hostId)) as SessionRow | undefined;
  }

  insertSession(row: Pick<SessionRow, "id" | "host_id" | "agent" | "agent_session_id" | "raw_path" | "updated_at">): void {
    this.prepare(`INSERT OR IGNORE INTO sessions (id, host_id, agent, agent_session_id, raw_path, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(row.id, row.host_id, row.agent, row.agent_session_id, row.raw_path, row.updated_at);
  }

  updateSession(id: string, fields: Partial<SessionRow>): void {
    const keys = Object.keys(fields).filter((key) => key !== "id");
    if (!keys.length) return;
    const sql = `UPDATE sessions SET ${keys.map((key) => `${key} = ?`).join(", ")} WHERE id = ?`;
    this.db.prepare(sql).run(...keys.map((key) => (fields as Record<string, unknown>)[key] as never), id);
  }

  private sessionList(filter: SessionFilter, columns: string) {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (filter.from !== undefined) { where.push("COALESCE(ended_at, last_activity) >= ?"); args.push(filter.from); }
    if (filter.to !== undefined) { where.push("COALESCE(started_at, last_activity) <= ?"); args.push(filter.to); }
    if (filter.hostId) { where.push("host_id = ?"); args.push(filter.hostId); }
    if (filter.project) { where.push("(project = ? OR cwd = ?)"); args.push(filter.project, filter.project); }
    where.push("record_count > 0 OR raw_evicted = 1 OR m.session_id IS NOT NULL");
    const limit = clampLimit(filter.limit, 50, 1000);
    return this.prepare(`SELECT ${columns} FROM sessions s LEFT JOIN summaries m ON m.session_id = s.id
      WHERE ${where.map((clause) => `(${clause})`).join(" AND ")} ORDER BY ${SESSION_TIME} DESC LIMIT ?`).all(...args, limit);
  }

  listSessionRows(filter: SessionFilter): SessionRow[] {
    return this.sessionList(filter, "s.*") as unknown as SessionRow[];
  }

  listSessionPreviews(filter: SessionFilter): SessionSummary[] {
    const rows = this.sessionList(filter, `s.id, s.host_id, s.agent, s.agent_session_id, s.project, s.cwd, s.title,
      s.first_user, s.started_at, s.ended_at, s.last_activity, s.ended, s.raw_evicted, s.evicted_before,
      m.title AS summary_title, m.outcome`) as unknown as Array<PreviewRow & { summary_title: string | null; outcome: SessionOutcome | null }>;
    return rows.map((row) => sessionPreview(row, row.summary_title, row.outcome));
  }

  /** Quiet sessions that still have to be finalized (docs, summary). */
  sessionsToFinalize(quietBefore: number): SessionRow[] {
    return this.prepare("SELECT * FROM sessions WHERE ended = 0 AND last_activity < ? AND record_count > 0 ORDER BY last_activity").all(quietBefore) as unknown as SessionRow[];
  }

  countSessions(): number {
    return this.count("SELECT COUNT(*) AS total FROM sessions");
  }

  countNeedingSummary(sinceMs?: number): number {
    return this.count(`SELECT COUNT(*) AS total FROM sessions WHERE ${NEEDS_SUMMARY} AND ${SESSION_TIME} >= ?`, sinceMs ?? Number.MIN_SAFE_INTEGER);
  }

  countUnrecoverableSummaries(): number {
    return this.count("SELECT COUNT(*) AS total FROM sessions WHERE needs_summary = 1 AND raw_evicted = 1");
  }

  sessionsNeedingSummary({ sinceMs, limit }: { sinceMs?: number; limit?: number } = {}): SessionRow[] {
    return this.prepare(`SELECT * FROM sessions WHERE ${NEEDS_SUMMARY} AND ${SESSION_TIME} >= ?
      ORDER BY ${SESSION_TIME} DESC, id LIMIT ?`).all(sinceMs ?? Number.MIN_SAFE_INTEGER, limit ?? -1) as unknown as SessionRow[];
  }

  resetSummaryFailures(sinceMs = 0): void {
    this.prepare(`UPDATE sessions SET needs_summary = 1, summary_failures = 0
      WHERE ended = 1 AND raw_evicted = 0 AND summary_failures > 0 AND ${SESSION_TIME} >= ?`).run(sinceMs);
  }

  /** Recheck the version both before reading raw files and inside the writeback transaction. */
  summarySnapshotIsCurrent(row: SessionRow): boolean {
    return Boolean(this.prepare(`SELECT 1 FROM sessions WHERE id = ? AND ${NEEDS_SUMMARY} AND updated_at = ? AND record_count = ?`)
      .get(row.id, row.updated_at, row.record_count));
  }

  countNeedingDraft(): number {
    return this.count("SELECT COUNT(*) AS total FROM sessions WHERE needs_draft = 1 AND draft_failures < 3");
  }

  listSessionsNeedingDraft(limit?: number): SessionRow[] {
    return this.prepare(`SELECT * FROM sessions WHERE needs_draft = 1 AND draft_failures < 3
      ORDER BY draft_failures ASC, ${SESSION_TIME} ASC, id LIMIT ?`).all(clampLimit(limit, 50, 1000)) as unknown as SessionRow[];
  }

  markDraftHandled(sessionId: string): void {
    this.prepare("UPDATE sessions SET needs_draft = 0, draft_failures = 0 WHERE id = ?").run(sessionId);
  }

  recordDraftFailure(sessionId: string): void {
    this.prepare("UPDATE sessions SET draft_failures = draft_failures + 1, needs_draft = CASE WHEN draft_failures + 1 >= 3 THEN 0 ELSE needs_draft END WHERE id = ?").run(sessionId);
  }

  /** Protect recent, recoverable summary backlog until the other ended sessions have been evicted. */
  evictionCandidates(protectSinceMs: number): SessionRow[] {
    return this.prepare(`SELECT * FROM sessions WHERE ended = 1 AND (raw_bytes > 0 OR doc_bytes > 0 OR record_count > 0) AND raw_evicted = 0
      ORDER BY (needs_summary = 1 AND summary_failures < ${SUMMARY_FAILURE_LIMIT} AND ${SESSION_TIME} >= ?), ${SESSION_TIME}, id`)
      .all(protectSinceMs) as unknown as SessionRow[];
  }

  storedBytes(): number {
    return this.count("SELECT COALESCE(SUM(raw_bytes), 0) + (SELECT COALESCE(SUM(size), 0) FROM documents) AS total FROM sessions");
  }

  // ---- project remotes

  rememberRemote(hostId: string, cwd: string, remoteKey: string): void {
    this.prepare("INSERT INTO project_remotes (host_id, cwd, remote_key) VALUES (?, ?, ?) ON CONFLICT (host_id, cwd) DO UPDATE SET remote_key = excluded.remote_key").run(hostId, cwd, remoteKey);
    // Sessions in that directory (Claude records no remote) take the project name from it.
    this.prepare("UPDATE sessions SET project = ? WHERE host_id = ? AND cwd = ? AND remote_key IS NULL").run(remoteKey, hostId, cwd);
  }

  remoteFor(hostId: string, cwd: string): string | undefined {
    const row = this.prepare("SELECT remote_key FROM project_remotes WHERE host_id = ? AND cwd = ?").get(hostId, cwd) as { remote_key: string } | undefined;
    return row?.remote_key;
  }

  // ---- records

  hasRecord(sessionId: string, path: string, line: number, part: number, hash: string): boolean {
    return Boolean(this.prepare("SELECT 1 FROM records WHERE session_id = ? AND src_path = ? AND src_line = ? AND part = ? AND hash = ? LIMIT 1")
      .get(sessionId, path, line, part, hash));
  }

  insertRecord(row: RecordIndexRow): void {
    const result = this.prepare("INSERT INTO records (session_id, idx, ts, role, src_path, src_line, part, hash, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(row.session_id, row.idx, row.ts, row.role, row.src_path, row.src_line, row.part, row.hash, row.text);
    this.prepare("INSERT INTO records_fts (rowid, text) VALUES (?, ?)").run(result.lastInsertRowid, row.text);
  }

  deleteRecords(sessionId: string): void {
    this.prepare("INSERT INTO records_fts (records_fts, rowid, text) SELECT 'delete', id, text FROM records WHERE session_id = ?").run(sessionId);
    this.prepare("DELETE FROM records WHERE session_id = ?").run(sessionId);
  }

  // ---- summaries

  getSummary(sessionId: string): SummaryRow | undefined {
    return this.prepare("SELECT * FROM summaries WHERE session_id = ?").get(sessionId) as SummaryRow | undefined;
  }

  saveSummary(row: SummaryRow, searchText: string): void {
    const previous = this.prepare("SELECT fts_rowid FROM summaries WHERE session_id = ?").get(row.session_id);
    if (previous) {
      const id = previous.fts_rowid;
      if (typeof id !== "number" || this.prepare("DELETE FROM summaries_fts WHERE rowid = ? AND session_id = ?").run(id, row.session_id).changes === 0) {
        // A downgraded writer may have replaced a document without updating its mapping.
        this.prepare("DELETE FROM summaries_fts WHERE session_id = ?").run(row.session_id);
      }
    }
    const doc = this.prepare("INSERT INTO summaries_fts (session_id, text) VALUES (?, ?)").run(row.session_id, searchText);
    this.prepare(`INSERT INTO summaries (session_id, title, did, outcome, problems, key_commands, created_at, fts_rowid) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (session_id) DO UPDATE SET title = excluded.title, did = excluded.did, outcome = excluded.outcome,
        problems = excluded.problems, key_commands = excluded.key_commands, created_at = excluded.created_at, fts_rowid = excluded.fts_rowid`)
      .run(row.session_id, row.title, row.did, row.outcome, row.problems, row.key_commands, row.created_at, doc.lastInsertRowid);
  }

  // ---- writes and documents

  saveWrite(sessionId: string, path: string, transcriptPath: string, content: string | null, ts: number): void {
    // A write without content (an Edit) keeps the content of an earlier whole-file write.
    this.prepare(`INSERT INTO writes (session_id, path, transcript_path, content, ts) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (session_id, path) DO UPDATE SET transcript_path = excluded.transcript_path,
        content = COALESCE(excluded.content, writes.content), ts = excluded.ts`).run(sessionId, path, transcriptPath, content, ts);
  }

  writesOf(sessionId: string): { path: string; transcript_path: string }[] {
    return this.prepare("SELECT path, transcript_path FROM writes WHERE session_id = ? ORDER BY ts").all(sessionId) as unknown as { path: string; transcript_path: string }[];
  }

  writeContent(sessionId: string, path: string): string | undefined {
    const row = this.prepare("SELECT content FROM writes WHERE session_id = ? AND path = ?").get(sessionId, path);
    return typeof row?.content === "string" ? row.content : undefined;
  }

  getDocument(id: string, hostId?: string, { ownedOnly, minCreatedAt }: Pick<DocumentFilter, "ownedOnly" | "minCreatedAt"> = {}): DocumentRow | undefined {
    const { clauses, params } = documentFilters({ hostId, ownedOnly, minCreatedAt });
    return this.prepare(`SELECT d.* FROM ${DOCUMENT_SESSIONS} WHERE ${["d.id = ?", ...clauses].join(" AND ")}`)
      .get(id, ...params) as DocumentRow | undefined;
  }

  documentsOf(sessionId: string, hostId?: string): DocumentRow[] {
    const { clauses, params } = documentFilters({ hostId });
    return this.prepare(`SELECT d.* FROM ${DOCUMENT_SESSIONS} WHERE ${["d.session_id = ?", ...clauses].join(" AND ")} ORDER BY d.name`)
      .all(sessionId, ...params) as unknown as DocumentRow[];
  }

  countDocuments(hostId?: string, options: Pick<DocumentFilter, "origin" | "ownedOnly" | "minCreatedAt"> = {}): number {
    const { clauses, params } = documentFilters({ ...options, hostId });
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    return this.count(`SELECT COUNT(*) AS total FROM ${DOCUMENT_SESSIONS} ${where}`, ...params);
  }

  countStandaloneDocuments(): number {
    return this.count("SELECT COUNT(*) AS total FROM documents WHERE session_id IS NULL");
  }

  listDocuments({ limit, offset, ...filter }: DocumentFilter = {}): ListedDocumentRow[] {
    const start = offset !== undefined && Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0;
    const { clauses, params } = documentFilters(filter);
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    return this.prepare(`SELECT d.*, COALESCE(summary.title, s.title, s.first_user, s.agent_session_id) AS session_title, ${DOCUMENT_HOST} AS host_id
      FROM ${DOCUMENT_SESSIONS} LEFT JOIN summaries summary ON summary.session_id = s.id
      ${where} ORDER BY d.updated_at DESC, d.id DESC LIMIT ? OFFSET ?`)
      .all(...params, clampLimit(limit, 50, 1000), start) as unknown as ListedDocumentRow[];
  }

  evictableStandaloneDocuments(): DocumentRow[] {
    return this.prepare("SELECT * FROM documents WHERE session_id IS NULL OR origin = 'saved' ORDER BY updated_at, id").all() as unknown as DocumentRow[];
  }

  saveDocument(row: Omit<DocumentRow, "source_host_id"> & { sourceHostId?: string }): void {
    this.prepare(`INSERT INTO documents (id, session_id, source_host_id, origin, name, rel_path, source_path, size, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET name = excluded.name, rel_path = excluded.rel_path, size = excluded.size, updated_at = excluded.updated_at`)
      .run(row.id, row.session_id, row.sourceHostId ?? null, row.origin, row.name, row.rel_path, row.source_path, row.size, row.created_at, row.updated_at);
  }

  deleteDocument(id: string): boolean {
    return this.prepare("DELETE FROM documents WHERE id = ?").run(id).changes > 0;
  }

  refreshDocumentBytes(sessionId: string): void {
    this.prepare(`UPDATE sessions SET doc_bytes = (SELECT COALESCE(SUM(size), 0) FROM documents WHERE session_id = ?) WHERE id = ?`)
      .run(sessionId, sessionId);
  }

  private count(sql: string, ...args: (string | number)[]): number {
    return Number(this.prepare(sql).get(...args)?.total ?? 0);
  }

  // ---- search

  searchRecords(query: string, filter: SessionFilter): { session_id: string; idx: number; ts: number; snippet: string }[] {
    const { match, likes } = searchTerms(query);
    if (!match && !likes.length) return [];
    const where: string[] = [];
    const args: (string | number)[] = [];
    let recent = "";
    let from = "recent CROSS JOIN records r ON r.id = recent.id";
    let snippet = "r.text";
    let order = "r.ts DESC";
    if (match) {
      from = "records_fts JOIN records r ON r.id = records_fts.rowid";
      where.push("records_fts MATCH ?");
      args.push(match);
      snippet = "snippet(records_fts, 0, '【', '】', '…', 24)";
      order = "rank";
    } else {
      const recentWhere: string[] = [];
      addSessionFilter(recentWhere, args, filter, "session_id");
      const recentClause = recentWhere.length ? `WHERE ${recentWhere.join(" AND ")}` : "";
      recent = `WITH recent AS MATERIALIZED (SELECT id FROM records ${recentClause} ORDER BY ts DESC, id DESC LIMIT ${SHORT_SEARCH_RECORDS})`;
    }
    for (const like of likes) { where.push("r.text LIKE ? ESCAPE '\\'"); args.push(like); }
    if (match) addSessionFilter(where, args, filter, "r.session_id");
    const limit = clampLimit(filter.limit, 20, 200);
    const rows = this.db.prepare(`${recent} SELECT r.session_id, r.idx, r.ts, ${snippet} AS snippet FROM ${from}
      WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT ${limit}`).all(...args) as unknown as { session_id: string; idx: number; ts: number; snippet: string }[];
    return match ? rows : rows.map((row) => ({ ...row, snippet: likeSnippet(row.snippet, query) }));
  }

  searchSummaries(query: string, filter: SessionFilter): { session_id: string; snippet: string; ts: number }[] {
    const { match, likes } = searchTerms(query);
    if (!match && !likes.length) return [];
    const where: string[] = [];
    const args: (string | number)[] = [];
    let recent = "";
    const from = match ? "summaries_fts" : "recent";
    let snippet = `${from}.text`;
    if (match) {
      where.push("summaries_fts MATCH ?");
      args.push(match);
      snippet = "snippet(summaries_fts, 1, '【', '】', '…', 24)";
    } else {
      const recentWhere: string[] = [];
      addSessionFilter(recentWhere, args, filter, "session_id");
      const recentClause = recentWhere.length ? `WHERE ${recentWhere.join(" AND ")}` : "";
      recent = `WITH recent AS MATERIALIZED (SELECT session_id, text FROM summaries_fts ${recentClause} ORDER BY rowid DESC LIMIT ${SHORT_SEARCH_SUMMARIES})`;
    }
    for (const like of likes) { where.push(`${from}.text LIKE ? ESCAPE '\\'`); args.push(like); }
    if (match) addSessionFilter(where, args, filter, `${from}.session_id`);
    const limit = clampLimit(filter.limit, 20, 200);
    const rows = this.db.prepare(`${recent} SELECT ${from}.session_id, ${snippet} AS snippet, COALESCE(s.ended_at, s.last_activity) AS ts
      FROM ${from} JOIN sessions s ON s.id = ${from}.session_id WHERE ${where.join(" AND ")}
      ORDER BY ${match ? "rank, ts DESC" : "ts DESC"} LIMIT ${limit}`)
      .all(...args) as unknown as { session_id: string; snippet: string; ts: number }[];
    return match ? rows : rows.map((row) => ({ ...row, snippet: likeSnippet(row.snippet, query) }));
  }

  toSummary(row: SessionRow, documentsDir: (relPath: string) => string, hostId?: string): SessionSummary {
    return this.toSummaries([row], documentsDir, hostId)[0]!;
  }

  /** The full API still needs summary arrays and host-scoped documents. Batch each separately
   * so a many-document session never duplicates a large summary in the result set. */
  toSummaries(rows: SessionRow[], documentsDir: (relPath: string) => string, hostId?: string): SessionSummary[] {
    if (!rows.length) return [];
    const ids = JSON.stringify(rows.map((row) => row.id));
    const summaries = this.prepare("SELECT * FROM summaries WHERE session_id IN (SELECT value FROM json_each(?))")
      .all(ids) as unknown as SummaryRow[];
    const byId = new Map(summaries.map((row) => [row.session_id, row]));
    const results = rows.map((row) => {
      const summary = byId.get(row.id);
      const result = sessionPreview(row, summary?.title, summary?.outcome);
      if (summary) {
        result.did = parseList(summary.did);
        result.problems = parseList(summary.problems);
        result.keyCommands = parseList(summary.key_commands);
      }
      return result;
    });
    const bySession = new Map(results.map((session) => [session.id, session.documents]));
    const { clauses, params } = documentFilters({ hostId });
    clauses.unshift("d.session_id IN (SELECT value FROM json_each(?))");
    const docs = this.prepare(`SELECT d.id, d.name, d.session_id, d.rel_path, d.size FROM ${DOCUMENT_SESSIONS}
      WHERE ${clauses.join(" AND ")} ORDER BY d.session_id, d.name`).all(ids, ...params);
    for (const doc of docs) {
      bySession.get(String(doc.session_id))!.push({
        id: String(doc.id), name: String(doc.name), path: documentsDir(String(doc.rel_path)), size: Number(doc.size),
      });
    }
    return results;
  }
}

type PreviewRow = Pick<SessionRow, "id" | "host_id" | "agent" | "agent_session_id" | "project" | "cwd" | "title"
  | "first_user" | "started_at" | "ended_at" | "last_activity" | "ended" | "raw_evicted" | "evicted_before">;

function sessionPreview(row: PreviewRow, title?: string | null, outcome?: SessionOutcome | null): SessionSummary {
  return {
    id: row.id,
    hostId: row.host_id,
    agent: row.agent,
    agentSessionId: row.agent_session_id,
    project: row.project ?? row.cwd ?? undefined,
    cwd: row.cwd ?? undefined,
    title: title || row.title || row.first_user || row.agent_session_id,
    startedAt: row.started_at ?? row.last_activity,
    endedAt: row.ended_at ?? row.last_activity,
    ended: row.ended === 1,
    rawEvicted: row.raw_evicted === 1,
    evictedBefore: row.evicted_before === 1,
    ...(outcome ? { outcome } : {}),
    documents: [],
  };
}

function addSessionFilter(where: string[], args: (string | number)[], filter: SessionFilter, column: string): void {
  const inner: string[] = [];
  if (filter.from !== undefined) { inner.push("COALESCE(ended_at, last_activity) >= ?"); args.push(filter.from); }
  if (filter.to !== undefined) { inner.push("COALESCE(started_at, last_activity) <= ?"); args.push(filter.to); }
  if (filter.hostId) { inner.push("host_id = ?"); args.push(filter.hostId); }
  if (filter.project) { inner.push("(project = ? OR cwd = ?)"); args.push(filter.project, filter.project); }
  if (inner.length) where.push(`${column} IN (SELECT id FROM sessions WHERE ${inner.join(" AND ")})`);
}

/**
 * Terms of three or more characters go to FTS5 (trigram) as quoted phrases; shorter ones (「编译」)
 * cannot match a trigram index and become LIKE conditions.
 */
export function searchTerms(query: string): { match?: string; likes: string[] } {
  const terms = query.split(/\s+/u).map((term) => term.trim()).filter(Boolean).slice(0, 12);
  const long = terms.filter((term) => [...term].length >= 3);
  const short = terms.filter((term) => [...term].length < 3);
  return {
    match: long.length ? long.map((term) => `"${term.replace(/"/gu, "\"\"")}"`).join(" AND ") : undefined,
    likes: short.map((term) => `%${term.replace(/[\\%_]/gu, (char) => `\\${char}`)}%`),
  };
}

function likeSnippet(text: string, query: string): string {
  const term = query.split(/\s+/u).find(Boolean) ?? "";
  const at = term ? text.toLowerCase().indexOf(term.toLowerCase()) : -1;
  if (at < 0) return text.slice(0, 120);
  const start = Math.max(0, at - 40);
  const end = Math.min(text.length, at + term.length + 40);
  return `${start > 0 ? "…" : ""}${text.slice(start, at)}【${text.slice(at, at + term.length)}】${text.slice(at + term.length, end)}${end < text.length ? "…" : ""}`;
}

function parseList(value: string): string[] {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function clampLimit(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(max, Math.floor(value)));
}
