import type { AgentEvent } from "./agent-backend";
import { summarizeToolCall } from "./tool-summary";

const codexTools = new Set(["commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall", "webSearch", "imageView", "imageGeneration", "collabAgentToolCall"]);

/** Maps Codex app-server notifications to Moshi's provider-neutral runtime stream. */
export function codexRuntimeEvent(method: string, params: Record<string, any>): AgentEvent | undefined {
  if (method === "turn/started") return { source: "codex", type: "turn_started", title: "Codex 开始处理", data: ids(params) };
  if (method === "turn/completed") return { source: "codex", type: "turn_completed", title: "Codex 本轮完成", data: ids(params) };
  if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval" || method === "item/permissions/requestApproval") {
    const item = { ...params, id: params.itemId, type: method.split("/")[1] };
    const tool = codexTool(item);
    const summary = codexSummary(item, tool);
    return { source: "codex", type: "approval_requested", title: "等待批准", detail: summary.summary,
      data: { ...ids(params), callId: params.itemId, tool, ...summary, kind: "approval", status: "pending_approval" } };
  }
  if (method === "item/tool/requestUserInput") {
    return { source: "codex", type: "question", title: "Codex 等待回答", detail: codexDetail(params), data: ids(params) };
  }
  if (method === "item/reasoning/summaryTextDelta") {
    if (typeof params.delta !== "string" || !params.delta) return undefined;
    return { source: "codex", type: "reasoning", title: "思考摘要", detail: params.delta.slice(0, 1_000),
      data: { ...ids(params), callId: params.itemId, kind: "reasoning", status: "running" } };
  }
  if (method === "item/started" || method === "item/completed") {
    const item = params.item ?? {};
    const completed = method === "item/completed";
    if (item.type === "agentMessage") {
      if (completed && item.phase === "commentary") {
        const text = visibleText(item.text ?? item.content);
        if (text) {
          return {
            source: "codex",
            type: "message",
            title: "过程播报",
            detail: text,
            data: { ...ids(params), phase: "commentary", kind: "status" },
          };
        }
      }
      return undefined;
    }
    if (item.type === "userMessage") return undefined;
    if (item.type === "reasoning") {
      return { source: "codex", type: "reasoning", title: "思考摘要", detail: visibleText(item.summary ?? item.summaryText ?? item.text) ?? (completed ? "思考完成" : "正在思考"),
        data: { ...ids(params), callId: item.id, kind: "reasoning", status: completed ? "done" : "running" } };
    }
    // Plans, review markers, and context compaction are not tool calls either.
    if (!codexTools.has(item.type) && !/ToolCall$/u.test(String(item.type ?? ""))) return undefined;
    const tool = codexTool(item);
    const summary = codexSummary(item, tool);
    const failed = item.status === "failed" || item.status === "declined" || item.error != null || typeof item.exitCode === "number" && item.exitCode !== 0;
    const output = visibleText(item.aggregatedOutput ?? item.output ?? item.result ?? item.error);
    return {
      source: "codex", type: completed ? "tool_completed" : "tool_started", title: codexItemTitle(item, completed), detail: summary.summary,
      data: { ...ids(params), itemId: item.id, itemType: item.type, callId: item.id, tool, ...summary, kind: "tool", status: completed ? failed ? "failed" : "done" : "running", ...(output ? { output } : {}) },
    };
  }
  if (method === "error") return { source: "codex", type: "error", title: "Codex 错误", detail: codexDetail(params), data: ids(params) };
  return undefined;
}

const CLAUDE_SANDBOX_CWD_LINE = /(?:^|\n)[^\n]*operation not permitted:\s+\S*\/claude-[^/\s]*\/cwd-[A-Za-z0-9_-]+[^\n]*(?=\n|$)/giu;
const CLAUDE_SANDBOX_CWD_LINE_ALT = /(?:^|\n)[^\n]*\/claude-[^/\s]*\/cwd-[A-Za-z0-9_-]+[^\n]*operation not permitted[^\n]*(?=\n|$)/giu;
const LIKELY_REAL_CMD_ERROR = /(?:Moshi 只读模式拦截|Moshi 硬底线拦截|command not found|No such file or directory|Permission denied|not a git repository|HTTP\s+[45]\d\d|parse error:|^(?:gh|git|jq|rg|grep|find|ls|cat|head|tail|sort|wc|docker|error|fatal):)/imu;

/**
 * In Claude read-only sandbox (`denyWrite: ["/"]`), Claude's Bash wrapper tries to save pwd to
 * `/tmp/claude-<uid>/cwd-*` after every command and reports `Exit code 1` even when the command
 * succeeded. Recognize that wrapper-only artifact without masking real command failures.
 */
function isClaudeReadOnlyCwdNoise(output: string | undefined): boolean {
  if (!output) return false;
  if (!CLAUDE_SANDBOX_CWD_LINE.test(output) && !CLAUDE_SANDBOX_CWD_LINE_ALT.test(output)) return false;
  CLAUDE_SANDBOX_CWD_LINE.lastIndex = 0;
  CLAUDE_SANDBOX_CWD_LINE_ALT.lastIndex = 0;
  // A non-1 exit code comes from the user command itself, not the trailing cwd write.
  if (/\bExit code\s+(?!1\b)\d+/iu.test(output)) return false;
  const cleaned = output
    .replace(/^Exit code\s+1\s*(?:\n|$)/iu, "")
    .replace(CLAUDE_SANDBOX_CWD_LINE, "")
    .replace(CLAUDE_SANDBOX_CWD_LINE_ALT, "")
    .trim();
  if (!cleaned) return true;
  return !LIKELY_REAL_CMD_ERROR.test(cleaned);
}

/** All content blocks matter: one SDK message can contain reasoning and several tool calls. */
export function claudeRuntimeEvents(message: Record<string, any>, options: { readOnly?: boolean } = {}): AgentEvent[] {
  const type = String(message.type ?? "");
  // CLI initialization can finish even when the first turn never starts.
  if (type === "system" && message.subtype === "init") return [];
  if (type === "result") return [{
    source: "claude", type: message.is_error ? "error" : "turn_completed", title: message.is_error ? "Claude 执行失败" : "Claude 本轮完成",
    detail: typeof message.result === "string" ? message.result.slice(0, 1_000) : undefined, data: claudeIds(message),
  }];
  if (type === "tool_progress") {
    const tool = typeof message.tool_name === "string" ? message.tool_name : "Claude 工具";
    return [{ source: "claude", type: "tool_started", title: tool,
      detail: typeof message.elapsed_time_seconds === "number" ? `已运行 ${Math.round(message.elapsed_time_seconds)} 秒` : undefined,
      data: { ...claudeIds(message), callId: message.tool_use_id, tool, kind: "tool", status: "running" },
    }];
  }
  const events: AgentEvent[] = [];
  const content = Array.isArray(message.message?.content) ? message.message.content : [];
  for (const [index, block] of content.entries()) {
    if (!block || typeof block !== "object") continue;
    if (type === "assistant" && block.type === "thinking") {
      // Redacted thinking has no displayable text; do not surface its encrypted payload.
      if (typeof block.thinking !== "string" || !block.thinking.trim()) continue;
      events.push({ source: "claude", type: "reasoning", title: "思考摘要", detail: block.thinking.slice(0, 1_000),
        data: { ...claudeIds(message), callId: block.id || `${message.message?.id ?? message.uuid ?? "claude"}:reasoning:${index}`, kind: "reasoning", status: "done" } });
    } else if (type === "assistant" && block.type === "tool_use") {
      const tool = String(block.name ?? "Claude 工具");
      const summary = summarizeToolCall({ tool, detail: compact(block.input) });
      events.push({ source: "claude", type: "tool_started", title: tool, detail: summary.summary,
        data: { ...claudeIds(message), toolUseId: block.id, callId: block.id, tool, ...summary, kind: "tool", status: "running" } });
    } else if (type === "assistant" && block.type === "text" && typeof block.text === "string" && block.text.trim()) {
      events.push({ source: "claude", type: "message", title: "Claude 回复", detail: block.text.slice(0, 1_000), data: claudeIds(message) });
    } else if (type === "user" && block.type === "tool_result") {
      const rawOutput = rawVisibleText(block.content);
      const output = rawOutput ? rawOutput.slice(0, 1_000) : undefined;
      const sandboxCwdNoise = Boolean(options.readOnly && block.is_error && isClaudeReadOnlyCwdNoise(rawOutput));
      const isError = Boolean(block.is_error) && !sandboxCwdNoise;
      events.push({ source: "claude", type: "tool_completed", title: isError ? "Claude 工具失败" : "Claude 工具完成", detail: output,
        data: { ...claudeIds(message), callId: block.tool_use_id, toolUseId: block.tool_use_id, isError, ...(sandboxCwdNoise ? { sandboxCwdWarning: true } : {}), kind: "tool", status: isError ? "failed" : "done", output } });
    }
  }
  // Older SDK messages expose only tool_use_result; avoid duplicating modern tool_result blocks.
  if (type === "user" && message.tool_use_result && !events.length) {
    const output = visibleText(message.tool_use_result) ?? compact(message.tool_use_result)?.slice(0, 1_000);
    events.push({ source: "claude", type: "tool_completed", title: "Claude 工具完成", detail: output,
      data: { ...claudeIds(message), callId: message.tool_use_id ?? message.parent_tool_use_id, kind: "tool", status: "done", output } });
  }
  return events;
}

/** Compatibility for consumers that still expect a single event. */
export function claudeRuntimeEvent(message: Record<string, any>, options: { readOnly?: boolean } = {}): AgentEvent | undefined {
  return claudeRuntimeEvents(message, options)[0];
}

function ids(params: Record<string, any>): Record<string, unknown> {
  return Object.fromEntries([["threadId", params.threadId], ["turnId", params.turn?.id ?? params.turnId], ["itemId", params.item?.id ?? params.itemId]].filter(([, value]) => typeof value === "string"));
}

function claudeIds(message: Record<string, any>): Record<string, unknown> {
  return Object.fromEntries([["sessionId", message.session_id], ["uuid", message.uuid], ["parentToolUseId", message.parent_tool_use_id]].filter(([, value]) => typeof value === "string"));
}

function codexTool(item: Record<string, any>): string {
  return String(item.tool ?? item.name ?? item.type ?? "工具");
}

function codexSummary(item: Record<string, any>, tool: string): ReturnType<typeof summarizeToolCall> {
  return summarizeToolCall({ tool,
    ...(typeof item.command === "string" ? { command: item.command } : {}),
    filePath: item.changes?.[0]?.path,
    query: typeof item.query === "string" ? item.query : item.action?.query,
    detail: compact(item.arguments ?? item.input ?? (item.command ? { command: item.command } : item.changes ?? item.reason)),
  });
}

function codexItemTitle(item: Record<string, any>, completed: boolean): string {
  const prefix = completed ? "完成" : "正在";
  if (item.type === "commandExecution") return `${prefix}运行命令`;
  if (item.type === "fileChange") return `${prefix}修改文件`;
  if (item.type === "webSearch") return `${prefix}搜索资料`;
  if (item.type === "mcpToolCall") return `${prefix}使用 ${item.server === "cua_repl" ? "Computer Use" : String(item.server ?? "工具")}`;
  return `${prefix}调用 ${codexTool(item)}`;
}

function codexDetail(value: Record<string, any>): string | undefined {
  const detail = value.command ?? value.reason ?? value.message ?? value.networkApprovalContext?.host;
  return detail === undefined ? undefined : String(detail).slice(0, 1_000);
}

function rawVisibleText(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() ? value : undefined;
  if (Array.isArray(value)) return value.map((block) => rawVisibleText(block)).filter(Boolean).join("\n") || undefined;
  if (value && typeof value === "object") {
    const block = value as Record<string, unknown>;
    return rawVisibleText(block.text ?? block.content);
  }
  return undefined;
}

/** Only visible textual blocks are included; images and encrypted/redacted payloads are skipped. */
function visibleText(value: unknown): string | undefined {
  const raw = rawVisibleText(value);
  return raw ? raw.slice(0, 1_000) : undefined;
}

function compact(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string") return value;
  try { return JSON.stringify(value); } catch { return String(value); }
}
