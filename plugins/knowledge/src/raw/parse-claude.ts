// Claude Code transcripts: `~/.claude/projects/<encoded cwd>/<session id>.jsonl`, and a session's
// sub-agents at `<encoded cwd>/<session id>/subagents/agent-<id>.jsonl` (same line format).
//
// Kept: the user's words, the assistant's text, tool calls (name, Bash command, file path) and tool
// results (text, is_error, exit code). Dropped: api-request*, attachment, file-history-*, thinking,
// meta/compact-summary user lines, local-command caveats, permission/mode/cost bookkeeping.

import {
  exitCodeFrom, isObject, parseTimestamp, rememberTool, str,
  type LineResult, type ParseContext, type ParsedRecord, type WrittenFile,
} from "./parse-types";

/** Top-level types that are never kept, recognised from the start of the line without parsing it. */
const DROPPED_HEAD = /^\{"type":"(?:api-request[\w-]*|file-history-[\w-]*|attachment|queue-operation|last-prompt|atis-latch|mode|permission-mode|frame-link|pr-link|session-owner|cost-state|tools-used|artifact-[\w-]+|isolation-latch)"/u;
/** `{"parentUuid":…,"isSidechain":…,"attachment":{` — attachments put their payload first. */
const ATTACHMENT_HEAD = /^\{"parentUuid":(?:null|"[^"]*"),"isSidechain":(?:true|false),"attachment":\{/u;

const WRITE_TOOLS = new Set(["Write"]);
const EDIT_TOOLS = new Set(["Edit", "MultiEdit", "NotebookEdit"]);

export function claudeLineIsDropped(line: string): boolean {
  return DROPPED_HEAD.test(line) || ATTACHMENT_HEAD.test(line);
}

export function parseClaudeLine(line: string, lineNo: number, context: ParseContext): LineResult {
  if (claudeLineIsDropped(line)) return { records: [] };
  let value: unknown;
  try { value = JSON.parse(line); } catch { return { records: [] }; }
  if (!isObject(value)) return { records: [] };
  const cwd = str(value.cwd);
  if (cwd && /(?:^|[/\\])moshi-kb-cli-/u.test(cwd)) return { records: [], meta: { cwd, skip: true } };
  const type = str(value.type);

  if (type === "ai-title") {
    const title = str(value.aiTitle)?.trim();
    return { records: [], meta: title ? { title } : undefined };
  }
  if (type === "custom-title") {
    const title = str(value.customTitle)?.trim();
    return { records: [], meta: title ? { title, titleIsCustom: true } : undefined };
  }
  if (type !== "user" && type !== "assistant") return { records: [] };

  const meta = {
    agentSessionId: str(value.sessionId),
    cwd,
    gitBranch: str(value.gitBranch) || undefined,
  };
  const ts = parseTimestamp(value.timestamp, context);
  if (value.isMeta || value.isCompactSummary || value.isVisibleInTranscriptOnly || value.isApiErrorMessage) return { records: [], meta };
  const message = isObject(value.message) ? value.message : undefined;
  if (!message) return { records: [], meta };

  const records: ParsedRecord[] = [];
  const writes: WrittenFile[] = [];
  const push = (record: Omit<ParsedRecord, "line" | "part" | "ts">) => {
    records.push({ ts, line: lineNo, part: records.length, ...record });
  };

  if (type === "user") {
    const content = message.content;
    if (typeof content === "string") {
      const kept = userText(content);
      if (kept) push(kept);
    } else if (Array.isArray(content)) {
      const words: string[] = [];
      for (const block of content) {
        if (!isObject(block)) continue;
        if (block.type === "text" && typeof block.text === "string") words.push(block.text);
        else if (block.type === "image") words.push("[图片]");
        else if (block.type === "tool_result") {
          const text = toolResultText(block.content);
          const isError = block.is_error === true;
          const callId = str(block.tool_use_id);
          const tool = context.toolNames.get(callId ?? "");
          let exitCode = isError ? exitCodeFrom(text) : undefined;
          if (exitCode === undefined && !isError && tool === "Bash" && isObject(value.toolUseResult) && value.toolUseResult.interrupted === false) exitCode = 0;
          push({ role: "tool_result", text, tool, callId, isError: isError || undefined, exitCode, long: true });
        }
      }
      const joined = words.join("\n").trim();
      if (joined) {
        const kept = userText(joined);
        if (kept) records.splice(0, 0, { ts, line: lineNo, part: 0, ...kept });
        for (let index = 0; index < records.length; index += 1) records[index].part = index;
      }
    }
    return { records, meta };
  }

  // assistant
  const content = message.content;
  if (typeof content === "string") {
    if (content.trim()) push({ role: "assistant", text: content });
    return { records, meta };
  }
  if (!Array.isArray(content)) return { records, meta };
  for (const block of content) {
    if (!isObject(block)) continue;
    if (block.type === "text" && typeof block.text === "string" && block.text.trim()) push({ role: "assistant", text: block.text });
    else if (block.type === "tool_use") {
      const name = str(block.name) ?? "tool";
      const callId = str(block.id);
      rememberTool(context, callId, name);
      const input = isObject(block.input) ? block.input : {};
      const path = str(input.file_path) ?? str(input.notebook_path) ?? str(input.path);
      const command = str(input.command);
      let text: string;
      if (WRITE_TOOLS.has(name)) {
        const body = str(input.content) ?? "";
        text = body;
        if (path) writes.push({ path, content: body, ts });
      } else if (EDIT_TOOLS.has(name)) {
        text = name === "Edit" ? `${str(input.old_string) ?? ""}\n→\n${str(input.new_string) ?? ""}` : JSON.stringify(input);
        if (path) writes.push({ path, ts });
      } else if (command !== undefined) {
        text = str(input.description) ?? "";
      } else if (name === "Agent" || name === "Task") {
        text = [str(input.description), str(input.prompt)].filter(Boolean).join("\n");
      } else {
        text = Object.keys(input).length ? JSON.stringify(input) : "";
      }
      push({ role: "tool_call", text, tool: name, callId, command, path, long: true });
    }
  }
  return { records, meta, writes: writes.length ? writes : undefined };
}

/** A user line's own text: commands and notifications Claude injects become `system`, caveats go. */
function userText(text: string): Omit<ParsedRecord, "line" | "part" | "ts"> | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (/^<local-command-caveat>/u.test(trimmed)) return undefined;
  if (/^<(?:task-notification|command-name|command-message|local-command-stdout|local-command-stderr|system-reminder|bash-input|bash-stdout|bash-stderr|user-memory-input)\b/u.test(trimmed)) {
    return { role: "system", text: trimmed, long: true };
  }
  return { role: "user", text: trimmed };
}

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!isObject(block)) continue;
    if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
    else if (block.type === "image") parts.push("[图片]");
    else if (block.type === "tool_reference" && typeof block.tool_name === "string") parts.push(`[工具 ${block.tool_name}]`);
  }
  return parts.join("\n");
}
