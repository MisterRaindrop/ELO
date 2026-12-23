import { posix } from "node:path";

/**
 * The files an agent wrote, read from its own transcript (JSONL), for `remote.readWrittenFile`:
 * the Hub reads a document outside the declared paths only when the transcript says the agent
 * wrote it, and the write succeeded. Claude Code: `tool_use` Write / Edit / MultiEdit / NotebookEdit
 * with `file_path` (`notebook_path`), and its `tool_result` not marked as an error. Codex:
 * `apply_patch` (custom tool, function call, or a shell command carrying the patch) with
 * `*** Add File:` / `*** Update File:` / `*** Move to:` lines, resolved against the turn's `cwd`, or
 * a `write_file`-style call with `path` / `file_path`, and its output not reporting a failure.
 * An attempt with no result in the lines given does not count.
 */

const CLAUDE_WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const CODEX_WRITE_TOOLS = new Set(["write_file", "write", "create_file"]);
const PATCH_FILE_LINE = /^\*\*\* (?:Add File|Update File|Move to): (.+)$/gmu;

export interface TranscriptWrites {
  /** Path → the ids of the calls that wrote it. */
  calls: Map<string, Set<string>>;
  /** Call id → whether its result says it succeeded. */
  results: Map<string, boolean>;
}

export function readTranscriptWrites(lines: Iterable<string>): TranscriptWrites {
  const calls = new Map<string, Set<string>>();
  const results = new Map<string, boolean>();
  let cwd: string | undefined;
  const add = (id: unknown, path: unknown, base = cwd): void => {
    if (typeof id !== "string" || !id || typeof path !== "string" || !path || path.length > 4096 || path.includes("\0")) return;
    const trimmed = path.trim().replace(/\\/gu, "/");
    const baseSlash = base?.replace(/\\/gu, "/");
    const isAbs = (p: string): boolean => posix.isAbsolute(p) || /^[a-zA-Z]:\//u.test(p);
    const absolute = isAbs(trimmed) ? trimmed : baseSlash && isAbs(baseSlash) ? posix.join(baseSlash, trimmed) : undefined;
    if (!absolute) return;
    const normalized = posix.normalize(absolute);
    let ids = calls.get(normalized);
    if (!ids) { ids = new Set(); calls.set(normalized, ids); }
    ids.add(id);
  };
  const addPatch = (id: unknown, text: unknown, base: string | undefined): void => {
    if (typeof text !== "string" || !text.includes("*** Begin Patch")) return;
    for (const match of text.matchAll(PATCH_FILE_LINE)) add(id, match[1], base);
  };
  for (const line of lines) {
    if (!line.trim()) continue;
    let record: unknown;
    try { record = JSON.parse(line); } catch { continue; }
    if (!isObject(record)) continue;
    // Claude Code: calls in assistant messages, results in user messages.
    if ((record.type === "assistant" || record.type === "user") && isObject(record.message) && Array.isArray(record.message.content)) {
      for (const part of record.message.content) {
        if (!isObject(part)) continue;
        if (part.type === "tool_use" && typeof part.name === "string" && CLAUDE_WRITE_TOOLS.has(part.name) && isObject(part.input)) {
          add(part.id, part.input.file_path ?? part.input.notebook_path, typeof record.cwd === "string" ? record.cwd : undefined);
        } else if (part.type === "tool_result" && typeof part.tool_use_id === "string") {
          results.set(part.tool_use_id, part.is_error !== true);
        }
      }
      continue;
    }
    // Codex
    const payload = isObject(record.payload) ? record.payload : undefined;
    if (!payload) continue;
    if ((record.type === "turn_context" || record.type === "session_meta") && typeof payload.cwd === "string") {
      cwd = payload.cwd;
      continue;
    }
    if (record.type !== "response_item") continue;
    if ((payload.type === "function_call_output" || payload.type === "custom_tool_call_output") && typeof payload.call_id === "string") {
      results.set(payload.call_id, codexOutputSucceeded(payload.output));
      continue;
    }
    const id = payload.call_id;
    if (payload.type === "custom_tool_call") {
      if (payload.name === "apply_patch") addPatch(id, payload.input, cwd);
      continue;
    }
    if (payload.type !== "function_call" || typeof payload.name !== "string") continue;
    let args: unknown = payload.arguments;
    if (typeof args === "string") { try { args = JSON.parse(args); } catch { /* the raw text may still be a patch */ } }
    const callCwd = isObject(args) && typeof args.workdir === "string" ? args.workdir : cwd;
    if (CODEX_WRITE_TOOLS.has(payload.name) && isObject(args)) {
      add(id, args.path ?? args.file_path, callCwd);
    } else if (payload.name === "apply_patch" || payload.name === "shell" || payload.name === "exec_command" || payload.name === "container.exec") {
      forEachString(args, (text) => addPatch(id, text, callCwd));
    }
  }
  return { calls, results };
}

/** Absolute, normalized paths whose write the transcript lines show succeeding. */
export function writtenPathsFromTranscript(lines: Iterable<string>): Set<string> {
  const { calls, results } = readTranscriptWrites(lines);
  const written = new Set<string>();
  for (const [path, ids] of calls) {
    if ([...ids].some((id) => results.get(id) === true)) written.add(path);
  }
  return written;
}

/** Codex outputs are text or `{"output": …, "metadata": {"exit_code": n}}`; a failure says so. */
function codexOutputSucceeded(output: unknown): boolean {
  let value: unknown = output;
  if (typeof value === "string") { try { value = JSON.parse(value); } catch { /* plain text */ } }
  if (isObject(value)) {
    const metadata = isObject(value.metadata) ? value.metadata : undefined;
    if (metadata && typeof metadata.exit_code === "number") return metadata.exit_code === 0;
    if (value.success === false) return false;
    value = value.output ?? value.content ?? "";
  }
  if (typeof value !== "string") return false;
  if (/^\s*(?:error|failed|apply_patch verification failed|patch rejected)/iu.test(value)) return false;
  const exit = /(?:Process exited with code|Exit code:?)\s*(-?\d+)/iu.exec(value);
  return !exit || exit[1] === "0";
}

/** Every string inside a call's arguments, where a patch may sit (`input`, `command[1]`, `cmd`). */
function forEachString(args: unknown, visit: (text: string) => void, depth = 0): void {
  if (depth > 4) return;
  if (typeof args === "string") visit(args);
  else if (Array.isArray(args)) for (const item of args) forEachString(item, visit, depth + 1);
  else if (isObject(args)) for (const value of Object.values(args)) forEachString(value, visit, depth + 1);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
