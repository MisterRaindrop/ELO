// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { botChannels, type BotRecord } from "../../../../shared/bot-contracts";
import type { BotClient } from "../bot-client";
import { BotComputerPicker } from "../sharing/BotComputerPicker";
import { CJK, productText } from "../../testing/product-text";
import { BotAgentSettings } from "./BotAgentSettings";
const bot = { id: "b", name: "用户名字", responsibility: "用户职责" } as BotRecord;
const choices = { botId: "b", current: null, agentLabel: "自动（Claude Code、Codex）", agentLabelEn: "Auto (Claude Code, Codex)", rows: [
  { hostId: "moshi-core", label: "本机", labelEn: "This Mac", group: "ready" },
  { hostId: "loopback", label: "Loopback", group: "ready", isThisMac: true, hint: "就是这台 Mac：命令直接在本机运行", hintEn: "This Mac: commands run locally" },
  { hostId: "checking", label: "Checking host", group: "ready", hint: "正在检查装了哪些 Agent…", hintEn: "Checking installed Agents…" },
  ...["offline", "not-installed", "local-only", "not-allowed"].map((blocked) => ({ hostId: blocked, label: blocked, group: "unavailable", blocked, hint: "主机不可用", hintEn: "Computer unavailable" })),
] };
const models = [
  { provider: "claude", id: "", label: "Claude Opus 5.5（默认）", labelEn: "Claude Opus 5.5 (default)", isDefault: true },
  ...["Opus", "Sonnet", "Haiku"].map((name) => ({ provider: "claude", id: name.toLowerCase(), label: `Claude ${name}（最新）`, labelEn: `Claude ${name} (latest)` })),
];
const client = { invoke: vi.fn(async (channel: string) => channel === botChannels.modelOptions ? models : channel === botChannels.agentBackends ? [] : choices) } as unknown as BotClient;
afterEach(cleanup);
for (const page of ["computer", "agent"] as const) {
  for (const language of ["zh-CN", "en"] as const) {
    it(`${page} renders ${language} catalogue copy`, async () => {
      const view = render(page === "computer" ? <BotComputerPicker botId={bot.id} client={client} language={language} /> : <BotAgentSettings bot={bot} client={client} language={language} update={vi.fn(async () => true)} />);
      if (page === "computer") await screen.findByText(/Checked for|按 .* 检查/u);
      else await waitFor(() => expect(view.container.textContent).toContain("Claude Opus"));
      if (language === "en") expect(productText(view.container)).not.toMatch(CJK);
      else expect(productText(view.container)).toMatchSnapshot();
    });
  }
}
it("keeps user-named computers intact in English", async () => {
  render(<BotComputerPicker botId="b" language="en" client={{ invoke: async () => ({ ...choices, rows: [{ hostId: "h", label: "用户主机", group: "ready" }] }) } as unknown as BotClient} />);
  expect(await screen.findByText("用户主机")).toBeInTheDocument();
});

it("selects a saved variant as its family and clears its effort on an incompatible model", async () => {
  const catalogue = [
    { provider: "antigravity", id: "neon", label: "Neon", variants: { xhigh: "neon-xhigh" }, supportedEfforts: ["high", "xhigh"] },
    { provider: "antigravity", id: "carbon", label: "Carbon", supportedEfforts: ["high"] },
  ];
  const api = { invoke: async (channel: string) => channel === botChannels.modelOptions ? catalogue : [] } as unknown as BotClient;
  render(<BotAgentSettings bot={{ ...bot, defaultAgent: "antigravity", model: "neon-xhigh", reasoningEffort: "high" }}
    client={api} language="en" update={vi.fn(async () => true)} />);
  const [model, effort] = screen.getAllByRole("combobox");
  await waitFor(() => expect(model).toHaveValue("antigravity|neon"));
  expect(effort).toHaveValue("xhigh");
  fireEvent.change(model, { target: { value: "antigravity|carbon" } });
  expect(effort).toHaveValue("");
  expect(screen.queryByRole("option", { name: "xhigh" })).toBeNull();
});

it("keeps an unsupported Bot setting visible as a disabled legacy choice", async () => {
  const api = { invoke: async (channel: string) => channel === botChannels.modelOptions
    ? [{ provider: "antigravity", id: "carbon", label: "Carbon", supportedEfforts: ["high"] }] : [] } as unknown as BotClient;
  render(<BotAgentSettings bot={{ ...bot, defaultAgent: "antigravity", model: "carbon", reasoningEffort: "xhigh" }}
    client={api} language="en" update={vi.fn(async () => true)} />);
  expect(await screen.findByRole("option", { name: "xhigh (unsupported)" })).toBeDisabled();
  expect(screen.queryByRole("option", { name: "xhigh" })).toBeNull();
});
