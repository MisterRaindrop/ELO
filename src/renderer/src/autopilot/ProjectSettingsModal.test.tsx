// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  defaultAutopilotSettings,
  type AutopilotLoop,
  type AutopilotProject,
  type AutopilotSnapshot,
  type ForgeInstanceConfig,
  type WatcherSource,
} from "../../../shared/autopilot-contracts";
import type { HostSnapshot } from "../../../shared/contracts";
import type { AutopilotClient } from "./autopilot-client";
import { ProjectSettingsModal, type ProjectSettingsModalProps } from "./ProjectSettingsModal";

const timestamps = { createdAt: "2026-11-25T00:00:00Z", updatedAt: "2026-11-25T00:00:00Z" };
const forge: ForgeInstanceConfig = {
  id: "forge-gitlab",
  name: "Team Forge",
  kind: "gitlab",
  baseUrl: "https://git.example.test",
  authMode: "token",
  hasToken: true,
  ...timestamps,
};
const project: AutopilotProject = {
  id: "service",
  name: "Service",
  path: "/workspace/service",
  location: { kind: "local" },
  isolation: "worktree",
  baseBranch: "main",
  defaultBackend: "claude",
  verifyCommands: ["npm test", "npm run typecheck"],
  symlinks: ["node_modules"],
  copyIgnored: [".cache"],
  setupCommands: ["npm ci"],
  crossReviewEnabled: false,
  ...timestamps,
};
const loop: AutopilotLoop = {
  id: "nightly",
  projectId: project.id,
  name: "Nightly check",
  prompt: "Check the build",
  runKind: "audit",
  triggerKind: "schedule",
  enabled: true,
  readOnly: true,
  intervalMinutes: 60,
  dailyTime: "02:30",
  ...timestamps,
};
const hosts: HostSnapshot[] = [{
  host: {
    id: "builder",
    displayName: "Builder",
    address: "builder.example.test",
    sshPort: 22,
    username: "dev",
    authKind: "ssh-agent",
    preferredTransport: "ssh",
    ...timestamps,
  },
  runtimeState: "online",
  sessions: [],
}];

afterEach(cleanup);

async function openModal(overrides: Partial<ProjectSettingsModalProps> = {}) {
  const snapshot: AutopilotSnapshot = {
    projects: [project],
    forges: [forge],
    loops: [loop],
    runs: [],
    openDecisions: [],
    openApprovals: [],
    settings: defaultAutopilotSettings,
    backends: [],
  };
  const client = {
    projectSave: vi.fn<AutopilotClient["projectSave"]>().mockImplementation(async (input) =>
      ({ ...input, id: input.id ?? "new-project", ...timestamps })),
    projectDelete: vi.fn<AutopilotClient["projectDelete"]>().mockResolvedValue(undefined),
    projectPickLocal: vi.fn<AutopilotClient["projectPickLocal"]>().mockResolvedValue(null),
    projectInspectYaml: vi.fn<AutopilotClient["projectInspectYaml"]>().mockResolvedValue(null),
    forgeSave: vi.fn<AutopilotClient["forgeSave"]>().mockResolvedValue(forge),
    forgeDelete: vi.fn<AutopilotClient["forgeDelete"]>().mockResolvedValue(undefined),
    forgeTest: vi.fn<AutopilotClient["forgeTest"]>(),
    loopSave: vi.fn<AutopilotClient["loopSave"]>().mockImplementation(async (input) =>
      ({ ...input, id: input.id ?? "new-loop", ...timestamps })),
    loopDelete: vi.fn<AutopilotClient["loopDelete"]>().mockResolvedValue(undefined),
    loopRunNow: vi.fn<AutopilotClient["loopRunNow"]>().mockResolvedValue(null),
    settingsSave: vi.fn<AutopilotClient["settingsSave"]>().mockImplementation(async (input) =>
      ({ ...defaultAutopilotSettings, ...input })),
    agentSecretStatus: vi.fn<AutopilotClient["agentSecretStatus"]>().mockResolvedValue({}),
    agentSecretSet: vi.fn<AutopilotClient["agentSecretSet"]>().mockResolvedValue({ ok: true }),
    agentSecretClear: vi.fn<AutopilotClient["agentSecretClear"]>().mockResolvedValue({ ok: true }),
  };
  const onClose = vi.fn();
  const onUpdated = vi.fn();
  const props = {
    open: true, snapshot, hosts, client: client as Partial<AutopilotClient> as AutopilotClient,
    onClose, onUpdated, ...overrides,
  };
  const view = render(<ProjectSettingsModal {...props} />);
  await act(async () => {});
  return { ...view, props, client, onClose, onUpdated };
}

const field = (name: string | RegExp) => screen.getByLabelText(name);
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const click = (name: string | RegExp) => fireEvent.click(button(name));
const edit = (name: string | RegExp, value: string) => fireEvent.change(field(name), { target: { value } });
const notice = () => screen.findByRole("status");
const localPath = () => screen.getByPlaceholderText("/Users/you/workspace/repo");

describe("Autopilot project settings", () => {
  it("loads a project and saves trimmed SSH, Forge, verification and review options after a retry", async () => {
    const { client, onUpdated } = await openModal();
    client.projectSave.mockRejectedValueOnce(new Error("保存项目失败"));
    expect(field("项目名称")).toHaveValue("Service");
    expect(field(/独立验收命令/)).toHaveValue("npm test\nnpm run typecheck");
    expect(field(/Setup 命令/)).toHaveValue("npm ci");

    edit("项目名称", "  Services CI  ");
    edit("执行环境", "ssh");
    edit("SSH 主机", "");
    fireEvent.change(screen.getByPlaceholderText("/home/dev/workspace/repo"), { target: { value: " /srv/service " } });
    click("保存项目");
    expect(await notice()).toHaveTextContent("请选择远程 SSH 主机");
    expect(client.projectSave).not.toHaveBeenCalled();

    edit("SSH 主机", "builder");
    edit("隔离模式", "direct_lock");
    edit(/基准分支/, " release ");
    edit("绑定 Git Forge", forge.id);
    edit(/Forge 仓库路径/, " team/service ");
    edit("默认 Agent", "codex");
    edit(/默认模型/, " test-model ");
    edit("推理深度", "high");
    edit(/Symlinks/, " node_modules \n\n .venv ");
    edit(/Copy Ignored/, " .cache \n ");
    edit(/Setup 命令/, " npm ci \n npm run build ");
    edit(/独立验收命令/, " npm run lint \n\n npm test ");
    edit(/预览地址/, " http://localhost:4000 ");
    fireEvent.click(field(/启用跨模型只读交叉复审/));
    edit("复审 Agent", "deepseek");
    edit(/复审规范/, " Check release blockers ");

    click("保存项目");
    expect(await notice()).toHaveTextContent("保存项目失败");
    expect(field(/独立验收命令/)).toHaveValue(" npm run lint \n\n npm test ");
    expect(onUpdated).not.toHaveBeenCalled();
    click("保存项目");
    expect(await notice()).toHaveTextContent("项目「Services CI」已保存");
    expect(client.projectSave).toHaveBeenLastCalledWith({
      id: project.id, name: "Services CI", path: "/srv/service",
      location: { kind: "ssh", hostId: "builder" },
      forge: { forgeId: forge.id, kind: forge.kind, repoPath: "team/service", baseUrl: forge.baseUrl },
      isolation: "direct_lock", baseBranch: "release",
      defaultBackend: "codex", defaultModel: "test-model", defaultEffort: "high",
      symlinks: ["node_modules", ".venv"], copyIgnored: [".cache"],
      setupCommands: ["npm ci", "npm run build"], verifyCommands: ["npm run lint", "npm test"],
      previewUrl: "http://localhost:4000", crossReviewEnabled: true,
      crossReviewBackend: "deepseek", crossReviewSpec: "Check release blockers",
    });
    expect(onUpdated).toHaveBeenCalledTimes(1);
  });

  it("validates a new project, preserves the draft on picker cancellation and imports workspace YAML", async () => {
    const { client } = await openModal();
    click("+ 新建项目");
    click("保存项目");
    expect(await notice()).toHaveTextContent("项目名称和路径不能为空");
    click(/导入 .moshi/);
    expect(await notice()).toHaveTextContent("请先填写或选择项目路径");
    expect(client.projectSave).not.toHaveBeenCalled();
    expect(client.projectInspectYaml).not.toHaveBeenCalled();

    click("选择目录");
    await act(async () => {});
    expect(localPath()).toHaveValue("");
    client.projectPickLocal.mockRejectedValueOnce("目录选择失败").mockResolvedValueOnce({ path: "/workspace/new-repo" });
    click("选择目录");
    expect(await notice()).toHaveTextContent("目录选择失败");
    click("选择目录");
    await act(async () => {});
    expect(field("项目名称")).toHaveValue("new-repo");
    expect(localPath()).toHaveValue("/workspace/new-repo");

    click(/导入 .moshi/);
    expect(await notice()).toHaveTextContent("未检测到 .moshi/workspace.yaml 文件");
    client.projectInspectYaml
      .mockRejectedValueOnce(new Error("YAML 无法读取"))
      .mockResolvedValueOnce({
        isolation: "direct_lock", baseBranch: "develop", symlinks: [".venv"],
        copyIgnored: [".cache"], setupCommands: ["npm ci"], verifyCommands: ["npm run check"],
        previewUrl: "http://localhost:3000",
        crossReview: { enabled: true, reviewerBackend: "claude", spec: "Review the tests" },
      });
    click(/导入 .moshi/);
    expect(await notice()).toHaveTextContent("YAML 无法读取");
    click(/导入 .moshi/);
    expect(await notice()).toHaveTextContent("已从 .moshi/workspace.yaml 导入项目配置");
    expect(client.projectInspectYaml).toHaveBeenLastCalledWith({ location: { kind: "local" }, path: "/workspace/new-repo" });
    expect(field(/独立验收命令/)).toHaveValue("npm run check");
    expect(field(/启用跨模型/)).toBeChecked();

    click("保存项目");
    expect(await notice()).toHaveTextContent("项目「new-repo」已保存");
    expect(client.projectSave).toHaveBeenCalledWith(expect.objectContaining({
      name: "new-repo", isolation: "direct_lock", baseBranch: "develop",
      forge: undefined, location: { kind: "local" }, verifyCommands: ["npm run check"],
      crossReviewSpec: "Review the tests",
    }));
  });

  it("keeps unsaved edits during snapshot refresh and closes on the backdrop or Close button", async () => {
    const { client, onClose, onUpdated, props, rerender } = await openModal();
    edit("项目名称", "unsaved name");
    rerender(<ProjectSettingsModal {...props} snapshot={{
      ...props.snapshot, projects: [{ ...project, name: "Remote update" }],
    }} />);
    expect(field("项目名称")).toHaveValue("unsaved name");
    fireEvent.click(screen.getByRole("heading", { name: "Autopilot IDE 配置中心" }));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("dialog"));
    click("关闭");
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(client.projectSave).not.toHaveBeenCalled();
    expect(onUpdated).not.toHaveBeenCalled();
    rerender(<ProjectSettingsModal {...props} open={false} />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    rerender(<ProjectSettingsModal {...props} initialTab="forges" />);
    await act(async () => {});
    expect(screen.getByRole("tab", { name: /Git Forge/ })).toHaveAttribute("aria-selected", "true");
  });

  it("keeps the selected project when deletion fails and clears the form when retried", async () => {
    const { client } = await openModal();
    click(/^Service Local/);
    client.projectDelete.mockRejectedValueOnce(new Error("项目仍有任务"));
    click("删除项目");
    expect(await notice()).toHaveTextContent("项目仍有任务");
    expect(field("项目名称")).toHaveValue(project.name);
    click("删除项目");
    expect(await notice()).toHaveTextContent("项目已删除");
    expect(client.projectDelete).toHaveBeenLastCalledWith(project.id);
    expect(field("项目名称")).toHaveValue("");
  });
});

describe("Autopilot Forge settings", () => {
  it("loads stored credentials as status, validates the URL and retries a connection with a replacement token", async () => {
    const { client } = await openModal({ initialTab: "forges" });
    expect(field("实例名称")).toHaveValue(forge.name);
    expect(field(/Personal Access Token/)).toHaveValue("");
    expect(screen.getByText("Keychain", { exact: true })).toBeVisible();
    click("+ GitHub");
    expect(field("Forge 类型")).toHaveValue("github");
    click("+ GitLab.com");
    expect(field("Base URL / Hostname")).toHaveValue("https://gitlab.com");
    click("+ 自托管 GitLab");
    expect(field("认证方式")).toHaveValue("token");
    edit("Base URL / Hostname", " ");
    click("保存 Forge");
    expect(await notice()).toHaveTextContent("Forge 名称和 Base URL 不能为空");
    click("测试连接");
    expect(screen.getByText("请先填写 Base URL")).toBeVisible();
    expect(client.forgeTest).not.toHaveBeenCalled();

    edit("Forge 类型", "github");
    edit("认证方式", "cli");
    edit("实例名称", " Company Forge ");
    edit("Base URL / Hostname", " git.example.test ");
    edit(/Personal Access Token/, " test-token ");
    client.forgeTest.mockRejectedValueOnce(new Error("连接超时"))
      .mockResolvedValueOnce({ ok: true, message: "连接成功", username: "ci-user" });
    click("测试连接");
    expect(await screen.findByText("连接超时")).toBeVisible();
    click("测试连接");
    expect(await screen.findByText("连接成功 (ci-user)")).toBeVisible();
    expect(client.forgeTest).toHaveBeenLastCalledWith({
      id: undefined, kind: "github", baseUrl: "git.example.test", authMode: "cli", token: "test-token",
    });

    client.forgeSave.mockRejectedValueOnce(new Error("Forge 写入失败"));
    click("保存 Forge");
    expect(await notice()).toHaveTextContent("Forge 写入失败");
    click("保存 Forge");
    expect(await notice()).toHaveTextContent("Git Forge「Team Forge」已保存");
    expect(client.forgeSave).toHaveBeenLastCalledWith({
      id: undefined, name: "Company Forge", kind: "github", baseUrl: "git.example.test",
      authMode: "cli", token: "test-token",
    });
    expect(field(/Personal Access Token/)).toHaveValue("");
  });

  it("clears old connection feedback when selecting an instance and deletes its saved configuration", async () => {
    const { client } = await openModal({ initialTab: "forges" });
    client.forgeTest.mockResolvedValueOnce({ ok: false, message: "鉴权失败" });
    click("测试连接");
    expect(await screen.findByText("鉴权失败")).toBeVisible();
    expect(client.forgeTest).toHaveBeenCalledWith(expect.objectContaining({ id: forge.id, token: undefined }));
    click(/^Team Forge/);
    expect(screen.queryByText("鉴权失败")).not.toBeInTheDocument();
    client.forgeDelete.mockRejectedValueOnce(new Error("实例已绑定"));
    click("删除实例");
    expect(await notice()).toHaveTextContent("实例已绑定");
    click("删除实例");
    expect(await notice()).toHaveTextContent("Git Forge 实例已删除");
    expect(client.forgeDelete).toHaveBeenLastCalledWith(forge.id);
    expect(field("实例名称")).toHaveValue("GitHub");
  });
});

const watcherCases: Array<{ kind: WatcherSource["kind"]; change: () => void; expected: WatcherSource }> = [
  {
    kind: "command",
    change: () => edit(/探测 Shell 命令/, " npm run smoke "),
    expected: { kind: "command", command: "npm run smoke" },
  },
  {
    kind: "forge_prs",
    change: () => fireEvent.click(field(/仅触发未 Review/)),
    expected: { kind: "forge_prs", states: ["open"], onlyUnreviewed: false },
  },
  {
    kind: "forge_ci_failed",
    change: () => edit(/限定分支/, " release "),
    expected: { kind: "forge_ci_failed", branch: "release" },
  },
  {
    kind: "forge_issues",
    change: () => edit(/监听 Labels/, " bug, , build, "),
    expected: { kind: "forge_issues", labels: ["bug", "build"] },
  },
];

describe("Autopilot loop settings", () => {
  it("traps focus even after switching to Watcher, keeps actions outside the scroller and restores focus", async () => {
    render(<button type="button">管理</button>);
    const opener = button("管理");
    opener.focus();
    const { onClose, props, rerender } = await openModal({ initialTab: "loops" });
    const close = button("关闭");
    expect(close).toHaveFocus();
    edit("触发类型", "watcher");
    edit("Watcher 探测源", "forge_issues");
    const labels = field(/监听 Labels/);
    expect(labels.closest(".ap-modal__body")).not.toBeNull();
    expect(button("删除循环").closest(".ap-modal__body")).toBeNull();
    const save = button("保存循环");
    expect(save.closest(".ap-modal__body")).toBeNull();
    fireEvent.keyDown(close, { key: "Tab", shiftKey: true });
    expect(save).toHaveFocus();
    fireEvent.keyDown(save, { key: "Tab" });
    expect(close).toHaveFocus();
    labels.focus();
    edit(/监听 Labels/, "qa,ui");
    expect(labels).toHaveFocus();
    fireEvent.keyDown(labels, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
    rerender(<ProjectSettingsModal {...props} open={false} />);
    expect(opener).toHaveFocus();
  });

  it("shows both field errors and never saves an invalid disabled schedule", async () => {
    const { client } = await openModal({ initialTab: "loops" });
    fireEvent.click(field("启用该循环"));
    const interval = field(/轮询\/执行间隔/);
    const time = field(/每日固定时间/);
    edit(/轮询\/执行间隔/, "0");
    edit(/每日固定时间/, "25:90");
    click("保存循环");
    expect(interval).toHaveFocus();
    expect(interval).toHaveValue(0);
    expect(interval).toHaveAccessibleDescription(/至少 1 分钟/);
    expect(time).toHaveAccessibleDescription(/HH:MM.*00:00–23:59/);
    expect(screen.getAllByRole("alert")).toHaveLength(2);
    expect(client.loopSave).not.toHaveBeenCalled();
    edit(/轮询\/执行间隔/, "1");
    for (const invalid of ["25:90", "1:05", "24:00", "11:60", " 03:05 "]) {
      edit(/每日固定时间/, invalid);
      click("保存循环");
      expect(time).toHaveFocus();
      expect(time).toHaveAttribute("aria-invalid", "true");
    }
    expect(client.loopSave).not.toHaveBeenCalled();
    edit(/每日固定时间/, "00:00");
    expect(screen.queryByRole("alert")).toBeNull();
    click("保存循环");
    expect(await notice()).toHaveTextContent("已保存");
    expect(client.loopSave).toHaveBeenCalledWith(expect.objectContaining({
      dailyTime: "00:00", intervalMinutes: 1, enabled: false,
    }));
  });

  it("validates whole minutes in English and accepts the last minute of the day", async () => {
    const { client } = await openModal({ language: "en", initialTab: "loops" });
    for (const invalid of ["", "-1", "1.5"]) {
      edit(/Polling \/ Run Interval/, invalid);
      click("Save Loop");
      expect(screen.getByRole("alert")).toHaveTextContent("at least 1");
    }
    expect(client.loopSave).not.toHaveBeenCalled();
    edit(/Polling \/ Run Interval/, "15");
    edit(/Daily Fixed Time/, "23:59");
    click("Save Loop");
    expect(await notice()).toHaveTextContent("saved");
    expect(client.loopSave).toHaveBeenCalledWith(expect.objectContaining({ dailyTime: "23:59", intervalMinutes: 15 }));
  });

  it.each(watcherCases)("serializes and reloads a $kind watcher", async ({ kind, change, expected }) => {
    const { client } = await openModal({ initialTab: "loops" });
    expect(field("循环名称")).toHaveValue(loop.name);
    expect(field(/每日固定时间/)).toHaveValue("02:30");
    edit("触发类型", "watcher");
    edit("Watcher 探测源", kind);
    change();
    edit("循环名称", " Monitor ");
    edit(/执行指令/, " Investigate build ");
    edit(/轮询\/执行间隔/, "0");
    click("保存循环");
    expect(client.loopSave).not.toHaveBeenCalled();
    expect(field(/轮询\/执行间隔/)).toHaveValue(0);
    edit(/轮询\/执行间隔/, "1");
    click("保存循环");
    expect(await notice()).toHaveTextContent("自治循环「Monitor」已保存");
    expect(client.loopSave).toHaveBeenCalledWith(expect.objectContaining({
      id: loop.id, name: "Monitor", triggerKind: "watcher", prompt: "Investigate build",
      intervalMinutes: 1, dailyTime: undefined, watcher: expected,
    }));
    expect(field("Watcher 探测源")).toHaveValue(kind);
    expect(field(/轮询\/执行间隔/)).toHaveValue(1);
  });

  it("validates required loop fields and saves a scheduled loop with editable execution controls", async () => {
    const { client } = await openModal({ initialTab: "loops" });
    click(/新建自治循环/);
    click("保存循环");
    expect(await notice()).toHaveTextContent("请选择项目，并填写循环名称和执行指令");
    expect(client.loopSave).not.toHaveBeenCalled();
    edit("目标项目", "");
    edit("目标项目", project.id);
    edit("循环名称", " Release audit ");
    edit(/执行指令/, " Review release ");
    edit("任务类型", "fix_ci");
    edit(/每日固定时间/, "03:05");
    fireEvent.click(field("启用该循环"));
    fireEvent.click(field(/只读巡检模式/));
    fireEvent.click(field("启用交叉复审"));
    client.loopSave.mockRejectedValueOnce(new Error("循环保存失败"));
    click("保存循环");
    expect(await notice()).toHaveTextContent("循环保存失败");
    click("保存循环");
    expect(await notice()).toHaveTextContent("自治循环「Release audit」已保存");
    expect(client.loopSave).toHaveBeenLastCalledWith(expect.objectContaining({
      projectId: project.id, runKind: "fix_ci", triggerKind: "schedule", dailyTime: "03:05",
      enabled: false, readOnly: false, crossReviewEnabled: true, watcher: undefined,
    }));
  });

  it("reports an empty probe, a triggered run, and a failed run-now before deleting the loop", async () => {
    const { client, props } = await openModal({
      initialTab: "loops",
    });
    const run = { id: "triggered", title: "Smoke checks" } as AutopilotSnapshot["runs"][number];
    client.loopRunNow.mockResolvedValueOnce(null).mockResolvedValueOnce(run)
      .mockRejectedValueOnce(new Error("探测失败"));
    click(/^Nightly check/);
    expect(field("目标项目")).toHaveValue(project.id);
    click(/立即运行/);
    expect(await notice()).toHaveTextContent("当前无新变更需启动任务");
    click(/立即运行/);
    expect(await notice()).toHaveTextContent("已触发运行：Smoke checks");
    click(/立即运行/);
    expect(await notice()).toHaveTextContent("探测失败");
    expect(client.loopRunNow).toHaveBeenLastCalledWith(props.snapshot.loops[0]?.id);

    client.loopDelete.mockRejectedValueOnce(new Error("循环正在运行"));
    click("删除循环");
    expect(await notice()).toHaveTextContent("循环正在运行");
    click("删除循环");
    expect(await notice()).toHaveTextContent("自治循环已删除");
    expect(client.loopDelete).toHaveBeenLastCalledWith(loop.id);
    expect(field("循环名称")).toHaveValue("");
  });
});

describe("Autopilot global settings", () => {
  it("loads preferences and saves clamped budgets on retry", async () => {
    const { client, onUpdated } = await openModal({ initialTab: "settings" });
    expect(field("最大并发任务数")).toHaveValue(defaultAutopilotSettings.maxConcurrentRuns);
    edit("最大并发任务数", "0");
    edit(/默认最大轮数/, "-2");
    edit(/单任务最大时长/, "1");
    edit("验收失败自动重试次数", "-1");
    edit("交叉复审打回重试次数", "-3");
    edit("子 Worker 最大嵌套深度", "-2");
    edit("全局默认执行 Agent", "deepseek");
    edit("全局默认交叉复审 Agent", "codex");
    fireEvent.click(field(/额度受限/));
    fireEvent.click(field(/防止 Mac 休眠/));
    fireEvent.click(field(/开机自启动/));
    client.settingsSave.mockRejectedValueOnce(new Error("设置写入失败"));
    click("保存全局设置");
    expect(await notice()).toHaveTextContent("设置写入失败");
    expect(onUpdated).not.toHaveBeenCalled();
    click("保存全局设置");
    expect(await notice()).toHaveTextContent("全局设置已保存");
    expect(client.settingsSave).toHaveBeenLastCalledWith({
      ...defaultAutopilotSettings,
      maxConcurrentRuns: 1, defaultMaxRounds: 1, maxDurationMinutes: 5,
      defaultMaxVerifyRetries: 0, defaultMaxReviewRetries: 0, maxSubWorkerDepth: 0,
      defaultBackend: "deepseek", defaultCrossReviewBackend: "codex",
      autoResumeRateLimits: !defaultAutopilotSettings.autoResumeRateLimits,
      preventSleep: !defaultAutopilotSettings.preventSleep, launchAtLogin: !defaultAutopilotSettings.launchAtLogin,
    });
  });

  it.each(["zh-CN", "en"] as const)(
    "defaults new projects to codex, disables unavailable claude option, and shows guidance for legacy claude projects in %s",
    async (language) => {
      const capabilities = {
        enforcesReadOnly: true,
        resume: true,
        approvals: true,
        questions: true,
        locations: ["local", "ssh"] as const,
      };
      const snapshot: AutopilotSnapshot = {
        projects: [project],
        forges: [forge],
        loops: [loop],
        runs: [],
        openDecisions: [],
        openApprovals: [],
        settings: { ...defaultAutopilotSettings, defaultBackend: "claude" },
        backends: [
          {
            id: "codex",
            label: "Codex",
            capabilities,
            availability: { ok: true },
          },
          {
            id: "claude",
            label: "Claude",
            capabilities,
            availability: { ok: false, reason: "Disabled in open-source build" },
          },
        ],
      };

      await openModal({ language, snapshot });

      // Legacy project with defaultBackend="claude" shows disabled option + bilingual guidance
      const defaultAgentSelect = field(
        language === "en" ? "Default Agent" : "默认 Agent",
      ) as HTMLSelectElement;
      expect(defaultAgentSelect.value).toBe("claude");
      const claudeOpt = Array.from(defaultAgentSelect.options).find((opt) => opt.value === "claude");
      expect(claudeOpt).toBeDisabled();
      expect(claudeOpt?.textContent).toContain(language === "en" ? "Unavailable" : "不可用");
      expect(screen.getByRole("alert")).toHaveTextContent(
        language === "en" ? /unavailable.*Codex/i : /不可用.*Codex/,
      );

      // Creating a new project defaults to codex even when settings.defaultBackend is unavailable claude
      click(language === "en" ? "+ New Project" : "+ 新建项目");
      expect(defaultAgentSelect.value).toBe("codex");
      expect(screen.queryByRole("alert")).toBeNull();
    },
  );

  it("disables blank secrets and refreshes Keychain status after a successful retry and removal", async () => {
    const { client } = await openModal({ initialTab: "settings" });
    expect(button("保存 Key")).toBeDisabled();
    edit("DeepSeek API Key", " key-for-test ");
    client.agentSecretStatus.mockResolvedValueOnce({ deepseek: true }).mockResolvedValueOnce({ deepseek: false });
    client.agentSecretSet.mockRejectedValueOnce(new Error("Keychain 不可用"));
    click("保存 Key");
    expect(await notice()).toHaveTextContent("Keychain 不可用");
    expect(field("DeepSeek API Key")).toHaveValue(" key-for-test ");
    click("保存 Key");
    expect(await notice()).toHaveTextContent("DeepSeek API Key 已保存到 macOS Keychain");
    expect(client.agentSecretSet).toHaveBeenLastCalledWith({ provider: "deepseek", secret: "key-for-test" });
    expect(field("DeepSeek API Key")).toHaveValue("");
    expect(screen.getByText("已保存到 Keychain")).toBeVisible();
    click("清除");
    expect(await notice()).toHaveTextContent("已清除 DeepSeek API Key");
    expect(client.agentSecretClear).toHaveBeenCalledWith({ provider: "deepseek" });
    expect(screen.queryByText("已保存到 Keychain")).not.toBeInTheDocument();
  });
});
