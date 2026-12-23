import type { Language } from "../../../../shared/contracts";
import {
  agentBackendLabel,
  terminalExecutionStates,
  type AgentActivity,
  type ApprovalRecord,
  type ExecutionRecord,
  type ExecutionState,
} from "../../../../shared/execution-contracts";
import { activeLanguage } from "../../locale";

export interface ProjectedToolRow {
  id: string;
  tool: string;
  summary: string;
  rawDetail: string;
  status: "pending_approval" | "running" | "done" | "failed" | "cancelled";
  approval?: {
    id: string;
    command: string;
    canAlwaysAllow?: boolean;
    decision?: "approved_once" | "approved_always" | "denied" | "auto_approved";
  };
  output?: string;
}

export interface ProjectedBotTurn {
  id: string;
  botName?: string;
  agentLabel: string;
  header: string;
  state: ExecutionState;
  reasoning?: { active: boolean; text: string };
  tools: ProjectedToolRow[];
  completedCount: number;
  approvalCount: number;
  isRunning: boolean;
  isWaitingApproval: boolean;
  statusText: string;
}

const legacyReasoning = /^(?:正在处理|完成处理)\s+reasoning$/iu;
const finishedToolStates = new Set<ProjectedToolRow["status"]>(["done", "failed", "cancelled"]);
const toolEvents = new Set([
  "PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest",
  "tool_started", "tool_completed", "tool_failed", "tool_cancelled",
  "approval_requested", "approval_resolved", "blocked",
]);

function turnHeader(botName: string | undefined, agentLabel: string, target: string): string {
  const parts = target.trim().split(/\s*[·•|]\s*/u).filter(Boolean);
  // A target can already carry the catalog label, including a suffix such as (AGY) or Code.
  // Keep that richer label, but remove repeated leading copies of the same agent.
  while (parts.length > 1 && parts[0].toLowerCase() === agentLabel.toLowerCase()
    && startsWithLabel(parts[1], agentLabel)) parts.shift();
  if (!parts[0] || !startsWithLabel(parts[0], agentLabel)) parts.unshift(agentLabel);
  else parts[0] = agentLabel + parts[0].slice(agentLabel.length);
  return [botName?.trim(), ...parts].filter(Boolean).join(" · ");
}

function startsWithLabel(value: string, label: string): boolean {
  if (!value.toLowerCase().startsWith(label.toLowerCase())) return false;
  return value.length === label.length || /^[\s(（]/u.test(value.slice(label.length));
}

function genericDetail(value: string, tool: string): boolean {
  if (!value) return true;
  if (/^(?:已允许|已拒绝|自动允许|等待批准|工具调用完成|正在调用工具|Allowed|Denied|Auto-allowed|Waiting for approval|Tool completed|Calling tool)$/iu.test(value)) return true;
  const name = /^(?:正在处理|完成处理|正在调用工具|工具调用完成|等待批准)\s+(.+)$/u.exec(value)?.[1];
  return name === tool || name === "工具" || name === "Tool";
}

function commandText(value: string, tool: string): string {
  let text = value.trim();
  for (const separator of [" · ", ": ", "："]) {
    if (text.startsWith(tool + separator)) text = text.slice(tool.length + separator.length).trim();
  }
  text = text.replace(/^(?:\/(?:usr\/)?bin\/)?(?:zsh|bash)\s+-(?:lc|cl)\s+/u, "");
  if ((text.startsWith("'") && text.endsWith("'")) || (text.startsWith('"') && text.endsWith('"'))) text = text.slice(1, -1);
  return text.trim();
}

/** Display only: retain the original command verbatim in the drawer. */
function summaryText(value: string, tool: string): string {
  const text = commandText(value, tool).replace(/\s+/gu, " ");
  return text.length > 140 ? `${text.slice(0, 139)}…` : text;
}

function toolName(activity: AgentActivity): string | undefined {
  if (activity.tool?.trim()) return activity.tool.trim();
  const detail = activity.detail?.trim() ?? "";
  const named = /^([\w.-]+)\s*[·:：]\s*/u.exec(detail)?.[1];
  if (named) return named;
  const legacyName = /^(?:正在处理|完成处理)\s+([\w.-]+)$/u.exec(detail)?.[1];
  if (legacyName) return legacyName;
  if (/^(?:\/(?:usr\/)?bin\/)?(?:zsh|bash)\s+-/u.test(detail)) return "Shell";
  return undefined;
}

function activityStatus(activity: AgentActivity): ProjectedToolRow["status"] {
  if (activity.approvalDecision === "denied") return "cancelled";
  if (activity.event === "approval_resolved" && activity.approvalDecision) return "running";
  if (activity.status) return activity.status;
  if (["PostToolUseFailure", "tool_failed", "error", "blocked"].includes(activity.event) || activity.kind === "error") return "failed";
  if (activity.event === "tool_cancelled") return "cancelled";
  if (["PostToolUse", "tool_completed"].includes(activity.event)) return "done";
  if (activity.approvalDecision || activity.event === "approval_resolved") return "running";
  if (["PermissionRequest", "approval_requested"].includes(activity.event) || activity.kind === "approval") return "pending_approval";
  return "running";
}

interface WorkingTool {
  row: ProjectedToolRow;
  details: Set<string>;
  hasSummary: boolean;
}

/** A pure, ordered view of one execution; lifecycle events update a stable tool row. */
export function projectBotTurn(input: {
  execution: ExecutionRecord;
  botName?: string;
  pendingApprovals?: readonly ApprovalRecord[];
  language?: Language;
}): ProjectedBotTurn {
  const { execution, botName, pendingApprovals = [], language } = input;
  const en = activeLanguage(language) === "en";
  const defaultToolName = en ? "Tool" : "工具";
  const terminal = terminalExecutionStates.includes(execution.state);
  const agentLabel = execution.agent ? agentBackendLabel(execution.agent) : "Agent";
  const working: WorkingTool[] = [];
  const byCall = new Map<string, WorkingTool>();
  const approvalIds = new Set<string>();
  const reasoningTexts: string[] = [];
  let hasReasoning = false;
  let reasoningActive = false;

  // Do not sort or mutate the persisted array in place.
  const activities = [...(execution.activities ?? [])].sort((a, b) => a.seq - b.seq);
  for (const [index, activity] of activities.entries()) {
    const detail = activity.detail?.trim() ?? "";
    if (activity.kind === "reasoning" || activity.event === "reasoning" || legacyReasoning.test(detail)) {
      hasReasoning = true;
      reasoningActive = !finishedToolStates.has(activityStatus(activity)) && !/^完成处理\s/iu.test(detail);
      const text = [activity.output, activity.summary, detail]
        .map((value) => value?.trim()).find((value) => value && !legacyReasoning.test(value));
      if (text && !reasoningTexts.includes(text)) {
        // Cumulative streaming summaries replace their prefix rather than repeating it.
        const previous = reasoningTexts.at(-1);
        if (previous && text.startsWith(previous)) reasoningTexts[reasoningTexts.length - 1] = text;
        else reasoningTexts.push(text);
      }
      continue;
    }
    if (activity.kind === "status") continue;
    if (activity.kind !== "tool" && activity.kind !== "approval" && !toolEvents.has(activity.event)
      && !(activity.kind === "error" && (activity.callId || activity.tool))) continue;

    reasoningActive = false;
    let item = activity.callId ? byCall.get(activity.callId) : undefined;
    if (!item) {
      const tool = toolName(activity) ?? defaultToolName;
      item = {
        row: { id: activity.callId ?? `${execution.id}:activity:${activity.seq}:${index}`, tool, summary: tool, rawDetail: "", status: activityStatus(activity) },
        details: new Set(), hasSummary: false,
      };
      working.push(item);
      if (activity.callId) byCall.set(activity.callId, item);
    }
    const { row } = item;
    row.tool = toolName(activity) ?? row.tool;
    const nextStatus = activityStatus(activity);
    // Late receipts must not turn a completed/failed call back into a running call.
    if (!finishedToolStates.has(row.status) || finishedToolStates.has(nextStatus)) row.status = nextStatus;
    const explicitSummary = activity.summary?.trim();
    if (explicitSummary && !genericDetail(explicitSummary, row.tool)) {
      row.summary = summaryText(explicitSummary, row.tool);
      item.hasSummary = true;
    } else if (!item.hasSummary && !genericDetail(detail, row.tool)) {
      row.summary = summaryText(detail, row.tool);
      item.hasSummary = true;
    } else if (!item.hasSummary) row.summary = row.tool;
    if (detail && !genericDetail(detail, row.tool)) item.details.add(activity.detail!);
    row.rawDetail = [...item.details].join("\n\n");
    if (activity.output !== undefined) row.output = activity.output;
    if (activity.approvalId || activity.approvalDecision) {
      const id = activity.approvalId ?? row.approval?.id ?? row.id;
      approvalIds.add(id);
      const previous = row.approval?.id === id ? row.approval : undefined;
      row.approval = {
        id, command: row.rawDetail || previous?.command || "",
        ...(previous?.canAlwaysAllow ? { canAlwaysAllow: true } : {}),
        ...(activity.approvalDecision || previous?.decision ? { decision: activity.approvalDecision ?? previous?.decision } : {}),
      };
    }
  }

  // ApprovalRecord has no callId: prefer its explicit activity link. Command fallback
  // is safe only when it identifies exactly one row; never merge legacy events by text.
  for (const approval of pendingApprovals) {
    if (terminal || approval.executionId !== execution.id || approval.decision) continue;
    let item = working.find(({ row }) => row.approval?.id === approval.id);
    if (item?.row.approval?.decision) continue;
    if (!item) {
      const command = commandText(approval.command, defaultToolName);
      const matches = working.filter(({ row, details }) => !row.approval && (
        details.has(approval.command) || [...details].some((detail) => commandText(detail, row.tool) === command)
      ));
      if (matches.length === 1) item = matches[0];
    }
    if (item && finishedToolStates.has(item.row.status)) continue;
    if (!item) {
      item = {
        row: { id: `${execution.id}:approval:${approval.id}`, tool: defaultToolName, summary: summaryText(approval.command, defaultToolName) || (en ? "Waiting for approval" : "等待批准"), rawDetail: approval.command, status: "pending_approval" },
        details: new Set([approval.command]), hasSummary: true,
      };
      working.push(item);
    }
    item.row.status = "pending_approval";
    approvalIds.add(approval.id);
    item.row.approval = {
      id: approval.id, command: approval.command,
      // Preserve an explicitly supplied capability; never infer it from the backend.
      ...("canAlwaysAllow" in approval && approval.canAlwaysAllow === true ? { canAlwaysAllow: true } : {}),
    };
    if (approval.command) item.details.add(approval.command);
    item.row.rawDetail = [...item.details].join("\n\n");
    if (!item.hasSummary) item.row.summary = summaryText(approval.command, item.row.tool) || item.row.tool;
  }

  const tools = working.map(({ row }) => row);
  const completedCount = tools.filter((row) => row.status === "done").length;
  const approvalCount = new Set([...approvalIds, ...tools.filter((row) => row.approval || row.status === "pending_approval")
    .map((row) => row.approval?.id ?? row.id)]).size;
  const isWaitingApproval = !terminal && (execution.state === "waiting_approval"
    || tools.some((row) => row.status === "pending_approval" && !row.approval?.decision));
  const isRunning = !terminal && !isWaitingApproval && ["understanding", "running", "reconnecting", "verifying"].includes(execution.state);
  const stateTexts: Partial<Record<ExecutionState, string>> = en
    ? { queued: "Queued", understanding: "Understanding task…", running: "Working…", waiting_user: "Waiting for your reply", reconnecting: "Reconnecting…", verifying: "Verifying…", failed: "Failed", cancelled: "Cancelled" }
    : { queued: "排队中", understanding: "正在理解任务…", running: "正在处理…", waiting_user: "等待你的回复", reconnecting: "正在重新连接…", verifying: "正在验证…", failed: "执行失败", cancelled: "已取消" };
  const statusText = isWaitingApproval ? (en ? "Waiting for approval" : "等待批准")
    : execution.state === "done"
      ? (en
        ? `Completed ${completedCount} ${completedCount === 1 ? "action" : "actions"}${approvalCount ? ` · ${approvalCount} ${approvalCount === 1 ? "approval" : "approvals"}` : ""}`
        : `已完成 ${completedCount} 项操作${approvalCount ? ` · ${approvalCount} 次批准` : ""}`)
      : stateTexts[execution.state] ?? (en ? "Working…" : "正在处理…");

  return {
    id: execution.id, ...(botName?.trim() ? { botName: botName.trim() } : {}),
    agentLabel, header: turnHeader(botName, agentLabel, execution.target), state: execution.state,
    ...(hasReasoning ? { reasoning: { active: reasoningActive && isRunning, text: reasoningTexts.join("\n\n") } } : {}),
    tools, completedCount, approvalCount, isRunning, isWaitingApproval, statusText,
  };
}
