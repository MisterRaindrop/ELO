import { describe, expect, it, vi } from "vitest";
import { AutopilotDatabase } from "../autopilot/AutopilotDatabase";
import { AutopilotStore } from "../autopilot/AutopilotStore";
import { MobileAutopilot } from "./mobile-autopilot";

describe("MobileAutopilot", () => {
  it("builds summary with active runs, inbox runs, open decisions and approvals", () => {
    const db = new AutopilotDatabase(":memory:");
    try {
      const store = new AutopilotStore(db);
      const project = store.saveProject({
        name: "example-repo",
        location: { kind: "local" },
        path: "/tmp/example-repo",
      });
      const now = "2026-11-25T10:00:00.000Z";
      store.createRun({
        id: "run-active",
        projectId: project.id,
        title: "修复 CI 失败",
        goal: "修复单元测试",
        kind: "fix_ci",
        trigger: "watcher",
        readOnly: false,
        backend: "claude",
        state: "running",
        rounds: 2,
        maxRounds: 20,
        verifyRetries: 0,
        maxVerifyRetries: 4,
        reviewRetries: 0,
        maxReviewRetries: 2,
        unread: false,
        createdAt: now,
        updatedAt: now,
      });
      store.createRun({
        id: "run-inbox",
        projectId: project.id,
        title: "代码巡检修复内存泄漏",
        goal: "巡检并修复泄漏",
        kind: "audit",
        trigger: "schedule",
        readOnly: false,
        backend: "codex",
        state: "inbox_ready",
        summary: "已修复句柄泄漏并通过单测",
        rounds: 3,
        maxRounds: 20,
        verifyRetries: 1,
        maxVerifyRetries: 4,
        reviewRetries: 0,
        maxReviewRetries: 2,
        unread: true,
        createdAt: now,
        updatedAt: now,
      });
      store.addFinding({
        runId: "run-inbox",
        severity: "high",
        title: "PTY fd leak",
        file: "src/pty.ts",
        line: 42,
        evidence: "lsof count grows",
        reproduced: true,
      });
      const decision = store.createDecision({
        runId: "run-active",
        title: "确认兼容性",
        question: "是否保留旧参数？",
        options: ["保留", "删除"],
        allowCustom: true,
      });
      const approval = store.createApproval({
        runId: "run-active",
        title: "git push",
        detail: "git push origin moshi/ap-1234",
        risk: "hard_floor",
      });

      const control = {
        pause: vi.fn(),
        resume: vi.fn(),
        cancel: vi.fn(),
        answerDecision: vi.fn(),
        decideApproval: vi.fn(),
      };
      const mobile = new MobileAutopilot(store, control);
      const summary = mobile.summary();

      expect(summary.activeRuns).toHaveLength(1);
      expect(summary.activeRuns[0]).toMatchObject({ id: "run-active", projectName: "example-repo", state: "running" });
      expect(summary.inboxRuns).toHaveLength(1);
      expect(summary.inboxRuns[0]).toMatchObject({ id: "run-inbox", findingsCount: 1, unread: true });
      expect(summary.openDecisions).toHaveLength(1);
      expect(summary.openDecisions[0]).toMatchObject({ id: decision.id, runTitle: "修复 CI 失败", projectName: "example-repo" });
      expect(summary.openApprovals).toHaveLength(1);
      expect(summary.openApprovals[0]).toMatchObject({ id: approval.id, runTitle: "修复 CI 失败", risk: "hard_floor" });

      const sshProject = store.saveProject({
        name: "ssh-example-repo", location: { kind: "ssh", hostId: "ssh-host" }, path: project.path,
      });
      expect(mobile.resolveProject(project.id, "local")).toEqual({ hostId: "local", path: project.path });
      expect(mobile.resolveProject(project.id)).toBeUndefined();
      expect(mobile.resolveProject(sshProject.id, "local")).toEqual({ hostId: "ssh-host", path: project.path });
      expect(mobile.resolveProject("missing", "local")).toBeUndefined();

      mobile.answerDecision({ decisionId: decision.id, answer: "保留" });
      expect(control.answerDecision).toHaveBeenCalledWith(decision.id, "保留", "mobile");

      mobile.decideApproval({ approvalId: approval.id, approve: false });
      expect(control.decideApproval).toHaveBeenCalledWith(approval.id, false, "mobile");

      mobile.runAction({ runId: "run-active", action: "pause" });
      expect(control.pause).toHaveBeenCalledWith("run-active");

      expect(() => mobile.runAction({ runId: "run-active", action: "ship" })).toThrow();
    } finally {
      db.close();
    }
  });
});
