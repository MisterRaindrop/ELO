import type { Language } from "../../shared/contracts";
import type { ApprovalRecord, ExecutionReport, ExecutionReportFormat, ExecutionRecord, AgentRuntimeEvent } from "../../shared/execution-contracts";

export interface ExecutionReportSource {
  execution: ExecutionRecord;
  events: Array<{ at: string; kind: string; detail?: Record<string, unknown> }>;
  runtimeEvents: AgentRuntimeEvent[];
  approvals: ApprovalRecord[];
}

/** Produces a portable, redacted audit record without writing outside the app. */
export function executionReport(source: ExecutionReportSource, format: ExecutionReportFormat, language?: Language): ExecutionReport {
  const safe = redact(source) as unknown as ExecutionReportSource;
  const stamp = safe.execution.finishedAt ?? safe.execution.updatedAt;
  const base = `moshi-${safe.execution.id}-${stamp.slice(0, 10)}`;
  if (format === "json") {
    return { filename: `${base}.json`, mimeType: "application/json", content: `${JSON.stringify(safe, null, 2)}\n` };
  }
  return { filename: `${base}.md`, mimeType: "text/markdown", content: markdown(safe, language) };
}

const reportLabels = {
  en: {
    title: "Moshi Bot execution report", execution: "Execution", goal: "Goal", state: "State", session: "Session",
    started: "Started", updated: "Updated", finished: "Finished", result: "Result", pending: "Pending",
    unknown: "Unknown", unfinished: "In progress", passed: "Passed", failed: "Failed",
    plan: "Plan", items: "Work items and evidence", verification: "Final acceptance checks", runtime: "Agent runtime events",
    approvals: "Approvals", history: "State history", failure: "Failure reason",
  },
  "zh-CN": {
    title: "Moshi Bot 执行报告", execution: "执行", goal: "目标", state: "状态", session: "会话",
    started: "开始", updated: "更新", finished: "结束", result: "结果", pending: "等待",
    unknown: "未识别", unfinished: "尚未结束", passed: "通过", failed: "未通过",
    plan: "方案", items: "工作项与证据", verification: "最终验收", runtime: "Agent 运行事件",
    approvals: "批准记录", history: "状态历史", failure: "失败原因",
  },
} as const;

function markdown({ execution, events, runtimeEvents, approvals }: ExecutionReportSource, language?: Language): string {
  const labels = reportLabels[language ?? "zh-CN"];
  const separator = language === "en" ? ": " : "：";
  const lines = [
    `# ${labels.title}`, "",
    `- ${labels.execution}${separator}${execution.id}`,
    `- ${labels.goal}${separator}${execution.goal}`,
    `- ${labels.state}${separator}${execution.state}`,
    `- ${labels.session}${separator}${execution.target}`,
    `- Agent${separator}${execution.agent ?? labels.unknown}`,
    `- ${labels.started}${separator}${execution.startedAt ?? execution.createdAt}`,
    `- ${labels.updated}${separator}${execution.updatedAt}`,
    `- ${labels.finished}${separator}${execution.finishedAt ?? labels.unfinished}`,
    "",
  ];
  if (execution.plan) lines.push(`## ${labels.plan}`, "", execution.plan, "");
  if (execution.workItems?.length) {
    lines.push(`## ${labels.items}`, "");
    execution.workItems.forEach((item, index) => {
      lines.push(`${index + 1}. **${item.title}** — ${item.outcome ?? item.state}`);
      if (item.result) lines.push(`   - ${labels.result}${separator}${item.result}`);
      item.verification?.checks.forEach((check) => lines.push(`   - \`${check.command}\` → exit ${check.exitCode}`));
    });
    lines.push("");
  }
  if (execution.verification) {
    lines.push(`## ${labels.verification}`, "", execution.verification.passed ? labels.passed : labels.failed, "");
    execution.verification.checks.forEach((check) => lines.push(`- \`${check.command}\` → exit ${check.exitCode}\n\n  ${check.output.replace(/\n/gu, "\n  ")}`));
    lines.push("");
  }
  if (runtimeEvents.length) {
    lines.push(`## ${labels.runtime}`, "");
    runtimeEvents.forEach((event) => lines.push(`- ${event.at} · ${event.source} · ${event.type}${event.title ? ` · ${event.title}` : ""}${event.detail ? ` — ${event.detail}` : ""}`));
    lines.push("");
  }
  if (approvals.length) {
    lines.push(`## ${labels.approvals}`, "");
    approvals.forEach((approval) => lines.push(`- ${approval.requestedAt} · ${approval.risk} · ${approval.decision ?? labels.pending} · \`${approval.command}\``));
    lines.push("");
  }
  if (events.length) {
    lines.push(`## ${labels.history}`, "");
    events.forEach((event) => lines.push(`- ${event.at} · ${event.kind}${event.detail ? ` · ${JSON.stringify(event.detail)}` : ""}`));
    lines.push("");
  }
  if (execution.failure) lines.push(`## ${labels.failure}`, "", execution.failure, "");
  return `${lines.join("\n")}\n`;
}

function redact<T>(value: T): T {
  const secretKey = /(?:token|secret|password|passwd|api[_-]?key|authorization|cookie)/iu;
  const visit = (item: unknown, key = ""): unknown => {
    if (secretKey.test(key)) return "[REDACTED]";
    if (typeof item === "string") {
      return item
        .replace(/\b(?:sk|ghp|github_pat|glpat)-[A-Za-z0-9_\-]{12,}\b/gu, "[REDACTED]")
        .replace(/(?:Bearer\s+)[A-Za-z0-9._~+\-/=]{12,}/giu, "Bearer [REDACTED]")
        .replace(/\b(token|secret|password|passwd|api[_-]?key)=([^\s"'&]+)/giu, "$1=[REDACTED]")
        .replace(/\/Users\/[^/\s]+/gu, "/Users/[USER]");
    }
    if (Array.isArray(item)) return item.map((entry) => visit(entry));
    if (item && typeof item === "object") return Object.fromEntries(Object.entries(item).map(([name, entry]) => [name, visit(entry, name)]));
    return item;
  };
  return visit(value) as T;
}
