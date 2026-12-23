import type { UsageProvider } from "../../shared/usage-stats";

/**
 * One scan round of Claude Code's and Codex's records on one machine. The same request and answer
 * pass between Moshi and the read-only Python script on a host (stdin / stdout) and the TypeScript
 * scanner for this Mac, so both read the same files the same way.
 *
 * Moshi sends what it already knows of each file; the scanner reads only what was appended, from a
 * known offset to the end of the last whole line, and answers with small usage tuples, never record
 * text. Strings (session ids, models, directories) go once each in `t` and are referred to by index.
 */
export const USAGE_SCAN_VERSION = 1;

/** Lines longer than this (tool output, never a usage record in practice) are skipped unread. */
export const USAGE_SCAN_LINE_LIMIT = 16 * 1024 * 1024;

/** At most this many tool calls per file wait for their `gh pr create` result. */
export const USAGE_SCAN_PENDING_LIMIT = 20;

/** Interned strings and ids are cut to this many characters. */
export const USAGE_SCAN_STRING_LIMIT = 1024;

/** At most this many record files are listed in one round (the rest wait, and none is called gone). */
export const USAGE_SCAN_MAX_FILES = 300_000;

/**
 * A Claude turn: dedupe key (sha1 of message id + request id, or a fallback; null for none), epoch
 * seconds (null when the timestamp cannot be read), session / model / directory as indexes into `t`
 * (-1 for none), then input, output, cache read, cache write, and the 1-hour part of cache write.
 */
export type ClaudeUsageTuple = [
  key: string | null, ts: number | null, session: number, model: number, cwd: number,
  input: number, output: number, cacheRead: number, cacheWrite: number, cacheWrite1h: number,
];

/**
 * A Codex token event (the billable increment of one token_count): event key, epoch seconds,
 * session / model / directory indexes, then input (cached included), cached input, output
 * (reasoning included), reasoning, total, and 1 when the request was over the long-context threshold.
 */
export type CodexUsageTuple = [
  key: string, ts: number | null, session: number, model: number, cwd: number,
  input: number, cached: number, output: number, reasoning: number, total: number, long: 0 | 1,
];

/**
 * A Google (Gemini CLI / Antigravity) turn: dedupe key, epoch seconds, session / model / directory
 * indexes, then new (uncached) input, cached input, output (reasoning included), reasoning, total,
 * and 1 when prompt exceeded the long-context threshold.
 */
export type GoogleUsageTuple = [
  key: string | null, ts: number | null, session: number, model: number, cwd: number,
  input: number, cached: number, output: number, reasoning: number, total: number, long: 0 | 1,
];

/** Parse state at a file's offset, carried to the next round. */
export interface ClaudeFileContext {
  /** Tool calls that ran `gh pr create`, waiting for their result. */
  pr?: string[];
}

export interface CodexFileContext {
  sid: string;
  scwd: string | null;
  cwd: string | null;
  model: string | null;
  turn: string | null;
  /** The last cumulative totals: input, cached, output, reasoning, total. */
  prev: [number, number, number, number, number] | null;
  pr?: string[];
}

export interface GoogleFileContext {
  pr?: string[];
  /** Next message index to process when resuming a budget-limited Gemini CLI JSON file. */
  mi?: number;
  /** Session metadata carried across incremental Gemini CLI JSONL lines. */
  sid?: string | null;
  cwd?: string | null;
  ts?: string | null;
}

export type UsageFileContext = ClaudeFileContext | CodexFileContext | GoogleFileContext;
export type UsageRecordTuple = ClaudeUsageTuple | CodexUsageTuple | GoogleUsageTuple;

/**
 * What Moshi knows of a file: path, "dev:ino", size, the later of mtime and ctime (ms), the offset read up to, evidence of
 * the bytes before it (a digest of the head and of the bytes just before the offset), whether the
 * last round reached the end, and the parse state at the offset.
 */
export type KnownUsageFile = [
  path: string, ident: string, size: number, mtime: number, offset: number,
  evidence: string, complete: boolean, context: UsageFileContext | null,
];

export interface UsageScanRequest {
  v: typeof USAGE_SCAN_VERSION;
  agents: UsageProvider[];
  /** Run time budget; the round stops at a line boundary when it is spent. */
  seconds: number;
  /** Output budget (about this many bytes of answer). */
  maxBytes: number;
  known: KnownUsageFile[];
}

export interface UsageScanFile {
  p: string;
  a: UsageProvider;
  i: string;
  s: number;
  m: number;
  /** Where this round started reading: 0 means the file's records start over. */
  from: number;
  /** Where it stopped: after the last whole line read. */
  o: number;
  ev: string;
  /** The round reached the end of the file (what is left is at most an unfinished line). */
  e: boolean;
  c: UsageFileContext | null;
  r: UsageRecordTuple[];
  /** Pull requests a successful `gh pr create` printed: URL and epoch seconds. */
  pr: Array<[string, number]>;
}

export interface UsageScanResponse {
  v: typeof USAGE_SCAN_VERSION;
  t: string[];
  f: UsageScanFile[];
  /** Indexes into `known` of files that are gone (only when the whole tree was listed). */
  g: number[];
  /** The round stopped early (time or output budget); the next one goes on from the offsets. */
  x: boolean;
  /** The record directories were listed completely. */
  w: boolean;
  /** Lines skipped for being longer than the line limit. */
  n: number;
  /** Files that could not be opened. */
  u: number;
}
