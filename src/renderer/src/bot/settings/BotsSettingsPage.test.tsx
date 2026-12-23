// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectorChannels, type ConnectorsOverview } from "../../../../shared/bot-connectors";
import { chatConnectorChannels, type ChatConnectorsOverview } from "../../../../shared/chat-connectors";
import type { BotRecord } from "../../../../shared/bot-contracts";
import { defaultCoreSettings, executionChannels } from "../../../../shared/execution-contracts";
import { localBotClient } from "../local-bot-client.test-support";
import { CJK, productText } from "../../testing/product-text";
import { BotsSettingsPage, type BotsSettingsPageProps } from "./BotsSettingsPage";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const sampleBot: BotRecord = {
  id: "bot-1",
  name: "Release Helper",
  avatar: "fox",
  avatarKind: "animal",
  responsibility: "Check releases",
  environment: "local",
  defaultAgent: "codex",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const autoAgentBot: BotRecord = {
  ...sampleBot,
  id: "bot-2",
  name: "Auto Helper",
  defaultAgent: undefined,
};

const sampleOverview: ConnectorsOverview = {
  settings: { webhooks: { enabled: true, lan: false, port: 47821 }, forgeEvents: true, pollMinutes: 5 },
  server: { settings: { enabled: true, lan: false, port: 47821 }, listening: true, addresses: ["http://127.0.0.1:47821"], error: null },
  github: {
    ghAvailable: true,
    accounts: [{ host: "github.com", user: "octo", active: true, source: "keyring", scopes: ["repo"] }],
    orgs: [],
    error: null,
    checkedAt: 1_700_000_000_000,
  },
  gitlab: [
    { baseUrl: "https://gitlab.com", host: "gitlab.com", username: "glabuser", tokenSaved: false, source: "glab", addedAt: 1_700_000_000_000, lastError: null },
    { baseUrl: "https://gitlab.example.com", host: "gitlab.example.com", username: "pat", tokenSaved: true, source: "token", addedAt: 1_700_000_000_000, lastError: null },
  ],
  gitlabCli: {
    glabAvailable: true,
    accounts: [{ host: "gitlab.com", baseUrl: "https://gitlab.com", user: "glabuser", active: true, source: "glab" }],
    error: null,
    checkedAt: 1_700_000_000_000,
  },
  requests: [
    {
      id: "req-1",
      botId: "bot-1",
      botName: "Release Helper",
      source: "github",
      host: "github.com",
      login: "dana",
      name: "Dana",
      place: "acme/app#41",
      url: null,
      excerpt: "hi",
      held: 1,
      state: "waiting",
      createdAt: 1_700_000_000_000,
      decidedAt: null,
    },
  ],
  lastPoll: null,
};

const sampleChatOverview: ChatConnectorsOverview = {
  bots: [{ id: "bot-1", name: "Release Helper" }],
  slack: [
    {
      id: "A1",
      teamId: "T1",
      teamName: "Acme",
      botUserId: "U1",
      botName: "helper",
      botId: "bot-1",
      botLabel: "Release Helper",
      owner: null,
      pairing: null,
      state: "connected",
      lastError: null,
      connectedAt: 1_700_000_000_000,
      addedAt: 1_700_000_000_000,
    },
  ],
  discord: [],
  linear: [],
  threads: [],
};

function makeInvoke(overview: ConnectorsOverview = sampleOverview, chat: ChatConnectorsOverview = sampleChatOverview) {
  return vi.fn(async (channel: string) => {
    if (channel === connectorChannels.overview) return overview;
    if (channel === chatConnectorChannels.overview) return chat;
    if (channel === connectorChannels.githubRefresh) return overview.github;
    if (channel === connectorChannels.gitlabRefresh) return overview.gitlabCli;
    return undefined;
  });
}

function baseProps(overrides: Partial<BotsSettingsPageProps> = {}): BotsSettingsPageProps {
  return {
    language: "zh-CN",
    botsEnabled: true,
    onBotsEnabledChange: vi.fn(),
    bots: [sampleBot, autoAgentBot],
    botsLoaded: true,
    botsError: false,
    onSelectBot: vi.fn(),
    invoke: makeInvoke() as never,
    ...overrides,
  };
}

describe("BotsSettingsPage", () => {
  it("renders only the Enable Bots toggle row when botsEnabled is false, even with initialSubpage", () => {
    const onBotsEnabledChange = vi.fn();
    const renderCorePage = vi.fn((page: string) => <p>core:{page}</p>);
    render(<BotsSettingsPage {...baseProps({ botsEnabled: false, initialSubpage: "runtime", renderCorePage, onBotsEnabledChange })} />);
    const toggle = screen.getByRole("switch", { name: "启用 Bots" });
    expect(toggle).not.toBeChecked();
    expect(screen.queryByText("core:runtime")).toBeNull();
    expect(screen.queryByText("平台账号")).toBeNull();
    expect(screen.queryByText("本地 Mac")).toBeNull();
    expect(screen.queryByText("推进与运行")).toBeNull();
    fireEvent.click(toggle);
    expect(onBotsEnabledChange).toHaveBeenCalledWith(true);
  });

  it("shows platform accounts, 2-line Bot rows, brand-icon Connectors, collapsible groups, and rule summaries", async () => {
    const invoke = makeInvoke();
    const client = localBotClient(undefined, {
      [executionChannels.settingsGet]: () => ({ ...defaultCoreSettings, maxDurationHours: 6, maxRounds: 25, crossReview: true }),
    });
    const onSelectBot = vi.fn();
    render(<BotsSettingsPage {...baseProps({ invoke: invoke as never, client, onSelectBot })} />);

    const ghCard = screen.getByRole("region", { name: "GitHub" });
    expect(await within(ghCard).findByText("已连接为 @octo")).toBeInTheDocument();
    expect(within(ghCard).getByText("github.com · 默认账号 · 通过本机 gh")).toBeInTheDocument();

    const glCard = screen.getByRole("region", { name: "GitLab" });
    expect(within(glCard).getByText("已连接为 @glabuser")).toBeInTheDocument();
    expect(within(glCard).getByText("gitlab.com · 通过本机 glab 自动连接")).toBeInTheDocument();
    expect(within(glCard).getByText("已连接为 @pat")).toBeInTheDocument();
    expect(within(glCard).getByText("gitlab.example.com · 访问令牌已保存")).toBeInTheDocument();

    // Refresh buttons invoke githubRefresh and gitlabRefresh.
    fireEvent.click(within(ghCard).getByRole("button", { name: "刷新 GitHub" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(connectorChannels.githubRefresh));
    fireEvent.click(within(glCard).getByRole("button", { name: "刷新 GitLab" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(connectorChannels.gitlabRefresh));

    // Bots list shows 2-line rows including default Agent fallback and selects bot on click.
    const botsSection = screen.getByRole("region", { name: "Bots" });
    expect(within(botsSection).getByText("Codex · 已启用")).toBeInTheDocument();
    expect(within(botsSection).getByText("自动（默认 Agent） · 已启用")).toBeInTheDocument();
    fireEvent.click(within(botsSection).getByRole("button", { name: /Release Helper/ }));
    expect(onSelectBot).toHaveBeenCalledWith("bot-1");

    // Connectors list shows live status and pending request badge.
    const connectorsSection = screen.getByRole("region", { name: "连接器" });
    expect(within(connectorsSection).getByRole("button", { name: "待处理请求 1" })).toBeInTheDocument();
    expect(within(connectorsSection).getByRole("button", { name: /Slack/ })).toHaveTextContent("已连接 (1)");
    expect(within(connectorsSection).getByRole("button", { name: /GitHub/ })).toHaveTextContent("已连接 · @octo");
    expect(within(connectorsSection).getByRole("button", { name: /Webhook 监听/ })).toHaveTextContent("监听中");

    // Global rule rows show live CoreSettings summaries (Progress & runtime only; Verification moved per-Bot).
    expect(await screen.findByText("6 小时 · 25 轮")).toBeInTheDocument();
    expect(screen.queryByText("校验与规则")).toBeNull();
    expect(screen.getByText("保持唤醒 · 自动续跑")).toBeInTheDocument();

    // Collapsible group toggles open/closed.
    const accountsTrigger = screen.getByRole("button", { name: /平台账号/ });
    expect(accountsTrigger).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(accountsTrigger);
    expect(accountsTrigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("region", { name: "GitHub" })).toBeNull();
    fireEvent.click(accountsTrigger);
    expect(screen.getByRole("region", { name: "GitHub" })).toBeInTheDocument();
  });

  it("expands per-connector and rule rows as inline dropdowns, supports full connectors view, and collapses on toggle or Escape", async () => {
    const renderCorePage = vi.fn((page: string) => <p>core:{page}</p>);
    const onSubpageChange = vi.fn();
    render(<BotsSettingsPage {...baseProps({ renderCorePage, onSubpageChange })} />);

    // Clicking Slack expands Slack inline while keeping the Bots root visible.
    const connectorsSection = screen.getByRole("region", { name: "连接器" });
    const slackBtn = within(connectorsSection).getByRole("button", { name: /Slack/ });
    expect(slackBtn).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(slackBtn);
    expect(onSubpageChange).toHaveBeenLastCalledWith("connector:slack");
    expect(slackBtn).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("switch", { name: "启用 Bots" })).toBeInTheDocument();
    expect(await screen.findByRole("list", { name: "Slack" })).toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: "打开 Webhook 监听" })).toBeNull();

    // Clicking Slack again collapses the inline dropdown.
    fireEvent.click(slackBtn);
    expect(onSubpageChange).toHaveBeenLastCalledWith(undefined);
    expect(slackBtn).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("list", { name: "Slack" })).toBeNull();

    // Clicking GitLab expands GitLab inline.
    const gitlabBtn = within(connectorsSection).getByRole("button", { name: /GitLab/ });
    fireEvent.click(gitlabBtn);
    expect(onSubpageChange).toHaveBeenLastCalledWith("connector:gitlab");
    expect(await screen.findByRole("list", { name: "GitLab" })).toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: "打开 Webhook 监听" })).toBeNull();

    // Pending requests badge opens the full connectors overview with a Back button.
    fireEvent.click(within(connectorsSection).getByRole("button", { name: "待处理请求 1" }));
    expect(onSubpageChange).toHaveBeenLastCalledWith("connectors");
    expect(await screen.findByRole("switch", { name: "打开 Webhook 监听" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /返回 Bots/ }));
    expect(onSubpageChange).toHaveBeenLastCalledWith(undefined);
    expect(screen.getByRole("switch", { name: "启用 Bots" })).toBeInTheDocument();

    // Expand Progress and Runtime inline and collapse with Escape (skipping IME composing Escape).
    for (const [label, subpage] of [
      ["推进与预算", "progress"],
      ["运行与恢复", "runtime"],
    ] as const) {
      const ruleBtn = screen.getByRole("button", { name: new RegExp(label) });
      fireEvent.click(ruleBtn);
      expect(ruleBtn).toHaveAttribute("aria-expanded", "true");
      expect(screen.getByText(`core:${subpage}`)).toBeInTheDocument();
      expect(screen.getByRole("switch", { name: "启用 Bots" })).toBeInTheDocument();
      expect(onSubpageChange).toHaveBeenLastCalledWith(subpage);
      // IME composing Escape does not collapse the dropdown.
      fireEvent.keyDown(screen.getByText(`core:${subpage}`), { key: "Escape", isComposing: true });
      expect(screen.getByText(`core:${subpage}`)).toBeInTheDocument();
      // Non-composing Escape collapses the inline dropdown.
      fireEvent.keyDown(screen.getByText(`core:${subpage}`), { key: "Escape" });
      expect(screen.queryByText(`core:${subpage}`)).toBeNull();
      expect(ruleBtn).toHaveAttribute("aria-expanded", "false");
    }
  });

  it("does not leave a subpage on Escape while a modal alertdialog is open, but allows Escape past non-modal alertdialog sections", () => {
    const onSubpageChange = vi.fn();
    const view = render(
      <BotsSettingsPage
        {...baseProps({
          initialSubpage: "runtime",
          renderCorePage: () => (
            <div>
              <div role="alertdialog" aria-modal="true" aria-label="confirm">Confirm</div>
            </div>
          ),
          onSubpageChange,
        })}
      />,
    );
    fireEvent.keyDown(screen.getByRole("alertdialog", { name: "confirm" }), { key: "Escape" });
    expect(onSubpageChange).not.toHaveBeenCalled();
    expect(screen.getByRole("alertdialog", { name: "confirm" })).toBeInTheDocument();

    // Non-modal inline alertdialog does not trap Escape.
    view.rerender(
      <BotsSettingsPage
        {...baseProps({
          initialSubpage: "runtime",
          renderCorePage: () => (
            <div>
              <section role="alertdialog" aria-label="inline-confirm">Inline confirm</section>
            </div>
          ),
          onSubpageChange,
        })}
      />,
    );
    fireEvent.keyDown(screen.getByRole("alertdialog", { name: "inline-confirm" }), { key: "Escape" });
    expect(onSubpageChange).toHaveBeenLastCalledWith(undefined);
    expect(screen.getByRole("switch", { name: "启用 Bots" })).toBeInTheDocument();
  });

  it("preserves both results and errors when GitHub and GitLab refreshes run concurrently", async () => {
    let liveOverview: ConnectorsOverview = {
      ...sampleOverview,
      github: { ghAvailable: true, accounts: [], orgs: [], error: null, checkedAt: 1_700_000_000_000 },
      gitlab: [],
      gitlabCli: { glabAvailable: true, accounts: [], error: null, checkedAt: 1_700_000_000_000 },
    };

    const deferred = <T,>() => {
      let resolve!: (value: T) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    let ghPending = deferred<ConnectorsOverview["github"]>();
    let glabPending = deferred<ConnectorsOverview["gitlabCli"]>();

    const invoke = vi.fn(async (channel: string) => {
      if (channel === connectorChannels.overview) return { ...liveOverview };
      if (channel === chatConnectorChannels.overview) return sampleChatOverview;
      if (channel === connectorChannels.githubRefresh) {
        const next = await ghPending.promise;
        liveOverview = { ...liveOverview, github: next };
        return next;
      }
      if (channel === connectorChannels.gitlabRefresh) {
        const next = await glabPending.promise;
        liveOverview = { ...liveOverview, gitlabCli: next };
        return next;
      }
      return undefined;
    });

    render(<BotsSettingsPage {...baseProps({ invoke: invoke as never })} />);
    const ghCard = screen.getByRole("region", { name: "GitHub" });
    const glCard = screen.getByRole("region", { name: "GitLab" });
    expect(await within(ghCard).findByText(/尚未登录/)).toBeInTheDocument();

    // Start both refreshes concurrently.
    fireEvent.click(within(ghCard).getByRole("button", { name: "刷新 GitHub" }));
    fireEvent.click(within(glCard).getByRole("button", { name: "刷新 GitLab" }));

    // Resolve GitHub first, then GitLab; neither should cancel or clobber the other.
    ghPending.resolve({
      ghAvailable: true,
      accounts: [{ host: "github.com", user: "concurrent-gh", active: true, source: "keyring", scopes: ["repo"] }],
      orgs: [],
      error: null,
      checkedAt: 1_700_000_001_000,
    });
    expect(await within(ghCard).findByText("已连接为 @concurrent-gh")).toBeInTheDocument();

    glabPending.resolve({
      glabAvailable: true,
      accounts: [{ host: "gitlab.com", baseUrl: "https://gitlab.com", user: "concurrent-glab", active: true, source: "glab" }],
      error: null,
      checkedAt: 1_700_000_002_000,
    });
    expect(await within(glCard).findByText("已连接为 @concurrent-glab")).toBeInTheDocument();
    expect(within(ghCard).getByText("已连接为 @concurrent-gh")).toBeInTheDocument();

    // Run concurrently again where GitHub fails and GitLab succeeds: neither swallows the other.
    ghPending = deferred<ConnectorsOverview["github"]>();
    glabPending = deferred<ConnectorsOverview["gitlabCli"]>();
    fireEvent.click(within(ghCard).getByRole("button", { name: "刷新 GitHub" }));
    fireEvent.click(within(glCard).getByRole("button", { name: "刷新 GitLab" }));

    ghPending.reject(new Error("gh concurrent error"));
    glabPending.resolve({
      glabAvailable: true,
      accounts: [{ host: "gitlab.com", baseUrl: "https://gitlab.com", user: "second-glab", active: true, source: "glab" }],
      error: null,
      checkedAt: 1_700_000_003_000,
    });

    expect(await within(ghCard).findByText("gh concurrent error")).toBeInTheDocument();
    expect(await within(glCard).findByText("已连接为 @second-glab")).toBeInTheDocument();
  });

  it("deduplicates PAT + glab on the same GitLab host, suppresses noisy glab errors when PAT is connected, and surfaces PAT lastError", async () => {
    const dupOverview: ConnectorsOverview = {
      ...sampleOverview,
      gitlab: [
        { baseUrl: "https://gitlab.com", host: "gitlab.com", username: "pat-owner", tokenSaved: true, source: "token", addedAt: 1_700_000_000_000, lastError: null },
        { baseUrl: "https://gitlab.com", host: "gitlab.com", username: "glab-owner", tokenSaved: false, source: "glab", addedAt: 1_700_000_000_000, lastError: null },
        { baseUrl: "https://broken.example.com", host: "broken.example.com", username: "expired", tokenSaved: true, source: "token", addedAt: 1_700_000_000_000, lastError: "401 Unauthorized" },
      ],
      gitlabCli: {
        glabAvailable: false,
        accounts: [{ host: "gitlab.com", baseUrl: "https://gitlab.com", user: "glab-owner", active: true, source: "glab" }],
        error: "glab not installed",
        checkedAt: 1_700_000_000_000,
      },
    };
    render(<BotsSettingsPage {...baseProps({ invoke: makeInvoke(dupOverview) as never })} />);

    const glCard = screen.getByRole("region", { name: "GitLab" });
    expect(await within(glCard).findByText("已连接为 @pat-owner")).toBeInTheDocument();
    // PAT wins over glab on the same host.
    expect(within(glCard).queryByText("已连接为 @glab-owner")).toBeNull();
    // Broken PAT host renders its lastError and is excluded from the healthy connected summary.
    expect(within(glCard).getByText("已连接为 @expired")).toBeInTheDocument();
    expect(within(glCard).getByText(/401 Unauthorized/)).toBeInTheDocument();
    const connectorsSection = screen.getByRole("region", { name: "连接器" });
    expect(within(connectorsSection).getByRole("button", { name: /GitLab/ })).toHaveTextContent("已连接 · @pat-owner");
    // No noisy red glab CLI alert when PAT hosts are already present.
    expect(within(glCard).queryByRole("alert")).toBeNull();
    expect(within(glCard).queryByText("glab not installed")).toBeNull();
  });

  it("does not duplicate fallback notes underneath GitHub or GitLab CLI alerts", async () => {
    const errOverview: ConnectorsOverview = {
      ...sampleOverview,
      github: { ghAvailable: false, accounts: [], orgs: [], error: "gh failed", checkedAt: 1_700_000_000_000 },
      gitlab: [],
      gitlabCli: { glabAvailable: false, accounts: [], error: "glab failed", checkedAt: 1_700_000_000_000 },
    };
    render(<BotsSettingsPage {...baseProps({ invoke: makeInvoke(errOverview) as never })} />);

    const ghCard = screen.getByRole("region", { name: "GitHub" });
    expect(await within(ghCard).findByRole("alert")).toHaveTextContent("gh failed");
    expect(within(ghCard).queryByText(/未安装 gh/)).toBeNull();

    const glCard = screen.getByRole("region", { name: "GitLab" });
    expect(within(glCard).getByRole("alert")).toHaveTextContent("glab failed");
    expect(within(glCard).queryByText(/未安装 glab/)).toBeNull();
  });

  it("renders clean English copy with no Chinese characters leaking", async () => {
    const client = localBotClient(undefined, { [executionChannels.settingsGet]: () => defaultCoreSettings });
    const view = render(<BotsSettingsPage {...baseProps({ language: "en", client })} />);
    expect(await screen.findByText("8h · 30 rounds")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Enable bots" })).toBeChecked();
    expect(screen.getByText(/Auto-connected via glab/)).toBeInTheDocument();
    expect(productText(view.container)).not.toMatch(CJK);
  });
});
