// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  autopilotChannels,
  defaultAutopilotSettings,
  type AutopilotBrowserCommand,
  type AutopilotRunDetail,
  type AutopilotSnapshot,
  type RunDiffSnapshot,
} from "../../../shared/autopilot-contracts";
import { ipcChannels, type HostSnapshot, type TaskRecord } from "../../../shared/contracts";
import { surfaceWorkbenchChannels } from "../../../shared/surface-workbench";
import type { AutopilotClient } from "./autopilot-client";
import { type AutopilotSidebarRun, AutopilotWorkspace, buildNativeResumeCommand } from "./AutopilotWorkspace";
import { useBrowserCommands } from "./use-browser-commands";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const MOCK_HOSTS: HostSnapshot[] = [
  {
    host: {
      id: "host-gpu",
      displayName: "GPU-Cluster",
      address: "10.0.0.8",
      sshPort: 22,
      username: "dev",
      authKind: "ssh-agent",
      preferredTransport: "ssh",
      createdAt: "2026-11-25T00:00:00Z",
      updatedAt: "2026-11-25T00:00:00Z",
    },
    runtimeState: "online",
    sessions: [],
  },
];

const MOCK_TASKS: TaskRecord[] = [
  {
    id: "task-1",
    title: "修复登录态刷新抖动",
    description: "避免多次触发 refresh token",
    stage: "develop",
    priority: "high",
    checklist: [{ id: "ck-1", title: "补齐单测", done: false }],
    createdAt: "2026-11-25T08:00:00Z",
    updatedAt: "2026-11-25T08:00:00Z",
  },
];

function buildMockSnapshot(): AutopilotSnapshot {
  return {
    projects: [
      {
        id: "proj-local",
        name: "moshihub",
        location: { kind: "local" },
        path: "/Users/dev/moshihub",
        forge: {
          forgeId: "forge-gh",
          kind: "github",
          repoPath: "org/moshihub",
          baseUrl: "github.com",
        },
        isolation: "worktree",
        baseBranch: "main",
        defaultBackend: "claude",
        verifyCommands: ["npm run typecheck", "npm test"],
        symlinks: ["node_modules"],
        copyIgnored: [".env"],
        setupCommands: [],
        previewUrl: "http://127.0.0.1:5173",
        crossReviewEnabled: true,
        crossReviewBackend: "codex",
        createdAt: "2026-11-25T00:00:00Z",
        updatedAt: "2026-11-25T00:00:00Z",
      },
      {
        id: "proj-ssh",
        name: "trainer-cpp",
        location: { kind: "ssh", hostId: "host-gpu" },
        path: "/data/trainer",
        forge: {
          forgeId: "forge-gl",
          kind: "gitlab",
          repoPath: "ml/trainer-cpp",
          baseUrl: "https://gitlab.example.com",
        },
        isolation: "direct_lock",
        baseBranch: "main",
        defaultBackend: "codex",
        verifyCommands: ["ctest"],
        symlinks: [],
        copyIgnored: [],
        setupCommands: [],
        crossReviewEnabled: false,
        createdAt: "2026-11-25T00:00:00Z",
        updatedAt: "2026-11-25T00:00:00Z",
      },
    ],
    forges: [
      {
        id: "forge-gh",
        kind: "github",
        name: "GitHub",
        baseUrl: "github.com",
        authMode: "cli",
        createdAt: "2026-11-25T00:00:00Z",
        updatedAt: "2026-11-25T00:00:00Z",
      },
      {
        id: "forge-gl",
        kind: "gitlab",
        name: "内网 GitLab",
        baseUrl: "https://gitlab.example.com",
        authMode: "token",
        hasToken: true,
        createdAt: "2026-11-25T00:00:00Z",
        updatedAt: "2026-11-25T00:00:00Z",
      },
    ],
    loops: [
      {
        id: "loop-ci",
        projectId: "proj-local",
        name: "CI 失败自动修复",
        runKind: "fix_ci",
        triggerKind: "watcher",
        enabled: true,
        prompt: "排查并修复失败的 CI",
        readOnly: false,
        intervalMinutes: 10,
        watcher: { kind: "forge_ci_failed", branch: "main" },
        createdAt: "2026-11-25T00:00:00Z",
        updatedAt: "2026-11-25T00:00:00Z",
      },
    ],
    runs: [
      {
        id: "run-inbox",
        projectId: "proj-local",
        title: "修复 CI 失败：token 过期校验",
        goal: "修复 auth.test.ts 失败",
        kind: "fix_ci",
        trigger: "watcher",
        readOnly: false,
        backend: "claude",
        state: "inbox_ready",
        sessionId: "sess-claude-01",
        worktree: {
          mode: "worktree",
          repoPath: "/Users/dev/moshihub",
          workPath: "/Users/dev/.moshi/worktrees/ap-01",
          branch: "moshi/ap-01",
        },
        rounds: 3,
        maxRounds: 20,
        verifyRetries: 1,
        maxVerifyRetries: 4,
        reviewRetries: 0,
        maxReviewRetries: 2,
        summary: "已修复时钟偏移导致的 token 误判，并通过所有单测与交叉复审。",
        lastVerification: {
          passed: true,
          attempt: 2,
          at: "2026-11-25T10:15:00Z",
          checks: [
            {
              command: "npm test",
              exitCode: 0,
              output: "All 42 tests passed.",
              durationMs: 1200,
            },
          ],
        },
        lastCrossReview: {
          backend: "codex",
          verdict: "approve",
          findings: "改动最小且边界条件覆盖完整。",
          attempt: 1,
          at: "2026-11-25T10:16:00Z",
        },
        unread: true,
        createdAt: "2026-11-25T10:00:00Z",
        updatedAt: "2026-11-25T10:16:00Z",
      },
      {
        id: "run-running",
        projectId: "proj-ssh",
        title: "修复远端 CUDA OOM 实验",
        goal: "降低 batch size 并验证收敛",
        kind: "fix_experiment",
        trigger: "manual",
        readOnly: false,
        backend: "codex",
        state: "running",
        worktree: {
          mode: "direct_lock",
          repoPath: "/data/trainer",
          workPath: "/data/trainer",
          branch: "main",
        },
        rounds: 1,
        maxRounds: 20,
        verifyRetries: 0,
        maxVerifyRetries: 4,
        reviewRetries: 0,
        maxReviewRetries: 2,
        unread: false,
        createdAt: "2026-11-25T10:20:00Z",
        updatedAt: "2026-11-25T10:21:00Z",
      },
      {
        id: "run-done",
        projectId: "proj-local",
        title: "夜间只读安全巡检",
        goal: "巡检 XSS 与命令注入",
        kind: "audit",
        trigger: "schedule",
        readOnly: true,
        backend: "claude",
        state: "silent_done",
        rounds: 1,
        maxRounds: 10,
        verifyRetries: 0,
        maxVerifyRetries: 0,
        reviewRetries: 0,
        maxReviewRetries: 0,
        unread: false,
        createdAt: "2026-11-25T02:00:00Z",
        updatedAt: "2026-11-25T02:04:00Z",
      },
    ],
    openDecisions: [],
    openApprovals: [],
    settings: defaultAutopilotSettings,
    backends: [
      {
        id: "claude",
        label: "Claude",
        availability: { ok: true },
        capabilities: {
          enforcesReadOnly: true,
          resume: true,
          approvals: true,
          questions: true,
          locations: ["local", "ssh"],
        },
      },
      {
        id: "codex",
        label: "Codex",
        availability: { ok: true },
        capabilities: {
          enforcesReadOnly: true,
          resume: true,
          approvals: true,
          questions: true,
          locations: ["local", "ssh"],
        },
      },
    ],
  };
}

function buildMockDetail(snapshot: AutopilotSnapshot): AutopilotRunDetail {
  return {
    run: snapshot.runs[0],
    events: [
      {
        id: "ev-1",
        runId: "run-inbox",
        at: "2026-11-25T10:01:00Z",
        kind: "state",
        title: "Worktree 已就绪",
        detail: "moshi/ap-01",
      },
    ],
    findings: [
      {
        id: "f-1",
        runId: "run-inbox",
        severity: "high",
        title: "Token 过期边界未使用宽容窗口",
        file: "src/auth.ts",
        line: 42,
        evidence: "expected valid token within 30s skew",
        reproduced: true,
        createdAt: "2026-11-25T10:05:00Z",
      },
    ],
    decisions: [
      {
        id: "dec-1",
        runId: "run-inbox",
        title: "选择默认时钟宽容窗口",
        question: "应该将 JWT 时钟偏移容忍设为多少？",
        options: ["30 秒（推荐）", "60 秒"],
        allowCustom: true,
        status: "open",
        createdAt: "2026-11-25T10:06:00Z",
      },
    ],
    approvals: [
      {
        id: "app-1",
        runId: "run-inbox",
        title: "执行高风险命令",
        detail: "git push origin moshi/ap-01",
        risk: "hard_floor",
        status: "open",
        createdAt: "2026-11-25T10:07:00Z",
      },
    ],
    comments: [
      {
        id: "cm-1",
        runId: "run-inbox",
        filePath: "src/auth.ts",
        line: 42,
        side: "new",
        body: "加上注释说明宽容时间来源",
        status: "draft",
        createdAt: "2026-11-25T10:17:00Z",
      },
    ],
    subWorkers: [
      {
        id: "sw-1",
        parentRunId: "run-inbox",
        backend: "codex",
        prompt: "复现 auth.test.ts 边界条件",
        readOnly: true,
        cwd: "/Users/dev/.moshi/worktrees/ap-01",
        state: "completed",
        result: "复现成功",
        createdAt: "2026-11-25T10:02:00Z",
        finishedAt: "2026-11-25T10:04:00Z",
      },
    ],
  };
}

function createMockClient() {
  const snap = buildMockSnapshot();
  const detail = buildMockDetail(snap);
  const diff: RunDiffSnapshot = {
    runId: "run-inbox",
    branch: "moshi/ap-01",
    files: [{ path: "src/auth.ts", status: "modified", additions: 1, deletions: 1 }],
    patches: {
      "src/auth.ts": "@@ -41,2 +41,2 @@\n-return now > exp;\n+return now > exp + 30_000;\n",
    },
  };

  let browserCommandListener: ((cmd: AutopilotBrowserCommand) => void) | null = null;

  const client: AutopilotClient = {
    snapshot: vi.fn().mockResolvedValue(snap),
    projectList: vi.fn().mockResolvedValue(snap.projects),
    projectSave: vi.fn().mockImplementation(async (input) => ({
      ...input,
      id: input.id ?? "proj-new",
      createdAt: "2026-11-25T10:30:00Z",
      updatedAt: "2026-11-25T10:30:00Z",
    })),
    projectDelete: vi.fn().mockResolvedValue(undefined),
    projectPickLocal: vi.fn().mockResolvedValue({ path: "/Users/dev/new-repo", name: "new-repo" }),
    projectInspectYaml: vi.fn().mockResolvedValue(null),
    forgeSave: vi.fn().mockImplementation(async (input) => ({
      id: input.id ?? "forge-new",
      kind: input.kind,
      name: input.name,
      baseUrl: input.baseUrl,
      authMode: input.authMode,
      hasToken: Boolean(input.token),
      createdAt: "2026-11-25T10:30:00Z",
      updatedAt: "2026-11-25T10:30:00Z",
    })),
    forgeDelete: vi.fn().mockResolvedValue(undefined),
    forgeTest: vi.fn().mockResolvedValue({ ok: true, message: "连接正常", username: "dev" }),
    loopSave: vi.fn().mockImplementation(async (input) => ({
      ...input,
      id: input.id ?? "loop-new",
      createdAt: "2026-11-25T10:30:00Z",
      updatedAt: "2026-11-25T10:30:00Z",
    })),
    loopDelete: vi.fn().mockResolvedValue(undefined),
    loopRunNow: vi.fn().mockResolvedValue(snap.runs[0]),
    runCreate: vi.fn().mockResolvedValue(snap.runs[0]),
    runDetail: vi.fn().mockImplementation(async (runId: string) => {
      if (runId === detail.run.id) return detail;
      const found = snap.runs.find((r) => r.id === runId) ?? detail.run;
      return {
        run: found,
        events: [],
        findings: [],
        decisions: [],
        approvals: [],
        comments: [],
        subWorkers: [],
      };
    }),
    runPause: vi.fn().mockResolvedValue({ ...snap.runs[1], state: "paused" }),
    runResume: vi.fn().mockResolvedValue({ ...snap.runs[1], state: "running" }),
    runCancel: vi.fn().mockResolvedValue({ ...snap.runs[1], state: "cancelled" }),
    runFollowUp: vi.fn().mockResolvedValue(snap.runs[0]),
    runMarkRead: vi.fn().mockResolvedValue(undefined),
    runDiff: vi.fn().mockResolvedValue(diff),
    runShip: vi.fn().mockResolvedValue({
      ok: true,
      url: "https://github.com/org/moshihub/pull/99",
      message: "已创建 PR #99",
    }),
    runTerminalCommand: vi.fn().mockResolvedValue({
      cwd: "/Users/dev/.moshi/worktrees/ap-01",
      branch: "moshi/ap-01",
      sessionId: "sess-claude-01",
      resumeCommand: "claude --resume 'sess-claude-01'",
    }),
    commentAdd: vi.fn().mockImplementation(async (input) => ({
      id: "cm-added",
      ...input,
      status: "draft" as const,
      createdAt: "2026-11-25T10:25:00Z",
    })),
    commentDelete: vi.fn().mockResolvedValue(undefined),
    commentSendBatch: vi.fn().mockResolvedValue(snap.runs[0]),
    decisionAnswer: vi.fn().mockResolvedValue({ ...detail.decisions[0], status: "answered" }),
    approvalDecide: vi.fn().mockResolvedValue({ ...detail.approvals[0], status: "approved" }),
    browserNavigate: vi.fn().mockResolvedValue({ ok: true, url: "http://127.0.0.1:5173" }),
    browserSendCapture: vi.fn().mockResolvedValue({ ok: true }),
    browserCommandReply: vi.fn().mockResolvedValue({ ok: true }),
    browserCapturePage: vi.fn().mockResolvedValue({
      dataUrl:
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    }),
    settingsSave: vi.fn().mockImplementation(async (s) => s),
    agentSecretStatus: vi.fn().mockResolvedValue({ deepseek: true }),
    agentSecretSet: vi.fn().mockResolvedValue({ ok: true }),
    agentSecretClear: vi.fn().mockResolvedValue({ ok: true }),
    taskDispatch: vi.fn().mockResolvedValue([snap.runs[0]]),
    taskLinks: vi.fn().mockResolvedValue([]),
    invoke: vi.fn().mockResolvedValue(undefined),
    onAutopilotChanged: vi.fn().mockReturnValue(() => undefined),
    onAutopilotFocus: vi.fn().mockReturnValue(() => undefined),
    onAutopilotBrowserCommand: vi.fn().mockImplementation((listener) => {
      browserCommandListener = listener;
      return () => {
        browserCommandListener = null;
      };
    }),
  };

  return {
    client,
    emitBrowserCommand: (cmd: AutopilotBrowserCommand) => browserCommandListener?.(cmd),
  };
}

describe("buildNativeResumeCommand", () => {
  it("builds safely POSIX-quoted resume commands for claude and codex", () => {
    expect(buildNativeResumeCommand("claude", "sess-123")).toBe("claude --resume 'sess-123'");
    expect(buildNativeResumeCommand("codex", "thr_456")).toBe("codex resume 'thr_456'");
    expect(buildNativeResumeCommand("claude", "bad'$(rm -rf /)")).toBe(
      "claude --resume 'bad'\\''$(rm -rf /)'",
    );
    expect(buildNativeResumeCommand("claude", undefined)).toBeUndefined();
  });
});

describe("AutopilotWorkspace", () => {
  it("skips expired queued commands and ignores late replies after capture timeout", () => {
    vi.useFakeTimers();
    const { client, emitBrowserCommand } = createMockClient();
    const { result } = renderHook(() => useBrowserCommands(client));
    const send = (requestId: string) => emitBrowserCommand({ requestId, runId: "run-inbox", action: "inspect" });
    act(() => { send("stuck"); send("expired"); });
    expect(result.current.command?.requestId).toBe("stuck");
    act(() => { vi.advanceTimersByTime(10_000); send("next"); });
    act(() => { vi.advanceTimersByTime(20_000); });
    expect(result.current.command?.requestId).toBe("next");
    act(() => result.current.reply({ requestId: "stuck", result: "late capture" }));
    expect(client.browserCommandReply).toHaveBeenCalledTimes(2);
    expect(client.browserCommandReply).toHaveBeenCalledWith({ requestId: "expired", error: "Browser command expired" });
    act(() => result.current.reply({ requestId: "next", result: "done" }));
    expect(result.current.command).toBeUndefined();
    expect(client.browserCommandReply).toHaveBeenLastCalledWith({ requestId: "next", result: "done" });
  });

  it.each(["empty", "selected"] as const)("offers a sidebar toggle in the %s workbench", async (state) => {
    const { client } = createMockClient();
    if (state === "empty") {
      vi.mocked(client.snapshot).mockResolvedValue({ ...buildMockSnapshot(), projects: [], runs: [] });
    }
    const onToggle = vi.fn();
    await act(async () => {
      render(<AutopilotWorkspace active hosts={MOCK_HOSTS} tasks={MOCK_TASKS} client={client}
        sidebarToggle={<button type="button" onClick={onToggle}>Show sidebar</button>} />);
    });
    expect(screen.getByRole("heading", {
      name: state === "empty" ? "ELO Autopilot IDE" : "修复 CI 失败：token 过期校验",
    })).toBeVisible();

    const rail = within(screen.getByRole("complementary", { name: "Autopilot 导航栏" }));
    const toggle = rail.getByRole("button", { name: "Show sidebar" });
    expect(rail.getByRole("heading", { name: "Autopilot" }).previousElementSibling).toContainElement(toggle);
    fireEvent.click(toggle);
    expect(onToggle).toHaveBeenCalledOnce();
  });

  it("opens the creation dialog once per positive sidebar request, even after dispatch mode", async () => {
    const { client } = createMockClient();
    const handled = vi.fn();
    const workspace = (request: number) => (
      <AutopilotWorkspace
        hosts={MOCK_HOSTS}
        tasks={MOCK_TASKS}
        client={client}
        createTaskRequest={request}
        onCreateTaskHandled={() => handled()}
      />
    );
    const { rerender } = render(workspace(0));
    await screen.findByText("CI 失败自动修复");
    expect(handled).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "看板派发" }));
    fireEvent.click(screen.getByRole("dialog", { name: "从看板任务派发到 Autopilot" }));

    rerender(workspace(1));
    const dialog = screen.getByRole("dialog", { name: "新建自治任务" });
    expect(within(dialog).getByLabelText("任务目标")).toBeVisible();
    expect(handled).toHaveBeenCalledOnce();
    fireEvent.click(dialog);
    rerender(workspace(1));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(handled).toHaveBeenCalledOnce();
    rerender(workspace(2));
    expect(screen.getByRole("dialog", { name: "新建自治任务" })).toBeVisible();
    expect(handled).toHaveBeenCalledTimes(2);
  });

  it("does not read behind a hidden workspace, an unfocused window or a hidden document", async () => {
    const { client } = createMockClient();
    const props = { client, hosts: MOCK_HOSTS, tasks: MOCK_TASKS };
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const view = render(<AutopilotWorkspace {...props} active={false} />);
    await screen.findByText("CI 失败自动修复");
    expect(client.runDetail).not.toHaveBeenCalled();
    expect(client.runMarkRead).not.toHaveBeenCalled();
    view.rerender(<AutopilotWorkspace {...props} active />);
    await screen.findByText("Token 过期边界未使用宽容窗口");
    fireEvent.focus(window);
    expect(client.runMarkRead).not.toHaveBeenCalled();
    fireEvent.blur(window);
    visibility.mockReturnValue("visible");
    fireEvent(document, new Event("visibilitychange"));
    expect(client.runMarkRead).not.toHaveBeenCalled();
    await act(async () => { fireEvent.focus(window); fireEvent.focus(window); });
    expect(client.runMarkRead).toHaveBeenCalledExactlyOnceWith("run-inbox");
  });

  it("deduplicates stale unread snapshots but acknowledges a new revision only with its detail", async () => {
    const { client } = createMockClient();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const onSummaryChange = vi.fn();
    render(<AutopilotWorkspace client={client} hosts={MOCK_HOSTS} tasks={MOCK_TASKS} onSummaryChange={onSummaryChange} />);
    await waitFor(() => expect(client.runMarkRead).toHaveBeenCalledOnce());
    const refresh = async () => {
      await act(async () => { vi.mocked(client.onAutopilotChanged).mock.calls[0][0]({ reason: "ready" }); });
    };
    await refresh();
    expect(client.runMarkRead).toHaveBeenCalledOnce();
    expect(onSummaryChange).toHaveBeenLastCalledWith(expect.objectContaining({ unreadInbox: 0 }));

    const next = buildMockSnapshot();
    next.runs[0] = { ...next.runs[0], updatedAt: "2026-11-26T12:00:00Z" };
    vi.mocked(client.snapshot).mockResolvedValue(next);
    await refresh();
    expect(client.runMarkRead).toHaveBeenCalledOnce();
    expect(onSummaryChange).toHaveBeenLastCalledWith(expect.objectContaining({ unreadInbox: 1 }));
    vi.mocked(client.runDetail).mockResolvedValue(buildMockDetail(next));
    await refresh();
    expect(client.runMarkRead).toHaveBeenCalledTimes(2);
  });

  it("does not mark a failed detail request or an obscured overview as read", async () => {
    const { client } = createMockClient();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.mocked(client.runDetail).mockRejectedValueOnce(new Error("not loaded"));
    const props = { client, hosts: MOCK_HOSTS, tasks: MOCK_TASKS };
    const view = render(<AutopilotWorkspace {...props} />);
    await screen.findByText("not loaded");
    expect(client.runMarkRead).not.toHaveBeenCalled();
    view.rerender(<AutopilotWorkspace {...props} covered />);
    await act(async () => { vi.mocked(client.onAutopilotChanged).mock.calls[0][0]({ reason: "ready" }); });
    await screen.findByText("Token 过期边界未使用宽容窗口");
    expect(client.runMarkRead).not.toHaveBeenCalled();
    view.rerender(<AutopilotWorkspace {...props} />);
    await waitFor(() => expect(client.runMarkRead).toHaveBeenCalledExactlyOnceWith("run-inbox"));
  });

  it("reports ordered, localized sidebar runs and selection separately from the summary", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const { client } = createMockClient();
    const snapshot = buildMockSnapshot();
    const [inbox, running, done] = snapshot.runs;
    snapshot.runs = [done, { ...done, id: "discarded", state: "discarded" }, running, inbox];
    vi.mocked(client.snapshot).mockResolvedValue(snapshot);
    const onRunsChange = vi.fn();
    const onSummaryChange = vi.fn();
    const props = { hosts: MOCK_HOSTS, tasks: MOCK_TASKS, client, onRunsChange, onSummaryChange };
    const { rerender } = render(<AutopilotWorkspace {...props} language="zh-CN" />);
    expect(onRunsChange).toHaveBeenCalledWith([], undefined);
    await waitFor(() => {
      expect(onRunsChange).toHaveBeenLastCalledWith(
        [
          {
            id: inbox.id,
            title: inbox.title,
            state: "inbox_ready",
            stateLabel: "待 Review",
            tone: "ok",
            unread: false,
            projectName: "moshihub",
          },
          {
            id: running.id,
            title: running.title,
            state: "running",
            stateLabel: "执行中",
            tone: "active",
            unread: false,
            projectName: "trainer-cpp",
          },
          expect.objectContaining({ id: done.id, stateLabel: "静默完成", tone: "muted" }),
        ],
        inbox.id,
      );
    });
    expect(onSummaryChange).toHaveBeenCalledWith({ unreadInbox: 1, running: 1, waitingAction: 0 });
    expect(onSummaryChange).toHaveBeenLastCalledWith({ unreadInbox: 0, running: 1, waitingAction: 0 });

    rerender(<AutopilotWorkspace {...props} language="en" focusRunId={running.id} />);
    await screen.findByRole("heading", { name: running.title });
    expect(onRunsChange).toHaveBeenLastCalledWith(
      [
        expect.objectContaining({ stateLabel: "Ready for Review" }),
        expect.objectContaining({ stateLabel: "Running" }),
        expect.objectContaining({ stateLabel: "Silent Done" }),
      ],
      running.id,
    );
  });

  it("limits only sidebar history and keeps active runs across project filters", async () => {
    const { client } = createMockClient();
    const snapshot = buildMockSnapshot();
    const [inbox, running, oldest] = snapshot.runs;
    const recent = Array.from({ length: 8 }, (_, index) => ({ ...oldest, id: `done-${index}` }));
    snapshot.runs = [{ ...oldest, id: "discarded", state: "discarded" }, ...recent, oldest, running, inbox];
    vi.mocked(client.snapshot).mockResolvedValue(snapshot);
    const onRunsChange = vi.fn<(runs: AutopilotSidebarRun[], selectedRunId?: string) => void>();
    render(<AutopilotWorkspace hosts={MOCK_HOSTS} tasks={MOCK_TASKS} client={client} onRunsChange={onRunsChange} />);
    fireEvent.click(await screen.findByRole("button", { name: /moshihub Local/ }));
    expect(onRunsChange.mock.lastCall?.[0].map((run) => run.id)).toEqual([
      inbox.id,
      running.id,
      ...recent.map((run) => run.id),
    ]);
    expect(screen.getByRole("button", { name: /历史记录 \(10\)/ })).toBeVisible();
  });

  it("loads snapshot, reports summary badges, renders 4-in-1 workbench, and handles decision/approval/ship", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const { client } = createMockClient();
    const onSummaryChange = vi.fn();
    const onOpenTerminalPath = vi.fn();

    render(
      <AutopilotWorkspace
        active
        hosts={MOCK_HOSTS}
        tasks={MOCK_TASKS}
        onSummaryChange={onSummaryChange}
        onOpenTerminalPath={onOpenTerminalPath}
        client={client}
      />,
    );

    // Wait for initial snapshot and runDetail to load
    await waitFor(() => {
      expect(screen.getByText("Token 过期边界未使用宽容窗口")).toBeInTheDocument();
    });
    expect(
      screen.getByText("已修复时钟偏移导致的 token 误判，并通过所有单测与交叉复审。"),
    ).toBeInTheDocument();

    expect(onSummaryChange).toHaveBeenCalledWith({
      unreadInbox: 1,
      running: 1,
      waitingAction: 0,
    });
    await waitFor(() => expect(client.runMarkRead).toHaveBeenCalledWith("run-inbox"));

    // Verification check, cross-review, sub-worker all visible
    expect(screen.getByText("All 42 tests passed.")).toBeInTheDocument();
    expect(screen.getByText("改动最小且边界条件覆盖完整。")).toBeInTheDocument();
    expect(screen.getByText("复现 auth.test.ts 边界条件")).toBeInTheDocument();

    // Answer Decision Gate
    fireEvent.click(screen.getByRole("button", { name: "30 秒（推荐）" }));
    await waitFor(() => {
      expect(client.decisionAnswer).toHaveBeenCalledWith({
        decisionId: "dec-1",
        answer: "30 秒（推荐）",
      });
    });

    // Decide Approval
    fireEvent.click(screen.getByRole("button", { name: "允许" }));
    await waitFor(() => {
      expect(client.approvalDecide).toHaveBeenCalledWith({
        approvalId: "app-1",
        decision: "approved",
      });
    });

    // Human-confirmed Ship Bar -> Create PR/MR
    fireEvent.click(screen.getByRole("button", { name: "创建 PR·MR" }));
    const prTitleInput = screen.getByLabelText("PR / MR 标题");
    fireEvent.change(prTitleInput, { target: { value: "fix(auth): allow 30s clock skew" } });
    fireEvent.click(screen.getByRole("button", { name: "确认执行" }));

    await waitFor(() => {
      expect(client.runShip).toHaveBeenCalledWith(
        expect.objectContaining({
          runId: "run-inbox",
          action: "create_pr",
          prTitle: "fix(auth): allow 30s clock skew",
          targetBranch: "main",
        }),
      );
    });

    // Switch to Diff tab and send comment batch
    fireEvent.click(screen.getByRole("tab", { name: /Diff 行内批注/ }));
    await waitFor(() => {
      expect(client.runDiff).toHaveBeenCalledWith("run-inbox");
    });
    fireEvent.click(screen.getByRole("button", { name: "发送 1 条批注给 Agent 重修" }));
    await waitFor(() => {
      expect(client.commentSendBatch).toHaveBeenCalledWith({ runId: "run-inbox" });
    });

    // Switch to Worktree Terminal tab and open resume session
    fireEvent.click(screen.getByRole("tab", { name: "Worktree 终端" }));
    await waitFor(() => {
      expect(screen.getByText("claude --resume 'sess-claude-01'")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: "在终端恢复 Agent 会话" }));
    expect(onOpenTerminalPath).toHaveBeenCalledWith({
      hostId: undefined,
      cwd: "/Users/dev/.moshi/worktrees/ap-01",
      command: "claude --resume 'sess-claude-01'",
    });
  });

  it("supports loop toggle/run-now, task creation & kanban dispatch, forge modal, and browser command routing", async () => {
    const { client, emitBrowserCommand } = createMockClient();

    render(
      <AutopilotWorkspace
        active
        hosts={MOCK_HOSTS}
        tasks={MOCK_TASKS}
        client={client}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("CI 失败自动修复")).toBeInTheDocument();
    });

    // Toggle loop enabled
    fireEvent.click(screen.getByLabelText("切换循环 CI 失败自动修复"));
    await waitFor(() => {
      expect(client.loopSave).toHaveBeenCalledWith(
        expect.objectContaining({ id: "loop-ci", enabled: false }),
      );
    });

    // Run loop immediately
    fireEvent.click(screen.getByRole("button", { name: "▶ 立即运行" }));
    await waitFor(() => {
      expect(client.loopRunNow).toHaveBeenCalledWith("loop-ci");
    });

    // Expand history and verify silent_done run appears
    fireEvent.click(screen.getByRole("button", { name: /历史记录 \(1\)/ }));
    expect(screen.getByText("夜间只读安全巡检")).toBeInTheDocument();

    // Open New Task dialog and submit
    fireEvent.click(screen.getByRole("button", { name: "+ 新建任务" }));
    const dialog = screen.getByRole("dialog", { name: "新建自治任务" });
    fireEvent.change(within(dialog).getByLabelText("任务目标"), {
      target: { value: "修复打包脚本路径问题" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "启动自治任务" }));
    await waitFor(() => {
      expect(client.runCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: "proj-local",
          goal: "修复打包脚本路径问题",
          trigger: "manual",
        }),
      );
    });

    // Open Kanban Dispatch dialog and dispatch
    fireEvent.click(screen.getByRole("button", { name: "看板派发" }));
    const dispatchDialog = screen.getByRole("dialog", { name: "从看板任务派发到 Autopilot" });
    fireEvent.click(
      within(dispatchDialog).getByRole("button", { name: "派发 1 个任务到 Autopilot" }),
    );
    await waitFor(() => {
      expect(client.taskDispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          taskIds: ["task-1"],
          projectId: "proj-local",
        }),
      );
    });

    // Open Project Settings modal -> Git Forge tab -> Save self-hosted GitLab
    fireEvent.click(screen.getByRole("button", { name: "配置/Forge" }));
    const settingsDialog = screen.getByRole("dialog", { name: "Autopilot 配置中心" });
    fireEvent.click(within(settingsDialog).getByRole("tab", { name: /Git Forge/ }));
    fireEvent.click(within(settingsDialog).getByRole("button", { name: "+ 自托管 GitLab" }));
    fireEvent.click(within(settingsDialog).getByRole("button", { name: "测试连接" }));
    await waitFor(() => {
      expect(client.forgeTest).toHaveBeenCalled();
    });
    fireEvent.click(within(settingsDialog).getByRole("button", { name: "保存 Forge" }));
    await waitFor(() => {
      expect(client.forgeSave).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "gitlab",
          authMode: "token",
        }),
      );
    });
    fireEvent.click(within(settingsDialog).getByRole("button", { name: "关闭" }));

    // Incoming browser command switches workbench tab to Embedded Browser
    act(() => {
      emitBrowserCommand({
        requestId: "bcmd-1",
        runId: "run-inbox",
        action: "open",
        url: "http://127.0.0.1:5173/settings",
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId("embedded-browser-pane")).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(client.browserCommandReply).toHaveBeenCalledWith({
        requestId: "bcmd-1",
        result: { ok: true, url: "http://127.0.0.1:5173/settings" },
      });
    });
    expect(client.browserSendCapture).not.toHaveBeenCalled();
  });

  it("disables Ship Bar actions with tooltip while run is in an active executing state and enables when paused/inbox_ready", async () => {
    const { client } = createMockClient();

    render(
      <AutopilotWorkspace
        active
        hosts={MOCK_HOSTS}
        tasks={MOCK_TASKS}
        client={client}
      />,
    );

    // Initially selected run is run-inbox (inbox_ready) -> Ship Bar enabled
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Commit" })).toBeEnabled();
    });
    expect(screen.getByRole("button", { name: "创建 PR·MR" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "合并回主分支" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "丢弃并清理 Worktree" })).toBeEnabled();

    // Select running run -> Ship Bar disabled with clear tooltip
    fireEvent.click(screen.getByRole("button", { name: /修复远端 CUDA OOM 实验/ }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Commit" })).toBeDisabled();
    });
    const expectedTooltip = "任务仍在运行，请先等待完成或暂停后再交付";
    for (const label of ["Commit", "创建 PR·MR", "合并回主分支", "丢弃并清理 Worktree"]) {
      const btn = screen.getByRole("button", { name: label });
      expect(btn).toBeDisabled();
      expect(btn).toHaveAttribute("title", expectedTooltip);
    }
    expect(screen.queryByRole("region", { name: "确认交付参数" })).not.toBeInTheDocument();
  });

  it("routes inspect and screenshot CLI commands exclusively through browserCommandReply and browserCapturePage without calling browserSendCapture", async () => {
    const { client, emitBrowserCommand } = createMockClient();

    render(
      <AutopilotWorkspace
        active
        hosts={MOCK_HOSTS}
        tasks={MOCK_TASKS}
        client={client}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Token 过期边界未使用宽容窗口")).toBeInTheDocument();
    });

    // Trigger inspect command
    act(() => {
      emitBrowserCommand({
        requestId: "bcmd-inspect",
        runId: "run-inbox",
        action: "inspect",
      });
    });

    await waitFor(() => {
      expect(client.browserCommandReply).toHaveBeenCalledWith(
        expect.objectContaining({
          requestId: "bcmd-inspect",
          result: expect.objectContaining({
            url: "http://127.0.0.1:5173",
            capture: expect.objectContaining({ url: "http://127.0.0.1:5173" }),
          }),
        }),
      );
    });
    expect(client.browserSendCapture).not.toHaveBeenCalled();

    // Give iframe real dimensions so screenshot invokes browserCapturePage
    const iframe = screen.getByTitle("Embedded Preview") as HTMLIFrameElement;
    vi.spyOn(iframe, "getBoundingClientRect").mockReturnValue({
      x: 20,
      y: 40,
      left: 20,
      top: 40,
      width: 800,
      height: 500,
      right: 820,
      bottom: 540,
      toJSON: () => ({}),
    });

    act(() => {
      emitBrowserCommand({
        requestId: "bcmd-shot",
        runId: "run-inbox",
        action: "screenshot",
      });
    });

    await waitFor(() => {
      expect(client.browserCapturePage).toHaveBeenCalledWith({
        x: 20,
        y: 40,
        width: 800,
        height: 500,
      });
      expect(client.browserCommandReply).toHaveBeenCalledWith(
        expect.objectContaining({
          requestId: "bcmd-shot",
          result: expect.objectContaining({
            url: "http://127.0.0.1:5173",
            dataUrl: expect.stringMatching(/^data:image\/png;base64,/u),
          }),
        }),
      );
    });
    expect(client.browserSendCapture).not.toHaveBeenCalled();

    // When capturePage fails, reply with error instead of hanging or faking SVG
    vi.mocked(client.browserCapturePage!).mockRejectedValueOnce(new Error("window hidden"));
    act(() => {
      emitBrowserCommand({
        requestId: "bcmd-shot-fail",
        runId: "run-inbox",
        action: "screenshot",
      });
    });

    await waitFor(() => {
      expect(client.browserCommandReply).toHaveBeenCalledWith({
        requestId: "bcmd-shot-fail",
        error: "当前环境无法捕获真实页面像素截图（请确认内嵌浏览器已打开并可见）",
      });
    });
    expect(client.browserSendCapture).not.toHaveBeenCalled();
  });
});

function renderWorkspace(client?: AutopilotClient) {
  return render(<AutopilotWorkspace active hosts={MOCK_HOSTS} tasks={MOCK_TASKS} client={client} />);
}

describe("Autopilot workbench interactions", () => {
  it("opens setup from the empty workspace and empty task dialog after a snapshot failure", async () => {
    const invoke = vi.fn().mockRejectedValueOnce(new Error("Snapshot unavailable")).mockResolvedValue(undefined);
    vi.stubGlobal("moshi", { invoke });
    renderWorkspace();

    const banner = await screen.findByRole("status");
    expect(banner).toHaveTextContent("Snapshot unavailable");
    expect(invoke).toHaveBeenCalledWith(autopilotChannels.snapshot, undefined);
    fireEvent.click(within(banner).getByRole("button", { name: "关闭" }));
    expect(screen.queryByRole("status")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "配置项目 / Git Forge" }));
    const settings = screen.getByRole("dialog", { name: "Autopilot 配置中心" });
    expect(within(settings).getByRole("tab", { name: "项目 (0)", selected: true })).toBeVisible();
    fireEvent.click(within(settings).getByRole("button", { name: "关闭" }));
    fireEvent.click(screen.getByRole("button", { name: "+ 新建自治任务" }));
    const task = screen.getByRole("dialog", { name: "新建自治任务" });
    fireEvent.click(within(task).getByRole("button", { name: "前往配置项目" }));
    expect(screen.queryByRole("dialog", { name: "新建自治任务" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "Autopilot 配置中心" })).toBeVisible();
  });

  it("filters run lists, responds to focus and change events, and tears down the subscriptions", async () => {
    const { client } = createMockClient();
    const unsubscribeChanged = vi.fn(), unsubscribeFocus = vi.fn();
    vi.mocked(client.onAutopilotChanged).mockReturnValue(unsubscribeChanged);
    vi.mocked(client.onAutopilotFocus).mockReturnValue(unsubscribeFocus);
    const view = renderWorkspace(client);

    const runTitle = "修复远端 CUDA OOM 实验";
    const background = screen.getByRole("region", { name: "后台运行中" });
    expect(await within(background).findByRole("button", { name: new RegExp(runTitle) })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /moshihub Local/ }));
    expect(within(background).queryByRole("button", { name: new RegExp(runTitle) })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "显示全部" }));
    expect(within(background).getByRole("button", { name: new RegExp(runTitle) })).toBeVisible();

    const onFocusHandled = vi.fn();
    view.rerender(<AutopilotWorkspace active hosts={MOCK_HOSTS} tasks={MOCK_TASKS}
      client={client} focusRunId="run-running" onFocusHandled={onFocusHandled} />);
    expect(await screen.findByRole("heading", { name: runTitle })).toBeVisible();
    expect(onFocusHandled).toHaveBeenCalledOnce();

    const emitChanged = vi.mocked(client.onAutopilotChanged).mock.calls[0][0];
    vi.mocked(client.runDetail).mockClear();
    vi.mocked(client.snapshot).mockClear();
    await act(async () => { emitChanged({ reason: "updated", runIds: ["run-inbox"] }); });
    expect(client.snapshot).toHaveBeenCalledOnce();
    expect(client.runDetail).not.toHaveBeenCalled();
    await act(async () => { emitChanged({ reason: "updated" }); });
    expect(client.runDetail).toHaveBeenCalledExactlyOnceWith("run-running");

    fireEvent.click(screen.getByRole("tab", { name: /Diff 行内批注/ }));
    const emitFocus = vi.mocked(client.onAutopilotFocus).mock.calls[0][0];
    await act(async () => { emitFocus("run-inbox"); });
    expect(screen.getByRole("tab", { name: "概览与证据", selected: true })).toBeVisible();
    expect(screen.getByRole("heading", { name: "修复 CI 失败：token 过期校验" })).toBeVisible();

    view.unmount();
    expect(unsubscribeChanged).toHaveBeenCalledOnce();
    expect(unsubscribeFocus).toHaveBeenCalledOnce();
  });

  it("runs the watcher when there is no pending work and opens its settings tab", async () => {
    const { client } = createMockClient();
    vi.mocked(client.loopRunNow).mockResolvedValueOnce(null);
    renderWorkspace(client);
    fireEvent.click(await screen.findByRole("button", { name: /立即运行/ }));
    expect(await screen.findByRole("status")).toHaveTextContent("当前无待处理变更");
    expect(client.loopRunNow).toHaveBeenCalledWith("loop-ci");

    const watcher = screen.getByRole("region", { name: "自治循环 & Watcher" });
    fireEvent.click(within(watcher).getByRole("button", { name: "管理" }));
    const settings = screen.getByRole("dialog", { name: "Autopilot 配置中心" });
    expect(within(settings).getByRole("tab", { name: /自治循环 & Watcher/, selected: true })).toBeVisible();
  });

  it("updates the selected run through pause, resume, and cancel and reports a failed pause", async () => {
    const { client } = createMockClient();
    const snapshot = buildMockSnapshot();
    const run = snapshot.runs[1];
    const detail = buildMockDetail(snapshot);
    vi.mocked(client.runDetail).mockImplementation(async (id) => id === run.id
      ? { ...detail, run: { ...run }, approvals: [], decisions: [], comments: [] } : detail);
    vi.mocked(client.snapshot).mockImplementation(async () => ({ ...snapshot, runs: [...snapshot.runs] }));
    vi.mocked(client.runPause)
      .mockRejectedValueOnce("Pause unavailable")
      .mockImplementationOnce(async () => ({ ...run, state: (run.state = "paused") }));
    vi.mocked(client.runResume).mockImplementationOnce(async () => ({ ...run, state: (run.state = "running") }));
    vi.mocked(client.runCancel).mockImplementationOnce(async () => ({ ...run, state: (run.state = "cancelled") }));
    renderWorkspace(client);
    fireEvent.click(await screen.findByRole("button", { name: new RegExp(run.title) }));
    const workbench = within(screen.getByRole("main"));

    fireEvent.click(workbench.getByRole("button", { name: "暂停" }));
    expect(await workbench.findByRole("status")).toHaveTextContent("Pause unavailable");
    fireEvent.click(workbench.getByRole("button", { name: "暂停" }));
    expect(await workbench.findByText("已暂停")).toBeVisible();
    fireEvent.click(workbench.getByRole("button", { name: "恢复执行" }));
    expect(await workbench.findByRole("button", { name: "暂停" })).toBeVisible();
    fireEvent.click(workbench.getByRole("button", { name: "取消任务" }));
    expect(await workbench.findByText("已取消")).toBeVisible();
    expect(workbench.queryByRole("button", { name: "取消任务" })).toBeNull();
    expect(client.runPause).toHaveBeenNthCalledWith(2, run.id);
    expect(client.runResume).toHaveBeenCalledExactlyOnceWith(run.id);
    expect(client.runCancel).toHaveBeenCalledExactlyOnceWith(run.id);
  });

  it("submits a custom decision, denies approval, and trims follow-up instructions", async () => {
    const { client } = createMockClient();
    renderWorkspace(client);
    const answer = await screen.findByRole("textbox", { name: /自定义回答/ });
    const submit = screen.getByRole("button", { name: "提交回答" });
    expect(submit).toBeDisabled();
    fireEvent.change(answer, { target: { value: "  Keep 45 seconds  " } });
    fireEvent.click(submit);
    await waitFor(() => expect(answer).toHaveValue(""));
    expect(client.decisionAnswer).toHaveBeenCalledWith({ decisionId: "dec-1", answer: "Keep 45 seconds" });

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "拒绝" })); });
    expect(client.approvalDecide).toHaveBeenCalledExactlyOnceWith({ approvalId: "app-1", decision: "denied" });

    const followUp = screen.getByRole("textbox", { name: "追问或补充指令" });
    fireEvent.change(followUp, { target: { value: "  Include regression results  " } });
    fireEvent.click(screen.getByRole("button", { name: "发送指令" }));
    await waitFor(() => expect(followUp).toHaveValue(""));
    expect(client.runFollowUp).toHaveBeenCalledExactlyOnceWith({ runId: "run-inbox", prompt: "Include regression results" });
  });

  it("sends edited ship parameters only after confirmation", async () => {
    const { client } = createMockClient();
    vi.mocked(client.runShip).mockResolvedValue({ ok: true, message: "交付完成" });
    renderWorkspace(client);
    await screen.findByText("Token 过期边界未使用宽容窗口");
    const shipDialog = () => within(screen.getByRole("region", { name: "确认交付参数" }));
    const confirm = async () => {
      await act(async () => { fireEvent.click(shipDialog().getByRole("button", { name: "确认执行" })); });
      expect(screen.queryByRole("region", { name: "确认交付参数" })).toBeNull();
    };

    fireEvent.click(screen.getByRole("button", { name: "丢弃并清理 Worktree" }));
    expect(shipDialog().getByRole("checkbox")).toBeChecked();
    fireEvent.click(shipDialog().getByRole("button", { name: "取消" }));
    expect(client.runShip).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Commit" }));
    fireEvent.change(shipDialog().getByRole("textbox", { name: "Commit Message" }), { target: { value: "  Fix clock skew  " } });
    await confirm();
    expect(client.runShip).toHaveBeenLastCalledWith(expect.objectContaining({
      action: "commit", runId: "run-inbox", commitMessage: "Fix clock skew",
    }));

    fireEvent.click(screen.getByRole("button", { name: "创建 PR·MR" }));
    fireEvent.change(shipDialog().getByRole("textbox", { name: "PR / MR 描述" }), { target: { value: "  Regression covered  " } });
    await confirm();
    expect(client.runShip).toHaveBeenLastCalledWith(expect.objectContaining({ action: "create_pr", prBody: "Regression covered" }));

    fireEvent.click(screen.getByRole("button", { name: "合并回主分支" }));
    fireEvent.change(shipDialog().getByRole("textbox", { name: "目标分支" }), { target: { value: "  release  " } });
    fireEvent.click(shipDialog().getByRole("checkbox"));
    await confirm();
    expect(client.runShip).toHaveBeenLastCalledWith(expect.objectContaining({ action: "merge", targetBranch: "release", cleanWorktree: false }));
    expect(await screen.findByRole("status")).toHaveTextContent("交付完成");
  });

  it("retries detail and diff failures, saves and deletes an inline draft, and reports a failed batch send", async () => {
    const { client } = createMockClient();
    vi.mocked(client.runDetail).mockRejectedValueOnce(new Error("Run detail failed"));
    vi.mocked(client.runDiff).mockRejectedValueOnce(new Error("Diff unavailable"));
    vi.mocked(client.commentSendBatch).mockRejectedValueOnce(new Error("Agent disconnected"));
    renderWorkspace(client);
    expect(await screen.findByRole("status")).toHaveTextContent("Run detail failed");

    const emitChanged = vi.mocked(client.onAutopilotChanged).mock.calls[0][0];
    await act(async () => { emitChanged({ reason: "ready", runIds: ["run-inbox"] }); });
    expect(screen.getByText("Token 过期边界未使用宽容窗口")).toBeVisible();

    fireEvent.click(screen.getByRole("tab", { name: /Diff 行内批注/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Diff unavailable");
    fireEvent.click(screen.getByRole("button", { name: "刷新 Diff" }));
    const line = await screen.findByTitle("在新行 #41 添加批注");
    fireEvent.click(line);
    const comment = screen.getByRole("textbox", { name: "行内批注内容" });
    fireEvent.change(comment, { target: { value: "  Add a test for expiry  " } });
    fireEvent.keyDown(comment, { key: "Enter", ctrlKey: true });
    const draft = await screen.findByText("Add a test for expiry", { selector: "div" });
    expect(client.commentAdd).toHaveBeenCalledExactlyOnceWith({
      runId: "run-inbox", filePath: "src/auth.ts", line: 41, side: "new", body: "Add a test for expiry",
    });

    fireEvent.click(within(draft.parentElement!).getByRole("button", { name: "删除" }));
    await waitFor(() => expect(draft).not.toBeInTheDocument());
    expect(client.commentDelete).toHaveBeenCalledExactlyOnceWith({ runId: "run-inbox", commentId: "cm-added" });
    fireEvent.click(screen.getByRole("button", { name: /发送 1 条批注/ }));
    expect(await screen.findByRole("status")).toHaveTextContent("Agent disconnected");
    expect(client.commentSendBatch).toHaveBeenCalledExactlyOnceWith({ runId: "run-inbox" });

    let rejectRefresh!: (error: Error) => void;
    vi.mocked(client.runDiff).mockReturnValueOnce(new Promise((_, reject) => { rejectRefresh = reject; }));
    fireEvent.click(screen.getByRole("button", { name: "刷新 Diff" }));
    expect(screen.getByRole("button", { name: /src\/auth\.ts/ })).toBeVisible();
    await act(async () => { rejectRefresh(new Error("Diff refresh failed")); });
    expect(screen.getByRole("alert")).toHaveTextContent("Diff refresh failed");
    expect(screen.queryByRole("button", { name: /src\/auth\.ts/ })).toBeNull();
  });

  it("clears the previous run’s files and inline drafts while the next run’s diff loads and after it fails", async () => {
    const { client } = createMockClient();
    const previousPath = "only-in-previous-run.ts";
    const previousDiff: RunDiffSnapshot = {
      runId: "run-inbox",
      files: [{ path: previousPath, status: "modified", additions: 1, deletions: 1 }],
      patches: { [previousPath]: "@@ -41 +41 @@\n-old\n+new\n" },
    };
    let resolvePreviousRefresh!: (diff: RunDiffSnapshot) => void;
    let rejectNextDiff!: (error: Error) => void;
    const nextDiff = new Promise<RunDiffSnapshot>((_, reject) => { rejectNextDiff = reject; });
    vi.mocked(client.runDiff).mockImplementation((runId) => runId === previousDiff.runId
      ? Promise.resolve(previousDiff)
      : nextDiff);

    renderWorkspace(client);
    await screen.findByText("Token 过期边界未使用宽容窗口");
    fireEvent.click(screen.getByRole("tab", { name: /Diff 行内批注/ }));
    const file = await screen.findByRole("button", { name: /only-in-previous-run\.ts/ });
    fireEvent.click(file);
    fireEvent.click(screen.getByTitle("在新行 #41 添加批注"));
    fireEvent.change(screen.getByRole("textbox", { name: "行内批注内容" }), { target: { value: "Draft for the previous run" } });
    expect(screen.getByRole("button", { name: /发送 1 条批注/ })).toBeEnabled();

    vi.mocked(client.runDiff).mockReturnValueOnce(new Promise((resolve) => { resolvePreviousRefresh = resolve; }));
    fireEvent.click(screen.getByRole("button", { name: "刷新 Diff" }));
    fireEvent.click(screen.getByRole("button", { name: /修复远端 CUDA OOM 实验/ }));
    expect(client.runDiff).toHaveBeenLastCalledWith("run-running");
    expect(file).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "行内批注内容" })).toBeNull();
    expect(screen.getByRole("button", { name: /发送 0 条批注/ })).toBeDisabled();

    await act(async () => { resolvePreviousRefresh(previousDiff); });
    expect(screen.getByText("正在加载代码变更...")).toBeVisible();
    expect(screen.queryByText(previousPath)).toBeNull();
    await act(async () => { rejectNextDiff(new Error("Diff unavailable for the next run")); });
    expect(screen.getByRole("alert")).toHaveTextContent("Diff unavailable for the next run");
    expect(screen.queryByText(previousPath)).toBeNull();
    expect(screen.queryByTitle("在新行 #41 添加批注")).toBeNull();
    expect(client.commentAdd).not.toHaveBeenCalled();
    expect(client.commentSendBatch).not.toHaveBeenCalled();
  });

  it("navigates and submits manually captured browser context from the workbench", async () => {
    const { client } = createMockClient();
    renderWorkspace(client);
    fireEvent.click(await screen.findByRole("tab", { name: /内嵌浏览器/ }));
    fireEvent.change(screen.getByRole("textbox", { name: "预览地址" }), { target: { value: "https://example.test/page" } });
    fireEvent.click(screen.getByRole("button", { name: "打开" }));
    expect(client.browserNavigate).toHaveBeenCalledWith({ runId: "run-inbox", url: "https://example.test/page" });

    fireEvent.click(screen.getByRole("button", { name: "手动捕获节点" }));
    fireEvent.change(screen.getByRole("textbox", { name: "目标 CSS 选择器或区域" }), { target: { value: ".hero" } });
    fireEvent.change(screen.getByRole("textbox", { name: "元素文本摘要" }), { target: { value: "Welcome" } });
    fireEvent.click(screen.getByRole("button", { name: "捕获到上下文托盘" }));
    fireEvent.change(screen.getByRole("textbox", { name: "修改指令" }), { target: { value: "  Increase padding  " } });
    fireEvent.click(screen.getByRole("button", { name: "发送给 Agent 修改" }));
    expect(await screen.findByText("已将 .hero 的 Design Mode 上下文发送给 Agent")).toBeVisible();
    expect(client.browserSendCapture).toHaveBeenCalledExactlyOnceWith({
      runId: "run-inbox", note: "Increase padding",
      capture: expect.objectContaining({ url: "https://example.test/page", selector: ".hero", textSnippet: "Welcome" }),
    });
    fireEvent.click(screen.getByRole("tab", { name: "概览与证据" }));
    expect(screen.queryByTitle("Embedded Preview")).toBeNull();
  });

  it("falls back to the run’s remote terminal metadata and supports copy and resume", async () => {
    const { client } = createMockClient();
    const snapshot = buildMockSnapshot();
    const run = { ...snapshot.runs[1], sessionId: "remote-session" };
    vi.mocked(client.snapshot).mockResolvedValue({ ...snapshot, runs: [run] });
    vi.mocked(client.runDetail).mockResolvedValue({ ...buildMockDetail(snapshot), run });
    vi.mocked(client.runTerminalCommand).mockRejectedValue(new Error("Terminal lookup unavailable"));
    const onOpenTerminalPath = vi.fn();
    const invoke = vi.fn().mockRejectedValue(new Error("Native clipboard unavailable"));
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("moshi", { invoke });
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    render(<AutopilotWorkspace active hosts={MOCK_HOSTS} tasks={MOCK_TASKS} client={client} onOpenTerminalPath={onOpenTerminalPath} />);
    await screen.findByRole("heading", { name: run.title });
    await act(async () => { fireEvent.click(screen.getByRole("tab", { name: "Worktree 终端" })); });
    expect(client.runTerminalCommand).toHaveBeenCalledWith(run.id);
    expect(screen.getByText("codex resume 'remote-session'")).toBeVisible();

    vi.useFakeTimers();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "复制目录路径" })); });
    expect(invoke).toHaveBeenCalledExactlyOnceWith(ipcChannels.clipboardWriteText, { text: "/data/trainer" });
    expect(writeText).toHaveBeenCalledWith("/data/trainer");
    expect(screen.getByText("已复制工作目录路径")).toBeVisible();
    await act(async () => { vi.advanceTimersByTime(2000); });
    expect(screen.queryByText("已复制工作目录路径")).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "复制 Resume 命令" })); });
    expect(invoke).toHaveBeenLastCalledWith(ipcChannels.clipboardWriteText, { text: "codex resume 'remote-session'" });
    expect(writeText).toHaveBeenLastCalledWith("codex resume 'remote-session'");
    fireEvent.click(screen.getByRole("button", { name: "在终端打开 Worktree" }));
    fireEvent.click(screen.getByRole("button", { name: "在终端恢复 Agent 会话" }));
    expect(onOpenTerminalPath.mock.calls).toEqual([
      [{ hostId: "host-gpu", cwd: "/data/trainer" }],
      [{ hostId: "host-gpu", cwd: "/data/trainer", command: "codex resume 'remote-session'" }],
    ]);
  });

  it("renders clean English UI across workspace tabs, task dialog, and settings modal without Chinese leaks", async () => {
    const CJK_RE = /[\u4e00-\u9fff]/u;
    const assertNoChineseLeak = (root: HTMLElement): void => {
      expect(root.textContent ?? "").not.toMatch(CJK_RE);
      for (const el of root.querySelectorAll("[aria-label], [placeholder], [title]")) {
        for (const attr of ["aria-label", "placeholder", "title"]) {
          const val = el.getAttribute(attr);
          if (val) {
            expect(val).not.toMatch(CJK_RE);
          }
        }
      }
    };

    const { client } = createMockClient();
    const baseSnapshot = buildMockSnapshot();
    const enRun = {
      ...baseSnapshot.runs[0],
      title: "Fix CI failure: token expiry skew",
      goal: "Fix auth.test.ts failure",
      summary: "Fixed clock skew check and verified all unit tests.",
      lastCrossReview: {
        ...baseSnapshot.runs[0].lastCrossReview!,
        findings: "Minimal diff with complete edge-case coverage.",
      },
    };
    const enSnapshot: AutopilotSnapshot = {
      ...baseSnapshot,
      forges: baseSnapshot.forges.map((f) => ({
        ...f,
        name: f.kind === "gitlab" ? "Internal GitLab" : f.name,
      })),
      loops: baseSnapshot.loops.map((l) => ({
        ...l,
        name: "Auto-fix CI failures",
        prompt: "Diagnose and fix failed CI jobs",
      })),
      runs: [
        enRun,
        {
          ...baseSnapshot.runs[1],
          title: "Fix remote CUDA OOM experiment",
          goal: "Lower batch size and confirm convergence",
        },
        {
          ...baseSnapshot.runs[2],
          title: "Nightly read-only security audit",
          goal: "Audit XSS and command injection vectors",
        },
      ],
    };
    const enDetail: AutopilotRunDetail = {
      run: enRun,
      events: [
        {
          id: "ev-en-1",
          runId: enRun.id,
          at: "2026-11-25T10:01:00Z",
          kind: "state",
          title: "Worktree ready",
          detail: "moshi/ap-01",
        },
      ],
      findings: [
        {
          id: "f-en-1",
          runId: enRun.id,
          severity: "high",
          title: "Missing clock skew tolerance on token expiry",
          file: "src/auth.ts",
          line: 42,
          evidence: "expected valid token within 30s skew",
          reproduced: true,
          createdAt: "2026-11-25T10:05:00Z",
        },
      ],
      decisions: [
        {
          id: "dec-en-1",
          runId: enRun.id,
          title: "Choose default clock skew tolerance",
          question: "What JWT clock skew tolerance should be used?",
          options: ["30s (Recommended)", "60s"],
          allowCustom: true,
          status: "open",
          createdAt: "2026-11-25T10:06:00Z",
        },
      ],
      approvals: [
        {
          id: "app-en-1",
          runId: enRun.id,
          title: "Run high-risk command",
          detail: "git push origin moshi/ap-01",
          risk: "hard_floor",
          status: "open",
          createdAt: "2026-11-25T10:07:00Z",
        },
      ],
      comments: [
        {
          id: "cm-en-1",
          runId: enRun.id,
          filePath: "src/auth.ts",
          line: 42,
          side: "new",
          body: "Document the skew window source",
          status: "draft",
          createdAt: "2026-11-25T10:17:00Z",
        },
      ],
      subWorkers: [
        {
          id: "sw-en-1",
          parentRunId: enRun.id,
          backend: "codex",
          prompt: "Reproduce auth.test.ts edge cases",
          readOnly: true,
          cwd: "/Users/dev/.moshi/worktrees/ap-01",
          state: "completed",
          result: "Reproduced successfully",
          createdAt: "2026-11-25T10:02:00Z",
          finishedAt: "2026-11-25T10:04:00Z",
        },
      ],
    };
    const enTasks: TaskRecord[] = [
      {
        id: "task-en-1",
        title: "Fix auth refresh flicker",
        description: "Avoid duplicate token refresh calls",
        stage: "develop",
        priority: "high",
        checklist: [{ id: "ck-1", title: "Add unit tests", done: false }],
        createdAt: "2026-11-25T08:00:00Z",
        updatedAt: "2026-11-25T08:00:00Z",
      },
    ];

    vi.mocked(client.snapshot).mockResolvedValue(enSnapshot);
    vi.mocked(client.runDetail).mockResolvedValue(enDetail);

    const { container } = render(
      <AutopilotWorkspace
        active
        language="en"
        hosts={MOCK_HOSTS}
        tasks={enTasks}
        client={client}
      />,
    );

    // Overview tab & sidebar
    await screen.findByText("Missing clock skew tolerance on token expiry");
    expect(screen.getByText("Review Inbox")).toBeVisible();
    expect(screen.getByText("Running in Background")).toBeVisible();
    expect(screen.getByText("Loops & Watchers")).toBeVisible();
    expect(screen.getByRole("button", { name: "+ New Task" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Create PR/MR" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Create PR/MR" }));
    expect(screen.getByText("Confirm creating GitHub PR / GitLab MR")).toBeVisible();
    assertNoChineseLeak(container);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    // Diff & Inline Review tab
    fireEvent.click(screen.getByRole("tab", { name: /Diff & Inline Review/ }));
    await screen.findByRole("button", { name: "Refresh Diff" });
    fireEvent.click(await screen.findByTitle("Add comment on new line #41"));
    expect(screen.getByLabelText("Inline comment")).toBeVisible();
    assertNoChineseLeak(container);

    // Embedded Browser & Design Mode tab
    fireEvent.click(screen.getByRole("tab", { name: /Embedded Browser & Design Mode/ }));
    expect(screen.getByLabelText("Preview URL")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Capture Element Manually" }));
    fireEvent.change(screen.getByLabelText("Preview URL"), { target: { value: "javascript:alert(1)" } });
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(screen.getByRole("alert")).toHaveTextContent(/Unsupported URL protocol/);
    assertNoChineseLeak(container);

    // Worktree Terminal tab
    await act(async () => {
      fireEvent.click(screen.getByRole("tab", { name: "Worktree Terminal" }));
    });
    expect(screen.getByText("Worktree & Native Session Handoff")).toBeVisible();
    assertNoChineseLeak(container);

    // Task Dialog (Create & Dispatch tabs)
    fireEvent.click(screen.getByRole("button", { name: "+ New Task" }));
    expect(screen.getByRole("dialog", { name: "New Autopilot Task" })).toBeVisible();
    assertNoChineseLeak(container);
    fireEvent.click(screen.getByRole("tab", { name: /From Board/ }));
    expect(screen.getByText(/Select board tasks to dispatch/)).toBeVisible();
    assertNoChineseLeak(container);
    fireEvent.click(screen.getAllByRole("button", { name: "Cancel" })[0]);

    // Project Settings Modal (all 4 tabs)
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Settings / Forge" }));
    });
    expect(screen.getByRole("dialog", { name: "Autopilot Settings" })).toBeVisible();
    assertNoChineseLeak(container);

    fireEvent.click(screen.getByRole("tab", { name: /Git Forges/ }));
    fireEvent.click(screen.getByRole("button", { name: "+ Self-Hosted GitLab" }));
    assertNoChineseLeak(container);

    fireEvent.click(screen.getByRole("tab", { name: /Loops & Watchers/ }));
    assertNoChineseLeak(container);

    fireEvent.click(screen.getByRole("tab", { name: "Global Settings" }));
    assertNoChineseLeak(container);
  });

  it("mounts EmbeddedBrowserPane using the native WebContentsView slot contract when Electron host is available", async () => {
    const { client } = createMockClient();
    const invoke = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("moshi", { invoke });
    const rect = {
      x: 10,
      y: 20,
      left: 10,
      top: 20,
      width: 800,
      height: 500,
      right: 810,
      bottom: 520,
      toJSON: () => ({}),
    };
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(rect);
    vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([rect] as unknown as DOMRectList);

    const { container } = render(
      <AutopilotWorkspace active hosts={MOCK_HOSTS} tasks={MOCK_TASKS} client={client} />,
    );

    await waitFor(() => {
      expect(screen.getByText("Token 过期边界未使用宽容窗口")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("tab", { name: /内嵌浏览器/ }));

    const slot = screen.getByTestId("embedded-browser-web-slot");
    expect(slot).toHaveClass("right-surface-web-slot");
    expect(slot).toHaveAttribute("data-surface-web-id", "autopilot-browser:run-inbox");
    expect(slot).toHaveAttribute("data-surface-web-url", "http://127.0.0.1:5173");
    expect(slot).toHaveAttribute("data-surface-web-reclaim-policy", "stateful-interactive");
    expect(container.querySelector("iframe")).toBeNull();
    expect(invoke).toHaveBeenCalledWith(surfaceWorkbenchChannels.webSync, [
      expect.objectContaining({
        id: "autopilot-browser:run-inbox",
        kind: "browser",
        url: "http://127.0.0.1:5173",
        reclaimPolicy: "stateful-interactive",
      }),
    ]);
  });

  it("releases native WebContentsView sync ownership when AutopilotWorkspace becomes inactive", async () => {
    const { client } = createMockClient();
    const invoke = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("moshi", { invoke });
    const rect = {
      x: 10,
      y: 20,
      left: 10,
      top: 20,
      width: 800,
      height: 500,
      right: 810,
      bottom: 520,
      toJSON: () => ({}),
    };
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(rect);
    vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([rect] as unknown as DOMRectList);

    const { rerender } = render(
      <AutopilotWorkspace active hosts={MOCK_HOSTS} tasks={MOCK_TASKS} client={client} />,
    );

    await waitFor(() => {
      expect(screen.getByText("Token 过期边界未使用宽容窗口")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("tab", { name: /内嵌浏览器/ }));
    expect(invoke).toHaveBeenCalledWith(surfaceWorkbenchChannels.webSync, [
      expect.objectContaining({ id: "autopilot-browser:run-inbox" }),
    ]);

    invoke.mockClear();
    rerender(
      <AutopilotWorkspace active={false} hosts={MOCK_HOSTS} tasks={MOCK_TASKS} client={client} />,
    );
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith(surfaceWorkbenchChannels.webSync, []);

    // Subsequent DOM mutations while Autopilot is hidden must not clear the workbench webview
    invoke.mockClear();
    const marker = document.createElement("div");
    document.body.appendChild(marker);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(invoke).not.toHaveBeenCalledWith(surfaceWorkbenchChannels.webSync, expect.anything());
    marker.remove();
  });
});
