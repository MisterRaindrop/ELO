// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotMemoryStore } from "../../../main/bots/BotMemory";
import { BotRepository } from "../../../main/bots/BotRepository";
import { createBotCore } from "../../../main/bots/bot-core";
import { botCoreHandlers } from "../../../main/bots/register-bot-core-ipc";
import { CoreDatabase } from "../../../main/core/database";
import type { StructuredCall } from "../../../main/executions/BotBrain";
import { botCoreChannels, type BotTemplate } from "../../../shared/bot-core-contracts";
import { botShareChannels } from "../../../shared/bot-package";
import { BOT_TEMPLATES, botTemplate } from "../../../shared/bot-templates";
import type { BotClient } from "./bot-client";
import { NewBotDialog, type NewBotDialogProps } from "./NewBotDialog";

const roots: string[] = [];
const catalog = BOT_TEMPLATES as BotTemplate[];
const builtInCount = catalog.length;
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  catalog.splice(builtInCount);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup(reply?: (call: StructuredCall) => unknown) {
  const root = mkdtempSync(join(tmpdir(), "moshi-new-bot-ui-"));
  roots.push(root);
  const core = new CoreDatabase(":memory:");
  const repository = new BotRepository(core);
  repository.initialize(null);
  const botCore = createBotCore({ core, repository, memory: new BotMemoryStore(core), skillsRoot: root, ...(reply ? { brain: { structured: (async (call: StructuredCall) => reply(call)) as never } } : {}) });
  const handlers = botCoreHandlers(botCore);
  const invoke = vi.fn(async (channel: string, payload: unknown) => channel === botShareChannels.importSources ? [] : handlers[channel](payload));
  const client = { invoke, onChanged: () => () => undefined } as unknown as BotClient;
  const onCreated = vi.fn<NewBotDialogProps["onCreated"]>();
  const onClose = vi.fn();
  const view = (props: Partial<NewBotDialogProps> = {}) => render(<NewBotDialog client={client} bots={repository.snapshot().bots} onClose={onClose} onCreated={onCreated} {...props} />);
  return { repository, botCore, client, invoke, onCreated, onClose, view };
}

function previewTemplate(name: string): void {
  fireEvent.click(screen.getByRole("button", { name: `预览 ${name}` }));
}

function useTemplate(name: string): void {
  previewTemplate(name);
  fireEvent.click(within(screen.getByRole("region", { name: "模板预览" })).getByRole("button", { name: "使用模板…" }));
}

function blankBot(): void {
  fireEvent.click(screen.getByRole("button", { name: "+ 空白 Bot" }));
}

describe("Bot template gallery", () => {
  it("selects a template for preview and opens the identity card only when used", async () => {
    const t = setup();
    t.view({ connectorStatus: { githubConnected: true, githubAccount: "reviewer", gitlabHosts: [] } });
    expect(screen.getByRole("heading", { name: "Bot 模板" })).toBeInTheDocument();
    const list = within(screen.getByRole("region", { name: "模板列表" }));
    const preview = within(screen.getByRole("region", { name: "模板预览" }));
    expect(list.getByRole("button", { name: "预览 代码审查" })).toHaveAttribute("aria-pressed", "true");
    expect(preview.getByRole("heading", { name: "代码审查" })).toBeInTheDocument();
    expect(preview.getByText(/#4121：重试计数/u)).toBeInTheDocument();
    expect(preview.getByText("新的超时分支没有测试覆盖。")).toBeInTheDocument();
    expect(preview.getByRole("heading", { name: "它首先会做什么" })).toBeInTheDocument();
    expect(preview.getByText("pr-review-checklist")).toBeInTheDocument();
    expect(preview.getByText("当有人请你评审 PR / MR 时")).toBeInTheDocument();
    expect(within(preview.getByText("GitHub").closest("li")!).getByText("已连接")).toHaveAttribute("data-ready", "true");
    expect(within(preview.getByText("GitLab").closest("li")!).getByText("未连接")).toHaveAttribute("data-ready", "false");

    previewTemplate("Bug 调查");
    expect(list.getByRole("button", { name: "预览 Bug 调查" })).toHaveAttribute("aria-pressed", "true");
    expect(preview.getByRole("heading", { name: "Bug 调查" })).toBeInTheDocument();
    expect(t.invoke).not.toHaveBeenCalledWith(botCoreChannels.suggestIdentity, expect.anything());
    fireEvent.click(preview.getByRole("button", { name: "使用模板…" }));
    expect(await screen.findByLabelText("Bot 名称")).toHaveAttribute("placeholder", "Bug 调查");
    expect(screen.queryByRole("region", { name: "模板预览" })).not.toBeInTheDocument();
    expect(screen.queryByText(/复现了：没有换行/u)).not.toBeVisible();
    expect(t.onCreated).not.toHaveBeenCalled();
  });

  it("searches both languages, summaries, category labels, skills and connectors", () => {
    const t = setup();
    t.view();
    const list = within(screen.getByRole("region", { name: "模板列表" }));
    const search = list.getByRole("searchbox", { name: "搜索模板" });
    for (const [query, expected] of [
      ["  PULL request REVIEW  ", ["代码审查"]],
      ["项目简报", ["项目简报"]],
      ["keeps a list of flaky ones", ["CI 失败"]],
      ["支持与分诊", ["Issue 分诊", "反馈汇总"]],
      ["release-notes-style", ["发布说明"]],
      ["gitlab", ["代码审查", "安全检查", "发布就绪", "发布说明", "CI 失败", "文档维护"]],
    ] as const) {
      fireEvent.change(search, { target: { value: query } });
      expect(list.getAllByRole("button", { name: /^预览 /u }).map((button) => button.getAttribute("aria-label")))
        .toEqual(expected.map((name) => `预览 ${name}`));
    }
    fireEvent.change(search, { target: { value: "找不到这个模板" } });
    expect(list.getByRole("status")).toHaveTextContent("没有匹配的模板");
    expect(screen.queryByRole("region", { name: "模板预览" })).not.toBeInTheDocument();
  });

  it("filters all categories, including the new Personal templates", () => {
    setup().view();
    const list = within(screen.getByRole("region", { name: "模板列表" }));
    const categories = within(list.getByRole("group", { name: "模板分类" }));
    expect(categories.getAllByRole("button").map((button) => button.textContent)).toEqual([
      "全部", "编程", "发布与 CI", "支持与分诊", "规划与文档", "运维", "个人助理",
    ]);
    fireEvent.click(categories.getByRole("button", { name: "发布与 CI" }));
    expect(categories.getByRole("button", { name: "发布与 CI" })).toHaveAttribute("aria-pressed", "true");
    expect(list.getByRole("heading", { name: "发布与 CI" })).toBeInTheDocument();
    expect(list.queryByRole("button", { name: "预览 代码审查" })).not.toBeInTheDocument();
    fireEvent.click(categories.getByRole("button", { name: "个人助理" }));
    expect(categories.getByRole("button", { name: "个人助理" })).toHaveAttribute("aria-pressed", "true");
    expect(list.getAllByRole("button", { name: /^预览 /u }).map((button) => button.getAttribute("aria-label")))
      .toEqual(["预览 每日站会", "预览 待回复与跟进"]);
    fireEvent.click(categories.getByRole("button", { name: "全部" }));
    expect(list.getByRole("button", { name: "预览 代码审查" })).toBeInTheDocument();
  });

  it("renders personal templates with setup, schedule, trigger and connector metadata", async () => {
    catalog.push({
      ...botTemplate("project-briefing")!,
      id: "personal-briefing",
      category: "personal",
      name: { "zh-CN": "晨间简报", en: "Morning briefing" },
      needsSetup: true,
      triggerSummary: { "zh-CN": "有人在仓库提及 Bot", en: "A repo mention" },
      repoTriggers: ["mention"],
      schedules: [
        { name: { "zh-CN": "晨间简报计划", en: "Morning brief" }, kind: "daily", localTime: "09:00", weekdaysOnly: true, prompt: { "zh-CN": "写简报", en: "Write a brief" } },
        { name: { "zh-CN": "定时刷新", en: "Refresh" }, kind: "interval", intervalMinutes: 45, prompt: { "zh-CN": "刷新", en: "Refresh" } },
      ],
      connectors: ["gitlab", "slack", "discord", "linear", "webhook"],
    });
    const t = setup();
    const connectorStatus = { gitlabHosts: ["code.example.com"], discordConnected: true, linearConnected: false };
    const view = t.view({ connectorStatus });
    fireEvent.click(screen.getByRole("button", { name: "个人助理" }));
    const list = within(screen.getByRole("region", { name: "模板列表" }));
    expect(list.getByText("需要设置")).toBeInTheDocument();
    previewTemplate("晨间简报");
    const preview = within(screen.getByRole("region", { name: "模板预览" }));
    expect(preview.getByRole("heading", { name: "晨间简报" })).toBeInTheDocument();
    expect(within(preview.getByText("有人在仓库提及 Bot").closest("li")!).getByText("首次聊天")).toBeInTheDocument();
    expect(within(preview.getByText("工作日 09:00").closest("li")!).getByText("默认停用")).toBeInTheDocument();
    expect(within(preview.getByText("每 45 分钟").closest("li")!).getByText("默认停用")).toBeInTheDocument();
    expect(within(preview.getByText("GitLab").closest("li")!).getByText("已连接")).toBeInTheDocument();
    expect(within(preview.getByText("Slack").closest("li")!).getByText("创建后配置")).toBeInTheDocument();
    expect(within(preview.getByText("Discord").closest("li")!).getByText("已连接")).toBeInTheDocument();
    expect(within(preview.getByText("Linear").closest("li")!).getByText("未连接")).toBeInTheDocument();
    expect(within(preview.getByText("Webhook").closest("li")!).getByText("创建后配置")).toBeInTheDocument();
    expect(preview.queryByText("GitHub")).not.toBeInTheDocument();
    fireEvent.change(list.getByRole("searchbox"), { target: { value: "SLACK morning" } });
    expect(list.getByRole("button", { name: "预览 晨间简报" })).toBeInTheDocument();
    view.rerender(<NewBotDialog client={t.client} bots={[]} onCreated={t.onCreated} onClose={t.onClose} connectorStatus={{ gitlabHosts: [] }} />);
    expect(within(preview.getByText("GitLab").closest("li")!).getByText("未连接")).toBeInTheDocument();
    useTemplate("晨间简报");
    expect(await screen.findByRole("region", { name: "运行配置" })).toHaveTextContent("有人在仓库提及 Bot");
  });

  it.each(["row action", "double click"] as const)("opens a template using its %s", async (action) => {
    setup().view();
    const list = within(screen.getByRole("region", { name: "模板列表" }));
    if (action === "row action") fireEvent.click(list.getByTitle("使用 CI 失败"));
    else fireEvent.doubleClick(list.getByRole("button", { name: "预览 CI 失败" }));
    expect(await screen.findByLabelText("Bot 名称")).toHaveAttribute("placeholder", "CI 失败");
  });

  it("switches from list to detail and back on narrow screens, preserving filters", async () => {
    vi.stubGlobal("innerWidth", 780);
    setup().view();
    expect(screen.queryByRole("region", { name: "模板预览" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "发布与 CI" }));
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "CI 失败" } });
    previewTemplate("CI 失败");
    expect(screen.queryByRole("region", { name: "模板列表" })).not.toBeInTheDocument();
    const back = screen.getByRole("button", { name: "← 返回模板列表" });
    expect(back).toHaveFocus();
    fireEvent.click(back);
    expect(screen.getByRole("searchbox")).toHaveValue("CI 失败");
    expect(screen.getByRole("button", { name: "发布与 CI" })).toHaveAttribute("aria-pressed", "true");
    useTemplate("CI 失败");
    await screen.findByRole("region", { name: "运行配置" });
    fireEvent.click(screen.getByRole("button", { name: "上一步" }));
    expect(screen.getByRole("button", { name: "← 返回模板列表" })).toBeInTheDocument();
    act(() => {
      window.innerWidth = 960;
      window.dispatchEvent(new Event("resize"));
    });
    expect(screen.getByRole("region", { name: "模板预览" })).toBeInTheDocument();
    expect(screen.getByRole("searchbox")).toHaveValue("CI 失败");
    expect(screen.queryByRole("button", { name: "← 返回模板列表" })).not.toBeInTheDocument();
  });

  it("opens the existing import dialog and returns to the same gallery search", async () => {
    setup().view();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "发布说明" } });
    fireEvent.click(screen.getByRole("button", { name: "导入 Bot…" }));
    const dialog = screen.getByRole("dialog", { name: "导入 Bot" });
    expect(screen.queryByRole("dialog", { name: "创建 Bot" })).not.toBeInTheDocument();
    await within(dialog).findByText("打开 ELO Bot 文件…");
    fireEvent.click(within(dialog).getByRole("button", { name: "返回" }));
    expect(screen.getByRole("searchbox")).toHaveValue("发布说明");
  });
});

describe("NewBotDialog", () => {
  it("keeps checkbox and repository field sizing when workspace CSS loads after the form", async () => {
    const style = document.createElement("style");
    style.textContent = ["bot-core.css", "bot-workspace.css"].map((file) => readFileSync(new URL(file, import.meta.url), "utf8")).join("\n");
    document.head.append(style);
    try {
      setup().view({ recentProjects: [{ label: "Hub", path: "/projects/hub" }] });
      useTemplate("代码审查");
      const checkbox = await screen.findByRole("checkbox", { name: /pr-review-checklist/u });
      const projects = screen.getByLabelText("最近项目");
      expect(getComputedStyle(checkbox)).toMatchObject({ width: "16px", height: "16px", minWidth: "16px", padding: "0px" });
      expect(getComputedStyle(checkbox.closest("label")!).gridTemplateColumns).toBe("18px minmax(0, 1fr)");
      expect(getComputedStyle(projects)).toMatchObject({ width: "100%", minWidth: "0", maxWidth: "100%", boxSizing: "border-box" });
      expect(getComputedStyle(projects.closest(".bot-new-bot__setup-fields")!).gridTemplateColumns).toBe("repeat(2, minmax(0, 1fr))");
    } finally {
      style.remove();
    }
  });

  it.each(["github.com", "github.enterprise.test"])("saves the selected PR review repository on %s and the recent project", async (githubHost) => {
    const t = setup();
    const workspacePath = `/Users/me/${"long-worktree-path/".repeat(12)}hub`;
    t.view({ connectorStatus: { githubConnected: true, githubAccount: "reviewer", githubHost, gitlabHosts: ["gitlab.example.com"] }, recentProjects: [{ label: "Hub", path: workspacePath }] });
    useTemplate("代码审查");
    const config = await screen.findByRole("region", { name: "运行配置" });
    expect(config.closest(".bot-create-dialog")).not.toHaveClass("bot-editor");
    expect(within(config).getByText("当有人请你评审 PR / MR 时 → 结果发到本对话")).toBeInTheDocument();
    expect(within(config).getByText("创建后自动保存配置，可在连接器中随时调整或立即检查。")).toBeInTheDocument();
    expect(within(config).getByText(/GitHub \(gh\) 已连接 · reviewer/u)).toHaveAttribute("data-ready", "true");
    expect(within(config).getByText(/GitLab 已连接 · gitlab.example.com/u)).toHaveAttribute("data-ready", "true");
    fireEvent.change(screen.getByLabelText("仓库（owner/repo）"), { target: { value: "  team/hub  " } });
    const projects = screen.getByLabelText("最近项目");
    expect(within(projects).getByRole("option", { name: "Hub" })).toHaveValue(workspacePath);
    fireEvent.change(projects, { target: { value: workspacePath } });
    expect(projects).toHaveAccessibleDescription(`工作区：${workspacePath}`);
    const skill = screen.getByRole("checkbox", { name: /pr-review-checklist/u });
    expect(skill).toHaveAccessibleName("审核 PR 的清单：有风险的改动带文件和行号 pr-review-checklist");
    expect(skill).toBeChecked();
    const create = screen.getByRole("button", { name: "创建" });
    expect(create).toHaveClass("primary");
    expect(screen.queryByRole("button", { name: "创建并试跑一次" })).not.toBeInTheDocument();
    fireEvent.click(create);
    await waitFor(() => expect(t.onCreated).toHaveBeenCalledOnce());
    expect(t.onCreated.mock.calls[0][0].setup).toStrictEqual({ repoSlug: "team/hub", workspacePath, source: "github",
      ...(githubHost === "github.com" ? {} : { host: githubHost }) });
    expect(t.botCore.skills.list(t.onCreated.mock.calls[0][0].bot.id).map((skill) => skill.name)).toEqual(["pr-review-checklist"]);
  });

  it("warns about disconnected connectors without blocking creation, and accepts a GitLab subgroup", async () => {
    const t = setup();
    t.view({ connectorStatus: { githubConnected: false, gitlabHosts: [] }, recentProjects: [{ label: "Hub", path: "/projects/gitlab/hub" }] });
    useTemplate("CI 失败");
    expect(await screen.findByText("CI 检查失败时 / 工作日 09:00 → 结果发到本对话")).toBeInTheDocument();
    expect(screen.getByText(/GitHub 尚未连接，创建后可在连接器中登录/u)).toHaveAttribute("data-ready", "false");
    expect(screen.getByText(/GitLab 尚未连接/u)).toHaveAttribute("data-ready", "false");
    fireEvent.change(screen.getByLabelText("仓库来源"), { target: { value: "gitlab" } });
    expect(screen.getByLabelText("GitLab 主机")).toBeRequired();
    expect(screen.getByRole("button", { name: "创建" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("GitLab 主机"), { target: { value: " Code.example.com " } });
    fireEvent.change(screen.getByLabelText("仓库（owner/repo）"), { target: { value: "team/backend/hub" } });
    fireEvent.change(screen.getByLabelText("最近项目"), { target: { value: "/projects/gitlab/hub" } });
    fireEvent.click(screen.getByRole("button", { name: "创建" }));
    await waitFor(() => expect(t.onCreated).toHaveBeenCalledOnce());
    expect(t.onCreated.mock.calls[0][0].setup).toStrictEqual({ repoSlug: "team/backend/hub", workspacePath: "/projects/gitlab/hub", source: "gitlab", host: "code.example.com" });
  });

  it.each([{ hosts: ["code.example.com"] }, { hosts: ["first.example.com", "second.example.com"] }])("defaults to the first connected GitLab host and lets users confirm or select it: $hosts", async ({ hosts }) => {
    const t = setup();
    t.view({ connectorStatus: { gitlabHosts: hosts } });
    useTemplate("CI 失败");
    await screen.findByRole("region", { name: "运行配置" });
    fireEvent.change(screen.getByLabelText("仓库来源"), { target: { value: "gitlab" } });
    expect(screen.getByLabelText("GitLab 主机")).toHaveValue(hosts[0]);
    if (hosts.length === 1) {
      fireEvent.change(screen.getByLabelText("GitLab 主机"), { target: { value: "" } });
      expect(screen.getByLabelText("GitLab 主机")).toHaveValue("");
      expect(screen.getByRole("button", { name: "创建" })).toBeDisabled();
    }
    const host = hosts.at(-1)!;
    fireEvent.change(screen.getByLabelText("GitLab 主机"), { target: { value: host } });
    fireEvent.change(screen.getByLabelText("仓库（owner/repo）"), { target: { value: "team/backend/hub" } });
    fireEvent.click(screen.getByRole("button", { name: "创建" }));
    await waitFor(() => expect(t.onCreated).toHaveBeenCalledOnce());
    expect(t.onCreated.mock.calls[0][0].setup).toStrictEqual({ source: "gitlab", host, repoSlug: "team/backend/hub" });
  });

  it("does not infer a connected account when status is omitted and preserves ordinary create", async () => {
    const t = setup();
    t.view();
    useTemplate("代码审查");
    expect(await screen.findByText("GitHub (gh) 连接状态待检查")).toHaveAttribute("data-ready", "unknown");
    expect(screen.queryByRole("button", { name: "选择本地目录" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("最近项目")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "创建" }));
    await waitFor(() => expect(t.onCreated).toHaveBeenCalledOnce());
    expect(t.onCreated.mock.calls[0][0].setup).toStrictEqual({ source: "github" });
  });

  it("picks a local repository, leaves it intact on cancellation, and reports picker failure", async () => {
    const t = setup();
    const onPickRepoFolder = vi.fn<() => Promise<string | undefined>>().mockResolvedValueOnce("/projects/local").mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("目录不可用"));
    t.view({ onPickRepoFolder });
    useTemplate("CI 失败");
    fireEvent.click(await screen.findByRole("button", { name: "选择本地目录" }));
    expect(await screen.findByText(/工作区：\/projects\/local/u)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "选择本地目录" }));
    await waitFor(() => expect(onPickRepoFolder).toHaveBeenCalledTimes(2));
    expect(screen.getByText(/工作区：\/projects\/local/u)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "选择本地目录" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "选择本地目录" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("目录不可用");
    fireEvent.click(screen.getByRole("button", { name: "创建" }));
    await waitFor(() => expect(t.onCreated).toHaveBeenCalledOnce());
    expect(t.onCreated.mock.calls[0][0].setup).toStrictEqual({ workspacePath: "/projects/local", source: "github" });
  });

  it("validates repository input and resets guided configuration when choosing another template", async () => {
    const t = setup();
    t.view({ recentProjects: [{ label: "Hub", path: "/projects/hub" }] });
    useTemplate("代码审查");
    const repo = await screen.findByLabelText("仓库（owner/repo）");
    fireEvent.change(repo, { target: { value: "https://github.com/team/hub" } });
    expect(repo).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("button", { name: "创建" })).toBeDisabled();
    fireEvent.change(repo, { target: { value: "team/hub" } });
    fireEvent.change(screen.getByLabelText("最近项目"), { target: { value: "/projects/hub" } });
    fireEvent.click(screen.getByRole("button", { name: "上一步" }));
    useTemplate("Bug 调查");
    await screen.findByLabelText("Bot 名称");
    expect(screen.queryByRole("region", { name: "运行配置" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "创建并试跑一次" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "创建" }));
    await waitFor(() => expect(t.onCreated).toHaveBeenCalledOnce());
    expect(t.onCreated.mock.calls[0][0]).not.toHaveProperty("setup");
  });

  it.each(["github", "gitlab"] as const)("rejects invalid %s repository segments before creating the Bot", async (source) => {
    const t = setup();
    t.view({ connectorStatus: { gitlabHosts: ["gitlab.example.com"] } });
    useTemplate("代码审查");
    const field = await screen.findByLabelText("仓库（owner/repo）");
    fireEvent.change(screen.getByLabelText("仓库来源"), { target: { value: source } });
    const create = screen.getByRole("button", { name: "创建" });
    const invalid = ["   ", "team", "/team/repo", "team/repo/", "team//repo", "./repo", "team/..", "team/-repo",
      "-team/repo", "team/r e p o", "team/@repo", "team/.git", `team/${"x".repeat(196)}`];
    invalid.push(source === "github" ? "team/sub/repo" : "team/../repo");
    for (const value of invalid) {
      fireEvent.change(field, { target: { value } });
      expect(field).toHaveAttribute("aria-invalid", "true");
      expect(screen.getByRole("alert")).toBeVisible();
      expect(create).toBeDisabled();
      fireEvent.click(create);
    }
    expect(t.invoke).not.toHaveBeenCalledWith(botCoreChannels.createBot, expect.anything());
    expect(t.onCreated).not.toHaveBeenCalled();
    const valid = `team/${"x".repeat(195)}`;
    fireEvent.change(field, { target: { value: valid } });
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(create);
    await waitFor(() => expect(t.onCreated).toHaveBeenCalledOnce());
    expect(t.onCreated.mock.calls[0][0].setup?.repoSlug).toBe(valid);
  });

  it("validates a GitLab host and preserves its port in the template setup", async () => {
    const t = setup();
    t.view({ connectorStatus: { githubHost: "github.enterprise.test" } });
    useTemplate("CI 失败");
    await screen.findByRole("region", { name: "运行配置" });
    fireEvent.change(screen.getByLabelText("仓库来源"), { target: { value: "gitlab" } });
    fireEvent.change(screen.getByLabelText("仓库（owner/repo）"), { target: { value: "team/sub/repo" } });
    const field = screen.getByLabelText("GitLab 主机");
    const create = screen.getByRole("button", { name: "创建" });
    for (const value of ["https://gitlab.test", "gitlab.test/path", "user@gitlab.test", "-bad.test", "git..test",
      "gitlab.test:", "gitlab.test:0", "gitlab.test:65536", "gitlab.test:text", "gitlab.test:443:2"]) {
      fireEvent.change(field, { target: { value } });
      expect(field).toHaveAttribute("aria-invalid", "true");
      expect(create).toBeDisabled();
      fireEvent.click(create);
    }
    expect(t.invoke).not.toHaveBeenCalledWith(botCoreChannels.createBot, expect.anything());
    fireEvent.change(field, { target: { value: " GitLab.Test:8443 " } });
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(create);
    await waitFor(() => expect(t.onCreated).toHaveBeenCalledOnce());
    expect(t.onCreated.mock.calls[0][0].setup).toEqual({ repoSlug: "team/sub/repo", source: "gitlab", host: "gitlab.test:8443" });
  });

  it("takes a blank Bot's purpose, suggests a name and soul, and creates the edited Bot", async () => {
    const t = setup(() => ({ name: "CI 哨兵", purpose: "每天看 CI，分清偶发和真失败", soul: "# CI 哨兵\n\n每天看 CI，分清偶发和真失败。\n\n## 绝不\n\n- 自己重跑流水线" }));
    t.view();
    const dialog = screen.getByRole("dialog", { name: "创建 Bot" });
    blankBot();
    fireEvent.change(within(dialog).getByLabelText("它是做什么的？"), { target: { value: "每天看一遍 CI，失败了告诉我是偶发还是真坏了" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "下一步" }));

    const name = await within(dialog).findByLabelText("Bot 名称");
    expect(name).toHaveValue("");
    expect(name).toHaveAttribute("placeholder", "CI 哨兵");
    expect(within(dialog).getByLabelText("主要职责")).toHaveValue("每天看 CI，分清偶发和真失败");
    const advanced = within(dialog).getByText("灵魂与工作原则（可选编辑）");
    expect(advanced.closest("details")).not.toHaveAttribute("open");
    fireEvent.click(advanced);
    expect(advanced.closest("details")).toHaveAttribute("open");
    expect((within(dialog).getByLabelText("灵魂") as HTMLTextAreaElement).value).toContain("## 绝不");
    // Tab takes the suggestion.
    fireEvent.keyDown(name, { key: "Tab" });
    expect(name).toHaveValue("CI 哨兵");
    // Renaming keeps the soul's heading on the Bot's name.
    fireEvent.change(name, { target: { value: "CI 小哨" } });
    expect((within(dialog).getByLabelText("灵魂") as HTMLTextAreaElement).value).toMatch(/^# CI 小哨\n/u);

    const chosen = within(dialog).getAllByRole("button", { name: /^选择动物 / }).find((button) => button.getAttribute("aria-pressed") === "true")!;
    expect(chosen.getAttribute("aria-label")).not.toBe("选择动物 猫头鹰");
    fireEvent.click(within(dialog).getByRole("button", { name: "创建" }));
    await waitFor(() => expect(t.onCreated).toHaveBeenCalledOnce());
    const { bot } = t.onCreated.mock.calls[0][0];
    expect(bot).toMatchObject({ name: "CI 小哨", avatarKind: "animal", responsibility: "每天看 CI，分清偶发和真失败" });
    expect(bot.avatar).not.toBe("owl");
    expect(t.botCore.souls.get(bot.id).text).toMatch(/^# CI 小哨\n\n每天看 CI/u);
  });

  it("starts from a template with its skills, which the user can leave out", async () => {
    const t = setup();
    t.view();
    const dialog = screen.getByRole("dialog", { name: "创建 Bot" });
    useTemplate("Bug 调查");
    expect(await within(dialog).findByText("从模板“Bug 调查”")).toBeInTheDocument();
    expect(within(dialog).getByLabelText("Bot 名称")).toHaveAttribute("placeholder", "Bug 调查");
    expect((within(dialog).getByLabelText("灵魂") as HTMLTextAreaElement).value).toContain("- 从模板“Bug 调查”开始。");
    expect(within(dialog).getByRole("button", { name: "选择动物 刺猬" })).toHaveAttribute("aria-pressed", "true");
    const skill = within(dialog).getByRole("checkbox", { name: /bug-reproduction/u });
    expect(skill).toBeChecked();
    fireEvent.click(skill);
    expect(skill).not.toBeChecked();
    fireEvent.click(skill);
    expect(skill).toBeChecked();
    fireEvent.click(within(dialog).getByRole("button", { name: "创建" }));
    await waitFor(() => expect(t.onCreated).toHaveBeenCalledOnce());
    const { bot, conversation } = t.onCreated.mock.calls[0][0];
    expect(bot).toMatchObject({ name: "Bug 调查", avatar: "hedgehog" });
    expect(t.botCore.skills.list(bot.id).map((entry) => entry.name)).toEqual(["bug-reproduction"]);
    expect(t.botCore.souls.get(bot.id).templateId).toBe("bug-investigation");
    expect(t.repository.messages(conversation.id, { limit: 5 }).at(-1)?.text).toContain("带着技能：bug-reproduction");

    cleanup();
    t.view();
    useTemplate("Bug 调查");
    fireEvent.click(await screen.findByRole("checkbox", { name: /bug-reproduction/u }));
    fireEvent.click(screen.getByRole("button", { name: "创建" }));
    await waitFor(() => expect(t.onCreated).toHaveBeenCalledTimes(2));
    const second = t.onCreated.mock.calls[1][0].bot;
    expect(second.name).toBe("Bug 调查 2");
    expect(t.botCore.skills.list(second.id)).toEqual([]);
  });

  it("drafts locally when the brain is not there, and lets the user go back or fill in everything", async () => {
    const t = setup();
    t.view();
    blankBot();
    fireEvent.change(screen.getByLabelText("它是做什么的？"), { target: { value: "盯着发布" } });
    fireEvent.click(screen.getByRole("button", { name: "下一步" }));
    expect(await screen.findByRole("status")).toHaveTextContent("本地起草");
    expect(screen.getByLabelText("Bot 名称")).toHaveAttribute("placeholder", "新 Bot");
    fireEvent.click(screen.getByRole("button", { name: "上一步" }));
    expect(screen.getByLabelText("它是做什么的？")).toHaveValue("盯着发布");
    fireEvent.click(screen.getByRole("button", { name: "直接填写" }));
    expect(screen.getByRole("button", { name: "创建" })).toBeDisabled();
    expect(screen.getByLabelText("灵魂")).toHaveValue("");
    fireEvent.change(screen.getByLabelText("Bot 名称"), { target: { value: "发布员" } });
    fireEvent.keyDown(screen.getByLabelText("Bot 名称"), { key: "Enter" });
    await waitFor(() => expect(t.onCreated).toHaveBeenCalledOnce());
    expect(t.onCreated.mock.calls[0][0].bot.name).toBe("发布员");
  });

  it("closes on Escape and the backdrop, and shows why creating failed", async () => {
    const t = setup();
    t.view();
    fireEvent.keyDown(screen.getByRole("searchbox"), { key: "Escape" });
    expect(t.onClose).toHaveBeenCalledOnce();
    fireEvent.mouseDown(screen.getByRole("dialog", { name: "创建 Bot" }).parentElement!);
    expect(t.onClose).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "直接填写" }));
    fireEvent.change(screen.getByLabelText("Bot 名称"), { target: { value: "坏的" } });
    fireEvent.change(screen.getByLabelText("灵魂"), { target: { value: `token: ghp_${"test".repeat(8)}1` } });
    fireEvent.click(screen.getByRole("button", { name: "创建" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("秘密");
    expect(t.onCreated).not.toHaveBeenCalled();
  });
});
