// Search across Agent conversations (Orca's agent session search): every Claude Code and Codex
// conversation on this Mac and on each host, full text. Each computer keeps its own index: this
// Mac's in Moshi's data directory, a host's in ~/.moshi/search/ on that host, built and searched
// there by a Python script (src/main/session-search). Opening a result fetches its message and neighbors.
import type { ChatEvent } from "./structured-chat";

/** The window's calls (desktop only: they run commands on the hosts and read this Mac's records). */
export const sessionSearchChannels = {
  /** Where search can run and how each index is; `{ refresh: true }` asks every index again. */
  sources: "session-search:sources",
  /** Search on or off for one computer (`source`) or for every one Moshi can reach (`all`). */
  setEnabled: "session-search:set-enabled",
  /** Turns search off on one computer and deletes its index there; the conversations stay. */
  clear: "session-search:clear",
  /** One computer's results for a query; the window asks each computer separately. */
  query: "session-search:query",
  /** A page of one conversation, to read it in the search page. */
  transcript: "session-search:transcript",
  /** The indexed messages around the exact result, read only when the result is opened. */
  context: "session-search:context",
  /** The Moshi terminal session a conversation runs in now, when one does. */
  locate: "session-search:locate",
} as const;

export const sessionSearchInvokeChannels: readonly string[] = Object.values(sessionSearchChannels);

export type SessionSearchAgent = "claude" | "codex";
export const sessionSearchAgents: readonly SessionSearchAgent[] = ["claude", "codex"];
export type SessionSearchSort = "relevance" | "newest";

/** This Mac's key; a host's is `host:<host id>`, so no host id can name this Mac. */
export const LOCAL_SEARCH_SOURCE = "local";
export const hostSearchSource = (hostId: string): string => `host:${hostId}`;

/** Results one computer returns at most for one query. */
export const SESSION_SEARCH_LIMIT = 50;
/** The longest query sent to a computer. */
export const SESSION_SEARCH_QUERY_LIMIT = 500;

export type SessionSearchProblemCode =
  /** The host is offline or Moshi is not connected to it; nothing was tried. */
  | "offline"
  | "disconnected"
  | "no-python"
  /** python3 is there but was built without its sqlite3 module. */
  | "no-sqlite"
  | "timeout"
  /** The index could not be written (a full or read-only disk). */
  | "write"
  /** The index could not be read (damaged beyond what the script repairs). */
  | "index"
  | "bad-output"
  /** ~/.moshi/search (or a file in it) is a symlink or not a directory: not used, so nothing is written elsewhere. */
  | "unsafe"
  /** Clearing: another Moshi on the host kept writing the index past the wait; nothing was deleted. */
  | "busy"
  | "failed";

export interface SessionSearchProblem {
  code: SessionSearchProblemCode;
  /** The command's own message, for 「failed」. */
  detail?: string;
  at: number;
}

/** One computer's index, as its script last reported it. */
export interface SessionSearchIndexStatus {
  /** False when there is no index there (search never ran, or it was cleared). */
  built: boolean;
  /** "trigram": SQLite FTS5 with the trigram tokenizer; "like": an older SQLite, searched with LIKE (slower). */
  mode?: "trigram" | "like";
  sessions?: number;
  messages?: number;
  /** Committed search content, independent of the most recent scan time. */
  revision?: number;
  /** Conversation files seen but not read to the end yet: the index is still catching up. */
  due?: number;
  /** The last pass stopped before it had seen everything. */
  partial?: boolean;
  /** When the last pass ran (ms). */
  lastPassAt?: number;
  bytes?: number;
  sqlite?: string;
}

export interface SessionSearchSource {
  key: string;
  /** The host record; absent for this Mac. */
  hostId?: string;
  /** The host's name; empty for this Mac (the window names it in its own language). */
  label: string;
  local: boolean;
  enabled: boolean;
  /** Moshi can run commands there now (always for this Mac). */
  reachable: boolean;
  status?: SessionSearchIndexStatus;
  problem?: SessionSearchProblem;
  /** A pass that brings the index up to date is running there. */
  indexing: boolean;
  /**
   * When a background pass last changed the index (ms): what a search showed before may be out of
   * date. A search's own short pass does not set it.
   */
  changedAt?: number;
}

export interface SessionSearchSnippetPart {
  text: string;
  /** A part that matched the query. */
  mark?: true;
}

export interface SessionSearchHit {
  source: string;
  agent: SessionSearchAgent;
  /** Claude Code's session id or Codex's thread id: what `--resume` / `resume` takes. */
  sessionId: string;
  title: string;
  cwd?: string;
  createdAt?: string;
  updatedAt?: string;
  messageCount: number;
  /** The conversation's file on its computer. */
  path: string;
  /** Who said the matching message; absent when only the title matched, or for a recent-list row. */
  role?: "user" | "assistant";
  at?: string;
  snippet?: SessionSearchSnippetPart[];
  /** Message ordinal and content digest in this record, stable across an index rebuild. */
  anchor?: string;
  /** Relevance on its own computer; not comparable across computers. */
  score: number;
}

export interface SessionSearchQueryInput {
  source: string;
  /** Empty: the most recent conversations. */
  query: string;
  agents?: SessionSearchAgent[];
  sort?: SessionSearchSort;
}

export type SessionSearchOutcome =
  | "searched"
  /** Search is off for this computer. */
  | "disabled"
  /** Moshi cannot reach the host now. */
  | "unreachable"
  | "failed"
  /** A newer query to the same computer took its place before it ran. */
  | "superseded";

export interface SessionSearchResult {
  source: string;
  outcome: SessionSearchOutcome;
  hits: SessionSearchHit[];
  /** More matched than came back, or the computer's time limit cut the search short. */
  truncated?: boolean;
  problem?: SessionSearchProblem;
  status?: SessionSearchIndexStatus;
  durationMs?: number;
}

export interface SessionSearchContextInput {
  source: string;
  agent: SessionSearchAgent;
  sessionId: string;
  path: string;
  anchor: string;
  query: string;
}

/** A source-local window of indexed user/assistant messages around the chosen result. */
export interface SessionSearchContext {
  messages: Array<{ role: "user" | "assistant"; text: string; at?: string }>;
  focus: number;
  terms: string[];
  previous?: string;
  next?: string;
}

export const SESSION_SEARCH_ANCHOR = /^[0-9]{1,12}:[a-f0-9]{16}$/u;

export interface SessionSearchTranscriptInput {
  source: string;
  agent: SessionSearchAgent;
  sessionId: string;
  cwd?: string;
  /** Where the index found the record (an archived Codex conversation is read from there). */
  path?: string;
  /** The page before an earlier one. */
  before?: { identity: string; start: number };
}

export interface SessionSearchTranscriptPage {
  events: ChatEvent[];
  earlier?: { identity: string; start: number };
  model?: string;
}

export interface SessionSearchLocateInput {
  source: string;
  agent: SessionSearchAgent;
  sessionId: string;
  cwd?: string;
}

/** The terminal session running the conversation; empty when none does. */
export interface SessionSearchLocation {
  hostId?: string;
  sessionId?: string;
}

/**
 * Claude Code's session ids and Codex's thread ids, as the record readers take them. Never starting
 * with "-": the id follows `--resume` / `resume` on a command line, where it would read as an option.
 */
export const AGENT_CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,159}$/u;
