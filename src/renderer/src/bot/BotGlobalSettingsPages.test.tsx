// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { defaultCoreSettings, executionChannels } from "../../../shared/execution-contracts";
import type { BotClient } from "./bot-client";
import { CoreSettingsPanel } from "./CoreSettingsPanel";

afterEach(cleanup);
it("keeps limits, verification and recovery on their own pages with the same stored keys", async () => {
  const invoke = vi.fn(async (channel: string, payload?: unknown) => channel === executionChannels.settingsGet ? defaultCoreSettings : channel === executionChannels.settingsSave ? payload : undefined);
  const client = { invoke } as unknown as BotClient;
  const view = render(<CoreSettingsPanel page="progress" client={client} />);
  expect(await screen.findByRole("spinbutton", { name: "最多轮数" })).toHaveValue(defaultCoreSettings.maxRounds);
  expect(screen.getAllByRole("spinbutton")).toHaveLength(5);
  expect(screen.queryByRole("switch")).toBeNull();
  fireEvent.change(screen.getByRole("spinbutton", { name: "群聊总轮数" }), { target: { value: "240" } });
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(executionChannels.settingsSave, { ...defaultCoreSettings, groupMaxRounds: 240 }));
  view.rerender(<CoreSettingsPanel page="spec" client={client} />);
  expect(screen.getByRole("textbox", { name: "交叉审核规范" })).toHaveValue(defaultCoreSettings.reviewSpec);
  expect(screen.getByRole("textbox", { name: "派活规则" })).toHaveValue(defaultCoreSettings.dispatchRules);
  fireEvent.click(screen.getByRole("switch", { name: "交叉审核" }));
  fireEvent.click(screen.getByRole("switch", { name: "Bot 独立核实只读结论" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(executionChannels.settingsSave, { ...defaultCoreSettings, groupMaxRounds: 240, crossReview: true, inspectConclusions: false }));
  view.rerender(<CoreSettingsPanel page="runtime" client={client} />);
  for (const name of ["重启后继续工作", "用量上限重置后自动继续", "登录后启动 Bot Core", "保持 Mac 唤醒"]) expect(screen.getByRole("switch", { name })).toBeInTheDocument();
  expect(screen.getAllByRole("switch")).toHaveLength(4);
  fireEvent.click(screen.getByRole("switch", { name: "重启后继续工作" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(executionChannels.settingsSave, expect.objectContaining({ resumeWorkOnRestart: !defaultCoreSettings.resumeWorkOnRestart })));
});
it("renders the regrouped controls in English", async () => {
  const client = { invoke: async (channel: string) => channel === executionChannels.settingsGet ? defaultCoreSettings : undefined } as unknown as BotClient;
  const view = render(<CoreSettingsPanel page="progress" language="en" client={client} />);
  expect(await screen.findByRole("spinbutton", { name: "Maximum rounds" })).toBeInTheDocument();
  view.rerender(<CoreSettingsPanel page="spec" language="en" client={client} />);
  expect(screen.getByRole("switch", { name: "Cross review" })).toBeInTheDocument();
  view.rerender(<CoreSettingsPanel page="runtime" language="en" client={client} />);
  expect(screen.getByRole("switch", { name: "Resume work after restart" })).toBeInTheDocument();
});
it("does not load MCP setup for global Bot policy pages", async () => {
  const invoke = vi.fn(async (channel: string) => channel === executionChannels.settingsGet ? defaultCoreSettings : undefined);
  render(<CoreSettingsPanel page="progress" client={{ invoke } as unknown as BotClient} />);
  await screen.findByRole("spinbutton", { name: "最多轮数" });
  expect(invoke).not.toHaveBeenCalledWith("bot:mcp-setup");
});
