// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AutopilotProject,
  AutopilotRun,
} from "../../../shared/autopilot-contracts";
import type { TaskRecord } from "../../../shared/contracts";
import type { AgentBackendDescription } from "../../../shared/execution-contracts";
import type { AutopilotClient } from "./autopilot-client";
import { AutopilotTaskDialog } from "./AutopilotTaskDialog";

afterEach(() => {
  cleanup();
});

function makeProject(overrides: Partial<AutopilotProject> = {}): AutopilotProject {
  return {
    id: "proj-1",
    name: "moshihub",
    location: { kind: "local" },
    path: "/Users/dev/moshihub",
    isolation: "worktree",
    baseBranch: "main",
    defaultBackend: "claude",
    verifyCommands: ["npm test"],
    symlinks: [],
    copyIgnored: [],
    setupCommands: [],
    crossReviewEnabled: false,
    createdAt: "2026-11-25T00:00:00Z",
    updatedAt: "2026-11-25T00:00:00Z",
    ...overrides,
  };
}

function makeTask(id: string, title: string): TaskRecord {
  return {
    id,
    title,
    description: `${title} description`,
    stage: "develop",
    priority: "high",
    checklist: [],
    createdAt: "2026-11-25T08:00:00Z",
    updatedAt: "2026-11-25T08:00:00Z",
  };
}

const BACKENDS: AgentBackendDescription[] = [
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
];

function createStubClient(): AutopilotClient {
  const mockRun: AutopilotRun = {
    id: "run-created",
    projectId: "proj-1",
    title: "Created Run",
    goal: "Fix bug",
    kind: "general",
    trigger: "manual",
    readOnly: false,
    backend: "claude",
    state: "queued",
    rounds: 0,
    maxRounds: 20,
    verifyRetries: 0,
    maxVerifyRetries: 4,
    reviewRetries: 0,
    maxReviewRetries: 2,
    unread: false,
    createdAt: "2026-11-25T10:00:00Z",
    updatedAt: "2026-11-25T10:00:00Z",
  };

  return {
    snapshot: vi.fn(),
    projectList: vi.fn(),
    projectSave: vi.fn(),
    projectDelete: vi.fn(),
    projectPickLocal: vi.fn(),
    projectInspectYaml: vi.fn(),
    forgeSave: vi.fn(),
    forgeDelete: vi.fn(),
    forgeTest: vi.fn(),
    loopSave: vi.fn(),
    loopDelete: vi.fn(),
    loopRunNow: vi.fn(),
    runCreate: vi.fn().mockResolvedValue(mockRun),
    runDetail: vi.fn(),
    runPause: vi.fn(),
    runResume: vi.fn(),
    runCancel: vi.fn(),
    runFollowUp: vi.fn(),
    runMarkRead: vi.fn(),
    runDiff: vi.fn(),
    runShip: vi.fn(),
    runTerminalCommand: vi.fn(),
    commentAdd: vi.fn(),
    commentDelete: vi.fn(),
    commentSendBatch: vi.fn(),
    decisionAnswer: vi.fn(),
    approvalDecide: vi.fn(),
    browserNavigate: vi.fn(),
    browserSendCapture: vi.fn(),
    browserCommandReply: vi.fn().mockResolvedValue({ ok: true }),
    browserCapturePage: vi.fn(),
    settingsSave: vi.fn(),
    agentSecretStatus: vi.fn(),
    agentSecretSet: vi.fn(),
    agentSecretClear: vi.fn(),
    taskDispatch: vi.fn().mockResolvedValue([mockRun]),
    taskLinks: vi.fn(),
    invoke: vi.fn(),
    onAutopilotChanged: vi.fn().mockReturnValue(() => undefined),
    onAutopilotFocus: vi.fn().mockReturnValue(() => undefined),
    onAutopilotBrowserCommand: vi.fn().mockReturnValue(() => undefined),
  };
}

describe("AutopilotTaskDialog", () => {
  it("preserves an explicit sandbox choice across task types and passes it to runCreate", async () => {
    const client = createStubClient();
    const onClose = vi.fn();
    const props = { projects: [makeProject()], backends: BACKENDS, client, onClose };
    const { rerender } = render(<AutopilotTaskDialog {...props} open />);
    const changeKind = (value: string) => fireEvent.change(screen.getByLabelText("任务类型"), { target: { value } });
    const sandbox = () => screen.getByLabelText(/只读沙盒模式/);
    changeKind("audit");
    expect(sandbox()).toBeChecked();
    changeKind("fix_review");
    expect(sandbox()).not.toBeChecked();
    fireEvent.click(sandbox());
    fireEvent.change(screen.getByLabelText("任务目标"), { target: { value: "仅审查差异" } });
    changeKind("fix_ci");
    expect(sandbox()).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "启动自治任务" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(client.runCreate).toHaveBeenCalledWith(expect.objectContaining({ kind: "fix_ci", readOnly: true }));

    rerender(<AutopilotTaskDialog {...props} open={false} />);
    rerender(<AutopilotTaskDialog {...props} open />);
    expect(sandbox()).not.toBeChecked();
    changeKind("audit");
    expect(sandbox()).toBeChecked();
  });

  it("disables dispatch for empty, unchecked and removed board tasks and preserves read-only dispatch", async () => {
    const client = createStubClient();
    const onClose = vi.fn();
    const dialog = (tasks: TaskRecord[]) => (
      <AutopilotTaskDialog open projects={[makeProject()]} backends={BACKENDS} tasks={tasks} client={client} onClose={onClose} />
    );
    const { rerender } = render(dialog([]));
    fireEvent.click(screen.getByRole("tab", { name: /从看板派发/ }));
    const dispatch = () => screen.getByRole("button", { name: /派发 .* 个任务到 Autopilot/ });
    expect(dispatch()).toBeDisabled();
    const tasks = [makeTask("one", "任务一"), makeTask("two", "任务二")];
    rerender(dialog(tasks));
    expect(dispatch()).toBeDisabled();
    fireEvent.click(screen.getAllByRole("checkbox")[0]);
    expect(dispatch()).toBeEnabled();
    rerender(dialog([tasks[1]]));
    expect(dispatch()).toBeDisabled();
    fireEvent.click(screen.getAllByRole("checkbox")[0]);
    fireEvent.click(screen.getByLabelText(/只读沙盒模式/));
    fireEvent.change(screen.getByLabelText("任务类型"), { target: { value: "fix_ci" } });
    fireEvent.click(dispatch());
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(client.taskDispatch).toHaveBeenCalledWith(expect.objectContaining({ taskIds: ["two"], readOnly: true }));
  });

  it("cycles through enabled controls, keeps focus off Bot and returns it to the opener on Escape", () => {
    const client = createStubClient();
    const onClose = vi.fn();
    const view = (open: boolean) => (
      <>
        <button type="button">新建 Autopilot 任务</button>
        <button type="button">Bot</button>
        <AutopilotTaskDialog open={open} projects={[makeProject()]} backends={BACKENDS} client={client} onClose={onClose} />
      </>
    );
    const { rerender } = render(view(false));
    const trigger = screen.getByText("新建 Autopilot 任务");
    trigger.focus();
    rerender(view(true));
    const close = screen.getByRole("button", { name: "关闭" });
    expect(close).toHaveFocus();
    fireEvent.keyDown(close, { key: "Tab" });
    expect(screen.getByRole("tab", { name: "新建自治任务" })).toHaveFocus();
    screen.getByText("Bot").focus();
    expect(close).toHaveFocus();
    fireEvent.keyDown(close, { key: "Tab", shiftKey: true });
    const submit = screen.getByRole("button", { name: "启动自治任务" });
    expect(submit).toHaveFocus();
    fireEvent.keyDown(submit, { key: "Tab" });
    expect(close).toHaveFocus();
    fireEvent.click(screen.getByRole("tab", { name: /从看板派发/ }));
    fireEvent.keyDown(close, { key: "Tab", shiftKey: true });
    const cancel = screen.getByRole("button", { name: "取消" });
    expect(cancel).toHaveFocus();
    fireEvent.keyDown(cancel, { key: "Escape", isComposing: true });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(cancel, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
    rerender(view(false));
    expect(trigger).toHaveFocus();
  });

  it("preserves user draft (title, goal, kind, readOnly) when projects and tasks array references update while open", () => {
    const client = createStubClient();
    const initialProjects = [makeProject({ id: "proj-1", name: "moshihub" })];
    const initialTasks = [makeTask("task-1", "修复登录抖动")];

    const { rerender } = render(
      <AutopilotTaskDialog
        open
        mode="create"
        projects={initialProjects}
        backends={BACKENDS}
        tasks={initialTasks}
        client={client}
        onClose={vi.fn()}
      />,
    );

    const titleInput = screen.getByLabelText("任务标题") as HTMLInputElement;
    const goalInput = screen.getByLabelText("任务目标") as HTMLTextAreaElement;
    const kindSelect = screen.getByLabelText("任务类型") as HTMLSelectElement;
    const readOnlyCheckbox = screen.getByLabelText(
      /只读沙盒模式/,
    ) as HTMLInputElement;

    fireEvent.change(titleInput, { target: { value: "修复打包 CSP 限制" } });
    fireEvent.change(goalInput, {
      target: { value: "确保内嵌浏览器允许加载 localhost 与 https 预览页面" },
    });
    fireEvent.change(kindSelect, { target: { value: "fix_ci" } });
    fireEvent.click(readOnlyCheckbox);

    expect(titleInput.value).toBe("修复打包 CSP 限制");
    expect(goalInput.value).toBe("确保内嵌浏览器允许加载 localhost 与 https 预览页面");
    expect(kindSelect.value).toBe("fix_ci");
    expect(readOnlyCheckbox.checked).toBe(true);

    // Simulate background snapshot refresh providing brand-new array references
    rerender(
      <AutopilotTaskDialog
        open
        mode="create"
        projects={[
          makeProject({ id: "proj-1", name: "moshihub" }),
          makeProject({ id: "proj-2", name: "trainer-cpp", defaultBackend: "codex" }),
        ]}
        backends={[...BACKENDS]}
        tasks={[makeTask("task-1", "修复登录抖动"), makeTask("task-2", "新增巡检规则")]}
        client={client}
        onClose={vi.fn()}
      />,
    );

    expect((screen.getByLabelText("任务标题") as HTMLInputElement).value).toBe("修复打包 CSP 限制");
    expect((screen.getByLabelText("任务目标") as HTMLTextAreaElement).value).toBe(
      "确保内嵌浏览器允许加载 localhost 与 https 预览页面",
    );
    expect((screen.getByLabelText("任务类型") as HTMLSelectElement).value).toBe("fix_ci");
    expect((screen.getByLabelText(/只读沙盒模式/) as HTMLInputElement).checked).toBe(true);
  });

  it("preserves dispatch selections and extraPrompt when tasks/projects refresh while open", () => {
    const client = createStubClient();
    const task1 = makeTask("task-1", "任务一");
    const task2 = makeTask("task-2", "任务二");

    const { rerender } = render(
      <AutopilotTaskDialog
        open
        mode="dispatch"
        projects={[makeProject()]}
        backends={BACKENDS}
        tasks={[task1, task2]}
        client={client}
        onClose={vi.fn()}
      />,
    );

    const checkboxes = screen.getAllByRole("checkbox");
    // checkboxes[0] = task-1 (auto-selected on open), checkboxes[1] = task-2, checkboxes[2] = readOnly
    expect(checkboxes[0]).toBeChecked();
    expect(checkboxes[1]).not.toBeChecked();

    fireEvent.click(checkboxes[0]); // uncheck task-1
    fireEvent.click(checkboxes[1]); // check task-2
    fireEvent.change(screen.getByLabelText("补充指令"), {
      target: { value: "请附带完整的单测" },
    });

    // Background snapshot update with fresh arrays
    rerender(
      <AutopilotTaskDialog
        open
        mode="dispatch"
        projects={[makeProject()]}
        backends={[...BACKENDS]}
        tasks={[makeTask("task-1", "任务一"), makeTask("task-2", "任务二")]}
        client={client}
        onClose={vi.fn()}
      />,
    );

    const updatedCheckboxes = screen.getAllByRole("checkbox");
    expect(updatedCheckboxes[0]).not.toBeChecked();
    expect(updatedCheckboxes[1]).toBeChecked();
    expect((screen.getByLabelText("补充指令") as HTMLTextAreaElement).value).toBe(
      "请附带完整的单测",
    );
  });

  it("gently populates default projectId when projects arrive after opening, and resets fields only on closed -> open", async () => {
    const client = createStubClient();
    const onClose = vi.fn();

    // Open initially with empty projects list
    const { rerender } = render(
      <AutopilotTaskDialog
        open
        mode="create"
        projects={[]}
        backends={BACKENDS}
        tasks={[]}
        client={client}
        onClose={onClose}
      />,
    );

    expect(screen.getByText(/还没有配置任何项目/)).toBeInTheDocument();

    // Projects arrive asynchronously while dialog remains open
    const arrivedProject = makeProject({ id: "proj-arrived", name: "arrived-repo", defaultBackend: "codex" });
    rerender(
      <AutopilotTaskDialog
        open
        mode="create"
        projects={[arrivedProject]}
        backends={BACKENDS}
        tasks={[]}
        client={client}
        onClose={onClose}
      />,
    );

    expect((screen.getByLabelText("目标项目") as HTMLSelectElement).value).toBe("proj-arrived");
    expect((screen.getByLabelText("执行 Agent") as HTMLSelectElement).value).toBe("codex");

    // Type draft
    fireEvent.change(screen.getByLabelText("任务目标"), { target: { value: "草稿目标" } });
    expect((screen.getByLabelText("任务目标") as HTMLTextAreaElement).value).toBe("草稿目标");

    // Close dialog
    rerender(
      <AutopilotTaskDialog
        open={false}
        mode="create"
        projects={[arrivedProject]}
        backends={BACKENDS}
        tasks={[]}
        client={client}
        onClose={onClose}
      />,
    );

    // Reopen dialog -> should reset draft cleanly
    rerender(
      <AutopilotTaskDialog
        open
        mode="create"
        projects={[arrivedProject]}
        backends={BACKENDS}
        tasks={[]}
        client={client}
        onClose={onClose}
      />,
    );

    expect((screen.getByLabelText("任务目标") as HTMLTextAreaElement).value).toBe("");

    // Submit works with populated projectId
    fireEvent.change(screen.getByLabelText("任务目标"), { target: { value: "新任务目标" } });
    fireEvent.click(screen.getByRole("button", { name: "启动自治任务" }));

    await waitFor(() => {
      expect(client.runCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: "proj-arrived",
          backend: "codex",
          goal: "新任务目标",
        }),
      );
    });
  });

  it("defaults to codex when no project backend is set or when defaultBackend is unavailable", () => {
    const client = createStubClient();
    const unavailableClaudeBackends: AgentBackendDescription[] = [
      {
        ...BACKENDS[0]!,
        availability: {
          ok: false,
          reason: "Structured Claude Agent SDK backend is disabled in this open-source build.",
        },
      },
      BACKENDS[1]!,
    ];

    render(
      <AutopilotTaskDialog
        open
        mode="create"
        projects={[makeProject({ defaultBackend: undefined as unknown as string })]}
        backends={unavailableClaudeBackends}
        defaultBackend="claude"
        tasks={[]}
        client={client}
        onClose={vi.fn()}
      />,
    );

    const agentSelect = screen.getByLabelText("执行 Agent") as HTMLSelectElement;
    expect(agentSelect.value).toBe("codex");
    const claudeOption = Array.from(agentSelect.options).find((opt) => opt.value === "claude");
    expect(claudeOption).toBeDisabled();
    expect(claudeOption?.textContent).toContain("不可用");
  });

  it.each(["zh-CN", "en"] as const)(
    "disables unavailable claude backend and guides users to switch on legacy projects in %s",
    async (language) => {
      const client = createStubClient();
      const unavailableClaudeBackends: AgentBackendDescription[] = [
        {
          ...BACKENDS[0]!,
          availability: {
            ok: false,
            reason: "Disabled in open-source build",
          },
        },
        BACKENDS[1]!,
      ];

      render(
        <AutopilotTaskDialog
          open
          mode="create"
          language={language}
          projects={[makeProject({ defaultBackend: "claude" })]}
          backends={unavailableClaudeBackends}
          tasks={[]}
          client={client}
          onClose={vi.fn()}
        />,
      );

      const agentSelect = screen.getByLabelText(
        language === "en" ? "Agent" : "执行 Agent",
      ) as HTMLSelectElement;
      expect(agentSelect.value).toBe("claude");
      const claudeOption = Array.from(agentSelect.options).find((opt) => opt.value === "claude");
      expect(claudeOption).toBeDisabled();
      expect(claudeOption?.textContent).toContain(language === "en" ? "Unavailable" : "不可用");

      const statusBanner = screen.getByRole("status");
      expect(statusBanner).toHaveTextContent(
        language === "en" ? /unavailable.*Codex/i : /不可用.*Codex/,
      );

      const submitBtn = screen.getByRole("button", {
        name: language === "en" ? "Start Autopilot Task" : "启动自治任务",
      });
      expect(submitBtn).toBeDisabled();

      // Switch to available codex backend
      fireEvent.change(agentSelect, { target: { value: "codex" } });
      expect(screen.queryByRole("status")).toBeNull();
      expect(submitBtn).toBeEnabled();

      fireEvent.change(screen.getByLabelText(language === "en" ? "Task Goal" : "任务目标"), {
        target: { value: "Fix flaky test" },
      });
      fireEvent.click(submitBtn);

      await waitFor(() => {
        expect(client.runCreate).toHaveBeenCalledWith(
          expect.objectContaining({ backend: "codex", goal: "Fix flaky test" }),
        );
      });
    },
  );
});
