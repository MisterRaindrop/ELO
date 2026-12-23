// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotMemoryStore } from "../../../main/bots/BotMemory";
import { BotRepository } from "../../../main/bots/BotRepository";
import { createBotCore } from "../../../main/bots/bot-core";
import { botCoreHandlers } from "../../../main/bots/register-bot-core-ipc";
import { CoreDatabase } from "../../../main/core/database";
import type { StructuredCall } from "../../../main/executions/BotBrain";
import { botChannels, type BotChangedEvent } from "../../../shared/bot-contracts";
import type { BotClient } from "./bot-client";
import { BotProfilePanel } from "./BotProfilePanel";

const roots: string[] = [];
afterEach(() => { cleanup(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

/** Serves the Bot core channels from real stores, as the main process does; the brain is scripted. */
function setup(reply?: (call: StructuredCall) => unknown) {
  const root = mkdtempSync(join(tmpdir(), "moshi-profile-"));
  roots.push(root);
  const core = new CoreDatabase(":memory:");
  const repository = new BotRepository(core);
  const memory = new BotMemoryStore(core);
  const botCore = createBotCore({ core, repository, memory, skillsRoot: root, ...(reply ? { brain: { structured: (async (call: StructuredCall) => reply(call)) as never } } : {}) });
  const handlers: Record<string, (payload: unknown) => unknown> = {
    ...botCoreHandlers(botCore),
    [botChannels.memoryDelete]: (payload) => { const { botId, id } = payload as { botId: string; id: string }; memory.delete(botId, id); },
    [botChannels.memoryClear]: (payload) => memory.clear((payload as { botId: string }).botId),
  };
  const listeners = new Set<(event: BotChangedEvent) => void>();
  const client = {
    invoke: async (channel: string, payload: unknown) => handlers[channel](payload),
    onChanged: (listener: (event: BotChangedEvent) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
  } as unknown as BotClient;
  const { bot } = repository.createBot({ name: "发布", avatar: "fox", avatarKind: "animal", responsibility: "管发布", environment: "本机" });
  return { botCore, memory, repository, client, botId: bot.id, emit: () => listeners.forEach((listener) => listener({ conversationIds: [] })) };
}

const tab = (name: string) => fireEvent.click(screen.getByRole("tab", { name }));

describe("BotProfilePanel", () => {
  it("edits the soul independently of memory and the one-line role", async () => {
    const t = setup();
    render(<BotProfilePanel client={t.client} botId={t.botId} />);
    const soul = await screen.findByRole("textbox", { name: "灵魂内容" });
    await waitFor(() => expect(soul).toHaveValue(""));
    expect(screen.getByRole("button", { name: "保存灵魂" })).toBeDisabled();
    fireEvent.change(soul, { target: { value: "# 发布\n\n只管发布前检查。\n\n## 绝不\n\n- 自己推 tag" } });
    fireEvent.click(screen.getByRole("button", { name: "保存灵魂" }));
    expect(await screen.findByText("已保存")).toBeInTheDocument();
    expect(t.repository.getBot(t.botId)?.responsibility).toBe("管发布");
    fireEvent.change(soul, { target: { value: "服务器密码：Abc@12345" } });
    fireEvent.click(screen.getByRole("button", { name: "保存灵魂" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("秘密");
    fireEvent.click(screen.getByRole("button", { name: "还原" }));
    expect(soul).toHaveValue("# 发布\n\n只管发布前检查。\n\n## 绝不\n\n- 自己推 tag");
  });

  it("groups memory by topic, moves a line into a new topic and undoes it from the history", async () => {
    const t = setup();
    t.memory.apply(t.botId, "c1", [{ op: "add", id: "", text: "tag 用 v 开头" }]);
    render(<BotProfilePanel client={t.client} botId={t.botId} />);
    tab("记忆");
    const notebook = await screen.findByRole("list", { name: "记事本" });
    expect(within(notebook).getByText("tag 用 v 开头")).toBeInTheDocument();

    fireEvent.change(screen.getByRole("combobox", { name: "移动：tag 用 v 开头" }), { target: { value: "\u0000new" } });
    fireEvent.change(screen.getByRole("textbox", { name: "新主题的名字" }), { target: { value: "发布流程" } });
    fireEvent.keyDown(screen.getByRole("textbox", { name: "新主题的名字" }), { key: "Enter" });
    const topic = await screen.findByRole("list", { name: "发布流程" });
    expect(within(topic).getByText("tag 用 v 开头")).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "记事本" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "添加一条" }));
    fireEvent.change(screen.getByRole("textbox", { name: "记忆内容" }), { target: { value: "发布前先跑 e2e" } });
    fireEvent.change(screen.getByRole("combobox", { name: "主题" }), { target: { value: "发布流程" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(within(screen.getByRole("list", { name: "发布流程" })).getByText("发布前先跑 e2e")).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "历史" }));
    const history = await screen.findByRole("region", { name: "改动历史" });
    await waitFor(() => expect(within(history).getByText("从记事本移到发布流程：tag 用 v 开头")).toBeInTheDocument());
    expect(within(history).getByText("Bot · ", { exact: false })).toBeInTheDocument();
    fireEvent.click(within(history).getByRole("button", { name: "撤销：从记事本移到发布流程：tag 用 v 开头" }));
    await waitFor(() => expect(within(screen.getByRole("list", { name: "记事本" })).getByText("tag 用 v 开头")).toBeInTheDocument());
    await waitFor(() => expect(within(history).getAllByText("已撤销").length).toBe(1));
  });

  it("asks the Bot for a tidy-up draft and applies only the ticked moves", async () => {
    const t = setup((call) => {
      // Lines added in the same millisecond may come in any order: name them by their words.
      const ref = (text: string) => [...call.prompt.matchAll(/^(L\d+#[0-9a-f]{4}) (.*)$/gmu)].find((match) => match[2] === text)![1];
      return { ops: [
        { op: "merge", lines: [ref("项目用 npm"), ref("项目用 npm 装依赖")], keep: ref("项目用 npm 装依赖"), reason: "", topic: "" },
        { op: "demote", lines: [ref("发布前跑 e2e")], keep: "", reason: "", topic: "发布" },
        { op: "retire", lines: ["L99#dead"], keep: "", reason: "stale", topic: "" },
      ] };
    });
    for (const text of ["项目用 npm", "项目用 npm 装依赖", "发布前跑 e2e"]) t.memory.apply(t.botId, "c1", [{ op: "add", id: "", text }]);
    render(<BotProfilePanel client={t.client} botId={t.botId} />);
    tab("记忆");
    fireEvent.click(await screen.findByRole("button", { name: "整理…" }));
    const draft = await screen.findByRole("region", { name: "整理草稿" });
    expect(within(draft).getByText("合并：保留“项目用 npm 装依赖”，把 1 条说法相同的移进归档")).toBeInTheDocument();
    expect(within(draft).getByText("把 1 条移到主题“发布”")).toBeInTheDocument();
    expect(within(draft).getByText(/没有采用的建议 · 1/u)).toBeInTheDocument();
    fireEvent.click(within(draft).getAllByRole("checkbox")[1]);
    fireEvent.click(within(draft).getByRole("button", { name: "应用所选" }));
    expect(await screen.findByText("已整理 1 条，可以在历史里撤销。")).toBeInTheDocument();
    expect(t.memory.list(t.botId).find((entry) => entry.text === "项目用 npm")?.topic).toBe("archive");
    expect(t.memory.list(t.botId).find((entry) => entry.text === "发布前跑 e2e")?.topic).toBeUndefined();
    await waitFor(() => expect(screen.getByText(/归档 · 1/u)).toBeInTheDocument());
  });

  it("lists the journal with its links", async () => {
    const t = setup();
    t.botCore.journal.record({ botId: t.botId, source: { kind: "execution", id: "e1" }, title: "修好登录页", outcome: "完成", text: "https://github.com/acme/web/pull/42", finishedAt: "2026-11-20T00:00:00.000Z" });
    render(<BotProfilePanel client={t.client} botId={t.botId} />);
    tab("日志");
    expect(await screen.findByText("修好登录页")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "acme/web#42" })).toHaveAttribute("href", "https://github.com/acme/web/pull/42");
    t.botCore.journal.record({ botId: t.botId, source: { kind: "execution", id: "e2" }, title: "发布 1.9", finishedAt: "2026-11-21T00:00:00.000Z" });
    t.emit();
    expect(await screen.findByText("发布 1.9")).toBeInTheDocument();
  });

  it("adds, edits and deletes the Bot's own skills", async () => {
    const t = setup();
    render(<BotProfilePanel client={t.client} botId={t.botId} />);
    tab("技能");
    expect(await screen.findByText("还没有技能。")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "新建技能" }));
    fireEvent.change(screen.getByRole("textbox", { name: "技能名" }), { target: { value: "Deploy Check" } });
    expect(screen.getByRole("textbox", { name: "技能名" })).toHaveValue("deploy-check");
    fireEvent.change(screen.getByRole("textbox", { name: "SKILL.md 内容" }), { target: { value: "---\ndescription: 发布前检查\n---\n# 步骤" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByText("发布前检查")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "编辑：deploy-check" }));
    await waitFor(() => expect((screen.getByRole("textbox", { name: "SKILL.md 内容" }) as HTMLTextAreaElement).value).toContain("name: deploy-check"));
    fireEvent.change(screen.getByRole("textbox", { name: "技能名" }), { target: { value: "release-check" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByText("release-check")).toBeInTheDocument();
    expect(t.botCore.skills.list(t.botId).map((skill) => skill.name)).toEqual(["release-check"]);

    fireEvent.click(screen.getByRole("button", { name: "删除：release-check" }));
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    expect(await screen.findByText("还没有技能。")).toBeInTheDocument();
  });

  it("shows another Bot's profile when switched, never the last one's", async () => {
    const t = setup();
    const other = t.repository.createBot({ name: "审查", avatar: "owl", avatarKind: "animal", responsibility: "审 PR", environment: "本机" }).bot;
    const view = render(<BotProfilePanel client={t.client} botId={t.botId} />);
    await waitFor(() => expect(screen.getByRole("textbox", { name: "灵魂内容" })).toHaveValue(""));
    view.rerender(<BotProfilePanel client={t.client} botId={other.id} />);
    await waitFor(() => expect(screen.getByRole("textbox", { name: "灵魂内容" })).toHaveValue(""));
    expect(vi.isMockFunction(t.client.invoke)).toBe(false);
  });
});
