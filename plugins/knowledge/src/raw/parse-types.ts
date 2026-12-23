// What a transcript parser hands the collector: records without their source path (the collector
// knows it) and with their line, plus whatever the line says about the session itself.

import type { RawRecordRole } from "../raw-api";

export interface ParsedRecord {
  ts: number;
  role: RawRecordRole;
  text: string;
  tool?: string;
  callId?: string;
  command?: string;
  path?: string;
  exitCode?: number;
  isError?: boolean;
  /** 1-based line in the transcript, and the record's place among the records of that line. */
  line: number;
  part: number;
  /** A tool's output or a large tool input: cut to its head and tail after redaction. */
  long?: boolean;
}

export interface SessionMetaUpdate {
  agentSessionId?: string;
  cwd?: string;
  gitBranch?: string;
  /** git remote URL as the agent recorded it (Codex session_meta). */
  remoteUrl?: string;
  /** A title the agent itself gave the session (Claude `ai-title` / `custom-title`). */
  title?: string;
  titleIsCustom?: boolean;
  /** Codex sub-agent rollouts: the thread they belong to; `skip` for ones that are not work. */
  parentSessionId?: string;
  skip?: boolean;
}

export interface WrittenFile {
  path: string;
  /** Full content when the tool wrote the whole file (Write, apply_patch Add File). */
  content?: string;
  ts: number;
}

export interface LineResult {
  records: ParsedRecord[];
  meta?: SessionMetaUpdate;
  writes?: WrittenFile[];
}

/** Per-file parse state at the committed cursor. */
export interface ParseContext {
  /** tool_use / call id → tool name, to name the tool on its result. */
  toolNames: Map<string, string>;
  lastTs: number;
}

export function newParseContext(fallbackTs = 0): ParseContext {
  return { toolNames: new Map(), lastTs: fallbackTs };
}

const MAX_TOOL_NAMES = 256;

export function rememberTool(context: ParseContext, id: unknown, name: string): void {
  if (typeof id !== "string" || !id) return;
  context.toolNames.set(id, name);
  if (context.toolNames.size > MAX_TOOL_NAMES) context.toolNames.delete(context.toolNames.keys().next().value!);
}

export function encodeParseContext(context: ParseContext): string {
  return JSON.stringify({ lastTs: context.lastTs, toolNames: [...context.toolNames] });
}

export function restoreParseContext(json: string | null, fallbackTs: number): ParseContext {
  const context = newParseContext(fallbackTs);
  if (!json) return context;
  try {
    const saved: unknown = JSON.parse(json);
    if (!isObject(saved)) return context;
    if (typeof saved.lastTs === "number" && Number.isFinite(saved.lastTs)) context.lastTs = saved.lastTs;
    if (Array.isArray(saved.toolNames)) {
      for (const pair of saved.toolNames.slice(-MAX_TOOL_NAMES)) {
        if (Array.isArray(pair) && typeof pair[1] === "string") rememberTool(context, pair[0], pair[1]);
      }
    }
  } catch { /* A damaged context falls back to the file timestamp. */ }
  return context;
}

export function parseTimestamp(value: unknown, context: ParseContext): number {
  if (typeof value === "string") {
    const at = Date.parse(value);
    if (Number.isFinite(at)) {
      context.lastTs = at;
      return at;
    }
  } else if (typeof value === "number" && Number.isFinite(value)) {
    const at = value < 1e12 ? value * 1000 : value;
    context.lastTs = at;
    return at;
  }
  return context.lastTs;
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** `Exit code 2`, `Exit code: 2`, `Process exited with code 2`, `exit status 2`. */
export function exitCodeFrom(text: string): number | undefined {
  const match = /^(?:Exit code:?\s*(-?\d+)|Process exited with code (-?\d+))/mu.exec(text.slice(0, 400));
  if (!match) return undefined;
  return Number(match[1] ?? match[2]);
}
