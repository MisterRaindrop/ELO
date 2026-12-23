// Codex rollouts: `~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl`.
//
// Kept: `response_item` messages from the user and the assistant, tool calls (`function_call`,
// `custom_tool_call`, `local_shell_call`) and their outputs. Dropped: reasoning, token counts,
// event_msg (duplicates of the response items), turn_context/world_state (but their cwd is used),
// developer messages and the context Codex injects as user messages (environment, AGENTS.md…).
//
// Sub-agent rollouts (`session_meta.source.subagent`) belong to their parent thread; the guardian
// (Codex's approval reviewer) is bookkeeping, not work, and is skipped.

import {
  exitCodeFrom, isObject, parseTimestamp, rememberTool, str,
  type LineResult, type ParseContext, type ParsedRecord, type SessionMetaUpdate, type WrittenFile,
} from "./parse-types";

const DROPPED_HEAD = /^\{"timestamp":"[^"]*",(?:"ordinal":\d+,)?"type":"(?:event_msg|world_state|token_usage_record|compacted|realtime_item)"|^\{"timestamp":"[^"]*",(?:"ordinal":\d+,)?"type":"response_item","payload":\{"type":"(?:reasoning|additional_tools|compaction|configuration_update)"/u;

/** User messages Codex writes itself: dropped, they are context, not the user's words. */
const INJECTED = /^(?:<environment_context>|<user_instructions>|<permissions instructions>|<collaboration_mode>|<apps_instructions>|<skills_instructions>|<plugins_instructions>|<INSTRUCTIONS>|# AGENTS\.md instructions|<heartbeat\b)/u;

const SHELL_TOOLS = new Set(["shell", "container.exec", "exec_command", "local_shell", "shell_command", "unified_exec"]);

export function codexLineIsDropped(line: string): boolean {
  return DROPPED_HEAD.test(line);
}

export function parseCodexLine(line: string, lineNo: number, context: ParseContext): LineResult {
  if (codexLineIsDropped(line)) return { records: [] };
  let value: unknown;
  try { value = JSON.parse(line); } catch { return { records: [] }; }
  if (!isObject(value)) return { records: [] };
  const payload = isObject(value.payload) ? value.payload : {};
  const type = str(value.type);
  const cwd = str(payload.cwd);
  const skip = cwd && /(?:^|[/\\])moshi-kb-cli-/u.test(cwd) ? true : undefined;

  if (type === "session_meta") {
    parseTimestamp(value.timestamp ?? payload.timestamp, context);
    const meta: SessionMetaUpdate = { agentSessionId: str(payload.id), cwd };
    if (skip) meta.skip = true;
    const git = isObject(payload.git) ? payload.git : undefined;
    if (git) {
      meta.remoteUrl = str(git.repository_url) || undefined;
      meta.gitBranch = str(git.branch) || undefined;
    }
    const source = isObject(payload.source) ? payload.source : undefined;
    const subagent = source && isObject(source.subagent) ? source.subagent : source && typeof source.subagent === "string" ? { other: source.subagent } : undefined;
    if (subagent) {
      if (str(subagent.other) === "guardian" || "guardian" in subagent) meta.skip = true;
      const parent = str(payload.parent_thread_id) ?? (isObject(subagent.thread_spawn) ? str(subagent.thread_spawn.parent_thread_id) : undefined);
      if (parent) meta.parentSessionId = parent;
    }
    return { records: [], meta };
  }
  if (type === "turn_context") {
    return { records: [], meta: cwd ? (skip ? { cwd, skip } : { cwd }) : undefined };
  }
  if (type !== "response_item") return { records: [] };

  const ts = parseTimestamp(value.timestamp, context);
  const records: ParsedRecord[] = [];
  const writes: WrittenFile[] = [];
  const push = (record: Omit<ParsedRecord, "line" | "part" | "ts">) => {
    records.push({ ts, line: lineNo, part: records.length, ...record });
  };
  const itemType = str(payload.type);

  if (itemType === "message") {
    const role = str(payload.role);
    if (role !== "user" && role !== "assistant") return { records };
    const text = messageText(payload.content).trim();
    if (!text) return { records };
    if (role === "assistant") push({ role: "assistant", text });
    else if (INJECTED.test(text)) return { records };
    else if (/^<[a-z_][\w-]*[\s>]/u.test(text)) push({ role: "system", text, long: true });
    else push({ role: "user", text });
    return { records };
  }

  if (itemType === "function_call" || itemType === "custom_tool_call" || itemType === "local_shell_call") {
    const name = str(payload.name) ?? (itemType === "local_shell_call" ? "local_shell" : "tool");
    const callId = str(payload.call_id) ?? str(payload.id);
    rememberTool(context, callId, name);
    let command: string | undefined;
    let path: string | undefined;
    let text = "";
    if (itemType === "local_shell_call") {
      const action = isObject(payload.action) ? payload.action : {};
      command = shellCommand(action.command);
    } else if (itemType === "function_call") {
      const raw = str(payload.arguments) ?? "";
      let args: Record<string, unknown> = {};
      try { const parsed = JSON.parse(raw); if (isObject(parsed)) args = parsed; } catch { /* not JSON */ }
      if (SHELL_TOOLS.has(name) || "cmd" in args || Array.isArray(args.command)) command = shellCommand(args.command) ?? str(args.cmd);
      path = str(args.path) ?? str(args.file_path);
      if (!command) text = raw;
      const patch = str(args.input) ?? str(args.patch);
      if (name === "apply_patch" && patch) path = collectPatch(patch, writes, ts) ?? path;
    } else {
      const input = str(payload.input) ?? "";
      text = input;
      if (input.includes("*** Begin Patch")) path = collectPatch(unescapeIfQuoted(input), writes, ts);
      const commands = execCommands(input);
      if (commands.length) command = commands.join("\n");
    }
    push({ role: "tool_call", text, tool: name, callId, command, path, long: true });
    return { records, writes: writes.length ? writes : undefined };
  }

  if (itemType === "function_call_output" || itemType === "custom_tool_call_output" || itemType === "local_shell_call_output") {
    const callId = str(payload.call_id);
    const tool = context.toolNames.get(callId ?? "");
    let text = outputText(payload.output);
    let exitCode: number | undefined;
    // Older Codex: {"output": "...", "metadata": {"exit_code": 0, ...}}
    if (text.startsWith("{")) {
      try {
        const parsed = JSON.parse(text);
        if (isObject(parsed) && typeof parsed.output === "string") {
          text = parsed.output;
          const metadata = isObject(parsed.metadata) ? parsed.metadata : {};
          if (typeof metadata.exit_code === "number") exitCode = metadata.exit_code;
        }
      } catch { /* plain text */ }
    }
    exitCode ??= exitCodeFrom(text);
    const isError = exitCode !== undefined ? exitCode !== 0 : /^Script failed\b/u.test(text) || undefined;
    push({ role: "tool_result", text, tool, callId, exitCode, isError: isError || undefined, long: true });
    return { records };
  }
  return { records };
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!isObject(block)) continue;
    if ((block.type === "input_text" || block.type === "output_text" || block.type === "text") && typeof block.text === "string") parts.push(block.text);
    else if (block.type === "input_image") parts.push("[图片]");
  }
  return parts.join("\n");
}

function outputText(output: unknown): string {
  if (typeof output === "string") return output;
  if (Array.isArray(output)) return messageText(output);
  if (isObject(output)) {
    if (typeof output.content === "string") return output.content;
    if (typeof output.output === "string") return output.output;
    return JSON.stringify(output);
  }
  return "";
}

/** `["bash","-lc","make test"]` → `make test`; other arrays are joined. */
function shellCommand(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (!Array.isArray(value) || !value.every((part) => typeof part === "string")) return undefined;
  const parts = value as string[];
  if (parts.length >= 3 && /(?:^|\/)(?:ba|z|da)?sh$/u.test(parts[0]) && /^-\w*c$/u.test(parts[1])) return parts.slice(2).join(" ");
  return parts.join(" ");
}

/** Shell commands inside a Codex `exec` script: `tools.exec_command({cmd:"…"})`. */
function execCommands(input: string): string[] {
  const found: string[] = [];
  const pattern = /exec_command\(\s*\{\s*"?cmd"?\s*:\s*("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`)/gu;
  for (const match of input.matchAll(pattern)) {
    const literal = match[1];
    if (literal.startsWith("\"")) {
      try { found.push(JSON.parse(literal)); continue; } catch { /* fall through */ }
    }
    found.push(literal.slice(1, -1));
    if (found.length >= 20) break;
  }
  return found;
}

/** A patch embedded in a JS string literal has `\n` escapes; turn them into lines. */
function unescapeIfQuoted(input: string): string {
  if (input.includes("*** Begin Patch\n")) return input;
  return input.replace(/\\n/gu, "\n").replace(/\\"/gu, "\"").replace(/\\\\/gu, "\\");
}

/** Files an apply_patch touches; an added file's whole content is kept. Returns the first path. */
function collectPatch(patch: string, writes: WrittenFile[], ts: number): string | undefined {
  let first: string | undefined;
  const lines = patch.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/u.exec(lines[index]);
    if (!header) continue;
    const path = header[2].trim().replace(/["',;)]+$/u, "");
    first ??= path;
    if (header[1] === "Delete") continue;
    if (header[1] === "Add") {
      const body: string[] = [];
      for (let next = index + 1; next < lines.length && !lines[next].startsWith("*** "); next += 1) {
        if (lines[next].startsWith("+")) body.push(lines[next].slice(1));
      }
      writes.push({ path, content: body.join("\n") + (body.length ? "\n" : ""), ts });
    } else {
      writes.push({ path, ts });
    }
  }
  return first;
}
