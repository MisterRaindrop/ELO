// @vitest-environment jsdom

// Slack, Discord and Linear in the connectors UI, served by a real ConnectorsService as the main process
// serves it. Slack's and Linear's APIs, sockets and the Keychain are fakes: nothing reaches the network.
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatWorld, type Route } from "../../../main/connectors/chat-connectors.test-support";
import { BotConnectorsPanel } from "./BotConnectorsPanel";
import { ConnectorsSettingsPage } from "./ConnectorsSettingsPage";

const BOT_TOKEN = `xoxb-${"test".repeat(10)}1`;
const APP_TOKEN = `xapp-${"test".repeat(8)}2`;
const LINEAR_KEY = `lin_api_${"test".repeat(10)}3`;

const routes: Record<string, Route> = {
  "POST https://slack.com/api/auth.test": () => ({ body: { ok: true, team_id: "T0TEAM", team: "Acme", user_id: "U0BOT", user: "helper", bot_id: "B0BOT" } }),
  "POST https://slack.com/api/bots.info": () => ({ body: { ok: true, bot: { app_id: "A0APP", name: "小助手" } } }),
  "POST https://slack.com/api/apps.connections.open": () => ({ body: { ok: true, url: "wss://wss-primary.slack.com/link/?ticket=t" } }),
  "POST https://api.linear.app/graphql": (body) => {
    const query = String((body as { query: string }).query);
    if (query.includes("MoshiWhoami")) return { body: { data: { viewer: { id: "u-alex", name: "Alex", displayName: "alex" }, organization: { id: "org-acme", name: "Acme", urlKey: "acme" } } } };
    return { body: { data: { teams: { nodes: [{ id: "t-eng", key: "ENG", name: "Engineering" }] }, users: { nodes: [{ id: "u-alex", name: "Alex", displayName: "alex" }, { id: "u-helper", name: "Helper", displayName: "helper" }] } } } };
  },
};

const worlds: Array<ReturnType<typeof chatWorld>> = [];
afterEach(async () => {
  cleanup();
  for (const w of worlds.splice(0)) {
    w.chat.stop();
    await w.service.stop();
  }
});

function setup() {
  const w = chatWorld(routes);
  worlds.push(w);
  const handlers = w.service.handlers();
  const invoke = vi.fn(async (channel: string, payload?: unknown) => {
    const handler = handlers[channel];
    if (!handler) throw new Error(`no handler for ${channel}`);
    return JSON.parse(JSON.stringify(await handler(payload) ?? null));
  }) as never;
  return { ...w, invoke };
}

describe("设置 › 连接器: Slack, Discord, Linear", () => {
  it("explains how to make the Slack app, keeps the tokens only until saved, and lists the app with the Bot answering as it", async () => {
    const w = setup();
    render(<ConnectorsSettingsPage language="zh-CN" invoke={w.invoke} />);
    expect(await screen.findByText("还没有 Slack App。")).toBeInTheDocument();
    expect(screen.getByText(/Create New App › From a manifest/u)).toBeInTheDocument();
    expect(screen.getByText(/connections:write/u)).toBeInTheDocument();
    expect(screen.getByLabelText("App 清单").textContent).toContain('"socket_mode_enabled": true');
    expect(screen.getByText(/Message Content Intent（不打开就读不到消息内容）/u)).toBeInTheDocument();
    const botToken = screen.getByLabelText("Slack Bot 令牌");
    const appToken = screen.getByLabelText("Slack App 级令牌");
    expect(botToken).toHaveAttribute("type", "password");
    fireEvent.change(botToken, { target: { value: BOT_TOKEN } });
    fireEvent.change(appToken, { target: { value: APP_TOKEN } });
    fireEvent.click(screen.getByRole("button", { name: "检查并保存（Slack）" }));
    const list = await screen.findByRole("list", { name: "Slack" });
    expect(within(list).getByText("工作区 Acme · @小助手")).toBeInTheDocument();
    expect(within(list).getByText("已保存")).toBeInTheDocument();
    expect(screen.getByLabelText("Slack Bot 令牌")).toHaveValue("");
    expect(document.body.textContent).not.toContain(BOT_TOKEN);
    expect(document.body.textContent).not.toContain(APP_TOKEN);
    fireEvent.change(within(list).getByRole("combobox", { name: "由哪个 Bot 回答 · 小助手" }), { target: { value: "b2" } });
    await waitFor(() => expect(w.chat.slack.answersAs("A0APP")).toBe("b2"));
    fireEvent.click(within(list).getByRole("button", { name: "认领" }));
    expect(await screen.findByText(/在 Slack 里给这个 App 发私信：\d{6}/u)).toBeInTheDocument();
  });

  it("adds a Linear workspace by its key and never shows the key again", async () => {
    const w = setup();
    render(<ConnectorsSettingsPage language="zh-CN" invoke={w.invoke} />);
    fireEvent.change(await screen.findByLabelText("Linear API key"), { target: { value: LINEAR_KEY } });
    fireEvent.click(screen.getByRole("button", { name: "检查并保存（Linear）" }));
    const list = await screen.findByRole("list", { name: "Linear" });
    expect(within(list).getByText("Acme")).toBeInTheDocument();
    expect(within(list).getByText(/key 属于 alex/u)).toBeInTheDocument();
    expect(document.body.textContent).not.toContain(LINEAR_KEY);
  });
});

describe("a Bot's 连接器: Slack, Discord, Linear", () => {
  it("lets the Bot answer through a Slack app, follow someone on Linear (replies off by default), and shows the chat rules in Who can ask", async () => {
    const w = setup();
    await w.chat.slack.save({ botToken: BOT_TOKEN, appToken: APP_TOKEN });
    await w.chat.linear.save(LINEAR_KEY);
    render(<BotConnectorsPanel botId="b1" language="zh-CN" invoke={w.invoke} />);
    const slack = await screen.findByRole("region", { name: "Slack" });
    fireEvent.click(within(slack).getByRole("button", { name: "让它回答 · 小助手 · Acme" }));
    await waitFor(() => expect(w.chat.slack.answersAs("A0APP")).toBe("b1"));
    expect(await within(slack).findByText("由 小助手 回答")).toBeInTheDocument();
    expect(within(slack).getByText(/在频道里 @小助手，或给它发私信/u)).toBeInTheDocument();

    const linear = screen.getByRole("region", { name: "Linear" });
    fireEvent.change(within(linear).getByRole("combobox", { name: "工作区" }), { target: { value: "org-acme" } });
    fireEvent.change(await within(linear).findByRole("combobox", { name: "跟进谁的问题" }), { target: { value: "u-helper" } });
    await waitFor(() => expect(w.chat.linear.botSettings("b1")).toMatchObject({ accountId: "org-acme", userId: "u-helper", replies: false }));
    expect(within(linear).getByRole("switch", { name: "把回复发回 Linear" })).not.toBeChecked();

    const rule = screen.getByRole("radiogroup", { name: "Slack 消息" });
    expect(within(rule).getByRole("radio", { name: "你和名单里的人" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("radiogroup", { name: "Discord 消息" })).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "Linear 事件" })).getByRole("radio", { name: "关闭" }));
    await waitFor(() => expect(w.service.access.policy("b1").linear).toBe("off"));
  });

  it("lists the Bot's linked conversations and resumes a failed one from Moshi", async () => {
    const w = setup();
    await w.chat.slack.save({ botToken: BOT_TOKEN, appToken: APP_TOKEN, botId: "b1" });
    const thread = w.chat.store.linkThread({ source: "slack", connectionId: "A0APP", externalId: "D0DM", botId: "b1", conversationId: "d1", place: "私信 · Alex", title: "跑一下测试", url: null, reply: { channel: "D0DM" } });
    w.chat.store.updateThread(thread.id, { state: "failed", lastNote: "note", turnToken: "t1", lastError: "用量已达上限", senders: [{ host: "t0team", login: "U0OWNER" }] });
    w.chat.slack.owner("A0APP", false);
    w.chat.store.updateSlackApp("A0APP", { ownerUserId: "U0OWNER" });
    render(<BotConnectorsPanel botId="b1" language="zh-CN" invoke={w.invoke} />);
    const list = await screen.findByRole("list", { name: "关联的对话" });
    expect(within(list).getByText("上一轮失败")).toBeInTheDocument();
    fireEvent.click(within(list).getByRole("button", { name: "重试 跑一下测试" }));
    await waitFor(() => expect(w.supervisor.wakeForItem).toHaveBeenCalledWith("d1", "b1", "note", "Moshi（Slack 消息）", expect.any(Function), expect.any(Function)));
  });
});
