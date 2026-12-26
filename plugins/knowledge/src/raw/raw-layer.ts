// The raw layer (DESIGN §8.2 raw layer, WORKPLAN B1–B5): incremental collection of Claude and Codex
// transcripts from every collected host, redaction before anything is written, gz + SQLite storage,
// produced documents, session summaries and the disk cap.

import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { defaultKnowledgeSettings, type KnowledgeHost, type KnowledgeSettings, type PluginHost, type RemoteEntry } from "../host-api";
import type { AgentKind, BackfillSummariesResult, DocumentOrigin, LastCollectStatus, RawDocumentItem, RawDocumentListOptions, RawDocumentReadOptions, RawLayerApi, RawLayerStatus, RawRecord, RawSearchHit, SaveRawDocument, SessionSummary } from "../raw-api";
import { createRedactor, type Redact } from "../redact/redactor";
import { CLIP_KEEP, CLIP_LIMIT, clipMiddle, preclip } from "./clip";
import { readDocumentFilePage } from "./document-page";
import { parseClaudeLine, claudeLineIsDropped } from "./parse-claude";
import { codexLineIsDropped, parseCodexLine } from "./parse-codex";
import { encodeParseContext, newParseContext, restoreParseContext, type ParseContext, type ParsedRecord, type SessionMetaUpdate, type WrittenFile } from "./parse-types";
import { appendRecords, compact, iterRecords, removeFile } from "./rawfiles";
import { RawStore, SUMMARY_FAILURE_LIMIT, type CursorRow, type DocumentRow, type SessionFilter, type SessionRow } from "./store";
import { parseSummary, summarizeRecords, summaryRequest, type ModelSummary } from "./summarize";

export interface RawLayerOptions {
  now?: () => number;
  /** A session with no new content for this long has ended (30 minutes). */
  quietMs?: number;
  /** Bytes read per host per pass. */
  budgetBytes?: { local?: number; ssh?: number };
  /** Bytes per readFile call (the Hub allows 8 MiB). */
  readChunkBytes?: number;
  /** A transcript line longer than this is skipped (base64 blobs, request dumps). */
  maxLineBytes?: number;
  /** Model calls per pass. */
  maxSummariesPerPass?: number;
  /** Written files kept as documents, by extension. Source code lives in its repository. */
  documentExtensions?: string[];
  /** A host that stays unreachable this long still gets its quiet sessions finalized, from the transcript alone. */
  unreachableFinalizeMs?: number;
  claudeRoot?: string;
  codexRoot?: string;
}

const MiB = 1024 * 1024;
const DEFAULTS = {
  quietMs: 30 * 60_000,
  budgetLocal: 512 * MiB,
  budgetSsh: 64 * MiB,
  readChunkBytes: 8 * MiB,
  maxLineBytes: 64 * MiB,
  maxSummariesPerPass: 10,
  documentExtensions: ["md", "markdown", "mdx", "txt", "rst", "adoc", "asciidoc", "org", "csv", "tsv", "html", "htm", "log", "tex"],
  unreachableFinalizeMs: 24 * 3600_000,
  claudeRoot: "~/.claude/projects",
  codexRoot: "~/.codex/sessions",
};
/** User and assistant text past this is cut to its head and tail too. */
const WORDS_LIMIT = 64 * 1024;
/** A batch includes transcript text and captured writes. */
const FLUSH_BYTES = 8 * MiB;
const FLUSH_RECORDS = 4096;
const MAX_ACTIVE_CONTEXTS = 32;
/** Last whole-file content of a written file kept for the document fallback. */
const WRITE_CONTENT_LIMIT = MiB;
const SECRET_KEY = "raw.redactKey";
const LAST_COLLECT_KEY = "collect.last";
const SEVEN_DAYS_MS = 7 * 86_400_000;
const SUMMARY_FALLBACK_PROBLEM = "The model repeatedly failed to summarize this session. The original record is available.";

type FileKind = "main" | "sub";

interface FileTarget {
  agent: AgentKind;
  kind: FileKind;
  /** The agent session the file belongs to, from its path. */
  sessionUuid: string;
  /** For sub-agent files, the sub-agent's id. */
  subagent?: string;
}

interface PendingRecord extends ParsedRecord {
  sessionId: string;
  sourcePath: string;
  subagent?: string;
  isMain: boolean;
}

interface PendingSession {
  agent: AgentKind;
  agentSessionId: string;
  meta: SessionMetaUpdate & { firstUser?: string };
  writes: (WrittenFile & { transcriptPath: string })[];
  touched: boolean;
}

interface Batch {
  records: PendingRecord[];
  sessions: Map<string, PendingSession>;
  textBytes: number;
}

interface PassState {
  settings: KnowledgeSettings;
  redact: Redact;
  changed: Set<string>;
  errors: string[];
  bytesRead: number;
}

type CollectResult = Awaited<ReturnType<RawLayerApi["collect"]>>;
type BackfillOptions = NonNullable<Parameters<NonNullable<RawLayerApi["backfillSummaries"]>>[0]>;
type CollectHostResult = NonNullable<LastCollectStatus["hostResults"]>[number];
type SummaryStopReason = Exclude<BackfillSummariesResult["stoppedReason"], "completed" | undefined>;

export type RawLayer = Required<RawLayerApi> & { readonly running?: Promise<unknown>; close(): void };

export async function createRawLayer(host: KnowledgeHost, options: RawLayerOptions = {}): Promise<RawLayer> {
  const dataDir = await host.storage.dataDir();
  await mkdir(dataDir, { recursive: true });
  let key = await host.secrets.get(SECRET_KEY);
  if (!key) {
    key = randomBytes(32).toString("hex");
    await host.secrets.set(SECRET_KEY, key);
  }
  return new RawLayerImpl(host, dataDir, key, options);
}

class RawLayerImpl implements RawLayerApi {
  private readonly store: RawStore;
  private readonly listeners = new Set<(summary: SessionSummary) => void>();
  private readonly contexts = new Map<string, { inode: number | null; offset: number; context: ParseContext }>();
  private readonly now: () => number;
  private readonly quietMs: number;
  private readonly documentExtensions: Set<string>;
  private redactorCache?: { signature: string; redact: Redact };
  private collection?: Promise<unknown>;
  /** Document mutations serialize with capture and eviction while inference runs on the collection chain. */
  private documentWrites?: Promise<unknown>;
  private closed = false;

  constructor(
    private readonly host: KnowledgeHost,
    private readonly dataDir: string,
    private readonly redactKey: string,
    private readonly options: RawLayerOptions,
  ) {
    this.store = new RawStore(join(dataDir, "index.sqlite"));
    // node:sqlite cannot return previously stored inode integers outside the JS safe range.
    this.store.prepare("UPDATE cursors SET inode = NULL WHERE inode NOT BETWEEN ? AND ?")
      .run(0, Number.MAX_SAFE_INTEGER);
    this.now = options.now ?? Date.now;
    this.quietMs = options.quietMs ?? DEFAULTS.quietMs;
    this.documentExtensions = new Set((options.documentExtensions ?? DEFAULTS.documentExtensions).map((ext) => ext.toLowerCase().replace(/^\./u, "")));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.store.close();
  }

  get running(): Promise<unknown> | undefined {
    if (this.collection && this.documentWrites) return Promise.allSettled([this.collection, this.documentWrites]);
    return this.collection ?? this.documentWrites;
  }

  // ---------------------------------------------------------------- collection

  collect(options: { hostIds?: string[] } = {}): Promise<{ changedSessions: number; bytesRead: number; errors: string[] }> {
    return this.serialize(() => this.collectPass(options));
  }

  private serialize<T>(work: () => Promise<T>, lane: "collection" | "documentWrites" = "collection"): Promise<T> {
    const previous = this[lane] ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(() => {
      if (this.closed) throw new Error("The raw store is closed");
      return work();
    });
    this[lane] = run;
    const release = () => { if (this[lane] === run) this[lane] = undefined; };
    void run.then(release, release);
    return run;
  }

  private async collectPass(options: { hostIds?: string[] }): Promise<CollectResult> {
    const startedAt = this.now();
    let settings: KnowledgeSettings;
    try {
      settings = await this.host.settings.get();
    } catch (error) {
      const redact = this.redactorFor(defaultKnowledgeSettings);
      return this.finishCollect(startedAt, { changedSessions: 0, bytesRead: 0, errors: [`Could not read collection settings: ${redact(message(error))}`] }, []);
    }
    const pass: PassState = { settings, redact: this.redactorFor(settings), changed: new Set(), errors: [], bytesRead: 0 };
    const hostResults: CollectHostResult[] = [];
    let hosts: PluginHost[] = [];
    try {
      hosts = await this.host.hosts.list();
    } catch (error) {
      pass.errors.push(`Could not read the host list: ${message(error)}`);
    }
    const only = options.hostIds ? new Set(options.hostIds) : undefined;
    const wanted = new Set(settings.collectHosts.filter((id) => !only || only.has(id)));
    const reachable = new Set<string>();
    for (const target of hosts) {
      if (!wanted.delete(target.hostId)) continue;
      if (target.kind !== "local" && !target.connected) {
        const error = `${target.name}: Host is not connected`;
        pass.errors.push(error);
        hostResults.push({ hostId: target.hostId, status: "unreachable", error });
        continue;
      }
      const firstError = pass.errors.length;
      let ok = false;
      try {
        ok = await this.collectHost(target, pass);
        if (ok) reachable.add(target.hostId);
      } catch (error) {
        pass.errors.push(`${target.name}：${message(error)}`);
      }
      const error = pass.errors[firstError];
      hostResults.push({ hostId: target.hostId, status: error ? (!ok && isUnreachable(error) ? "unreachable" : "error") : "ok", error });
    }
    for (const hostId of wanted) {
      const error = `Configured host not found: ${hostId}`;
      pass.errors.push(error);
      hostResults.push({ hostId, status: "unreachable", error });
    }
    try {
      await this.finalizeSessions(reachable, pass);
      const summaries = await this.runSummaries({ max: this.options.maxSummariesPerPass ?? DEFAULTS.maxSummariesPerPass }, pass.redact, pass.changed);
      pass.errors.push(...summaries.errors);
    } catch (error) {
      pass.errors.push(`Could not process completed sessions: ${message(error)}`);
    }
    try {
      await this.serialize(() => this.enforceDiskCap(settings), "documentWrites");
    } catch (error) {
      pass.errors.push(`Could not clean up the raw layer: ${message(error)}`);
    }
    return this.finishCollect(startedAt, {
      changedSessions: pass.changed.size, bytesRead: pass.bytesRead, errors: pass.errors.map(pass.redact),
    }, hostResults.map((result) => result.error ? { ...result, error: pass.redact(result.error).slice(0, 500) } : result));
  }

  private finishCollect(startedAt: number, result: CollectResult, hostResults: CollectHostResult[]): CollectResult {
    const { changedSessions, bytesRead, errors } = result;
    const madeProgress = changedSessions > 0 || bytesRead > 0 || hostResults.some((host) => host.status === "ok");
    const status: LastCollectStatus = {
      startedAt, finishedAt: this.now(),
      status: errors.length ? (madeProgress ? "partial" : "error") : (madeProgress ? "ok" : "skipped"),
      changedSessions, bytesRead, errorCount: errors.length, errors: errors.slice(0, 20).map((error) => error.slice(0, 500)), hostResults,
    };
    this.store.setMeta(LAST_COLLECT_KEY, JSON.stringify(status));
    return result;
  }

  /** Returns whether the host could be listed (it is reachable for documents). */
  private async collectHost(target: PluginHost, pass: PassState): Promise<boolean> {
    const budget = { left: target.kind === "local" ? this.options.budgetBytes?.local ?? DEFAULTS.budgetLocal : this.options.budgetBytes?.ssh ?? DEFAULTS.budgetSsh };
    const files = new Map<string, { entry?: RemoteEntry; target: FileTarget }>();
    /** Listing watermarks to record once every listed file has been visited this pass. */
    const marks: [string, number][] = [];
    let listed = false;
    for (const [agent, root] of [["claude", this.options.claudeRoot ?? DEFAULTS.claudeRoot], ["codex", this.options.codexRoot ?? DEFAULTS.codexRoot]] as const) {
      const markKey = `watermark:${target.hostId}:${agent}`;
      // A window of the last N days: files untouched since then are not listed. When the window
      // changes (say the user widens it from 3 days to all), the listing watermark starts over so
      // the older files are listed once; their cursors keep anything already read from being read twice.
      const sinceDays = Math.max(0, Math.floor(pass.settings.collectSinceDays ?? 0));
      const windowKey = `window:${target.hostId}:${agent}`;
      if ((this.store.getMeta(windowKey) ?? "0") !== String(sinceDays)) {
        this.store.setMeta(markKey, "0");
        this.store.setMeta(windowKey, String(sinceDays));
      }
      const mark = Number(this.store.getMeta(markKey) ?? 0);
      const windowStart = sinceDays > 0 ? this.now() - sinceDays * 86_400_000 : 0;
      const since = Math.max(mark ? mark - 3600_000 : 0, windowStart);
      try {
        const result = await this.host.remote.list({ hostId: target.hostId, path: root, recursive: true, sinceMtimeMs: since > 0 ? since : undefined });
        listed = true;
        let newest = mark;
        for (const entry of result.entries) {
          if (entry.kind !== "file") continue;
          const fileTarget = classify(agent, entry.path);
          if (!fileTarget) continue;
          files.set(entry.path, { entry, target: fileTarget });
          newest = Math.max(newest, entry.mtimeMs);
        }
        if (result.truncated) pass.errors.push(`${target.name}: The file listing for ${root} reached its limit and is incomplete`);
        else if (newest > mark) marks.push([markKey, newest]);
      } catch (error) {
        const text = message(error);
        if (isMissing(error)) { listed = true; continue; }
        pass.errors.push(`${target.name}: Could not list ${root}: ${text}`);
      }
    }
    // Files left unfinished by an earlier pass (a budget ran out), even if not listed again.
    for (const cursor of this.store.pendingCursors(target.hostId)) {
      if (files.has(cursor.path)) continue;
      const fileTarget = classify(cursor.agent, cursor.path);
      if (fileTarget) files.set(cursor.path, { target: fileTarget });
    }
    const ordered = [...files.entries()].sort((a, b) => (a[1].entry?.mtimeMs ?? 0) - (b[1].entry?.mtimeMs ?? 0));
    let failures = 0;
    let visited = 0;
    for (const [path, file] of ordered) {
      if (budget.left <= 0) break;
      visited += 1;
      try {
        await this.collectFile(target, path, file.entry, file.target, budget, pass);
        failures = 0;
      } catch (error) {
        if (isMissing(error)) {
          // Deleted since it was listed (Claude removes old transcripts): nothing more to read.
          const cursor = this.store.getCursor(target.hostId, path);
          this.contexts.delete(`${target.hostId}\u0000${path}`);
          if (cursor) this.store.transaction(() => {
            this.store.saveCursor({ ...cursor, size: cursor.offset, mid_line: 0, context_json: null, updated_at: this.now() });
          });
          continue;
        }
        pass.errors.push(`${target.name}: Could not read ${path}: ${message(error)}`);
        failures += 1;
        if (failures >= 3) {
          pass.errors.push(`${target.name}: Collection stopped after repeated failures`);
          return false;
        }
      }
    }
    // A file the budget did not reach has no cursor yet: moving the watermark past it would drop it
    // from later listings for good, so the watermark only moves once every file was visited.
    if (visited === ordered.length && failures === 0) for (const [key, value] of marks) this.store.setMeta(key, String(value));
    return listed;
  }

  private async collectFile(target: PluginHost, path: string, entry: RemoteEntry | undefined, fileTarget: FileTarget, budget: { left: number }, pass: PassState): Promise<void> {
    const hostId = target.hostId;
    const contextKey = `${hostId}\u0000${path}`;
    const existing = this.store.getCursor(hostId, path);
    const listedInode = safeInode(entry?.inode);
    const cursor: CursorRow = existing ?? {
      host_id: hostId, path, agent: fileTarget.agent, kind: fileTarget.kind,
      session_id: fileTarget.agent === "claude" ? sessionKey(hostId, "claude", fileTarget.sessionUuid) : null,
      subagent: fileTarget.subagent ?? null,
      offset: 0, line: 0, max_line: 0, mid_line: 0, tail: null, size: 0, mtime: 0, inode: null, updated_at: 0, context_json: null,
    };
    const reset = () => {
      cursor.offset = 0;
      cursor.line = 0;
      cursor.mid_line = 0;
      cursor.tail = null;
      cursor.context_json = null;
    };
    if (entry && existing) {
      const replaced = listedInode !== undefined && cursor.inode !== null && listedInode !== cursor.inode;
      if (replaced || entry.size < cursor.offset) reset();
      else if (entry.size === cursor.size && entry.mtimeMs === cursor.mtime && cursor.offset >= entry.size) return;
    }
    if (cursor.kind === "skip") {
      this.contexts.delete(contextKey);
      cursor.context_json = null;
      if (entry) { cursor.size = entry.size; cursor.offset = entry.size; cursor.mtime = entry.mtimeMs; cursor.inode = listedInode ?? null; }
      cursor.updated_at = this.now();
      this.store.transaction(() => this.store.saveCursor(cursor));
      return;
    }

    const cached = this.contexts.get(contextKey);
    // The live parser mutates its context. Cache it again only after committing the cursor.
    this.contexts.delete(contextKey);
    const fallbackTs = entry?.mtimeMs ?? this.now();
    let context = cursor.offset > 0 && cached?.offset === cursor.offset && cached.inode === cursor.inode
      ? cached.context
      : restoreParseContext(cursor.offset > 0 ? cursor.context_json : null, fallbackTs);
    const chunkMax = Math.min(8 * MiB, this.options.readChunkBytes ?? DEFAULTS.readChunkBytes);
    const maxLineBytes = this.options.maxLineBytes ?? DEFAULTS.maxLineBytes;
    const parse = fileTarget.agent === "claude" ? parseClaudeLine : parseCodexLine;
    const dropped = fileTarget.agent === "claude" ? claudeLineIsDropped : codexLineIsDropped;
    const recheckUpTo = cursor.max_line;

    let batch = newBatch();
    let skipping = cursor.mid_line === 1;
    /** cursor.offset points into the middle of a line being skipped (not at a line start). */
    let offsetMidLine = skipping;
    let verify = cursor.offset > 0 && !skipping;
    // What must sit just before the cursor; a plain newline for cursors saved without a tail.
    const expectedTail = cursor.tail ?? "\n";
    const tailBytes = Math.min(cursor.offset, Buffer.byteLength(expectedTail, "utf8"));
    let readAt = verify ? cursor.offset - tailBytes : cursor.offset;
    let carry = "";
    let carryStart = cursor.offset;
    let restarted = false;
    let latest = { size: entry?.size ?? cursor.size, mtime: entry?.mtimeMs ?? cursor.mtime, inode: listedInode ?? cursor.inode ?? undefined };
    let eof = false;

    const handleLine = (text: string) => {
      cursor.line += 1;
      if (text.length > maxLineBytes / 3 && Buffer.byteLength(text) > maxLineBytes) return;
      if (cursor.kind === "skip" || !text.trim()) return;
      const result = parse(text, cursor.line, context);
      if (result.meta) this.applyFileMeta(hostId, cursor, fileTarget, result.meta);
      if (result.meta?.skip) {
        batch = newBatch();
        return;
      }
      const sessionId = cursor.session_id ?? sessionKey(hostId, fileTarget.agent, fileTarget.sessionUuid);
      cursor.session_id = sessionId;
      const pending = pendingSession(batch, sessionId, fileTarget.agent);
      const isMain = cursor.kind === "main";
      if (result.meta && isMain) Object.assign(pending.meta, definedOnly(result.meta));
      else if (result.meta?.cwd && !pending.meta.cwd) pending.meta.cwd = result.meta.cwd;
      for (const record of result.records) {
        if (isMain && record.role === "user" && !pending.meta.firstUser) pending.meta.firstUser = record.text.slice(0, WORDS_LIMIT);
        batch.records.push({ ...record, sessionId, sourcePath: path, subagent: cursor.subagent ?? undefined, isMain });
        batch.textBytes += Buffer.byteLength(record.text) + Buffer.byteLength(record.command ?? "");
      }
      for (const write of result.writes ?? []) {
        pending.writes.push({ ...write, transcriptPath: path });
        batch.textBytes += Buffer.byteLength(write.path) + Buffer.byteLength(write.content ?? "") + Buffer.byteLength(path);
      }
      pending.touched = true;
    };

    const flush = async () => {
      cursor.updated_at = this.now();
      cursor.max_line = Math.max(cursor.max_line, cursor.line);
      cursor.size = Math.max(latest.size, cursor.offset);
      cursor.mtime = latest.mtime;
      cursor.inode = latest.inode ?? null;
      cursor.mid_line = offsetMidLine ? 1 : 0;
      cursor.context_json = cursor.offset > 0 && cursor.kind !== "skip" ? encodeParseContext(context) : null;
      await this.writeBatch(hostId, batch, cursor, recheckUpTo, pass);
      batch = newBatch();
    };

    // Past the budget only to finish the line in hand (bounded by maxLineBytes, then it is skipped):
    // otherwise a line longer than one pass's budget would be started again every pass.
    while (cursor.kind !== "skip" && (budget.left > 0 || (carry.length > 0 && !skipping))) {
      const overBudget = budget.left <= 0;
      const want = Math.max(4096, Math.min(chunkMax, overBudget ? chunkMax : budget.left));
      const result = await this.host.remote.readFile({ hostId, path, offset: readAt, maxBytes: want });
      pass.bytesRead += result.bytesRead;
      budget.left -= result.bytesRead;
      readAt += result.bytesRead;
      const readInode = safeInode(result.inode);
      const replaced = readInode !== undefined && latest.inode !== undefined && readInode !== latest.inode;
      latest = { size: result.size, mtime: result.mtimeMs, inode: readInode ?? latest.inode };
      let data = result.data;
      // Check identity even when resuming in a skipped line. At a normal cursor, also verify the
      // preceding text to catch in-place rewrites that leave the inode alone.
      if (replaced || result.size < cursor.offset || (verify && !data.startsWith(expectedTail))) {
        if (restarted) throw new Error("The file changed while it was being read");
        restarted = true;
        reset();
        batch = newBatch();
        skipping = false;
        offsetMidLine = false;
        verify = false;
        context = newParseContext(result.mtimeMs);
        readAt = 0;
        carryStart = 0;
        carry = "";
        continue;
      }
      if (verify) {
        verify = false;
        data = data.slice(expectedTail.length);
      }
      eof = result.eof || result.bytesRead === 0;
      carry += data;
      const newline = carry.lastIndexOf("\n");
      if (newline >= 0) {
        const chunk = carry;
        carry = carry.slice(newline + 1);
        let start = 0;
        let accounted = 0;
        const advanceCursor = (end: number) => {
          carryStart += Buffer.byteLength(chunk.slice(accounted, end));
          accounted = end;
          cursor.offset = carryStart;
          cursor.tail = tailOf(chunk.slice(Math.max(0, end - 32), end));
          offsetMidLine = false;
        };
        while (start <= newline) {
          const end = chunk.indexOf("\n", start);
          if (skipping) {
            cursor.line += 1;
            skipping = false;
          } else {
            handleLine(chunk.slice(start, end));
          }
          start = end + 1;
          if (batch.records.length >= FLUSH_RECORDS) {
            advanceCursor(start);
            await flush();
          }
        }
        if (accounted < start) advanceCursor(start);
      }
      if (!skipping && carry.length > Math.min(256 * 1024, maxLineBytes / 3) && (dropped(carry.slice(0, 400)) || Buffer.byteLength(carry, "utf8") > maxLineBytes)) {
        skipping = true;
      }
      if (skipping && carry) {
        carryStart += Buffer.byteLength(carry, "utf8");
        carry = "";
      }
      if (batch.textBytes >= FLUSH_BYTES) await flush();
      if (eof || (overBudget && newline >= 0)) break;
    }
    // A last line without its newline is normally still being written; once the file has been quiet
    // for a session's worth of time it is taken as complete.
    if (eof && this.now() - latest.mtime > this.quietMs) {
      if (skipping) { cursor.line += 1; skipping = false; cursor.offset = carryStart; cursor.tail = ""; offsetMidLine = false; }
      else if (carry) { handleLine(carry); carryStart += Buffer.byteLength(carry, "utf8"); cursor.offset = carryStart; cursor.tail = tailOf(carry); carry = ""; }
    }
    // Budget ran out inside an over-long line: carry on skipping from here next time.
    if (skipping) { cursor.offset = carryStart; offsetMidLine = true; }
    if (cursor.kind === "skip") { cursor.offset = latest.size; cursor.size = latest.size; }
    await flush();
    if (cursor.context_json) {
      this.contexts.set(contextKey, { inode: cursor.inode, offset: cursor.offset, context });
      if (this.contexts.size > MAX_ACTIVE_CONTEXTS) this.contexts.delete(this.contexts.keys().next().value!);
    }
  }

  /** Codex session_meta decides which session a rollout belongs to. */
  private applyFileMeta(hostId: string, cursor: CursorRow, fileTarget: FileTarget, meta: SessionMetaUpdate): void {
    if (meta.skip) {
      cursor.kind = "skip";
      return;
    }
    if (fileTarget.agent !== "codex") return;
    if (meta.parentSessionId && meta.parentSessionId !== meta.agentSessionId) {
      cursor.kind = "sub";
      cursor.subagent = meta.agentSessionId ?? fileTarget.sessionUuid;
      cursor.session_id = sessionKey(hostId, "codex", meta.parentSessionId);
    } else if (meta.agentSessionId && cursor.line <= 2) {
      cursor.session_id = sessionKey(hostId, "codex", meta.agentSessionId);
    }
  }

  /** Redacts and stores a batch: gz members first, then the index rows and the cursor in one transaction. */
  private async writeBatch(hostId: string, batch: Batch, cursor: CursorRow, recheckUpTo: number, pass: PassState): Promise<void> {
    const redact = pass.redact;
    const now = this.now();
    const bySession = new Map<string, { row: SessionRow; records: RawRecord[]; rows: { hash: string; text: string; record: RawRecord; line: number; part: number }[]; main: boolean }>();
    for (const [sessionId, pending] of batch.sessions) {
      let row = this.store.getSession(sessionId);
      if (!row) {
        const agentSessionId = sessionId.split("/").slice(2).join("/");
        this.store.insertSession({ id: sessionId, host_id: hostId, agent: pending.agent, agent_session_id: agentSessionId, raw_path: rawRelPath(hostId, pending.agent, agentSessionId), updated_at: now });
        row = this.store.getSession(sessionId)!;
      }
      bySession.set(sessionId, { row, records: [], rows: [], main: false });
    }
    const seen = new Set<string>();
    for (const pending of batch.records) {
      const target = bySession.get(pending.sessionId)!;
      const record = finishRecord(pending, redact);
      const text = searchText(record);
      const hash = createHash("sha1").update(`${record.role}\u0000${text}`).digest("hex").slice(0, 16);
      if (pending.line <= recheckUpTo && this.store.hasRecord(pending.sessionId, record.source.path, pending.line, pending.part, hash)) continue;
      const key = JSON.stringify([pending.sessionId, record.source.path, pending.line, pending.part, hash]);
      if (seen.has(key)) continue;
      seen.add(key);
      target.records.push(record);
      target.rows.push({ hash, text, record, line: pending.line, part: pending.part });
      if (pending.isMain) target.main = true;
    }
    const sizes = new Map<string, number>();
    for (const [sessionId, target] of bySession) {
      if (!target.records.length) continue;
      sizes.set(sessionId, await appendRecords(join(this.dataDir, target.row.raw_path), target.records, target.row.raw_bytes));
    }
    this.store.transaction(() => {
      for (const [sessionId, target] of bySession) {
        const pending = batch.sessions.get(sessionId)!;
        const row = target.row;
        const fields: Partial<SessionRow> = { updated_at: Math.max(now, row.updated_at + 1) };
        let index = row.record_count;
        let textBytes = 0;
        let first = row.started_at ?? Number.POSITIVE_INFINITY;
        let last = row.ended_at ?? 0;
        for (const item of target.rows) {
          this.store.insertRecord({
            session_id: sessionId, idx: index, ts: item.record.ts, role: item.record.role, src_path: item.record.source.path,
            src_line: item.line, part: item.part, hash: item.hash, text: item.text,
          });
          index += 1;
          textBytes += Buffer.byteLength(item.text, "utf8");
          if (item.record.ts) { first = Math.min(first, item.record.ts); last = Math.max(last, item.record.ts); }
        }
        if (target.rows.length) {
          fields.record_count = index;
          fields.raw_bytes = sizes.get(sessionId) ?? row.raw_bytes;
          fields.raw_members = row.raw_members + 1;
          fields.text_bytes = row.text_bytes + textBytes;
          if (Number.isFinite(first)) fields.started_at = first;
          if (last) fields.ended_at = last;
          fields.last_activity = Math.max(row.last_activity, last, cursor.mtime);
          // New content re-opens an ended session; it is summarized again once quiet.
          fields.ended = 0;
          fields.needs_summary = 1;
          fields.summary_failures = 0;
          // Raw evicted earlier: what is stored now is the new part; it can be evicted again.
          if (row.raw_evicted) fields.raw_evicted = 0;
          pass.changed.add(sessionId);
        } else if (pending.touched) {
          fields.last_activity = Math.max(row.last_activity, cursor.mtime);
        }
        this.applySessionMeta(hostId, row, pending, fields, redact);
        this.store.updateSession(sessionId, fields);
        for (const write of pending.writes) {
          const content = write.content !== undefined && write.content.length <= WRITE_CONTENT_LIMIT ? redact(write.content) : null;
          // The host path as written: readWrittenFile needs it verbatim. Names shown to users are redacted.
          this.store.saveWrite(sessionId, write.path, write.transcriptPath, content, write.ts);
        }
      }
      this.store.saveCursor(cursor);
    });
  }

  private applySessionMeta(hostId: string, row: SessionRow, pending: PendingSession, fields: Partial<SessionRow>, redact: Redact): void {
    const meta = pending.meta;
    const cwd = row.cwd ?? (meta.cwd ? redact(meta.cwd) : null);
    if (!row.cwd && cwd) fields.cwd = cwd;
    if (meta.gitBranch) fields.git_branch = redact(meta.gitBranch);
    if (meta.title && (meta.titleIsCustom || !row.title_custom)) {
      fields.title = redact(meta.title).slice(0, 200);
      if (meta.titleIsCustom) fields.title_custom = 1;
    }
    if (meta.firstUser && !row.first_user) fields.first_user = redact(meta.firstUser).slice(0, 200);
    let remoteKey = row.remote_key;
    if (meta.remoteUrl) {
      // The key keeps only host and path (no user:password), and is redacted like everything else.
      const key = remoteKeyOf(meta.remoteUrl);
      if (key) {
        remoteKey = redact(key);
        fields.remote_key = remoteKey;
      }
    }
    if (remoteKey) {
      fields.project = remoteKey;
      if (cwd) this.store.rememberRemote(hostId, cwd, remoteKey);
    } else if (cwd && (!row.project || row.project === row.cwd)) {
      fields.project = this.store.remoteFor(hostId, cwd) ?? cwd;
    }
  }

  // ---------------------------------------------------------------- session end: documents, summary

  private async finalizeSessions(reachable: Set<string>, pass: PassState): Promise<void> {
    const now = this.now();
    for (const row of this.store.sessionsToFinalize(now - this.quietMs)) {
      if (this.store.sessionHasPendingFiles(row.id)) continue;
      const canReach = reachable.has(row.host_id);
      const unreachableFor = this.options.unreachableFinalizeMs ?? DEFAULTS.unreachableFinalizeMs;
      if (!canReach && row.last_activity > now - unreachableFor) continue;
      try {
        await this.serialize(() => this.captureDocuments(row, canReach, pass), "documentWrites");
        if (row.raw_members > 1) {
          const size = await compact(join(this.dataDir, row.raw_path), row.raw_bytes);
          this.store.updateSession(row.id, { raw_bytes: size, raw_members: 1 });
        }
        this.store.updateSession(row.id, { ended: 1 });
        pass.changed.add(row.id);
      } catch (error) {
        pass.errors.push(`Could not finalize session ${row.id}: ${message(error)}`);
      }
    }
  }

  private async captureDocuments(row: SessionRow, canReach: boolean, pass: PassState): Promise<void> {
    const writes = this.store.writesOf(row.id).filter((write) => this.documentExtensions.has(extensionOf(write.path)));
    if (!writes.length) return;
    const dir = docsRelDir(row);
    const used = new Map<string, string>();
    for (const document of this.store.documentsOf(row.id)) used.set(document.name, document.id);
    for (const write of writes) {
      const id = createHash("sha1").update(`${row.id}\u0000${write.path}`).digest("hex").slice(0, 16);
      let content: string | undefined;
      if (canReach) {
        try {
          const result = await this.host.remote.readWrittenFile({ hostId: row.host_id, transcriptPath: write.transcript_path, path: write.path });
          if (!result.data.includes("\u0000")) content = pass.redact(result.data);
        } catch {
          // Gone or unreadable: fall back to what the transcript holds.
        }
      }
      content ??= this.store.writeContent(row.id, write.path);
      if (content === undefined) continue;
      const shownPath = pass.redact(write.path);
      let name = safeName(basename(shownPath));
      const owner = used.get(name);
      if (owner && owner !== id) name = safeName(`${basename(dirname(shownPath))}-${name}`);
      if (used.has(name) && used.get(name) !== id) name = `${id.slice(0, 6)}-${name}`;
      used.set(name, id);
      const relPath = join(dir, name);
      await mkdir(join(this.dataDir, dir), { recursive: true });
      const previous = this.store.getDocument(id);
      if (previous && previous.rel_path !== relPath) await rm(join(this.dataDir, previous.rel_path), { force: true });
      await writeFile(join(this.dataDir, relPath), content, "utf8");
      const size = Buffer.byteLength(content, "utf8");
      const now = this.now();
      this.store.transaction(() => {
        this.store.saveDocument({ id, session_id: row.id, sourceHostId: row.host_id, origin: "collected", name, rel_path: relPath, source_path: shownPath, size, created_at: previous?.created_at ?? now, updated_at: now });
        this.store.refreshDocumentBytes(row.id);
      });
    }
  }

  backfillSummaries(options: BackfillOptions = {}): Promise<BackfillSummariesResult> {
    return this.serialize(async () => {
      if (options.signal?.aborted) return { attempted: 0, succeeded: 0, failed: 0, skipped: 0, stoppedReason: "cancelled", errors: [] };
      const redact = this.redactorFor(await this.host.settings.get());
      return this.runSummaries({ ...options, sinceMs: options.sinceMs ?? this.now() - SEVEN_DAYS_MS }, redact);
    });
  }

  private async runSummaries({ sinceMs, max, resetFailures, signal }: BackfillOptions, redact: Redact, changed?: Set<string>): Promise<BackfillSummariesResult> {
    const result: BackfillSummariesResult = { attempted: 0, succeeded: 0, failed: 0, skipped: 0, stoppedReason: "completed", errors: [] };
    if (signal?.aborted) return { ...result, stoppedReason: "cancelled" };
    if (resetFailures) this.store.resetSummaryFailures(sinceMs);
    const limit = max !== undefined && Number.isFinite(max) ? Math.max(0, Math.floor(max)) : undefined;
    let consecutiveNonContentErrors = 0;
    for (const row of this.store.sessionsNeedingSummary({ sinceMs, limit })) {
      if (signal?.aborted) return { ...result, stoppedReason: "cancelled" };
      if (!this.store.summarySnapshotIsCurrent(row)) { result.skipped += 1; continue; }
      result.attempted += 1;
      try {
        if (await this.summarize(row, redact, signal)) {
          result.succeeded += 1;
          consecutiveNonContentErrors = 0;
          changed?.add(row.id);
        } else {
          result.skipped += 1;
        }
      } catch (error) {
        const cause = error instanceof SummaryModelError ? error.cause : error;
        const outputInvalid = error instanceof SummaryModelError && error.outputInvalid;
        const reason = signal?.aborted ? "cancelled" : outputInvalid ? undefined : summaryStopReason(cause);
        if (reason === "cancelled") return { ...result, stoppedReason: reason };
        result.errors.push(redact(`Could not save the summary for session ${row.id}: ${message(cause)}`).slice(0, 500));
        if (reason) return { ...result, stoppedReason: reason };
        result.failed += 1;
        if (error instanceof SummaryModelError) {
          // A provider outage never exhausts the per-session content retries.
          if (!outputInvalid && temporaryModelError(cause)) return { ...result, stoppedReason: "unavailable" };
          if (!outputInvalid) {
            consecutiveNonContentErrors += 1;
            // Circuit breaker: repeated provider/model errors with zero successes must not burn session retries into fallbacks.
            if (result.succeeded === 0 && consecutiveNonContentErrors >= 2) {
              return { ...result, stoppedReason: "unavailable" };
            }
          }
          const wroteFallback = this.store.transaction(() => {
            if (!this.store.summarySnapshotIsCurrent(row)) return false;
            const failures = row.summary_failures + 1;
            if (failures >= SUMMARY_FAILURE_LIMIT) {
              const previous = this.toSummary(row);
              this.storeSummary(row, {
                title: previous.title, did: previous.did ?? [], outcome: "unknown",
                problems: [...new Set([...(previous.problems ?? []), SUMMARY_FALLBACK_PROBLEM])],
                keyCommands: previous.keyCommands ?? [],
              }, redact);
              changed?.add(row.id);
            }
            this.store.updateSession(row.id, { summary_failures: failures });
            return failures >= SUMMARY_FAILURE_LIMIT;
          });
          if (wroteFallback) this.notifySessionEnded(row.id, redact);
        }
      }
    }
    return signal?.aborted ? { ...result, stoppedReason: "cancelled" } : result;
  }

  private async summarize(row: SessionRow, redact: Redact, signal?: AbortSignal): Promise<boolean> {
    const records = iterRecords(join(this.dataDir, row.raw_path), row.raw_bytes);
    const fallbackTitle = row.title || row.first_user || row.agent_session_id;
    const { conversation, commands } = await summarizeRecords(signal ? abortableRecords(records, signal) : records);
    signal?.throwIfAborted();
    if (!this.store.summarySnapshotIsCurrent(row)) return false;
    const previous = this.store.getSummary(row.id);
    let summary = previous ? undefined : fallbackSummary(row);
    if (conversation.trim()) {
      // The earlier part of a session whose raw text was evicted survives only in its old summary.
      const earlier = row.evicted_before && previous
        ? [previous.title, ...JSON.parse(previous.did) as string[], ...JSON.parse(previous.problems) as string[]].join("\n")
        : undefined;
      const request = summaryRequest({
        title: row.title ?? undefined, cwd: row.cwd ?? undefined, project: row.project ?? undefined, agent: row.agent, hostId: row.host_id, earlier,
      }, conversation, commands);
      let answer: string;
      try {
        answer = await this.host.model.complete({ ...request, purpose: "summary" }, { signal });
      } catch (error) {
        throw new SummaryModelError(error);
      }
      try {
        summary = parseSummary(answer, fallbackTitle);
      } catch (error) {
        throw new SummaryModelError(error, true);
      }
    }
    signal?.throwIfAborted();
    const written = this.store.transaction(() => {
      if (!this.store.summarySnapshotIsCurrent(row)) return false;
      if (summary) this.storeSummary(row, summary, redact);
      else this.store.updateSession(row.id, { needs_summary: 0, summary_failures: 0 });
      return true;
    });
    if (written && summary) this.notifySessionEnded(row.id, redact);
    return written;
  }

  private notifySessionEnded(sessionId: string, redact: Redact): void {
    const row = this.store.getSession(sessionId);
    if (!row) return;
    const result = this.toSummary(row);
    for (const listener of this.listeners) {
      try { listener(result); } catch (error) { this.host.log("warn", `onSessionEnded listener failed: ${redact(message(error))}`); }
    }
  }

  /** Called inside the same transaction as the version check and failure accounting. */
  private storeSummary(row: SessionRow, summary: ModelSummary, redact: Redact): void {
    // The model only saw redacted text, but its answer is stored: redact it too.
    const clean = {
      title: redact(summary.title),
      did: summary.did.map(redact),
      outcome: summary.outcome,
      problems: summary.problems.map(redact),
      keyCommands: summary.keyCommands.map(redact),
    };
    const searchable = [clean.title, ...clean.did, ...clean.problems, ...clean.keyCommands].join("\n");
    this.store.saveSummary({
      session_id: row.id, title: clean.title, did: JSON.stringify(clean.did), outcome: clean.outcome,
      problems: JSON.stringify(clean.problems), key_commands: JSON.stringify(clean.keyCommands), created_at: this.now(),
    }, searchable);
    this.store.updateSession(row.id, { needs_summary: 0, summary_failures: 0, needs_draft: 1 });
  }

  // ---------------------------------------------------------------- disk cap

  private async enforceDiskCap(settings: KnowledgeSettings): Promise<void> {
    const cap = Math.max(0, settings.rawDiskCapGb) * 1024 * MiB;
    if (!cap) return;
    let total = this.store.storedBytes() + await this.indexBytes();
    if (total <= cap) return;
    total = await this.reclaimIndexSpace();
    if (total <= cap) return;
    let evicted = 0;
    for (const row of this.store.evictionCandidates(this.now() - SEVEN_DAYS_MS)) {
      const bytes = await this.evict(row);
      evicted += 1;
      // The index shrinks by roughly its text plus the trigram index over it.
      total -= bytes + row.text_bytes * 4;
      if (total <= cap) total = await this.reclaimIndexSpace();
      if (total <= cap) break;
    }
    if (evicted && total > cap) total = await this.reclaimIndexSpace();
    let documentsEvicted = 0;
    if (total > cap) {
      for (const document of this.store.evictableStandaloneDocuments()) {
        await this.removeDocument(document);
        documentsEvicted += 1;
        total -= document.size;
        if (total <= cap) break;
      }
      if (documentsEvicted) await this.reclaimIndexSpace();
    }
    if (evicted || documentsEvicted) {
      this.host.log("info", `knowledge raw layer: evicted ${evicted} sessions and ${documentsEvicted} saved documents over the ${settings.rawDiskCapGb} GB cap`);
    }
  }

  private async evict(row: SessionRow): Promise<number> {
    const collected = this.store.documentsOf(row.id).filter((document) => document.origin === "collected");
    await removeFile(join(this.dataDir, row.raw_path));
    for (const document of collected) await rm(join(this.dataDir, document.rel_path), { force: true });
    if (collected.length) {
      try { await rmdir(join(this.dataDir, docsRelDir(row))); } catch (error) {
        if (!/^(?:enoent|enotempty|eexist)$/u.test(errorCode(error))) throw error;
      }
    }
    this.store.transaction(() => {
      this.store.deleteRecords(row.id);
      this.store.prepare("DELETE FROM documents WHERE session_id = ? AND origin = 'collected'").run(row.id);
      this.store.prepare("DELETE FROM writes WHERE session_id = ?").run(row.id);
      // Summaries stay. record_count restarts so a resumed session's new records line up with its new gz file.
      this.store.updateSession(row.id, { raw_evicted: 1, evicted_before: 1, raw_bytes: 0, raw_members: 0, text_bytes: 0, record_count: 0,
        updated_at: Math.max(this.now(), row.updated_at + 1) });
      this.store.refreshDocumentBytes(row.id);
    });
    return row.raw_bytes + collected.reduce((total, document) => total + document.size, 0);
  }

  private async reclaimIndexSpace(): Promise<number> {
    this.store.db.exec("PRAGMA incremental_vacuum");
    this.store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    return this.store.storedBytes() + await this.indexBytes();
  }

  private async indexBytes(): Promise<number> {
    let total = 0;
    for (const suffix of ["", "-wal"]) {
      try { total += (await stat(join(this.dataDir, `index.sqlite${suffix}`))).size; } catch { /* absent */ }
    }
    return total;
  }

  // ---------------------------------------------------------------- reading

  async listSessionPreviews(filter: SessionFilter): Promise<SessionSummary[]> {
    return this.store.listSessionPreviews(filter ?? {});
  }

  async listSessions(filter: SessionFilter): Promise<SessionSummary[]> {
    return this.store.toSummaries(this.store.listSessionRows(filter ?? {}), (path) => join(this.dataDir, path), filter?.hostId);
  }

  async getSession(id: string, hostId?: string): Promise<SessionSummary | undefined> {
    const row = this.store.getSession(id, hostId);
    return row ? this.toSummary(row, hostId) : undefined;
  }

  async status(): Promise<RawLayerStatus> {
    const lastCollect = this.store.getMeta(LAST_COLLECT_KEY);
    return {
      sessionCount: this.store.countSessions(),
      documentCount: this.store.countDocuments(),
      standaloneDocumentCount: this.store.countStandaloneDocuments(),
      needingSummaryCount: this.store.countNeedingSummary(),
      needingSummaryRecent7dCount: this.store.countNeedingSummary(this.now() - SEVEN_DAYS_MS),
      unrecoverableSummaryCount: this.store.countUnrecoverableSummaries(),
      needingDraftCount: this.store.countNeedingDraft(),
      lastCollect: lastCollect === undefined ? null : JSON.parse(lastCollect) as LastCollectStatus,
    };
  }

  async listSessionsNeedingDraft(limit?: number): Promise<SessionSummary[]> {
    return this.store.toSummaries(this.store.listSessionsNeedingDraft(limit), (path) => join(this.dataDir, path));
  }

  async markDraftHandled(sessionId: string): Promise<void> {
    this.store.markDraftHandled(sessionId);
  }

  async recordDraftFailure(sessionId: string): Promise<void> {
    this.store.recordDraftFailure(sessionId);
  }

  async search(query: string, filter: { from?: number; to?: number; hostId?: string; project?: string; limit?: number } = {}): Promise<RawSearchHit[]> {
    const text = (query ?? "").trim();
    if (!text) return [];
    const limit = filter.limit === undefined || !Number.isFinite(filter.limit) ? 20 : Math.max(1, Math.min(200, Math.floor(filter.limit)));
    const summaries = this.store.searchSummaries(text, { ...filter, limit });
    const records = this.store.searchRecords(text, { ...filter, limit });
    const hits: RawSearchHit[] = [];
    for (let index = 0; index < Math.max(summaries.length, records.length) && hits.length < limit; index += 1) {
      const summary = summaries[index];
      if (summary) hits.push({ sessionId: summary.session_id, ts: summary.ts, snippet: summary.snippet, inSummary: true });
      const record = records[index];
      if (record && hits.length < limit) hits.push({ sessionId: record.session_id, recordIndex: record.idx, ts: record.ts, snippet: record.snippet, inSummary: false });
    }
    return hits;
  }

  async readSession(id: string, options: { aroundIndex?: number; maxChars?: number; hostId?: string; signal?: AbortSignal } = {}): Promise<{ records: RawRecord[]; truncated: boolean }> {
    const { hostId, signal } = options;
    signal?.throwIfAborted();
    const row = this.store.getSession(id, hostId);
    if (!row || !row.raw_bytes) return { records: [], truncated: false };
    const maxChars = Math.max(200, options.maxChars ?? 20_000);
    const size = (record: RawRecord) => record.text.length + (record.command?.length ?? 0) + (record.path?.length ?? 0) + 40;
    const wanted = Math.max(0, Math.floor(options.aroundIndex ?? 0));
    let before: Array<RawRecord | undefined> = [];
    let beforeHead = 0;
    let beforeSize = 0;
    let beforeCount = 0;
    let focus: RawRecord | undefined;
    const after: RawRecord[] = [];
    let afterSize = 0;
    let hasMore = false;
    for await (const record of iterRecords(join(this.dataDir, row.raw_path), row.raw_bytes)) {
      signal?.throwIfAborted();
      if (!focus) {
        focus = record;
      } else if (beforeCount < wanted) {
        before.push(focus);
        beforeSize += size(focus);
        beforeCount += 1;
        while (beforeSize > maxChars) {
          beforeSize -= size(before[beforeHead]!);
          before[beforeHead++] = undefined;
        }
        if (beforeHead >= 256 && beforeHead * 2 >= before.length) {
          before = before.slice(beforeHead);
          beforeHead = 0;
        }
        // If the requested index is past EOF, the last record becomes the center.
        focus = record;
      } else {
        afterSize += size(record);
        if (afterSize > maxChars) { hasMore = true; break; }
        after.push(record);
      }
    }
    if (!focus) return { records: [], truncated: false };
    const window = before.slice(beforeHead) as RawRecord[];
    const center = window.length;
    window.push(focus);
    for (const record of after) window.push(record);
    let start = center;
    let end = center + 1;
    let used = size(focus);
    const first = used > maxChars ? { ...focus, text: clipMiddle(focus.text, maxChars, Math.floor(maxChars / 2) - 40) } : focus;
    if (used > maxChars) used = maxChars;
    let preferAfter = options.aroundIndex === undefined;
    for (;;) {
      const canBefore = start > 0 && used + size(window[start - 1]) <= maxChars;
      const canAfter = end < window.length && used + size(window[end]) <= maxChars;
      if (!canBefore && !canAfter) break;
      if (canAfter && (preferAfter || !canBefore)) { used += size(window[end]); end += 1; }
      else { start -= 1; used += size(window[start]); }
      if (options.aroundIndex !== undefined) preferAfter = !preferAfter;
    }
    const records = window.slice(start, end);
    records[center - start] = first;
    return { records, truncated: beforeCount > center - start || end < window.length || hasMore || first !== focus };
  }

  async readDocumentPage(id: string, offsetBytes: number) {
    const row = this.store.getDocument(id);
    if (!row) return undefined;
    return readDocumentFilePage(join(this.dataDir, row.rel_path), { name: row.name, sessionId: row.session_id ?? undefined }, offsetBytes);
  }

  async getDocument(id: string, hostId?: string, { signal, ownedOnly, minCreatedAt, maxChars }: RawDocumentReadOptions & { maxChars?: number } = {}) {
    signal?.throwIfAborted();
    const row = this.store.getDocument(id, hostId, { ownedOnly, minCreatedAt });
    if (!row) return undefined;
    try {
      const file = join(this.dataDir, row.rel_path);
      const info = { name: row.name, sessionId: row.session_id ?? undefined };
      if (maxChars !== undefined) {
        let content = "";
        let totalChars = 0;
        for await (const chunk of createReadStream(file, { encoding: "utf8", signal }) as AsyncIterable<string>) {
          totalChars += chunk.length;
          if (content.length < maxChars) content += chunk.slice(0, maxChars - content.length);
        }
        return { ...info, content, totalChars };
      }
      const content = await readFile(file, { encoding: "utf8", signal });
      signal?.throwIfAborted();
      return { ...info, content };
    } catch {
      signal?.throwIfAborted();
      return undefined;
    }
  }

  async listDocuments({ signal, ...filter }: RawDocumentListOptions = {}): Promise<{ documents: RawDocumentItem[]; total: number }> {
    signal?.throwIfAborted();
    return {
      documents: this.store.listDocuments(filter).map((row) => ({
        id: row.id, name: row.name, path: join(this.dataDir, row.rel_path), size: row.size, origin: row.origin,
        sessionId: row.session_id, sessionTitle: row.session_title, hostId: row.host_id, createdAt: row.created_at, updatedAt: row.updated_at,
      })),
      total: this.store.countDocuments(filter.hostId, filter),
    };
  }

  async countDocuments(hostId?: string, { signal, ...filter }: RawDocumentReadOptions & { origin?: DocumentOrigin } = {}): Promise<number> {
    signal?.throwIfAborted();
    return this.store.countDocuments(hostId, filter);
  }

  saveDocument(document: SaveRawDocument, signal?: AbortSignal): Promise<{ id: string }> {
    return this.serialize(async () => {
      signal?.throwIfAborted();
      const redact = this.redactorFor(await this.host.settings.get());
      signal?.throwIfAborted();
      const session = document.sessionId === undefined ? undefined : this.store.getSession(document.sessionId, document.allowedHostId);
      if (document.sessionId !== undefined && !session) {
        throw new Error(`Session not found: ${redact(document.sessionId)}`);
      }
      const content = redact(String(document.content ?? ""));
      const id = randomBytes(8).toString("hex");
      let name = safeName(redact(String(document.name ?? "")) || "document.md");
      if (session && this.store.documentsOf(session.id).some((existing) => existing.name === name)) name = `${id.slice(0, 6)}-${name}`;
      const dir = savedDocsRelDir(id);
      const relPath = join(dir, name);
      const now = this.now();
      const absoluteDir = join(this.dataDir, dir);
      try {
        signal?.throwIfAborted();
        await mkdir(absoluteDir, { recursive: true });
        signal?.throwIfAborted();
        await writeFile(join(this.dataDir, relPath), content, { encoding: "utf8", signal });
        signal?.throwIfAborted();
        this.store.transaction(() => {
          this.store.saveDocument({ id, session_id: session?.id ?? null, sourceHostId: session?.host_id ?? document.allowedHostId ?? document.sourceHostId,
            origin: "saved", name, rel_path: relPath, source_path: null,
            size: Buffer.byteLength(content, "utf8"), created_at: now, updated_at: now });
          if (session) this.store.refreshDocumentBytes(session.id);
        });
      } catch (error) {
        await rm(absoluteDir, { recursive: true, force: true });
        throw error;
      }
      return { id };
    }, "documentWrites");
  }

  deleteDocument(id: string): Promise<boolean> {
    return this.serialize(async () => {
      const row = this.store.getDocument(id);
      return row ? this.removeDocument(row) : false;
    }, "documentWrites");
  }

  private async removeDocument(row: DocumentRow): Promise<boolean> {
    const dir = savedDocsRelDir(row.id);
    if (dirname(row.rel_path) === dir) await rm(join(this.dataDir, dir), { recursive: true, force: true });
    else await rm(join(this.dataDir, row.rel_path), { force: true });
    return this.store.transaction(() => {
      const deleted = this.store.deleteDocument(row.id);
      if (row.session_id !== null) this.store.refreshDocumentBytes(row.session_id);
      return deleted;
    });
  }

  onSessionEnded(listener: (summary: SessionSummary) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  async redact(text: string): Promise<string> {
    return this.redactorFor(await this.host.settings.get())(String(text ?? ""));
  }

  // ---------------------------------------------------------------- helpers

  private toSummary(row: SessionRow, hostId?: string): SessionSummary {
    return this.store.toSummary(row, (relPath) => join(this.dataDir, relPath), hostId);
  }

  private redactorFor(settings: KnowledgeSettings): Redact {
    const contacts = settings.redactContacts ?? defaultKnowledgeSettings.redactContacts;
    const signature = JSON.stringify([contacts, settings.redactAlways, settings.redactNever]);
    if (this.redactorCache?.signature !== signature) {
      this.redactorCache = {
        signature,
        redact: createRedactor({ key: this.redactKey, contacts, always: settings.redactAlways, never: settings.redactNever }),
      };
    }
    return this.redactorCache.redact;
  }
}

/** File IDs wider than a safe integer can be rounded and cannot round-trip through node:sqlite as numbers. */
function safeInode(inode: number | undefined): number | undefined {
  return inode !== undefined && inode >= 0 && Number.isSafeInteger(inode) ? inode : undefined;
}

/** Up to the last 32 characters, never starting inside a surrogate pair. */
function tailOf(text: string): string {
  let tail = text.slice(-32);
  const first = tail.charCodeAt(0);
  if (first >= 0xdc00 && first <= 0xdfff) tail = tail.slice(1);
  return tail;
}

function newBatch(): Batch {
  return { records: [], sessions: new Map(), textBytes: 0 };
}

function pendingSession(batch: Batch, sessionId: string, agent: AgentKind): PendingSession {
  let pending = batch.sessions.get(sessionId);
  if (!pending) {
    pending = { agent, agentSessionId: sessionId.split("/").slice(2).join("/"), meta: {}, writes: [], touched: false };
    batch.sessions.set(sessionId, pending);
  }
  return pending;
}

/** Redaction first, then the 4 KB cut: a secret is never split by the cut and left half visible. */
function finishRecord(pending: PendingRecord, redact: Redact): RawRecord {
  const limit = pending.long ? CLIP_LIMIT : WORDS_LIMIT;
  const keep = pending.long ? CLIP_KEEP : WORDS_LIMIT / 2;
  const originalBytes = pending.text.length > limit ? Buffer.byteLength(pending.text, "utf8") : undefined;
  const record: RawRecord = {
    ts: pending.ts,
    role: pending.role,
    text: clipMiddle(redact(preclip(pending.text)), limit, keep, originalBytes),
    // The transcript's path may itself hold a secret (a project directory named after a token).
    source: { path: redact(pending.sourcePath), line: pending.line },
  };
  if (pending.tool) record.tool = pending.tool;
  if (pending.callId) record.callId = pending.callId;
  if (pending.command !== undefined) record.command = clipMiddle(redact(preclip(pending.command)));
  if (pending.path) record.path = redact(pending.path);
  if (pending.exitCode !== undefined) record.exitCode = pending.exitCode;
  if (pending.isError) record.isError = true;
  if (pending.subagent) record.subagent = pending.subagent;
  return record;
}

function searchText(record: RawRecord): string {
  return [record.tool, record.command, record.path, record.text].filter(Boolean).join("\n");
}

function definedOnly<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as Partial<T>;
}

const UUIDISH = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/iu;

/** Which transcripts are collected, and which session each belongs to, from the path alone. */
export function classify(agent: AgentKind, path: string): FileTarget | undefined {
  const normalized = path.replace(/\\/gu, "/");
  if (agent === "claude") {
    const sub = /\/projects\/[^/]+\/([^/]+)\/subagents\/([^/]+)\.jsonl$/u.exec(normalized);
    if (sub) return { agent, kind: "sub", sessionUuid: sub[1], subagent: sub[2] };
    const main = /\/projects\/[^/]+\/([^/]+)\.jsonl$/u.exec(normalized);
    if (main) return { agent, kind: "main", sessionUuid: main[1] };
    return undefined;
  }
  if (!/\/sessions\/(?:\d{4}\/\d{2}\/\d{2}\/)?[^/]+\.jsonl$/u.test(normalized)) return undefined;
  const id = UUIDISH.exec(normalized)?.[1] ?? basename(normalized, ".jsonl");
  return { agent, kind: "main", sessionUuid: id };
}

function sessionKey(hostId: string, agent: AgentKind, agentSessionId: string): string {
  return `${hostId}/${agent}/${agentSessionId}`;
}

function safeSegment(value: string): string {
  return value.replace(/[^\w.-]/gu, "_").replace(/^\.+/u, "_").slice(0, 120) || "_";
}

function rawRelPath(hostId: string, agent: AgentKind, agentSessionId: string): string {
  return join("raw", safeSegment(hostId), agent, `${safeSegment(agentSessionId)}.jsonl.gz`);
}

function docsRelDir(row: Pick<SessionRow, "host_id" | "agent" | "agent_session_id">): string {
  return join("docs", safeSegment(row.host_id), row.agent, safeSegment(row.agent_session_id));
}

function savedDocsRelDir(id: string): string {
  return join("docs", "_saved", id);
}

function safeName(name: string): string {
  const cleaned = name.replace(/[/\\:\u0000-\u001f]/gu, "_").replace(/^\.+/u, "_").trim();
  return (cleaned || "document").slice(0, 120);
}

function extensionOf(path: string): string {
  const name = basename(path);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/** `git@github.com:owner/repo.git`, `https://u:p@github.com/owner/repo` → `github.com/owner/repo`. */
export function remoteKeyOf(url: string): string | undefined {
  const value = url.trim();
  if (!value) return undefined;
  let host: string | undefined;
  let path: string | undefined;
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)(.+)$/u.exec(value);
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(value)) {
    try {
      const parsed = new URL(value);
      host = parsed.hostname;
      path = parsed.pathname;
    } catch {
      return undefined;
    }
  } else if (scp) {
    host = scp[1];
    path = scp[2];
  }
  if (!host || !path) return undefined;
  const clean = path.replace(/^\/+/u, "").replace(/\.git\/?$/u, "").replace(/\/+$/u, "");
  return clean ? `${host.toLowerCase()}/${clean}` : undefined;
}

function isMissing(error: unknown): boolean {
  return /ENOENT|no such file|not exist|不存在/iu.test(message(error));
}

function isUnreachable(text: string): boolean {
  return /connection (?:refused|closed|reset|timed out)|not connected|unreachable|offline|ETIMEDOUT|ECONNREFUSED|未连接|无法连接|离线/iu.test(text);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

class SummaryModelError extends Error {
  constructor(override readonly cause: unknown, readonly outputInvalid = false) {
    super(message(cause));
  }
}

function fallbackSummary(row: SessionRow): ModelSummary {
  return { title: row.title || row.first_user || row.agent_session_id, did: [], outcome: "unknown", problems: [], keyCommands: [] };
}

async function* abortableRecords(records: AsyncIterable<RawRecord>, signal: AbortSignal): AsyncGenerator<RawRecord> {
  for await (const record of records) {
    signal.throwIfAborted();
    yield record;
  }
}

function errorCode(error: unknown): string {
  return typeof error === "object" && error !== null && "code" in error ? String(error.code).toLowerCase() : "";
}

function summaryStopReason(error: unknown): SummaryStopReason | undefined {
  const code = errorCode(error);
  const text = message(error);
  if ((error instanceof Error && error.name === "AbortError") || /^(?:abort_err|cancelled|canceled)$/u.test(code)
    || /^(?:aborted|cancelled|canceled|已取消)[.!。]?$/iu.test(text.trim())) return "cancelled";
  if (/(?:^|_)budget_exhausted$/u.test(code) || /\b402\b|余额不足|insufficient[ _-]balance|\bbudget[\s_]+(?:exhausted|exceeded|depleted)\b|预算.{0,12}(?:耗尽|用完|不足|上限)|(?:耗尽|用完).{0,12}预算|达到.{0,12}每日预算/iu.test(text)) return "budget_exhausted";
  if (/(?:^|_)rate_limit(?:ed|_exceeded)?$|^429$/u.test(code) || /\b429\b|rate[\s_-]*limit|too many requests|限流|请求太频繁/iu.test(text)) return "rate_limited";
  if (/^(?:config_error|configuration_error|missing_(?:api_)?key|invalid_(?:api_)?key|missing_model|invalid_model|missing_base_url|invalid_base_url|keychain_error|settings_error|cli_not_consented|cli_unavailable|unauthorized|401|403)$/u.test(code)
    || /还没有设置|读不到插件用的模型设置|检查钥匙串|(?:模型名|基础地址)无效|拒绝了密钥|检查模型名|未登录|本机 CLI 不可用|缺少.{0,12}(?:模型|密钥|API\s*Key)|(?:missing|invalid|no)\s+(?:(?:an? |the )?api[ _-]?key|model|base url)|(?:model|api[ _-]?key)\s+(?:is )?not configured|not logged in|\b(?:401|403)\b/iu.test(text)) return "config_error";
  return undefined;
}

function temporaryModelError(error: unknown): boolean {
  return /^(?:unavailable|timeout|etimedout|econnreset|econnrefused|5\d\d)$/u.test(errorCode(error));
}
