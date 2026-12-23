/*
 * The transcript's rows, after Orca's native chat (https://github.com/stablyai/orca,
 * src/renderer/src/components/native-chat/tools/lines and messages/rows): a tool call is one line
 * naming what it did and on what, with its result paired under it; consecutive tool calls fold into
 * a compact ToolRun; reasoning folds away.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */
import type { Language } from "../../../shared/contracts";
import type { ChatApprovalReceipt, ChatEvent } from "./chat-feed";
import type { InlineDiffInput } from "./ChatDiffView";

export interface ToolChatRow {
  kind: "tool";
  event: ChatEvent;
  result?: ChatEvent;
  approvalReceipt?: ChatApprovalReceipt;
}

export type ToolRunItem =
  | ToolChatRow
  | { kind: "thinking"; event: ChatEvent };

export interface ToolRunRow {
  kind: "tool-run";
  id: string;
  items: readonly ToolRunItem[];
  toolCount: number;
  running: boolean;
  failedCount: number;
}

export type ChatRow =
  | { kind: "message"; event: ChatEvent }
  | ToolChatRow
  | ToolRunRow
  /** A result whose call is not among the rows (it came before the first page read). */
  | { kind: "result"; event: ChatEvent }
  | { kind: "thinking"; event: ChatEvent }
  | { kind: "notice"; event: ChatEvent };

/** Stable top-level DOM / virtualization key for any ChatRow. */
export function rowKey(row: ChatRow): string {
  return row.kind === "tool-run" ? row.id : row.event.id;
}

/** Maps every event id (including items grouped inside a ToolRunRow) to its top-level rowKey. */
export function buildEventToRowKeyMap(rows: readonly ChatRow[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const row of rows) {
    const key = rowKey(row);
    if (row.kind === "tool-run") {
      map.set(row.id, key);
      for (const item of row.items) {
        map.set(item.event.id, key);
        if (item.kind === "tool" && item.result) {
          map.set(item.result.id, key);
        }
      }
    } else {
      map.set(row.event.id, key);
      if (row.kind === "tool" && row.result) {
        map.set(row.result.id, key);
      }
    }
  }
  return map;
}

interface EventPatch {
  remove?: readonly string[];
  prepend?: readonly ChatEvent[];
  upsert?: readonly ChatEvent[];
}

// Only applyRows can certify that a new snapshot shares every event before the last one.
const historyRows = new WeakMap<readonly ChatEvent[], readonly ChatRow[]>();

/** Remove, prepend, then replace in place or append. Published snapshots stay immutable. */
export function applyRows(events: readonly ChatEvent[], patch: EventPatch): readonly ChatEvent[] {
  const { remove, prepend, upsert } = patch;
  if (!remove?.length && !prepend?.length) {
    if (!upsert?.length) return events;
    if (upsert.length === 1 && upsert[0]!.id === events.at(-1)?.id) {
      const rows = events.slice();
      rows[rows.length - 1] = upsert[0]!;
      const history = historyRows.get(events);
      if (history) historyRows.set(rows, history);
      return rows;
    }
  }
  const removed = remove?.length ? new Set(remove) : undefined;
  const rows = [...(prepend ?? []), ...(removed ? events.filter((event) => !removed.has(event.id)) : events)];
  if (upsert?.length) {
    const index = new Map(rows.map((event, at) => [event.id, at]));
    for (const event of upsert) {
      const at = index.get(event.id);
      if (at === undefined) {
        index.set(event.id, rows.length);
        rows.push(event);
      } else rows[at] = event;
    }
  }
  return rows;
}

function standaloneRow(event: ChatEvent): ChatRow | undefined {
  switch (event.kind) {
    case "user":
    case "assistant":
      return event.text.trim() ? { kind: "message", event } : undefined;
    case "thinking":
      return event.text.trim() ? { kind: "thinking", event } : undefined;
    default:
      return { kind: "notice", event };
  }
}

function groupToolRuns(rawRows: readonly ChatRow[]): ChatRow[] {
  const grouped: ChatRow[] = [];
  let buffer: ToolRunItem[] = [];
  let toolCount = 0;

  const flush = (): void => {
    if (buffer.length === 0) return;
    if (toolCount >= 2) {
      // Trim leading/trailing thinking rows so only thinking interleaved between tool calls stays inside the run.
      let start = 0;
      while (start < buffer.length && buffer[start]!.kind === "thinking") {
        grouped.push(buffer[start]!);
        start += 1;
      }
      let end = buffer.length;
      const trailingThinking: ToolRunItem[] = [];
      while (end > start && buffer[end - 1]!.kind === "thinking") {
        trailingThinking.unshift(buffer[end - 1]!);
        end -= 1;
      }
      const runItems = buffer.slice(start, end);
      const firstTool = runItems.find((item): item is ToolChatRow => item.kind === "tool")!;
      let running = false;
      let failedCount = 0;
      for (const item of runItems) {
        if (item.kind === "tool") {
          if (!item.result) running = true;
          if (item.result?.failed) failedCount += 1;
        }
      }
      grouped.push({
        kind: "tool-run",
        id: `tool-run:${firstTool.event.id}`,
        items: runItems,
        toolCount,
        running,
        failedCount,
      });
      for (const item of trailingThinking) grouped.push(item);
    } else {
      for (const item of buffer) grouped.push(item);
    }
    buffer = [];
    toolCount = 0;
  };

  for (const row of rawRows) {
    if (row.kind === "tool") {
      buffer.push(row);
      toolCount += 1;
    } else if (row.kind === "thinking" && toolCount > 0) {
      buffer.push(row);
    } else {
      flush();
      grouped.push(row);
    }
  }
  flush();
  return grouped;
}

function pairedRows(events: readonly ChatEvent[]): ChatRow[] {
  const calls = new Set<string>();
  const results = new Map<string, ChatEvent>();
  const receiptsByCallId = new Map<string, ChatApprovalReceipt>();
  for (const event of events) {
    if (event.kind === "tool" && event.callID) calls.add(event.callID);
    if (event.kind === "result" && event.callID) results.set(event.callID, event);
    if (event.kind === "notice" && event.approvalReceipt?.toolCallId) {
      receiptsByCallId.set(event.approvalReceipt.toolCallId, event.approvalReceipt);
    }
  }
  const rows: ChatRow[] = [];
  for (const event of events) {
    if (event.kind === "tool") {
      const result = event.callID ? results.get(event.callID) : undefined;
      const approvalReceipt = event.callID ? receiptsByCallId.get(event.callID) : undefined;
      rows.push({
        kind: "tool",
        event,
        ...(result ? { result } : {}),
        ...(approvalReceipt ? { approvalReceipt } : {}),
      });
    } else if (event.kind === "result") {
      if (!event.callID || !calls.has(event.callID)) rows.push({ kind: "result", event });
    } else if (event.kind === "notice" && event.approvalReceipt?.toolCallId && calls.has(event.approvalReceipt.toolCallId)) {
      // Bound inline onto the corresponding tool row; omit duplicate standalone notice.
      continue;
    } else {
      const row = standaloneRow(event);
      if (row) rows.push(row);
    }
  }
  return groupToolRuns(rows);
}

/** A trailing message can stream independently. A tool/result/receipt notice can change an earlier row. */
export function projectChatRows(events: readonly ChatEvent[]): { history: readonly ChatRow[]; tail?: ChatRow } {
  const last = events.at(-1);
  if (!last || last.kind === "tool" || last.kind === "result" || last.kind === "thinking" || last.approvalReceipt?.toolCallId) {
    return { history: pairedRows(events) };
  }
  let history = historyRows.get(events);
  if (!history) {
    history = pairedRows(events.slice(0, -1));
    historyRows.set(events, history);
  }
  return { history, tail: standaloneRow(last) };
}

export function chatRows(events: readonly ChatEvent[]): ChatRow[] {
  const { history, tail } = projectChatRows(events);
  return tail ? [...history, tail] : [...history];
}

export type ToolVerb = "ran" | "read" | "edited" | "wrote" | "searched" | "listed" | "fetched" | "searchedWeb" | "subagent" | "todos" | "plan" | "asked" | "viewed" | "called";

const verbs: Record<Language, Record<ToolVerb, string>> = {
  "zh-CN": {
    ran: "运行", read: "读取", edited: "编辑", wrote: "写入", searched: "搜索", listed: "查找文件", fetched: "获取",
    searchedWeb: "搜索网页", subagent: "子 Agent", todos: "更新待办", plan: "更新计划", asked: "提问", viewed: "查看图片", called: "调用",
  },
  en: {
    ran: "Ran", read: "Read", edited: "Edited", wrote: "Wrote", searched: "Searched", listed: "Listed", fetched: "Fetched",
    searchedWeb: "Searched the web", subagent: "Subagent", todos: "Updated todos", plan: "Updated the plan", asked: "Asked", viewed: "Viewed", called: "Called",
  },
};

function parse(text: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(text) as unknown;
    if (typeof value === "string") return parse(value);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

const field = (input: Record<string, unknown> | undefined, ...names: string[]): string => {
  for (const name of names) {
    const value = input?.[name];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (Array.isArray(value) && value.every((part) => typeof part === "string") && value.length) return value.join(" ");
  }
  return "";
};

const firstLine = (text: string): string => text.split("\n").find((line) => line.trim())?.trim() ?? "";
const clip = (text: string, max = 120): string => text.length > max ? `${text.slice(0, max - 1)}…` : text;

function normalizeSlash(pathText: string): string {
  return pathText.replace(/\/+$/u, "");
}

/** Shortens absolute paths relative to `cwd` (or `~` for home dirs) so tool lines stay concise. */
export function shortenPathForDisplay(raw: string, cwd?: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (cwd) {
    const cleanCwd = normalizeSlash(cwd.trim());
    if (cleanCwd && trimmed === cleanCwd) return ".";
    if (cleanCwd && trimmed.startsWith(`${cleanCwd}/`)) {
      return trimmed.slice(cleanCwd.length + 1);
    }
  }
  return trimmed;
}

/** Strips redundant shell wrappers like `bash -lc '...'`, `zsh -lc "..."`, and `cd <cwd> && `. */
export function unwrapShellCommand(raw: string, cwd?: string): string {
  let text = raw.trim();
  if (!text) return "";
  // Unwrap `/bin/zsh -lc '...'` or `bash -c "..."` string forms.
  const wrapped = /^(?:\/(?:usr\/local\/|usr\/)?bin\/)?(?:ba|z|da)?sh\s+-\w*c\s+(['"])([\s\S]+)\1$/u.exec(text);
  if (wrapped) text = wrapped[2]!.trim();
  // Strip leading `cd <cwd> &&` or `cd "<cwd>" &&` when matching workspace cwd.
  if (cwd) {
    const cleanCwd = normalizeSlash(cwd.trim());
    const cdMatch = /^cd\s+(?:'([^']+)'|"([^"]+)"|(\S+))\s*&&\s*([\s\S]+)$/u.exec(text);
    if (cdMatch) {
      const targetDir = normalizeSlash(cdMatch[1] ?? cdMatch[2] ?? cdMatch[3] ?? "");
      if (targetDir === cleanCwd) {
        text = cdMatch[4]!.trim();
      }
    }
    if (cleanCwd.length > 1) {
      text = text.replaceAll(`${cleanCwd}/`, "");
    }
  }
  return text;
}

/** A shell command as Codex or Antigravity records it: `["bash", "-lc", "make test"]` shows as `make test`. */
function shellCommand(input: Record<string, unknown> | undefined): string {
  const command = input?.command ?? input?.cmd ?? input?.CommandLine;
  if (Array.isArray(command) && command.every((part) => typeof part === "string")) {
    const parts = command as string[];
    const script = parts.length >= 3 && /(?:^|\/)(?:ba|z|da)?sh$/u.test(parts[0]!) && /^-\w*c$/u.test(parts[1]!) ? parts.slice(2).join(" ") : parts.join(" ");
    return script;
  }
  return typeof command === "string" ? command : "";
}

/** The files an apply_patch touches, from its `*** Update File:` lines. */
function patchFiles(text: string, cwd?: string): string {
  const files = [...text.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gmu)]
    .map((match) => shortenPathForDisplay(match[1]!.trim(), cwd));
  return [...new Set(files)].join(", ");
}

export function toolCategory(name: string | undefined): ToolVerb {
  switch (name ?? "") {
    case "Bash": case "BashOutput": case "shell": case "exec_command": case "local_shell":
    case "终端": case "execute": case "run_command": case "write_stdin":
      return "ran";
    case "Read": case "read": case "read_file": case "view_file":
      return "read";
    case "Edit": case "MultiEdit": case "NotebookEdit": case "edit": case "edit_file":
    case "replace_file_content": case "multi_replace_file_content": case "delete": case "move": case "apply_patch":
      return "edited";
    case "Write": case "write": case "write_file": case "write_to_file":
      return "wrote";
    case "Grep": case "search": case "grep_search": case "find_by_name":
      return "searched";
    case "Glob": case "LS":
      return "listed";
    case "WebFetch": case "fetch": case "read_url_content":
      return "fetched";
    case "WebSearch": case "search_web":
      return "searchedWeb";
    case "Task": case "Agent":
      return "subagent";
    case "TodoWrite":
      return "todos";
    case "ExitPlanMode": case "update_plan":
      return "plan";
    case "AskUserQuestion":
      return "asked";
    case "view_image":
      return "viewed";
    default:
      return "called";
  }
}

/** What a tool call did, in a few words, and what on: "运行 make test", "编辑 src/app.ts". */
export function toolSummary(
  name: string | undefined,
  input: string,
  language: Language,
  options: { cwd?: string } = {},
): { verb: string; target: string } {
  const say = verbs[language];
  const tool = name ?? "";
  const args = parse(input);
  const cwd = options.cwd;
  const pick = (verb: ToolVerb, target: string) => ({ verb: say[verb], target: clip(firstLine(target)) });
  const pickPath = (verb: ToolVerb, raw: string) => pick(verb, shortenPathForDisplay(raw, cwd));
  const pickCmd = (raw: string) => pick("ran", unwrapShellCommand(raw, cwd));

  switch (tool) {
    case "Bash": case "BashOutput": return pickCmd(field(args, "command", "description"));
    case "Read": return pickPath("read", field(args, "file_path", "path"));
    case "Edit": case "MultiEdit": return pickPath("edited", field(args, "file_path", "path"));
    case "NotebookEdit": return pickPath("edited", field(args, "notebook_path"));
    case "Write": return pickPath("wrote", field(args, "file_path", "path"));
    case "Grep": {
      const targetPath = shortenPathForDisplay(field(args, "path", "glob"), cwd);
      return pick("searched", [field(args, "pattern"), targetPath].filter(Boolean).join("  "));
    }
    case "Glob": case "LS": return pickPath("listed", field(args, "pattern", "path"));
    case "WebFetch": return pick("fetched", field(args, "url"));
    case "WebSearch": return pick("searchedWeb", field(args, "query"));
    case "Task": case "Agent": return pick("subagent", field(args, "description", "prompt"));
    case "TodoWrite": return pick("todos", "");
    case "AskUserQuestion": {
      const questions = Array.isArray(args?.questions) ? args.questions as Array<Record<string, unknown>> : [];
      return pick("asked", field(questions[0], "question", "header"));
    }
    case "ExitPlanMode": return pick("plan", "");
    // Codex & ACP / Antigravity
    case "shell": case "exec_command": case "local_shell": case "终端": case "execute": case "run_command":
      return pickCmd(shellCommand(args) || field(args, "command", "CommandLine", "cmd", "description") || firstLine(input));
    case "read": case "read_file": case "view_file":
      return pickPath("read", field(args, "file_path", "filePath", "path", "Path", "AbsolutePath") || firstLine(input));
    case "edit": case "edit_file": case "replace_file_content": case "multi_replace_file_content": case "delete": case "move":
      return pickPath("edited", field(args, "file_path", "filePath", "path", "Path", "TargetFile") || firstLine(input));
    case "write": case "write_file": case "write_to_file":
      return pickPath("wrote", field(args, "file_path", "filePath", "path", "Path", "TargetFile") || firstLine(input));
    case "search": case "grep_search": case "find_by_name": {
      const searchPath = shortenPathForDisplay(field(args, "path", "Path", "SearchPath", "SearchDirectory", "glob"), cwd);
      return pick("searched", [field(args, "pattern", "Pattern", "query", "Query"), searchPath].filter(Boolean).join("  ") || firstLine(input));
    }
    case "fetch": case "read_url_content":
      return pick("fetched", field(args, "url", "Url") || firstLine(input));
    case "search_web":
      return pick("searchedWeb", field(args, "query", "Query") || firstLine(input));
    case "apply_patch": return pick("edited", patchFiles(args ? field(args, "input", "patch") : input, cwd) || firstLine(input));
    case "update_plan": return pick("plan", field(args, "explanation"));
    case "view_image": return pickPath("viewed", field(args, "path"));
    case "write_stdin": return pick("ran", field(args, "chars", "session_id"));
    default: {
      const mcp = /^mcp__(.+?)__(.+)$/u.exec(tool);
      if (mcp) return { verb: say.called, target: clip(`${mcp[1]} · ${mcp[2]}`) };
      // Anything else: its name, and the first plain value it was given.
      const first = args
        ? field(args, "CommandLine", "command", "cmd", "file_path", "filePath", "path", "Path", "query", "url")
          || Object.values(args).find((value): value is string => typeof value === "string" && value.trim() !== "")
          || ""
        : input;
      const verbText = firstLine(tool);
      const targetText = unwrapShellCommand(firstLine(first), cwd);
      // Avoid repeating the same command/path in both verb and target (e.g. ACP agents sending full command as title).
      if (verbText && targetText && (verbText === targetText || verbText.includes(targetText) || targetText.includes(verbText))) {
        const longest = targetText.length >= verbText.length ? targetText : verbText;
        return { verb: say.called, target: clip(unwrapShellCommand(longest, cwd)) };
      }
      if (verbText.length > 40) {
        return { verb: say.called, target: clip(unwrapShellCommand(verbText, cwd)) };
      }
      return { verb: verbText || say.called, target: clip(targetText) };
    }
  }
}

/** Extracts a clickable file target (if any) from a file-oriented tool call. */
export function toolFileTarget(
  name: string | undefined,
  input: string,
  cwd?: string,
): { absolutePath: string; displayPath: string; line?: number } | undefined {
  const category = toolCategory(name);
  if (category !== "read" && category !== "edited" && category !== "wrote" && category !== "viewed") return undefined;
  const args = parse(input);
  let rawPath = field(args, "file_path", "filePath", "path", "Path", "AbsolutePath", "TargetFile", "notebook_path");
  if (!rawPath && name === "apply_patch") {
    const patch = args ? field(args, "input", "patch") : input;
    const match = /^\*\*\* (?:Update|Add) File: (.+)$/mu.exec(patch);
    if (match) rawPath = match[1]!.trim();
  }
  if (!rawPath || rawPath.includes("\n") || rawPath.includes(",")) return undefined;
  const absolutePath = rawPath.startsWith("/")
    ? rawPath
    : cwd
      ? `${normalizeSlash(cwd)}/${rawPath.replace(/^\.\//u, "")}`
      : rawPath;
  const lineRaw = args?.StartLine ?? args?.start_line ?? args?.line ?? args?.offset;
  const line = typeof lineRaw === "number" && Number.isFinite(lineRaw) && lineRaw >= 1 ? Math.floor(lineRaw) : undefined;
  return {
    absolutePath,
    displayPath: shortenPathForDisplay(rawPath, cwd),
    ...(line !== undefined ? { line } : {}),
  };
}

/** Extracts inline diff data for file-edit/patch tool calls so expanded rows render colored diffs. */
export function toolInlineDiff(name: string | undefined, input: string, cwd?: string): InlineDiffInput | undefined {
  const args = parse(input);
  if (name === "apply_patch") {
    const patch = args ? field(args, "input", "patch") : input;
    return patch.trim() ? { path: patchFiles(patch, cwd) || undefined, patch } : undefined;
  }
  if (!args) return undefined;
  const filePath = shortenPathForDisplay(field(args, "file_path", "filePath", "path", "Path", "TargetFile"), cwd) || undefined;
  if (typeof args.patch === "string" && args.patch.trim()) {
    return { path: filePath, patch: args.patch };
  }
  if (typeof args.old_string === "string" || typeof args.new_string === "string") {
    return {
      path: filePath,
      oldText: typeof args.old_string === "string" ? args.old_string : "",
      newText: typeof args.new_string === "string" ? args.new_string : "",
    };
  }
  if (typeof args.TargetContent === "string" || typeof args.ReplacementContent === "string") {
    return {
      path: filePath,
      oldText: typeof args.TargetContent === "string" ? args.TargetContent : "",
      newText: typeof args.ReplacementContent === "string" ? args.ReplacementContent : "",
    };
  }
  return undefined;
}

/** Compact one-line summary for a collapsed ToolRunRow (Orca-style). */
export function summarizeToolRun(row: ToolRunRow, language: Language): string {
  const counts = new Map<ToolVerb, number>();
  for (const item of row.items) {
    if (item.kind !== "tool") continue;
    const cat = toolCategory(item.event.name);
    counts.set(cat, (counts.get(cat) ?? 0) + 1);
  }
  const zh = language === "zh-CN";
  const parts: string[] = [];
  const push = (cat: ToolVerb, zhUnit: string, enSingular: string, enPlural: string): void => {
    const n = counts.get(cat) ?? 0;
    if (!n) return;
    parts.push(zh ? `${verbs["zh-CN"][cat]} ${n} ${zhUnit}` : `${verbs.en[cat]} ${n} ${n === 1 ? enSingular : enPlural}`);
  };
  push("ran", "条命令", "command", "commands");
  push("read", "个文件", "file", "files");
  push("edited", "个文件", "file", "files");
  push("wrote", "个文件", "file", "files");
  push("searched", "次", "search", "searches");
  push("listed", "次", "dir", "dirs");
  push("fetched", "次", "page", "pages");
  push("searchedWeb", "次", "query", "queries");
  push("subagent", "次", "subagent", "subagents");
  const covered = new Set<ToolVerb>(["ran", "read", "edited", "wrote", "searched", "listed", "fetched", "searchedWeb", "subagent"]);
  let other = 0;
  for (const [cat, n] of counts) {
    if (!covered.has(cat)) other += n;
  }
  if (other > 0) {
    parts.push(zh ? `其他 ${other} 步` : `${other} other`);
  }
  const prefix = row.running
    ? (zh ? `正在执行 ${row.toolCount} 步` : `Running ${row.toolCount} steps`)
    : (zh ? `执行了 ${row.toolCount} 步` : `${row.toolCount} tool calls`);
  return parts.length > 0 ? `${prefix} · ${parts.slice(0, 3).join(" · ")}` : prefix;
}

/** A tool call's input as it reads best: a command as is, JSON laid out. */
export function toolInputText(name: string | undefined, input: string): string {
  const args = parse(input);
  if (!args) return input;
  if (name === "Bash" && typeof args.command === "string") return args.command;
  const command = shellCommand(args);
  if (command && (name === "shell" || name === "exec_command" || name === "local_shell" || name === "终端" || name === "execute" || name === "run_command")) return command;
  if (name === "apply_patch" && typeof args.input === "string") return args.input;
  return JSON.stringify(args, null, 2);
}
