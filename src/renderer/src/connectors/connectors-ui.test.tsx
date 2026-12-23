// @vitest-environment jsdom

// The connectors UI served by a real ConnectorsService, as the main process serves it; gh, fetch and
// the Keychain are fakes, and nothing reaches GitHub, GitLab or the network.
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectorWorld, fakeFetch, ok } from "../../../main/connectors/connectors.test-support";
import { ConnectorsService } from "../../../main/connectors/connectors-service";
import { connectorChannels } from "../../../shared/bot-connectors";
import { BotConnectorsPanel } from "./BotConnectorsPanel";
import { ConnectorsSettingsPage } from "./ConnectorsSettingsPage";

const clipboard = vi.hoisted(() => ({ writeText: vi.fn() }));
vi.mock("electron", () => ({ clipboard }));

const TOKEN = "test-gitlab-abcdefghijklmnopqrst";
const services: ConnectorsService[] = [];
afterEach(async () => { cleanup(); vi.restoreAllMocks(); await Promise.all(services.splice(0).map((service) => service.stop())); });

function setup() {
  const w = connectorWorld();
  const gh = {
    run: vi.fn(async () => ok("")),
    authStatus: vi.fn(async () => ({ ghAvailable: true, accounts: [{ host: "github.com", user: "octo", active: true, source: "keyring" as const, scopes: ["repo"] }], error: null })),
    orgs: vi.fn(async () => ["acme"]),
  };
  const { fetcher } = fakeFetch({ "GET /user": () => ({ body: { username: "example-user" } }) });
  const service = new ConnectorsService({ core: w.core, bots: w.bots, items: w.items, supervisor: () => w.supervisor, gh, keychain: w.keychain, fetch: fetcher, now: () => w.clock.now, log: () => undefined });
  services.push(service);
  const handlers = service.handlers();
  const payloads: Array<{ channel: string; payload: unknown }> = [];
  const invoke = vi.fn(async (channel: string, payload?: unknown) => {
    payloads.push({ channel, payload });
    const handler = handlers[channel];
    if (!handler) throw new Error(`no handler for ${channel}`);
    return JSON.parse(JSON.stringify(await handler(payload) ?? null));
  }) as never;
  return { ...w, service, invoke, payloads };
}

describe("设置 › 连接器", () => {
  it("shows five minutes by default and keeps every polling choice", async () => {
    const w = setup();
    render(<ConnectorsSettingsPage language="zh-CN" invoke={w.invoke} />);
    const select = await screen.findByRole("combobox", { name: "每隔几分钟读一次" });
    expect(select).toHaveValue("5");
    expect(within(select).getAllByRole("option").map((option) => option.getAttribute("value"))).toEqual(["1", "3", "5", "10", "15", "30", "60"]);
  });

  it.each([
    ["zh-CN", "自己账号的留言和评审只有包含 @Bot名字 才会叫醒它，和群聊的提及规则一样。"],
    ["en", "Your own comments and reviews wake a Bot only when they include @BotName, just like mentions in group chats."],
  ] as const)("explains own-account mentions in %s", async (language, hint) => {
    const w = setup();
    render(<ConnectorsSettingsPage language={language} invoke={w.invoke} />);
    expect(await screen.findByText(hint)).toBeInTheDocument();
  });

  it("says the listener is off by default and how outside services can reach it", async () => {
    const w = setup();
    render(<ConnectorsSettingsPage language="zh-CN" invoke={w.invoke} />);
    const enable = await screen.findByRole("switch", { name: "打开 Webhook 监听" });
    expect(enable).not.toBeChecked();
    expect(screen.getByRole("switch", { name: "也在局域网上监听" })).not.toBeChecked();
    expect(screen.getByText(/只能经局域网、VPN，或你自己搭的隧道/u)).toBeInTheDocument();
  });

  it("keeps a GitLab token only until it is saved, then shows 已保存 and never the token", async () => {
    const w = setup();
    render(<ConnectorsSettingsPage language="zh-CN" invoke={w.invoke} />);
    fireEvent.change(await screen.findByRole("textbox", { name: "GitLab 地址" }), { target: { value: "https://gitlab.example.com" } });
    const token = screen.getByLabelText("访问令牌");
    expect(token).toHaveAttribute("type", "password");
    fireEvent.change(token, { target: { value: TOKEN } });
    fireEvent.click(screen.getByRole("button", { name: "检查并保存" }));
    const list = await screen.findByRole("list", { name: "GitLab" });
    expect(within(list).getByText("gitlab.example.com")).toBeInTheDocument();
    expect(within(list).getByText("已保存")).toBeInTheDocument();
    expect(within(list).getByText("账号 example-user")).toBeInTheDocument();
    expect(screen.getByLabelText("访问令牌")).toHaveValue("");
    expect(document.body.textContent).not.toContain(TOKEN);
    expect(w.secrets.size).toBe(1);
  });

  it("lists gh's accounts and found orgs after Refresh, and adds an org by hand", async () => {
    const w = setup();
    render(<ConnectorsSettingsPage language="zh-CN" invoke={w.invoke} />);
    fireEvent.click(await screen.findByRole("button", { name: "刷新 GitHub" }));
    const accounts = await screen.findByRole("list", { name: "账号" });
    expect(within(accounts).getByText("octo")).toBeInTheDocument();
    expect(within(await screen.findByRole("list", { name: "组织" })).getByText("acme")).toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "组织名，例如 example-org" }), { target: { value: "example-org" } });
    fireEvent.click(screen.getByRole("button", { name: "添加组织" }));
    expect(await within(screen.getByRole("list", { name: "组织" })).findByText("example-org")).toBeInTheDocument();
  });

  it("shows glab auto-detected hosts without Remove button and triggers gitlabRefresh", async () => {
    const overview = {
      settings: { webhooks: { enabled: false, lan: false, port: 47821 }, forgeEvents: true, pollMinutes: 5 },
      server: { settings: { enabled: false, lan: false, port: 47821 }, listening: false, addresses: [], error: null },
      github: { ghAvailable: true, accounts: [], orgs: [], error: null, checkedAt: 1000 },
      gitlab: [
        { baseUrl: "https://gitlab.com", host: "gitlab.com", username: "glabuser", tokenSaved: false, source: "glab" as const, addedAt: 1000, lastError: null },
        { baseUrl: "https://gitlab.example.com", host: "gitlab.example.com", username: "patuser", tokenSaved: true, source: "token" as const, addedAt: 1000, lastError: null },
      ],
      gitlabCli: {
        glabAvailable: true,
        accounts: [{ host: "gitlab.com", baseUrl: "https://gitlab.com", user: "glabuser", active: true, source: "glab" as const }],
        error: null,
        checkedAt: 1000,
      },
      requests: [],
      lastPoll: null,
    };
    const invoke = vi.fn(async (channel: string) => {
      if (channel === connectorChannels.overview) return overview;
      if (channel === connectorChannels.gitlabRefresh) return overview.gitlabCli;
      return { bots: [], slack: [], discord: [], linear: [], threads: [] };
    }) as never;
    render(<ConnectorsSettingsPage language="zh-CN" invoke={invoke} />);
    const list = await screen.findByRole("list", { name: "GitLab" });
    expect(within(list).getByText("gitlab.com")).toBeInTheDocument();
    expect(within(list).getByText("glab 自动连接")).toBeInTheDocument();
    expect(within(list).queryByRole("button", { name: "移除 gitlab.com" })).toBeNull();
    expect(within(list).getByText("gitlab.example.com")).toBeInTheDocument();
    expect(within(list).getByText("已保存")).toBeInTheDocument();
    expect(within(list).getByRole("button", { name: "移除 gitlab.example.com" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "刷新 GitLab" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(connectorChannels.gitlabRefresh));
  });

  it("renders gitlabCli error as a muted hint rather than a red alert when PAT hosts are already configured", async () => {
    const overview = {
      settings: { webhooks: { enabled: false, lan: false, port: 47821 }, forgeEvents: true, pollMinutes: 5 },
      server: { settings: { enabled: false, lan: false, port: 47821 }, listening: false, addresses: [], error: null },
      github: { ghAvailable: true, accounts: [], orgs: [], error: null, checkedAt: 1000 },
      gitlab: [
        { baseUrl: "https://gitlab.example.com", host: "gitlab.example.com", username: "patuser", tokenSaved: true, source: "token" as const, addedAt: 1000, lastError: null },
      ],
      gitlabCli: {
        glabAvailable: false,
        accounts: [],
        error: "glab not installed",
        checkedAt: 1000,
      },
      requests: [],
      lastPoll: null,
    };
    const invoke = vi.fn(async (channel: string) => {
      if (channel === connectorChannels.overview) return overview;
      return { bots: [], slack: [], discord: [], linear: [], threads: [] };
    }) as never;
    render(<ConnectorsSettingsPage language="en" invoke={invoke} />);
    expect(await screen.findByText("glab not installed")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("renders only the focused section when section prop targets a specific connector", async () => {
    const w = setup();
    const view = render(<ConnectorsSettingsPage language="zh-CN" invoke={w.invoke} section="github" />);
    expect(await screen.findByRole("button", { name: "刷新 GitHub" })).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "跟进 PR / MR 事件" })).toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: "打开 Webhook 监听" })).toBeNull();
    expect(screen.queryByLabelText("访问令牌")).toBeNull();

    view.rerender(<ConnectorsSettingsPage language="zh-CN" invoke={w.invoke} section="webhooks" />);
    expect(await screen.findByRole("switch", { name: "打开 Webhook 监听" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "刷新 GitHub" })).toBeNull();
  });
});

describe("a Bot's 连接器", () => {
  it.each([
    ["zh-CN", "Webhook 类型", "名字，例如 部署通知", "新建 Webhook", "Webhook 密钥", "我已保存", "复制密钥", "重新生成", "通用"],
    ["en", "Webhook kind", "Name, e.g. Deploys", "New webhook", "Webhook secret", "I've saved it", "Copy secret", "Regenerate", "Generic"],
  ] as const)("creates provider hooks and copies secrets only in main in %s", async (language, kindLabel, nameLabel, createLabel, dialogLabel, doneLabel, copyLabel, rotateLabel, genericLabel) => {
    const w = setup();
    vi.spyOn(w.service.server, "status").mockReturnValue({ settings: { enabled: true, lan: false, port: 47821 }, listening: true, addresses: ["http://127.0.0.1:47821"], error: null });
    const replies: unknown[] = [];
    const invoke = async <T,>(channel: string, payload?: unknown): Promise<T> => {
      const reply = await (w.invoke as (channel: string, payload?: unknown) => Promise<T>)(channel, payload);
      replies.push(reply);
      return reply;
    };
    render(<BotConnectorsPanel botId="b1" language={language} invoke={invoke} />);
    const kinds = await screen.findByRole("combobox", { name: kindLabel });
    expect(within(kinds).getAllByRole("option").map((o) => o.textContent)).toEqual([genericLabel, "GitHub", "GitLab"]);
    for (const kind of ["github", "gitlab"]) {
      fireEvent.change(kinds, { target: { value: kind } });
      fireEvent.change(screen.getByRole("textbox", { name: nameLabel }), { target: { value: `${kind} events` } });
      fireEvent.click(screen.getByRole("button", { name: createLabel }));
      const dialog = await screen.findByRole("dialog", { name: dialogLabel });
      const hook = w.service.botView("b1").hooks.find((h) => h.kind === kind)!;
      expect(within(dialog).getByText(`http://127.0.0.1:47821/hooks/${hook.id}`)).toBeInTheDocument();
      expect(dialog.textContent).toContain(kind === "github" ? "Settings › Webhooks › Secret" : "Webhooks › Secret token");
      if (kind === "github") expect(dialog.textContent).toContain("application/json");
      fireEvent.click(within(dialog).getByRole("button", { name: copyLabel }));
      await waitFor(() => expect(within(dialog).queryByRole("button", { name: copyLabel })).not.toBeInTheDocument());
      const secret = clipboard.writeText.mock.calls.at(-1)![0] as string;
      expect(document.body.innerHTML).not.toContain(secret);
      expect(JSON.stringify([replies, w.payloads])).not.toContain(secret);
      fireEvent.click(within(dialog).getByRole("button", { name: doneLabel }));
      const row = (await screen.findByText(`${kind} events`)).closest("li")!;
      expect(within(row).getByText(kind === "github" ? "GitHub" : "GitLab")).toBeInTheDocument();
      fireEvent.click(within(row).getByRole("button", { name: new RegExp(`${kind} events`) }));
      vi.spyOn(window, "confirm").mockReturnValueOnce(true);
      fireEvent.click(within(row).getByRole("button", { name: rotateLabel }));
      const regenerated = await screen.findByRole("dialog", { name: dialogLabel });
      fireEvent.click(within(regenerated).getByRole("button", { name: copyLabel }));
      await waitFor(() => expect(clipboard.writeText.mock.calls.at(-1)![0]).not.toBe(secret));
      const next = clipboard.writeText.mock.calls.at(-1)![0] as string;
      expect(document.body.innerHTML).not.toContain(next);
      expect(JSON.stringify([replies, w.payloads])).not.toContain(next);
      fireEvent.click(within(regenerated).getByRole("button", { name: doneLabel }));
    }
  });

  it("shows who can ask it and saves a changed rule", async () => {
    const w = setup();
    render(<BotConnectorsPanel botId="b1" language="zh-CN" invoke={w.invoke} />);
    const github = await screen.findByRole("radiogroup", { name: "GitHub 事件" });
    expect(within(github).getByRole("radio", { name: "你和名单里的人" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(within(github).getByRole("radio", { name: "任何能留言的人" }));
    await waitFor(() => expect(w.service.access.policy("b1").github).toBe("anyone"));
    expect(await screen.findByText(/只在私有仓库里这样设/u)).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "其他 Bot" })).getByRole("radio", { name: "不可以" }));
    await waitFor(() => expect(w.service.mayHandOff("b1", "b2")).toBe(false));
  });

  it("copies a new webhook secret in main and never renders it", async () => {
    const w = setup();
    render(<BotConnectorsPanel botId="b1" language="zh-CN" invoke={w.invoke} />);
    fireEvent.change(await screen.findByRole("textbox", { name: "名字，例如 部署通知" }), { target: { value: "部署通知" } });
    fireEvent.click(screen.getByRole("button", { name: "新建 Webhook" }));
    const dialog = await screen.findByRole("dialog", { name: "Webhook 密钥" });
    expect(within(dialog).getByLabelText("密钥")).toHaveTextContent("••••••••");
    fireEvent.click(within(dialog).getByRole("button", { name: "复制" }));
    await waitFor(() => expect(clipboard.writeText).toHaveBeenCalled());
    const secret = clipboard.writeText.mock.calls.at(-1)![0];
    expect(secret).toMatch(/^moshiwh_/u);
    expect(document.body.textContent).not.toContain(secret);
    fireEvent.click(within(dialog).getByRole("button", { name: "我已保存" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(await screen.findByText("部署通知")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain(secret);
    expect(screen.getByText(/Webhook 监听没打开/u)).toBeInTheDocument();
  });

  it("reviews an access request in a confirm that spells out the grant; Escape leaves it waiting, Allow grants it", async () => {
    const w = setup();
    w.service.setBotSettings({ botId: "b1", github: { replies: true } });
    w.service.access.ask("b1", { source: "github", host: "github.com", login: "dana", name: "Dana Kim", place: "acme/app#41", url: null, excerpt: "顺便改下文案", wake: { conversationId: "work", itemUid: null, note: "held" } });
    render(<BotConnectorsPanel botId="b1" language="zh-CN" invoke={w.invoke} />);
    fireEvent.click(await screen.findByRole("button", { name: "查看…" }));
    let confirm = await screen.findByRole("alertdialog", { name: "让 Dana Kim 可以叫 小助手？" });
    expect(within(confirm).getByText("他们会以你的身份，通过这个 Bot 在你的电脑和主机上做事。")).toBeInTheDocument();
    expect(within(confirm).getByText("Bot 的回复会以你的 GitHub 账号发到 PR/MR 上")).toBeInTheDocument();
    expect(within(confirm).getByText("现在把他们刚才的 1 条留言转给 Bot")).toBeInTheDocument();
    // The safe button has the focus, so a held Enter can't grant.
    expect(within(confirm).getByRole("button", { name: "拒绝" })).toHaveFocus();
    fireEvent.keyDown(confirm, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(w.service.access.requests({ waitingOnly: true })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "查看…" }));
    confirm = await screen.findByRole("alertdialog");
    fireEvent.click(within(confirm).getByRole("button", { name: "允许" }));
    await waitFor(() => expect(w.service.access.policy("b1").people.map((person) => person.login)).toEqual(["dana"]));
    expect(w.supervisor.wakeForItem).toHaveBeenCalledWith("work", "b1", "held", expect.any(String), undefined);
    expect(w.payloads.filter((entry) => entry.channel === connectorChannels.accessDecide).map((entry) => entry.payload)).toEqual([{ requestId: expect.any(String), grant: true }]);
  });
});

describe("per-Bot settings access subpages", () => {
  it("keeps account/listener setup global and preserves webhook pause, resume and delete", async () => {
    const w = setup();
    const { hook } = await w.service.webhooks.create("b1", { name: "部署通知" });
    const view = render(<BotConnectorsPanel botId="b1" language="zh-CN" invoke={w.invoke} section="connectors" />);
    expect(await screen.findByText("部署通知")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "谁可以叫它" })).toBeNull();
    expect(screen.queryByRole("switch", { name: "打开 Webhook 监听" })).toBeNull();
    expect(screen.queryByLabelText("访问令牌")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "暂停" }));
    await waitFor(() => expect(w.service.botView("b1").hooks[0]?.enabled).toBe(false));
    fireEvent.click(await screen.findByRole("button", { name: "恢复" }));
    await waitFor(() => expect(w.service.botView("b1").hooks[0]?.enabled).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: /部署通知/ }));
    vi.spyOn(window, "confirm").mockReturnValueOnce(true);
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    await waitFor(() => expect(w.service.botView("b1").hooks).toEqual([]));
    expect(w.payloads).toContainEqual({ channel: connectorChannels.webhookDelete, payload: { hookId: hook.id } });
    view.rerender(<BotConnectorsPanel botId="b1" language="zh-CN" invoke={w.invoke} section="who-can-ask" />);
    const bots = await screen.findByRole("radiogroup", { name: "其他 Bot" });
    expect(screen.queryByRole("textbox", { name: "名字，例如 部署通知" })).toBeNull();
    fireEvent.click(within(bots).getByRole("radio", { name: "不可以" }));
    await waitFor(() => expect(w.service.access.policy("b1").bots).toBe("off"));
  });
});
