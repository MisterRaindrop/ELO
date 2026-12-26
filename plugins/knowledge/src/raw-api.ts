// The raw layer as the rest of the plugin (knowledge layer, MCP tools, Wiki) uses it. Implemented
// in src/raw/; everything here is already desensitized. See DESIGN.md §8.2.

export type AgentKind = "claude" | "codex";
export type SessionOutcome = "success" | "partial" | "failed" | "unknown";

export interface SessionSummary {
  /** `<hostId>/<agent>/<agentSessionId>`, stable across collections. */
  id: string;
  hostId: string;
  agent: AgentKind;
  agentSessionId: string;
  /** git remote key (e.g. `github.com/owner/repo`) or the cwd when there is no remote. */
  project?: string;
  cwd?: string;
  title: string;
  startedAt: number;
  endedAt: number;
  /** Has been quiet for 30 minutes; summary written. */
  ended: boolean;
  /** Absent until the model summary is written. */
  did?: string[];
  outcome?: SessionOutcome;
  problems?: string[];
  /** Commands that succeeded and mattered, already templated or desensitized. */
  keyCommands?: string[];
  /** The raw text is currently unavailable (removed by disk cap and not resumed since). */
  rawEvicted: boolean;
  /** Earlier raw text was evicted at some point, even if newer resumed records are readable now. */
  evictedBefore?: boolean;
  documents: { id: string; name: string; path: string; size: number }[];
}

export type DocumentOrigin = "collected" | "saved";

export interface RawDocument {
  name: string;
  sessionId?: string;
  content: string;
}

export interface RawDocumentPage {
  document: RawDocument;
  offsetBytes: number;
  nextOffsetBytes: number | null;
  totalBytes: number;
}

export interface RawDocumentReadOptions {
  signal?: AbortSignal;
  /** Excludes unowned legacy documents, including when cross-host reads are allowed. */
  ownedOnly?: boolean;
  /** Excludes documents created before this epoch ms (used when an SSH host record was repointed to a new server). */
  minCreatedAt?: number;
}

export interface RawDocumentListOptions extends RawDocumentReadOptions {
  limit?: number;
  offset?: number;
  origin?: DocumentOrigin;
  hostId?: string;
}

export interface SaveRawDocument {
  name: string;
  content: string;
  sessionId?: string;
  sourceHostId?: string;
  allowedHostId?: string;
}

export interface RawDocumentItem {
  id: string;
  name: string;
  path: string;
  size: number;
  origin: DocumentOrigin;
  sessionId: string | null;
  sessionTitle: string | null;
  hostId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface LastCollectStatus {
  startedAt: number;
  finishedAt: number;
  status: "ok" | "partial" | "skipped" | "error";
  changedSessions: number;
  bytesRead: number;
  errorCount: number;
  errors: string[];
  hostResults?: Array<{ hostId: string; status: "ok" | "unreachable" | "error"; error?: string }>;
}

export interface RawLayerStatus {
  sessionCount: number;
  documentCount: number;
  standaloneDocumentCount: number;
  needingSummaryCount: number;
  needingSummaryRecent7dCount: number;
  unrecoverableSummaryCount: number;
  needingDraftCount: number;
  lastCollect: LastCollectStatus | null;
}

export interface BackfillSummariesResult {
  attempted: number;
  succeeded: number;
  failed: number;
  skipped: number;
  stoppedReason?: "completed" | "config_error" | "rate_limited" | "budget_exhausted" | "unavailable" | "cancelled";
  errors: string[];
}

export type RawRecordRole = "user" | "assistant" | "tool_call" | "tool_result" | "system";

export interface RawRecord {
  ts: number;
  role: RawRecordRole;
  text: string;
  /** For tool calls: tool name, the command for shell tools, the path for file tools. */
  tool?: string;
  /** Provider tool call identifier (`tool_use.id` / `call_id`) for unambiguous call/result pairing. */
  callId?: string;
  command?: string;
  path?: string;
  /** For tool results when known. */
  exitCode?: number;
  isError?: boolean;
  /**
   * Set when the record came from one of the session's sub-agents (Claude `subagents/agent-<id>`,
   * a Codex sub-agent thread): that agent's id. Records of the session's own conversation have none.
   */
  subagent?: string;
  /** Where it came from in the original transcript, to look it up on the host. */
  source: { path: string; line: number };
}

export interface RawSearchHit {
  sessionId: string;
  /** Index of the matching record in the session. */
  recordIndex?: number;
  ts: number;
  snippet: string;
  /** Matched in the summary rather than in the text. */
  inSummary: boolean;
}

export interface RawLayerApi {
  /** One collection pass over the hosts in settings; returns how many sessions changed. */
  collect(options?: { hostIds?: string[] }): Promise<{ changedSessions: number; bytesRead: number; errors: string[] }>;
  listSessions(filter: { from?: number; to?: number; hostId?: string; project?: string; limit?: number }): Promise<SessionSummary[]>;
  /** Feed and panel rows without document or summary-array loading. */
  listSessionPreviews?: RawLayerApi["listSessions"];
  getSession(id: string, hostId?: string): Promise<SessionSummary | undefined>;
  search(query: string, filter?: { from?: number; to?: number; hostId?: string; project?: string; limit?: number }): Promise<RawSearchHit[]>;
  /** Records around `aroundIndex` (or from the start), cut to `maxChars`. */
  readSession(id: string, options?: { aroundIndex?: number; maxChars?: number; hostId?: string; signal?: AbortSignal }): Promise<{ records: RawRecord[]; truncated: boolean }>;
  getDocument(id: string, hostId?: string, options?: RawDocumentReadOptions & { maxChars?: number }): Promise<(RawDocument & { totalChars?: number }) | undefined>;
  /** One UTF-8 page for the local Wiki panel. */
  readDocumentPage?(id: string, offsetBytes: number): Promise<RawDocumentPage | undefined>;
  /** Desensitized before it is stored. */
  saveDocument(document: SaveRawDocument, signal?: AbortSignal): Promise<{ id: string }>;
  /** Called when a session's summary is written, for the knowledge layer to draft from. */
  onSessionEnded(listener: (summary: SessionSummary) => void): () => void;
  /** Masks secrets the same way the raw layer does (for anything else the plugin stores). */
  redact(text: string): Promise<string>;
  /** Exact persisted counts and last collection telemetry for the dashboard. */
  status?(): Promise<RawLayerStatus>;
  /** Lists all documents (both session-linked and standalone saved), newest updated first. */
  listDocuments?(options?: RawDocumentListOptions): Promise<{ documents: RawDocumentItem[]; total: number }>;
  countDocuments?(hostId?: string, options?: RawDocumentReadOptions & { origin?: DocumentOrigin }): Promise<number>;
  /** Deletes a stored document from disk and index. */
  deleteDocument?(id: string): Promise<boolean>;
  /** Summarizes backlog sessions serialized with collect(), newest first. */
  backfillSummaries?(options?: { sinceMs?: number; max?: number; resetFailures?: boolean; signal?: AbortSignal }): Promise<BackfillSummariesResult>;
  /** Sessions whose summary finished and are queued for experience drafting. */
  listSessionsNeedingDraft?(limit?: number): Promise<SessionSummary[]>;
  /** Clears the persisted needs_draft flag once drafted, skipped or rejected. */
  markDraftHandled?(sessionId: string): Promise<void>;
  /** Records a per-session experience drafting failure so one bad session cannot block the queue forever. */
  recordDraftFailure?(sessionId: string): Promise<void>;
}
