// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupSharingWorlds, host, sharingWorld } from "../../../../main/bots/sharing/bot-sharing.test-support";
import type { NewBotResult } from "../../../../shared/bot-core-contracts";
import { coreHostId } from "../../../../shared/execution-contracts";
import type { BotClient } from "../bot-client";
import { NewBotDialog } from "../NewBotDialog";
import { BotComputerPicker } from "./BotComputerPicker";
import { BotSharingSection } from "./BotSharingSection";
import { ExportBotDialog } from "./ExportBotDialog";
import { ImportBotDialog } from "./ImportBotDialog";

afterEach(() => { cleanup(); cleanupSharingWorlds(); });

function clientOf(world: ReturnType<typeof sharingWorld>) {
  const invoke = vi.fn(async (channel: string, payload?: unknown) => world.sharing.handlers[channel]!(payload));
  return { invoke, onChanged: () => () => undefined } as unknown as BotClient & { invoke: typeof invoke };
}

function seeded(world: ReturnType<typeof sharingWorld>) {
  const { bot, conversation } = world.makeBot("发布检查");
  world.botCore.souls.save(bot.id, "# 发布检查\n\n每天看一遍发布流水线。\n");
  world.botCore.skills.save(bot.id, { name: "release-check", text: "---\nname: release-check\ndescription: 看发布是否健康\nallowed-tools: Bash\n---\n\n1. 看 CI\n" });
  world.memory.save(bot.id, { text: "发布窗口是周四下午" });
  world.schedules.save({ conversationId: conversation.id, name: "早报", prompt: "看看昨晚的发布", kind: "daily", localTime: "09:00", enabled: true });
  return bot;
}

describe("ExportBotDialog", () => {
  it("picks parts, shows every file's exact text and what stays home, then saves through the save dialog", async () => {
    const world = sharingWorld();
    const bot = seeded(world);
    const client = clientOf(world);
    const onClose = vi.fn();
    render(<ExportBotDialog client={client} botId={bot.id} onClose={onClose} />);
    const dialog = screen.getByRole("dialog", { name: "导出 Bot" });
    // Memory is off until named.
    const notebook = await within(dialog).findByRole("checkbox", { name: "记忆 记事本" });
    expect(notebook).not.toBeChecked();
    fireEvent.click(notebook);
    fireEvent.click(within(dialog).getByRole("button", { name: "下一步" }));

    await within(dialog).findByRole("heading", { name: "检查要导出的内容" });
    const files = within(dialog).getByRole("list", { name: "文件" });
    expect(within(files).getAllByRole("listitem").map((item) => item.querySelector("code")?.textContent)).toEqual(["SOUL.md", "memory/notebook.md", "moshi.bot/bot.json", "skills/release-check/SKILL.md"]);
    expect(dialog.textContent).toContain("- 发布窗口是周四下午");
    expect(dialog.textContent).not.toContain("allowed-tools: Bash");
    expect(dialog.textContent).toContain("技能 release-check 开头的 allowed-tools");
    expect(dialog.textContent).toContain("连接器（Webhook、GitHub、GitLab）的设置、密钥和令牌");

    const path = join(world.root, "发布检查.moshibot");
    world.dialogs.save.mockResolvedValueOnce(path);
    fireEvent.click(within(dialog).getByRole("button", { name: "保存…" }));
    expect(await within(dialog).findByRole("status")).toHaveTextContent(path);
    fireEvent.click(within(dialog).getByRole("button", { name: "完成" }));
    expect(onClose).toHaveBeenCalled();
    expect(world.shares.exports(bot.id)).toHaveLength(1);
  });

  it("won't save while a part looks like it holds a key, and lets go of the built file when closed", async () => {
    const world = sharingWorld();
    const { bot } = world.makeBot("小狐");
    const client = clientOf(world);
    render(<ExportBotDialog client={client} botId={bot.id} onClose={() => undefined} />);
    const dialog = screen.getByRole("dialog", { name: "导出 Bot" });
    fireEvent.change(await within(dialog).findByLabelText("给导入的人的说明（可不填）"), { target: { value: `令牌：ghp_${"test".repeat(5)}1` } });
    fireEvent.click(within(dialog).getByRole("button", { name: "下一步" }));
    expect(await within(dialog).findByText(/有内容看起来像密钥/u)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "保存…" })).toBeDisabled();
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(client.invoke).toHaveBeenCalledWith("bot-share:export-release", { candidateId: expect.any(String) }));
  });
});

describe("ImportBotDialog", () => {
  async function packageFile(world: ReturnType<typeof sharingWorld>): Promise<string> {
    const bot = seeded(world);
    const review = await world.call<{ candidateId: string }>("bot-share:export-prepare", { botId: bot.id, selection: { memory: [""], sharedBy: "小王" } });
    const path = join(world.root, "发布检查.moshibot");
    world.dialogs.save.mockResolvedValueOnce(path);
    await world.call("bot-share:export-save", { candidateId: review.candidateId });
    return path;
  }

  it("opens a file, previews it with a free name and animal, and creates the Bot with what was kept", async () => {
    const world = sharingWorld();
    const path = await packageFile(world);
    const client = clientOf(world);
    const onCreated = vi.fn<(result: NewBotResult) => void>();
    render(<ImportBotDialog client={client} bots={world.repository.snapshot().bots} onClose={() => undefined} onCreated={onCreated} />);
    const dialog = screen.getByRole("dialog", { name: "导入 Bot" });
    world.dialogs.openPackage.mockResolvedValueOnce(path);
    fireEvent.click(within(dialog).getByRole("button", { name: /打开 ELO Bot 文件/u }));

    await within(dialog).findByRole("heading", { name: "看一遍要导入的内容" });
    expect(dialog.textContent).toContain("来自文件 发布检查.moshibot · 署名：小王");
    expect(dialog.textContent).toContain("下面的文字都来自别处");
    expect(within(dialog).getByLabelText("导入后的名字")).toHaveValue("发布检查 2");
    expect(dialog.textContent).toContain("已经有叫“发布检查”的 Bot 了");
    // Its owl is worn here: a free animal is picked, and the owl can't be.
    expect(within(dialog).getByRole("button", { name: "选择动物 猫头鹰" })).toBeDisabled();
    expect(within(dialog).getByLabelText("灵魂内容")).toHaveTextContent("每天看一遍发布流水线");
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "技能 release-check" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "选择动物 熊猫" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "导入为“发布检查 2”" }));

    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    const created = onCreated.mock.calls[0]![0].bot;
    expect(created).toMatchObject({ name: "发布检查 2", avatar: "panda", avatarKind: "animal" });
    expect(world.botCore.skills.list(created.id)).toEqual([]);
    expect(world.memory.list(created.id).map((entry) => entry.text)).toEqual(["发布窗口是周四下午"]);
    expect(world.shares.sharedFrom(created.id)).toMatchObject({ source: "package", sharedBy: "小王" });
  });

  it("lists another app's Bots on this Mac and brings one over from the new-Bot dialog", async () => {
    const world = sharingWorld();
    const workspace = join(world.home, ".openclaw", "workspace");
    mkdirSync(join(world.home, ".openclaw", "agents", "main"), { recursive: true });
    const put = (file: string, text: string) => { mkdirSync(dirname(join(workspace, file)), { recursive: true }); writeFileSync(join(workspace, file), text); };
    put("IDENTITY.md", "- **Name:** Molty\n");
    put("SOUL.md", "# Molty\n\nI watch releases.\n");
    put("MEMORY.md", "- ships on Thursdays\n");
    const client = clientOf(world);
    const onCreated = vi.fn();
    render(<NewBotDialog client={client} bots={[]} onClose={() => undefined} onCreated={onCreated} />);
    const newBot = screen.getByRole("dialog", { name: "创建 Bot" });
    fireEvent.click(await within(newBot).findByRole("button", { name: "带一个过来" }));
    expect(screen.queryByRole("dialog", { name: "创建 Bot" })).toBeNull();
    const dialog = screen.getByRole("dialog", { name: "导入 Bot" });
    fireEvent.click(await within(dialog).findByRole("button", { name: /Molty/u }));
    await within(dialog).findByRole("heading", { name: "看一遍要导入的内容" });
    expect(dialog.textContent).toContain("来自 OpenClaw（~/.openclaw/workspace）");
    expect(dialog.textContent).toContain("ships on Thursdays");
    fireEvent.click(within(dialog).getByRole("button", { name: "返回" }));
    await waitFor(() => expect(client.invoke).toHaveBeenCalledWith("bot-share:import-release", { previewId: expect.any(String) }));
    fireEvent.click(within(dialog).getByRole("button", { name: /Molty/u }));
    fireEvent.click(await within(dialog).findByRole("button", { name: "导入为“Molty”" }));
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    expect(world.botCore.souls.text(onCreated.mock.calls[0]![0].bot.id)).toContain("I watch releases.");
  });
});

describe("a Bot's computer and sharing in its settings", () => {
  it("picks a computer among the ready ones and greys out the rest with why", async () => {
    // DeepSeek runs only on this Mac: the host is shown but can't be picked.
    const world = sharingWorld({ hosts: [host("gpu", { displayName: "GPU 机" }), host("build", { displayName: "构建机" })], backends: () => [{ id: "deepseek", label: "DeepSeek", capabilities: { locations: ["local"] } }] });
    const { bot } = world.makeBot("小狐", { hostIds: ["gpu"], defaultAgent: "deepseek" });
    const client = clientOf(world);
    render(<BotComputerPicker client={client} botId={bot.id} />);
    const group = await screen.findByRole("radiogroup", { name: "电脑" });
    await waitFor(() => expect(within(group).getByRole("radio", { name: /本机/u })).toBeEnabled());
    expect(within(group).getByRole("radio", { name: /跟随工作区/u })).toBeChecked();
    expect(within(group).getByRole("radio", { name: /GPU 机/u })).toBeDisabled();
    expect(group.textContent).toContain("DeepSeek 只能在这台 Mac 上运行");
    expect(group.textContent).not.toContain("构建机");
    fireEvent.click(within(group).getByRole("radio", { name: /本机/u }));
    await waitFor(() => expect(world.computers.pinned(bot.id)).toBe(coreHostId));
  });

  it("lists the computers at once and lets a slow host's check finish later", async () => {
    const world = sharingWorld({ hosts: [host("gpu", { displayName: "GPU 机" })], detect: () => new Promise(() => undefined) });
    const { bot } = world.makeBot("小狐");
    const client = clientOf(world);
    render(<BotComputerPicker client={client} botId={bot.id} />);
    const group = await screen.findByRole("radiogroup", { name: "电脑" });
    const gpu = await within(group).findByRole("radio", { name: /GPU 机/u });
    expect(gpu).toBeEnabled();
    expect(group.textContent).toContain("正在检查装了哪些 Agent");
    expect(client.invoke.mock.calls.map(([, payload]) => (payload as { check?: boolean }).check)).toEqual([false, true]);
    fireEvent.click(gpu);
    await waitFor(() => expect(world.computers.pinned(bot.id)).toBe("gpu"));
    expect(gpu).toBeChecked();
  });

  it("shows where an imported Bot came from, and opens the export from there", async () => {
    const world = sharingWorld();
    const { bot } = world.makeBot("小狐");
    world.shares.recordImport({ botId: bot.id, source: "package", name: "Fox", place: "fox.moshibot", sharedBy: "小王", exportedAt: "2026-11-20T08:00:00.000Z" });
    const client = clientOf(world);
    render(<BotSharingSection client={client} botId={bot.id} />);
    expect(await screen.findByLabelText("来源")).toHaveTextContent("来自文件 fox.moshibot · 原名 Fox · 署名：小王 · 11月20日导出");
    fireEvent.click(screen.getByRole("button", { name: "导出…" }));
    expect(await screen.findByRole("dialog", { name: "导出 Bot" })).toBeInTheDocument();
  });
});
