// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { botCoreChannels } from "../../../../shared/bot-core-contracts";
import { botComputerChannels } from "../../../../shared/bot-package";
import { botChannels } from "../../../../shared/bot-contracts";
import { botViewChannels } from "../../../../shared/bot-views";
import { LOOK_AROUND_DEFAULTS } from "../../../../shared/bot-look-around";
import { localBotClient } from "../local-bot-client.test-support";
import { BotSettingsRoot } from "./BotSettingsRoot";
import { buildBotSettingsEntries } from "./bot-settings-navigation";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
function setup() {
  const client = localBotClient(undefined, {
    [botViewChannels.activity]: () => ({ botId: bot.id, feed: [], history: [], upcoming: [], automations: 0, lookAround: { botId: bot.id, setting: LOOK_AROUND_DEFAULTS, running: false, runs: [] } }),
    [botViewChannels.lookAroundSave]: (input) => ({ botId: bot.id, setting: { ...LOOK_AROUND_DEFAULTS, ...(input as { patch: object }).patch }, running: false, runs: [] }),
  });
  const bot = client.repository.createBot({ name: "发布", avatar: "fox", avatarKind: "animal", responsibility: "管发布", environment: "本机", hostIds: ["offline"], defaultAgent: "codex", model: "saved-model" }).bot;
  const invoke = vi.spyOn(client, "invoke");
  return { client, bot, invoke };
}

it("exports one stable navigation entry per Bot with Orca-grouped sections and independent root", async () => {
  const t = setup();
  const other = t.client.repository.createBot({ name: "审查", avatar: "owl", avatarKind: "animal", responsibility: "审查", environment: "本机" }).bot;
  const entries = buildBotSettingsEntries({ bots: [t.bot, other], client: t.client, language: "en" });
  expect(entries).toHaveLength(2);
  expect(entries.map((entry) => entry.label)).toEqual(["发布", "审查"]);
  expect(new Set(entries.map((entry) => entry.id)).size).toBe(2);
  expect(entries[0].avatar).toBeTruthy();
  const view = render(entries[0].render());
  expect(await screen.findByRole("heading", { name: "发布" })).toBeInTheDocument();
  for (const name of ["Agent", "Schedule", "Constraints & memory", "Access", "Notifications"]) {
    expect(screen.getByRole("region", { name })).toBeInTheDocument();
  }
  fireEvent.click(screen.getByRole("button", { name: "Constraints" }));
  await waitFor(() => expect(screen.getByRole("textbox", { name: "Working instructions" })).toHaveValue(""));
  expect(screen.getAllByRole("textbox")).toHaveLength(1);
  expect(screen.queryByRole("switch", { name: "Cross review" })).toBeNull();
  expect(screen.queryByRole("radiogroup", { name: "Review preset" })).toBeNull();
  view.rerender(entries[1].render());
  expect(screen.queryByRole("textbox", { name: "Working instructions" })).toBeNull();
  expect(screen.getByRole("heading", { name: "审查" })).toBeInTheDocument();
});

it("edits name and animal picture directly from the Hero Card while preserving Agent and host choices", async () => {
  const t = setup();
  render(<BotSettingsRoot bot={t.bot} client={t.client} />);
  // Inline name edit on Hero Card
  fireEvent.click(screen.getByRole("button", { name: "重命名 发布" }));
  const input = screen.getByRole("textbox", { name: "Bot 名称" });
  fireEvent.change(input, { target: { value: "发布检查" } });
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(t.client.repository.getBot(t.bot.id)?.name).toBe("发布检查"));
  expect(t.client.repository.getBot(t.bot.id)).toMatchObject({ defaultAgent: "codex", model: "saved-model", hostIds: ["offline"] });

  // Visual animal grid picker on Hero Card
  fireEvent.click(screen.getByRole("button", { name: "更换头像" }));
  const grid = screen.getByRole("radiogroup", { name: "动物头像" });
  fireEvent.click(within(grid).getByRole("radio", { name: "猫头鹰" }));
  await waitFor(() => expect(t.client.repository.getBot(t.bot.id)).toMatchObject({ avatarKind: "animal", avatar: "owl" }));
});

it("supports real inline toggle switches for Look around and Memory upkeep, plus inline dropdown panels", async () => {
  const t = setup();
  render(<BotSettingsRoot bot={t.bot} client={t.client} />);

  // Direct inline toggle switches in Schedule group
  const schedule = screen.getByRole("region", { name: "计划" });
  const lookSwitch = within(schedule).getByRole("switch", { name: "定期巡视" });
  expect(lookSwitch).not.toBeChecked();
  fireEvent.click(lookSwitch);
  await waitFor(() => expect(t.invoke).toHaveBeenCalledWith(botViewChannels.lookAroundSave, { botId: t.bot.id, patch: { on: true } }));

  const upkeepSwitch = within(schedule).getByRole("switch", { name: "整理记忆" });
  expect(upkeepSwitch).not.toBeChecked();
  fireEvent.click(upkeepSwitch);
  await waitFor(() => expect(t.invoke).toHaveBeenCalledWith(botCoreChannels.upkeepSave, { botId: t.bot.id, on: true }));

  const soulBtn = screen.getByRole("button", { name: "约束" });
  expect(soulBtn).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(soulBtn);
  expect(soulBtn).toHaveAttribute("aria-expanded", "true");
  const soul = await screen.findByRole("textbox", { name: "工作约束" });
  await waitFor(() => expect(soul).not.toHaveAttribute("readonly"));
  const save = screen.getByRole("button", { name: "保存" });
  expect(save).toBeDisabled();
  fireEvent.change(soul, { target: { value: "只管发布检查" } });
  expect(screen.getByRole("status")).toHaveTextContent("有未保存的修改");
  fireEvent.click(save);
  await waitFor(() => expect(t.invoke).toHaveBeenCalledWith(botCoreChannels.soulSave, { botId: t.bot.id, text: "只管发布检查" }));
  await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("已保存"));
  expect(save).toBeDisabled();
  expect(screen.queryByRole("switch", { name: "交叉审核" })).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: /^整理记忆/ }));
  expect(soulBtn).toHaveAttribute("aria-expanded", "false");
  expect(await screen.findByRole("button", { name: "整理…" })).toBeInTheDocument();
  await waitFor(() => expect(t.invoke).toHaveBeenCalledWith(botCoreChannels.tidyUpGet, { botId: t.bot.id }));

  fireEvent.click(screen.getByRole("button", { name: /^技能/ }));
  expect(await screen.findByRole("button", { name: "新建技能" })).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: /^定期巡视/ }));
  expect(await screen.findByRole("checkbox", { name: "开启" })).toBeInTheDocument();
});

it("edits existing instructions without overwriting approval or verification rules", async () => {
  const t = setup();
  const rules = { dispatchRules: "Ask before pushing", crossReview: true, inspectConclusions: false };
  const bot = await t.client.updateBot(t.bot.id, { ...t.bot, rules });
  await t.client.invoke(botCoreChannels.soulSave, { botId: bot.id, text: "Review releases" });
  render(<BotSettingsRoot bot={bot} client={t.client} language="en" />);
  fireEvent.click(screen.getByRole("button", { name: "Constraints" }));
  const editor = screen.getByRole("textbox", { name: "Working instructions" });
  await waitFor(() => expect(editor).toHaveValue("Review releases"));
  fireEvent.change(editor, { target: { value: "Review tagged releases" } });
  fireEvent.keyDown(editor, { key: "Enter", metaKey: true });
  await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Saved"));
  expect(t.client.repository.getBot(bot.id)?.rules).toEqual(rules);
  fireEvent.click(screen.getByRole("button", { name: "Constraints" }));
  fireEvent.click(screen.getByRole("button", { name: "Constraints" }));
  await waitFor(() => expect(screen.getByRole("textbox")).toHaveValue("Review tagged releases"));
});

it("keeps permission and notification policies at their existing scope and confirms deletion", async () => {
  const t = setup();
  const onDeleted = vi.fn();
  render(<BotSettingsRoot bot={t.bot} client={t.client} onDeleted={onDeleted} />);
  const agentGroup = screen.getByRole("region", { name: "智能体" });
  fireEvent.click(within(agentGroup).getByRole("button", { name: /^权限/ }));
  expect(within(agentGroup).queryByRole("switch")).toBeNull();
  expect(screen.getByText("权限在对话中设置。")).toBeInTheDocument();

  const notifyGroup = screen.getByRole("region", { name: "通知" });
  fireEvent.click(within(notifyGroup).getByRole("button"));
  expect(within(notifyGroup).queryByRole("switch")).toBeNull();
  expect(screen.queryByText("权限在对话中设置。")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "删除 Bot…" }));
  expect(t.client.repository.getBot(t.bot.id)).toBeDefined();
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  fireEvent.click(screen.getByRole("button", { name: "删除 Bot…" }));
  fireEvent.click(screen.getByRole("button", { name: "删除" }));
  await waitFor(() => expect(onDeleted).toHaveBeenCalledOnce());
  expect(t.client.repository.getBot(t.bot.id)).toBeUndefined();
});

it("keeps unlisted Agent choices and saves a supported model through updateBot", async () => {
  const t = setup();
  render(<BotSettingsRoot bot={t.bot} client={t.client} language="en" />);
  fireEvent.click(within(screen.getByRole("region", { name: "Agent" })).getByRole("button", { name: /^Agent/ }));
  const model = await screen.findByRole("combobox", { name: "Model" });
  expect(model).toHaveValue("codex|saved-model");
  await waitFor(() => expect(t.invoke).toHaveBeenCalledWith(botChannels.modelOptions));
  fireEvent.change(model, { target: { value: "claude|sonnet" } });
  fireEvent.change(screen.getByRole("combobox", { name: "Thinking depth" }), { target: { value: "high" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(t.client.repository.getBot(t.bot.id)).toMatchObject({ defaultAgent: "claude", model: "sonnet", reasoningEffort: "high", hostIds: ["offline"] }));
});

it("reuses the computer picker APIs and collapses on Escape while returning focus to the row", async () => {
  const client = localBotClient(undefined, {
    [botComputerChannels.choices]: () => ({ current: null, agentLabel: "Codex", rows: [{ hostId: "remote", label: "Remote Mac", group: "ready", isThisMac: false }] }),
    [botComputerChannels.set]: () => ({ current: "remote", agentLabel: "Codex", rows: [] }),
  });
  const bot = client.repository.createBot({ name: "发布", avatar: "fox", avatarKind: "animal", responsibility: "", environment: "本机" }).bot;
  const invoke = vi.spyOn(client, "invoke");
  render(<BotSettingsRoot bot={bot} client={client} language="en" />);
  const computerBtn = screen.getByRole("button", { name: /^Computer/ });
  fireEvent.click(computerBtn);
  const radio = await screen.findByRole("radio", { name: /Remote Mac/ });
  fireEvent.click(radio);
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(botComputerChannels.set, { botId: bot.id, hostId: "remote" }));
  fireEvent.keyDown(radio, { key: "Escape" });
  expect(computerBtn).toHaveAttribute("aria-expanded", "false");
  expect(computerBtn).toHaveFocus();
});
