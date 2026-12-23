import type { MobileAutopilotSummary } from "../../shared/autopilot-contracts";
import type { AutopilotStore } from "../autopilot/AutopilotStore";
import type { MobileProjectRoot } from "./protocol";

export interface MobileAutopilotControl {
  pause(runId: string): unknown;
  resume(runId: string): unknown;
  cancel(runId: string): unknown;
  answerDecision(decisionId: string, answer: string, by: "desktop" | "mobile"): unknown;
  decideApproval(approvalId: string, approve: boolean, by: "desktop" | "mobile"): unknown;
}

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("请求格式无效");
  return value as Record<string, unknown>;
}

function requireId(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 128) throw new Error(`${label}无效`);
  return value.trim();
}

/**
 * Phase 1 iPhone light-client adapter for Moshi Autopilot IDE:
 * exposes active runs, Review Inbox summary, open Decision Gates, hard-floor Approvals,
 * and pause/resume/cancel controls without leaking credentials.
 */
export class MobileAutopilot {
  constructor(
    private readonly store: Pick<
      AutopilotStore,
      "getProject" | "listProjects" | "activeRuns" | "inboxRuns" | "listOpenDecisions" | "listOpenApprovals" | "listFindings" | "getRun"
    >,
    private readonly control: MobileAutopilotControl,
  ) {}

  resolveProject(id: string, localHostId?: string): MobileProjectRoot | undefined {
    const project = this.store.getProject(id);
    if (!project) return undefined;
    const hostId = project.location.kind === "ssh" ? project.location.hostId : localHostId;
    return hostId ? { hostId, path: project.path } : undefined;
  }

  summary(): MobileAutopilotSummary {
    const projectNames = new Map(this.store.listProjects().map((project) => [project.id, project.name]));
    const projectName = (projectId: string): string => projectNames.get(projectId) ?? "未知项目";
    const runTitle = (runId: string): { title: string; projectName: string } => {
      const run = this.store.getRun(runId);
      return {
        title: run?.title ?? runId,
        projectName: run ? projectName(run.projectId) : "未知项目",
      };
    };

    const activeRuns = this.store.activeRuns().map((run) => ({
      id: run.id,
      projectId: run.projectId,
      projectName: projectName(run.projectId),
      title: run.title,
      kind: run.kind,
      state: run.state,
      rounds: run.rounds,
      maxRounds: run.maxRounds,
      updatedAt: run.updatedAt,
    }));

    const inboxRuns = this.store.inboxRuns().map((run) => ({
      id: run.id,
      projectId: run.projectId,
      projectName: projectName(run.projectId),
      title: run.title,
      kind: run.kind,
      state: run.state,
      summary: run.summary,
      unread: run.unread,
      updatedAt: run.updatedAt,
      findingsCount: this.store.listFindings(run.id).length,
    }));

    const openDecisions = this.store.listOpenDecisions().map((decision) => {
      const info = runTitle(decision.runId);
      return { ...decision, runTitle: info.title, projectName: info.projectName };
    });

    const openApprovals = this.store.listOpenApprovals().map((approval) => {
      const info = runTitle(approval.runId);
      return { ...approval, runTitle: info.title, projectName: info.projectName };
    });

    return { activeRuns, inboxRuns, openDecisions, openApprovals };
  }

  answerDecision(value: unknown): unknown {
    const input = asObject(value);
    const decisionId = requireId(input.decisionId, "决策编号");
    if (typeof input.answer !== "string" || !input.answer.trim() || input.answer.length > 8_000) {
      throw new Error("回复内容无效");
    }
    return this.control.answerDecision(decisionId, input.answer.trim(), "mobile");
  }

  decideApproval(value: unknown): unknown {
    const input = asObject(value);
    const approvalId = requireId(input.approvalId, "审批编号");
    if (typeof input.approve !== "boolean") throw new Error("审批结果无效");
    return this.control.decideApproval(approvalId, input.approve, "mobile");
  }

  runAction(value: unknown): unknown {
    const input = asObject(value);
    const runId = requireId(input.runId, "任务编号");
    switch (input.action) {
      case "pause":
        return this.control.pause(runId);
      case "resume":
        return this.control.resume(runId);
      case "cancel":
        return this.control.cancel(runId);
      default:
        throw new Error("不支持的任务操作");
    }
  }
}
