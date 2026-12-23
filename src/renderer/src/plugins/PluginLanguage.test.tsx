// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import manifest from "../../../../plugins/knowledge/moshi-plugin.json";
import type { Language } from "../../../shared/contracts";
import type { PluginSummary } from "../../../shared/plugins/plugin-ipc";
import { parsePluginManifest } from "../../../shared/plugins/plugin-manifest";
import type { BotClient } from "../bot/bot-client";
import { AutomationSettingsPage } from "../forms/AutomationSettingsPage";
import { KnowledgePage } from "../forms/SettingsExtraPages";
import { CJK, productText } from "../testing/product-text";
import { PluginsSettingsPage } from "./PluginsSettingsPage";

function knowledgeSummary(): PluginSummary {
  const parsed = parsePluginManifest(manifest);
  if (!parsed.ok) throw new Error(parsed.error);
  const value = parsed.manifest;
  return { ...value, key: "moshi.knowledge", enabled: true, badge: 0, workerState: "running",
    ...value.contributes, schedules: value.contributes.schedules.map((schedule) => ({ ...schedule, lastRunAt: "2026-11-24T10:00:00Z", lastState: "succeeded" })),
    settingValues: Object.fromEntries(value.contributes.settings.map((setting) => [setting.key, setting.default])),
    capabilities: value.capabilities.map((capability) => capability.kind), remotePaths: ["~/.claude/projects/**"],
  };
}
const origToLocaleString = Date.prototype.toLocaleString;
beforeEach(() => {
  vi.spyOn(Date.prototype, "toLocaleString").mockImplementation(function (this: Date, locales?: Intl.LocalesArgument, options?: Intl.DateTimeFormatOptions) {
    return origToLocaleString.call(this, locales ?? "zh-CN", { timeZone: "UTC", ...options });
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  cleanup();
});
const api = { snapshot: async () => ({ conversations: [], schedules: [] }), onChanged: () => () => undefined } as unknown as BotClient;
for (const page of ["plugins", "knowledge", "automation"] as const) {
  function Page({ language }: { language: Language }) {
    const plugin = knowledgeSummary();
    return page === "plugins" ? <PluginsSettingsPage language={language} plugins={[plugin]} hosts={[]} onChange={vi.fn()} />
      : page === "knowledge" ? <KnowledgePage language={language} plugins={[plugin]} hosts={[]} onChange={vi.fn()} onOpenPanel={vi.fn()} />
        : <AutomationSettingsPage language={language} client={api} plugins={[plugin]} />;
  }
  it(`${page} preserves Chinese product text`, async () => {
    const view = render(<Page language="zh-CN" />);
    if (page === "automation") await waitFor(() => expect(screen.queryByText("正在读取…")).toBeNull());
    expect(productText(view.container)).toMatchSnapshot();
  });
  it(`${page} translates all bundled product text and switches live`, async () => {
    const view = render(<Page language="en" />);
    if (page === "automation") await waitFor(() => expect(screen.queryByText("Loading…")).toBeNull());
    expect(productText(view.container)).not.toMatch(CJK);
    if (page === "plugins") {
      expect(view.container.textContent).toContain("Knowledge base");
      fireEvent.click(screen.getByRole("button", { name: "Configure" }));
      expect(productText(view.container)).not.toMatch(CJK);
    }
    expect(view.container.textContent).toContain("Collect updates");
    if (page === "automation") expect(view.container.textContent).toContain("(Succeeded)");
    view.rerender(<Page language="zh-CN" />);
    expect(view.container.textContent).toContain("增量收集");
  });
}
it("preserves Chinese host names and saved setting values", () => {
  const plugin = knowledgeSummary();
  plugin.settingValues.redactAlways = ["用户输入"];
  render(<PluginsSettingsPage language="en" plugins={[plugin]} hosts={[{ host: { id: "h", displayName: "我的电脑" } } as never]} onChange={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Configure" }));
  expect(screen.getByText("我的电脑")).toBeInTheDocument();
  expect(screen.getByDisplayValue("用户输入")).toBeInTheDocument();
});

it("keeps saved Bot schedule and conversation names in their original language", async () => {
  const client = { snapshot: async () => ({ conversations: [{ id: "c", name: "用户对话" }], schedules: [{ id: "s", conversationId: "c", name: "用户计划", kind: "interval", intervalMinutes: 10, enabled: true }] }), onChanged: () => () => undefined } as unknown as BotClient;
  render(<AutomationSettingsPage language="en" client={client} plugins={[knowledgeSummary()]} />);
  expect(await screen.findByRole("group", { name: "用户计划" })).toHaveTextContent("用户对话");
  expect(screen.getByText("Collect updates")).toBeInTheDocument();
});

it.each([
  { workerState: "errored" as const, workerError: "后台程序意外退出（退出码 1）" },
  { error: "找不到后台程序 dist/worker.mjs（插件还没有构建？）" },
  { error: "说明文件无效：version: Invalid input" },
])("translates plugin-owned failure text: %j", (failure) => {
  const view = render(<PluginsSettingsPage language="en" plugins={[{ ...knowledgeSummary(), ...failure }]} hosts={[]} onChange={vi.fn()} />);
  expect(productText(view.container)).not.toMatch(CJK);
});
it("translates failed plugin actions", async () => {
  Object.defineProperty(window, "moshi", { configurable: true, value: { invoke: vi.fn(async () => { throw new Error("没有这个插件"); }) } });
  render(<PluginsSettingsPage language="en" plugins={[knowledgeSummary()]} hosts={[]} onChange={vi.fn()} />);
  fireEvent.click(screen.getByRole("switch", { name: "Enable Knowledge base" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Plugin not found");
});
