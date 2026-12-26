import {
  AGENT_CONVERSATION_ID,
  SESSION_SEARCH_LIMIT,
  SESSION_SEARCH_ANCHOR,
  type SessionSearchContext,
  type SessionSearchContextInput,
  type SessionSearchAgent,
  type SessionSearchHit,
  type SessionSearchIndexStatus,
  type SessionSearchSnippetPart,
  type SessionSearchSort,
} from "../../shared/session-search";

export const SESSION_SEARCH_PROTOCOL_VERSION = 1;

/** What the script reads on stdin. */
export interface SessionSearchScriptRequest {
  v: typeof SESSION_SEARCH_PROTOCOL_VERSION;
  /** "search": read the existing index; "index": a pass only; "status": the index's counts; "clear": delete the index. */
  op: "search" | "index" | "status" | "clear" | "context";
  context?: Omit<SessionSearchContextInput, "source" | "query">;
  /** The index directory; absent on a host (~/.moshi/search/ there). */
  dir?: string;
  /** The pass's time budget. */
  seconds?: number;
  /** The query's own deadline. */
  querySeconds?: number;
  query?: string;
  agents?: SessionSearchAgent[];
  sort?: SessionSearchSort;
  limit?: number;
  /** clear: how long to wait for a pass writing the index (another Moshi on the host) before giving up. */
  wait?: number;
  /** Tests only: read the index as a host without the trigram tokenizer does. */
  fts?: false;
  /** Tests only: fewer conversations considered per query than the 2000 the script takes. */
  candidates?: number;
}

export type SessionSearchScriptError = "request" | "no-sqlite" | "write" | "index" | "clear" | "unsafe" | "busy";

export interface SessionSearchPassReport {
  /** Another pass was writing; this one left the index as it found it. */
  locked: boolean;
  /** Files the pass did not get to. */
  left: number;
  failed: number;
  error?: "write";
}

export interface SessionSearchScriptAnswer {
  error?: SessionSearchScriptError;
  index?: SessionSearchIndexStatus;
  pass?: SessionSearchPassReport;
  hits?: SessionSearchHit[];
  context?: SessionSearchContext;
  truncated?: boolean;
  /** clear: nothing was there. */
  existed?: boolean;
  ms?: number;
}

export class SessionSearchOutputError extends Error {
  constructor() {
    super("bad-output");
  }
}

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const count = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
const errors: readonly SessionSearchScriptError[] = ["request", "no-sqlite", "write", "index", "clear", "unsafe", "busy"];
/** What a host may put in one field; longer is cut, never trusted to fit. */
const MAX_TITLE = 400;
const MAX_PATH = 4_096;
const MAX_SNIPPET_PARTS = 64;
const MAX_SNIPPET_TEXT = 2_000;

const text = (value: unknown, max: number): string | undefined => typeof value === "string" ? value.slice(0, max) : undefined;
/** Epoch seconds, as the script stores times, to an ISO time. */
const iso = (value: unknown): string | undefined => {
  const seconds = count(value);
  return seconds === undefined || seconds > 4_102_444_800 ? undefined : new Date(seconds * 1000).toISOString();
};

function readStatus(value: unknown): SessionSearchIndexStatus | undefined {
  if (!isRecord(value) || typeof value.built !== "boolean") return undefined;
  const lastPass = count(value.lastPass);
  return {
    built: value.built,
    ...(value.mode === "trigram" || value.mode === "like" ? { mode: value.mode } : {}),
    ...(count(value.sessions) !== undefined ? { sessions: count(value.sessions) } : {}),
    ...(count(value.messages) !== undefined ? { messages: count(value.messages) } : {}),
    ...(count(value.revision) !== undefined ? { revision: count(value.revision) } : {}),
    ...(count(value.due) !== undefined ? { due: count(value.due) } : {}),
    ...(typeof value.partial === "boolean" ? { partial: value.partial } : {}),
    ...(lastPass ? { lastPassAt: lastPass * 1000 } : {}),
    ...(count(value.bytes) !== undefined ? { bytes: count(value.bytes) } : {}),
    ...(typeof value.sqlite === "string" ? { sqlite: value.sqlite.slice(0, 40) } : {}),
  };
}

function readSnippet(value: unknown): SessionSearchSnippetPart[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const parts: SessionSearchSnippetPart[] = [];
  let length = 0;
  for (const item of value.slice(0, MAX_SNIPPET_PARTS)) {
    if (!Array.isArray(item) || typeof item[0] !== "string") throw new SessionSearchOutputError();
    const piece = item[0].slice(0, MAX_SNIPPET_TEXT - length);
    length += piece.length;
    if (piece) parts.push(item[1] === 1 ? { text: piece, mark: true } : { text: piece });
    if (length >= MAX_SNIPPET_TEXT) break;
  }
  return parts;
}

const readAnchor = (value: unknown): string | undefined => typeof value === "string" && SESSION_SEARCH_ANCHOR.test(value) ? value : undefined;

function readContext(value: unknown): SessionSearchContext {
  if (!isRecord(value) || !Array.isArray(value.messages) || value.messages.length > 3 || !Array.isArray(value.terms)
    || typeof value.focus !== "number" || !Number.isInteger(value.focus) || value.focus < 0 || value.focus >= value.messages.length) throw new SessionSearchOutputError();
  const messages = value.messages.map((item): SessionSearchContext["messages"][number] => {
    if (!isRecord(item) || (item.role !== "user" && item.role !== "assistant") || typeof item.text !== "string") throw new SessionSearchOutputError();
    const at = iso(item.ts);
    return { role: item.role, text: item.text.slice(0, 20_000), ...(at ? { at } : {}) };
  });
  const terms = value.terms.slice(0, 12).flatMap((term) => typeof term === "string" && term ? [term.slice(0, 512)] : []);
  const previous = readAnchor(value.previous);
  const next = readAnchor(value.next);
  return { messages, focus: value.focus, terms, ...(previous ? { previous } : {}), ...(next ? { next } : {}) };
}

/** One result, checked field by field before it enters the desktop. */
function readHit(value: unknown, source: string): SessionSearchHit | undefined {
  if (!isRecord(value)) throw new SessionSearchOutputError();
  if (value.agent !== "claude" && value.agent !== "codex") throw new SessionSearchOutputError();
  // The id goes into a resume command: one that is not a plain id is left out, never quoted around.
  if (typeof value.id !== "string" || !AGENT_CONVERSATION_ID.test(value.id) || typeof value.path !== "string") return undefined;
  const score = typeof value.score === "number" && Number.isFinite(value.score) ? value.score : 0;
  const cwd = text(value.cwd, MAX_PATH);
  const createdAt = iso(value.created);
  const updatedAt = iso(value.updated);
  const at = iso(value.at);
  const anchor = readAnchor(value.anchor);
  const snippet = value.snippet === null || value.snippet === undefined ? undefined : readSnippet(value.snippet);
  return {
    source,
    agent: value.agent,
    sessionId: value.id,
    title: text(value.title, MAX_TITLE) ?? "",
    ...(cwd ? { cwd } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    messageCount: count(value.messages) ?? 0,
    path: value.path.slice(0, MAX_PATH),
    ...(value.role === "user" || value.role === "assistant" ? { role: value.role } : {}),
    ...(at ? { at } : {}),
    ...(snippet && snippet.length ? { snippet } : {}),
    ...(anchor ? { anchor } : {}),
    score,
  };
}

/** The script's answer (the last line of its output) for `source`; throws SessionSearchOutputError when it is not one. */
export function readSessionSearchAnswer(stdout: string, source: string): SessionSearchScriptAnswer {
  const line = stdout.trim().split("\n").pop() ?? "";
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new SessionSearchOutputError();
  }
  if (!isRecord(parsed) || parsed.v !== SESSION_SEARCH_PROTOCOL_VERSION) throw new SessionSearchOutputError();
  if (parsed.error !== undefined) {
    if (!errors.includes(parsed.error as SessionSearchScriptError)) throw new SessionSearchOutputError();
    return { error: parsed.error as SessionSearchScriptError };
  }
  const answer: SessionSearchScriptAnswer = {};
  const index = readStatus(parsed.index);
  if (index) answer.index = index;
  if (isRecord(parsed.pass)) {
    answer.pass = {
      locked: parsed.pass.locked === true,
      left: count(parsed.pass.left) ?? 0,
      failed: count(parsed.pass.failed) ?? 0,
      ...(parsed.pass.error === "write" ? { error: "write" as const } : {}),
    };
  }
  if (parsed.hits !== undefined) {
    if (!Array.isArray(parsed.hits)) throw new SessionSearchOutputError();
    answer.hits = parsed.hits.slice(0, SESSION_SEARCH_LIMIT).flatMap((hit) => readHit(hit, source) ?? []);
    answer.truncated = parsed.truncated === true || parsed.hits.length > SESSION_SEARCH_LIMIT;
  }
  if (parsed.context !== undefined && parsed.context !== null) answer.context = readContext(parsed.context);
  if (typeof parsed.existed === "boolean") answer.existed = parsed.existed;
  const ms = count(parsed.ms);
  if (ms !== undefined) answer.ms = ms;
  return answer;
}
