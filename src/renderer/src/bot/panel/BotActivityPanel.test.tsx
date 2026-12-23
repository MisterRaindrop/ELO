// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LOOK_AROUND_DEFAULTS } from "../../../../shared/bot-look-around";
import { botViewChannels, type BotActivityRead, type BotAutomationRow } from "../../../../shared/bot-views";
import { BotActivityPanel, type BotActivityPanelProps } from "./BotActivityPanel";

afterEach(cleanup);

const activity: BotActivityRead = {
  botId: "bot-1",
  feed: [],
  upcoming: [],
  history: [],
  lookAround: { setting: LOOK_AROUND_DEFAULTS, running: false, runs: [] },
  automations: 0,
};

const schedule: BotAutomationRow = {
  id: "shared-id", source: "schedule", name: "工作日巡检", target: "项目对话", conversationId: "chat-1", enabled: true,
  triggerLabel: "工作日 09:00", nextRunAt: Date.now() + 3_600_000, lastRunAt: Date.now() - 120_000, lastState: "succeeded",
};
const repoRule: BotAutomationRow = {
  id: "shared-id", source: "repo_rule", name: "GitLab · team/api", target: "gitlab.example.com/team/api (main)", enabled: true,
  triggerLabel: "请求评审 (自动回帖)", lastState: "failed", lastError: "授权失败\n请重新登录",
};
const webhook: BotAutomationRow = {
  id: "release", source: "webhook", name: "发布通知", target: "/hooks/release", enabled: false,
  triggerLabel: "GitHub · 1 条过滤条件", lastState: "idle",
};
const unifiedActivity: BotActivityRead = { ...activity, automations: 3, automationRows: [schedule, repoRule, webhook] };

function renderActivity(data: BotActivityRead, callbacks: Pick<BotActivityPanelProps, "onRunAutomation" | "onToggleAutomation" | "onOpenSchedules" | "onOpenConnectors"> = {}) {
  const read = vi.fn(() => data);
  const actions = { openConversation: vi.fn(), openItem: vi.fn() };
  const client = {
    invoke: async <T,>(channel: string): Promise<T> => {
      if (channel !== botViewChannels.activity) throw new Error(`Unexpected channel ${channel}`);
      return read() as T;
    },
    onChanged: () => () => undefined,
  };
  render(<BotActivityPanel client={client} botId={data.botId} actions={actions} {...callbacks} />);
  return { read, actions };
}

describe("BotActivityPanel automations", () => {
  it("shows each automation source, its trigger and target, and its latest receipt", async () => {
    renderActivity(unifiedActivity);
    const section = within(await screen.findByRole("region", { name: "自动化" }));
    expect(section.getByRole("heading")).toHaveTextContent("自动化3");
    const row = within(section.getByRole("article", { name: schedule.name }));
    expect(row.getByText("计划")).toBeInTheDocument();
    expect(row.getByText("已启用")).toBeInTheDocument();
    expect(row.getByText("工作日 09:00")).toBeInTheDocument();
    expect(row.getByText("项目对话")).toBeInTheDocument();
    expect(row.getByText(/^下次运行 /)).toBeInTheDocument();
    expect(row.getByText(/^上次执行：成功/)).toBeInTheDocument();

    const rule = within(section.getByRole("article", { name: repoRule.name }));
    expect(rule.getByText("仓库规则")).toBeInTheDocument();
    expect(rule.getByText("请求评审 (自动回帖)")).toBeInTheDocument();
    expect(rule.getByText("gitlab.example.com/team/api (main)")).toBeInTheDocument();
    expect(rule.getByText("上次执行：失败（授权失败 请重新登录）")).toBeInTheDocument();

    const hook = within(section.getByRole("article", { name: webhook.name }));
    expect(hook.getByText("Webhook")).toBeInTheDocument();
    expect(hook.getByText("已暂停")).toBeInTheDocument();
    expect(hook.getByText("GitHub · 1 条过滤条件")).toBeInTheDocument();
    expect(hook.getByText("/hooks/release")).toBeInTheDocument();
    expect(hook.getByText("尚未运行")).toBeInTheDocument();
    expect(section.queryByRole("button")).not.toBeInTheDocument();
  });

  it("runs schedules, checks repo rules, toggles enabled state, and locks only the pending row", async () => {
    let finishRun = (): void => undefined;
    const inFlight = new Promise<void>((resolve) => { finishRun = resolve; });
    const onRunAutomation = vi.fn((row: BotAutomationRow) => row.source === "schedule" ? inFlight : undefined);
    const onToggleAutomation = vi.fn();
    const { read } = renderActivity(unifiedActivity, { onRunAutomation, onToggleAutomation });
    const section = within(await screen.findByRole("region", { name: "自动化" }));
    const row = within(section.getByRole("article", { name: schedule.name }));
    const run = row.getByRole("button", { name: "立即运行" });
    const disable = row.getByRole("button", { name: "停用" });
    const check = within(section.getByRole("article", { name: repoRule.name })).getByRole("button", { name: "立即检查" });
    const hook = within(section.getByRole("article", { name: webhook.name }));
    expect(hook.queryByRole("button", { name: /立即/ })).not.toBeInTheDocument();

    fireEvent.click(run);
    expect(run).toBeDisabled();
    expect(disable).toBeDisabled();
    expect(check).toBeEnabled();
    fireEvent.click(run);
    fireEvent.click(disable);
    expect(onRunAutomation).toHaveBeenCalledExactlyOnceWith(schedule);
    expect(onToggleAutomation).not.toHaveBeenCalled();
    fireEvent.click(check);
    expect(onRunAutomation).toHaveBeenNthCalledWith(2, repoRule);

    await act(async () => { finishRun(); });
    expect(disable).toBeEnabled();
    read.mockReturnValue({ ...unifiedActivity, automationRows: [{ ...schedule, enabled: false }, repoRule, webhook] });
    fireEvent.click(disable);
    expect(onToggleAutomation).toHaveBeenNthCalledWith(1, schedule, false);
    expect(await row.findByRole("button", { name: "启用" })).toBeEnabled();
    expect(row.getByText("已暂停")).toBeInTheDocument();
    fireEvent.click(hook.getByRole("button", { name: "启用" }));
    expect(onToggleAutomation).toHaveBeenNthCalledWith(2, webhook, true);
    await waitFor(() => expect(hook.getByRole("button", { name: "启用" })).toBeEnabled());
  });

  it("reports synchronous and asynchronous action errors on the row and allows retry", async () => {
    const onRunAutomation = vi.fn(() => { throw new Error("没有可用会话"); });
    const onToggleAutomation = vi.fn().mockRejectedValueOnce("无法修改计划").mockResolvedValue(undefined);
    renderActivity(unifiedActivity, { onRunAutomation, onToggleAutomation });
    const section = within(await screen.findByRole("region", { name: "自动化" }));
    const row = within(section.getByRole("article", { name: schedule.name }));
    const disable = row.getByRole("button", { name: "停用" });

    fireEvent.click(row.getByRole("button", { name: "立即运行" }));
    expect(row.getByRole("alert")).toHaveTextContent("没有可用会话");
    fireEvent.click(disable);
    expect(await row.findByRole("alert")).toHaveTextContent("无法修改计划");
    expect(disable).toBeEnabled();
    expect(within(section.getByRole("article", { name: repoRule.name })).queryByRole("alert")).not.toBeInTheDocument();

    fireEvent.click(disable);
    await waitFor(() => expect(disable).toBeEnabled());
    expect(row.queryByRole("alert")).not.toBeInTheDocument();
    expect(onToggleAutomation).toHaveBeenCalledTimes(2);
  });

  it("opens each schedule's settings, disallows paused repo checks, and keeps paused schedules runnable", async () => {
    const groupSchedule = { ...schedule, id: "group-schedule", conversationId: "group-1", name: "群聊巡检", enabled: false };
    const threadSchedule = { ...schedule, conversationId: "thread-1", enabled: false };
    const onOpenSchedules = vi.fn();
    const onRunAutomation = vi.fn();
    renderActivity({ ...unifiedActivity, automationRows: [groupSchedule, threadSchedule, { ...repoRule, enabled: false }] }, { onOpenSchedules, onRunAutomation });
    const section = within(await screen.findByRole("region", { name: "自动化" }));
    const row = (name: string) => within(section.getByRole("article", { name }));
    fireEvent.click(row(groupSchedule.name).getByRole("button", { name: "编辑" }));
    fireEvent.click(row(threadSchedule.name).getByRole("button", { name: "编辑" }));
    expect(onOpenSchedules.mock.calls).toEqual([["group-1"], ["thread-1"]]);
    expect(row(repoRule.name).queryByRole("button", { name: "编辑" })).not.toBeInTheDocument();
    const check = row(repoRule.name).getByRole("button", { name: "立即检查" });
    expect(check).toBeDisabled();
    fireEvent.click(check);
    expect(onRunAutomation).not.toHaveBeenCalled();
    const run = row(threadSchedule.name).getByRole("button", { name: "立即运行" });
    expect(run).toBeEnabled();
    await act(async () => { fireEvent.click(run); });
    expect(onRunAutomation).toHaveBeenCalledExactlyOnceWith(threadSchedule);
  });

  it("offers to add a schedule or connector when the list is empty", async () => {
    const onOpenSchedules = vi.fn();
    const onOpenConnectors = vi.fn();
    renderActivity({ ...activity, automationRows: [] }, { onOpenSchedules, onOpenConnectors });
    const section = within(await screen.findByRole("region", { name: "自动化" }));
    expect(section.getByText("还没有自动化。")).toBeInTheDocument();
    fireEvent.click(section.getByRole("button", { name: "添加计划" }));
    fireEvent.click(section.getByRole("button", { name: "添加连接器" }));
    expect(onOpenSchedules).toHaveBeenCalledExactlyOnceWith();
    expect(onOpenConnectors).toHaveBeenCalledExactlyOnceWith();
  });

  it("keeps existing activity and navigation when the older read omits automationRows", async () => {
    const { actions } = renderActivity({
      ...activity,
      automations: 1,
      upcoming: [{ kind: "schedule", key: "run", scheduleId: schedule.id, name: schedule.name, conversationId: "chat-1", at: schedule.nextRunAt! }],
    });
    fireEvent.click(await screen.findByRole("button", { name: /^自动推进「工作日巡检」/ }));
    expect(actions.openConversation).toHaveBeenCalledWith("chat-1");
    expect(screen.getByRole("region", { name: "后台运行" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "自动化" })).not.toBeInTheDocument();
  });
});
