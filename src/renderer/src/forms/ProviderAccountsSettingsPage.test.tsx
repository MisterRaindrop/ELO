// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Language } from "../../../shared/contracts";
import {
  providerAccountChannels,
  SYSTEM_ACCOUNT_ID,
  type AccountProviderId,
  type AddProviderAccountResult,
  type ManagedProviderAccount,
  type ProviderAccountsSnapshot,
} from "../../../shared/provider-accounts";
import { CJK, productText } from "../testing/product-text";
import { ProviderAccountsSettingsPage } from "./ProviderAccountsSettingsPage";

afterEach(cleanup);

function makeSnapshot(overrides?: Partial<ProviderAccountsSnapshot>): ProviderAccountsSnapshot {
  return {
    checkedAt: "2026-11-26T09:00:00.000Z",
    preferences: {
      claudeUsagePolling: false,
      cursorUsagePolling: false,
      opencodeUsagePolling: false,
      antigravityUsagePolling: false,
      claudeTerminalSwitchBehavior: "ask",
    },
    providers: {
      claude: {
        provider: "claude",
        activeAccountId: SYSTEM_ACCOUNT_ID,
        systemAuthenticated: true,
        systemPlan: "Max",
        accounts: [],
      },
      codex: {
        provider: "codex",
        activeAccountId: SYSTEM_ACCOUNT_ID,
        systemAuthenticated: true,
        systemPlan: "Plus",
        accounts: [],
      },
      gemini: {
        provider: "gemini",
        activeAccountId: SYSTEM_ACCOUNT_ID,
        systemAuthenticated: true,
        accounts: [],
      },
      opencode: {
        provider: "opencode",
        activeAccountId: SYSTEM_ACCOUNT_ID,
        systemAuthenticated: false,
        accounts: [],
      },
      devin: {
        provider: "devin",
        activeAccountId: SYSTEM_ACCOUNT_ID,
        systemAuthenticated: false,
        accounts: [],
      },
    },
    ...overrides,
  };
}

function setup({
  initial = makeSnapshot(),
  language = "zh-CN",
  modelSection,
}: {
  initial?: ProviderAccountsSnapshot;
  language?: Language;
  modelSection?: React.ReactNode;
} = {}) {
  let state = structuredClone(initial);
  let counter = 1;
  const clipboard = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: clipboard } });

  const invoke = vi.fn(async (channel: string, payload?: unknown) => {
    if (channel === providerAccountChannels.get) return structuredClone(state);
    if (channel === providerAccountChannels.refresh) return structuredClone(state);
    if (channel === providerAccountChannels.add) {
      const { provider, label } = payload as { provider: AccountProviderId; label: string };
      const id = `${provider}-${counter++}`;
      const account: ManagedProviderAccount = {
        id,
        provider,
        label,
        createdAt: "2026-11-26T09:30:00.000Z",
        authenticated: false,
        profileDirName: id,
      };
      state = {
        ...state,
        providers: {
          ...state.providers,
          [provider]: {
            ...state.providers[provider],
            accounts: [...state.providers[provider].accounts, account],
          },
        },
      };
      const loginCommand =
        provider === "claude"
          ? `CLAUDE_CONFIG_DIR=/tmp/moshi/${id} claude`
          : provider === "codex"
            ? `CODEX_HOME=/tmp/moshi/${id} codex login`
            : provider === "gemini"
              ? `GEMINI_CLI_HOME=/tmp/moshi/${id} gemini`
              : `XDG_DATA_HOME=/tmp/moshi/${id} ${provider} auth login`;
      const result: AddProviderAccountResult = { snapshot: structuredClone(state), account, loginCommand };
      return result;
    }
    if (channel === providerAccountChannels.activate) {
      const { provider, accountId } = payload as { provider: AccountProviderId; accountId: string };
      state = {
        ...state,
        providers: {
          ...state.providers,
          [provider]: { ...state.providers[provider], activeAccountId: accountId },
        },
      };
      return structuredClone(state);
    }
    if (channel === providerAccountChannels.remove) {
      const { provider, accountId } = payload as { provider: AccountProviderId; accountId: string };
      const nextAccounts = state.providers[provider].accounts.filter((entry) => entry.id !== accountId);
      const nextActive =
        state.providers[provider].activeAccountId === accountId
          ? SYSTEM_ACCOUNT_ID
          : state.providers[provider].activeAccountId;
      state = {
        ...state,
        providers: {
          ...state.providers,
          [provider]: { ...state.providers[provider], activeAccountId: nextActive, accounts: nextAccounts },
        },
      };
      return structuredClone(state);
    }
    if (channel === providerAccountChannels.updateSettings) {
      const patch = payload as Partial<ProviderAccountsSnapshot["preferences"]>;
      state = { ...state, preferences: { ...state.preferences, ...patch } };
      return structuredClone(state);
    }
    if (channel === providerAccountChannels.loginCommand) {
      const { provider, accountId } = payload as { provider: AccountProviderId; accountId: string };
      const command =
        provider === "gemini"
          ? `GEMINI_CLI_HOME=/tmp/moshi/${accountId} gemini`
          : `CLAUDE_CONFIG_DIR=/tmp/moshi/${accountId} ${provider}`;
      return { command };
    }
    return undefined;
  });

  const view = render(
    <ProviderAccountsSettingsPage
      language={language}
      invoke={invoke as never}
      modelSection={modelSection}
    />,
  );
  return { invoke, clipboard, view };
}

describe("设置 › AI 提供商账户", () => {
  it("renders all provider sections in strict vertical priority order: Claude → Codex → Gemini → OpenCode → Devin → 第三方用量轮询 → 模型 API 提供商", async () => {
    const { view } = setup({
      modelSection: <div data-testid="embedded-models">DeepSeek / OpenAI config</div>,
    });
    const claude = await screen.findByRole("region", { name: "Claude" });

    const topLevelGroups = [...view.container.querySelectorAll(":scope > .provider-accounts > section.provider-accounts__group")];
    expect(topLevelGroups.map((el) => el.getAttribute("aria-label"))).toEqual([
      "Claude",
      "Codex",
      "Gemini",
      "OpenCode",
      "Devin",
      "第三方用量轮询",
      "模型 API 提供商",
    ]);

    expect(within(claude).getByText(/ELO 默认使用本机系统 Claude 登录/u)).toBeInTheDocument();
    expect(within(claude).getByText("正在显示当前设备的账户，新账户会添加到此处")).toBeInTheDocument();
    expect(within(claude).getByText("系统默认")).toBeInTheDocument();
    expect(within(claude).getByText("当前")).toBeInTheDocument();
    expect(within(claude).getByText("Max")).toBeInTheDocument();
    expect(within(claude).getByText(/当前设备没有受管理的 Claude 账户/u)).toBeInTheDocument();

    const codex = screen.getByRole("region", { name: "Codex" });
    expect(within(codex).getByText(/CODEX_HOME/u)).toBeInTheDocument();
    expect(within(codex).getByText("Plus")).toBeInTheDocument();

    const gemini = screen.getByRole("region", { name: "Gemini" });
    expect(within(gemini).getByText(/ELO 可使用系统默认 Gemini CLI 登录/u)).toBeInTheDocument();
    expect(within(gemini).getByText(/当前设备没有受管理的 Gemini 账户/u)).toBeInTheDocument();
    expect(within(gemini).getByRole("button", { name: "+ 添加账户" })).toBeInTheDocument();

    const opencode = screen.getByRole("region", { name: "OpenCode" });
    expect(within(opencode).getByText("opencode auth login")).toBeInTheDocument();
    expect(within(opencode).getByText("当前使用")).toBeInTheDocument();
    expect(within(opencode).getByRole("button", { name: "+ 添加账户" })).toBeInTheDocument();

    const devin = screen.getByRole("region", { name: "Devin" });
    expect(within(devin).getByText("devin auth login")).toBeInTheDocument();
    expect(within(devin).getByText("当前使用")).toBeInTheDocument();
    expect(within(devin).queryByRole("button", { name: "+ 添加账户" })).not.toBeInTheDocument();

    const apiSection = screen.getByRole("region", { name: "模型 API 提供商" });
    expect(within(apiSection).getByText(/供插件（例如知识库）和 DeepSeek Agent/u)).toBeInTheDocument();
    expect(within(apiSection).getByTestId("embedded-models")).toHaveTextContent("DeepSeek / OpenAI config");
  });

  it("omits the Model API providers group when modelSection is not provided", async () => {
    setup();
    await screen.findByRole("region", { name: "Claude" });
    expect(screen.queryByRole("region", { name: "模型 API 提供商" })).not.toBeInTheDocument();
  });

  it("adds, copies GEMINI_CLI_HOME login command, activates, and removes a managed Gemini account", async () => {
    const { invoke, clipboard } = setup();
    const gemini = await screen.findByRole("region", { name: "Gemini" });

    // Add managed Gemini account
    fireEvent.click(within(gemini).getByRole("button", { name: "+ 添加账户" }));
    fireEvent.change(within(gemini).getByRole("textbox", { name: "账户名称" }), { target: { value: "Google 工作" } });
    fireEvent.click(within(gemini).getByRole("button", { name: "创建账户" }));

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(providerAccountChannels.add, { provider: "gemini", label: "Google 工作" }),
    );
    expect(within(gemini).getByText("GEMINI_CLI_HOME=/tmp/moshi/gemini-1 gemini")).toBeInTheDocument();
    expect(within(gemini).getByText("Google 工作")).toBeInTheDocument();
    expect(within(gemini).queryByText(/当前设备没有受管理的 Gemini 账户/u)).not.toBeInTheDocument();

    // Copy login command
    fireEvent.click(within(gemini).getByRole("button", { name: "复制登录命令" }));
    await waitFor(() => expect(clipboard).toHaveBeenCalledWith("GEMINI_CLI_HOME=/tmp/moshi/gemini-1 gemini"));

    // Activate managed Gemini account directly (no Claude switch confirmation bar)
    const workRow = within(gemini).getByText("Google 工作").closest("li")!;
    fireEvent.click(within(workRow).getByRole("button", { name: "切换" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(providerAccountChannels.activate, {
        provider: "gemini",
        accountId: "gemini-1",
      }),
    );
    await waitFor(() => expect(within(workRow).getByText("当前")).toBeInTheDocument());

    // Delete with inline confirmation
    fireEvent.click(within(workRow).getByRole("button", { name: "删除" }));
    expect(invoke).not.toHaveBeenCalledWith(providerAccountChannels.remove, expect.anything());
    fireEvent.click(within(workRow).getByRole("button", { name: "确认删除" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(providerAccountChannels.remove, {
        provider: "gemini",
        accountId: "gemini-1",
      }),
    );
    await waitFor(() => expect(within(gemini).queryByText("Google 工作")).not.toBeInTheDocument());
  });

  it("adds a managed Claude account, displays copyable login command, confirms switch when policy is ask, and deletes with confirmation", async () => {
    const { invoke, clipboard } = setup();
    const claude = await screen.findByRole("region", { name: "Claude" });

    // Add account
    fireEvent.click(within(claude).getByRole("button", { name: "+ 添加账户" }));
    fireEvent.change(within(claude).getByRole("textbox", { name: "账户名称" }), { target: { value: "工作账号" } });
    fireEvent.click(within(claude).getByRole("button", { name: "创建账户" }));

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(providerAccountChannels.add, { provider: "claude", label: "工作账号" }),
    );
    expect(within(claude).getByText("CLAUDE_CONFIG_DIR=/tmp/moshi/claude-1 claude")).toBeInTheDocument();
    expect(within(claude).getByText("工作账号")).toBeInTheDocument();
    expect(within(claude).queryByText(/当前设备没有受管理的 Claude 账户/u)).not.toBeInTheDocument();

    // Copy login command
    fireEvent.click(within(claude).getByRole("button", { name: "复制登录命令" }));
    await waitFor(() => expect(clipboard).toHaveBeenCalledWith("CLAUDE_CONFIG_DIR=/tmp/moshi/claude-1 claude"));

    // Activate managed account with "ask" policy: shows confirmation first, cancel does not activate
    const workRow = within(claude).getByText("工作账号").closest("li")!;
    fireEvent.click(within(workRow).getByRole("button", { name: "切换" }));
    expect(invoke).not.toHaveBeenCalledWith(providerAccountChannels.activate, expect.anything());
    const confirmBar = within(claude).getByRole("region", { name: "切换 Claude 账户" });
    expect(confirmBar).toHaveTextContent(/已运行中的终端会话将继续使用原账户/u);
    fireEvent.click(within(confirmBar).getByRole("button", { name: "取消" }));
    expect(within(claude).queryByRole("region", { name: "切换 Claude 账户" })).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith(providerAccountChannels.activate, expect.anything());

    // Confirm switch invokes activate
    fireEvent.click(within(workRow).getByRole("button", { name: "切换" }));
    fireEvent.click(within(claude).getByRole("button", { name: "确认切换" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(providerAccountChannels.activate, {
        provider: "claude",
        accountId: "claude-1",
      }),
    );
    await waitFor(() => expect(within(workRow).getByText("当前")).toBeInTheDocument());

    // Fetch login command on existing managed account
    fireEvent.click(within(workRow).getByRole("button", { name: "登录命令" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(providerAccountChannels.loginCommand, {
        provider: "claude",
        accountId: "claude-1",
      }),
    );

    // Delete with inline confirmation
    fireEvent.click(within(workRow).getByRole("button", { name: "删除" }));
    expect(invoke).not.toHaveBeenCalledWith(providerAccountChannels.remove, expect.anything());
    fireEvent.click(within(workRow).getByRole("button", { name: "确认删除" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(providerAccountChannels.remove, {
        provider: "claude",
        accountId: "claude-1",
      }),
    );
    await waitFor(() => expect(within(claude).queryByText("工作账号")).not.toBeInTheDocument());
  });

  it("toggles Claude, OpenCode Go, Cursor, and Antigravity opt-in usage polling, offers only ask/new-sessions-only switch policies, and switches immediately under new-sessions-only", async () => {
    const initial = makeSnapshot();
    initial.providers.claude.accounts = [
      {
        id: "claude-work",
        provider: "claude",
        label: "工作账号",
        createdAt: "2026-11-26T09:30:00.000Z",
        authenticated: true,
        profileDirName: "claude-work",
      },
    ];
    const { invoke } = setup({ initial });
    const claude = await screen.findByRole("region", { name: "Claude" });
    const opencode = screen.getByRole("region", { name: "OpenCode" });
    const quotaPolling = screen.getByRole("region", { name: "第三方用量轮询" });

    const pollingSwitch = within(claude).getByRole("switch", { name: "Claude 用量轮询" });
    expect(pollingSwitch).not.toBeChecked();
    fireEvent.click(pollingSwitch);
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(providerAccountChannels.updateSettings, { claudeUsagePolling: true }),
    );
    await waitFor(() => expect(pollingSwitch).toBeChecked());

    const opencodePollingSwitch = within(opencode).getByRole("switch", { name: "OpenCode Go 用量轮询" });
    expect(opencodePollingSwitch).not.toBeChecked();
    fireEvent.click(opencodePollingSwitch);
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(providerAccountChannels.updateSettings, { opencodeUsagePolling: true }),
    );
    await waitFor(() => expect(opencodePollingSwitch).toBeChecked());

    const cursorPollingSwitch = within(quotaPolling).getByRole("switch", { name: "Cursor 用量轮询" });
    expect(cursorPollingSwitch).not.toBeChecked();
    fireEvent.click(cursorPollingSwitch);
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(providerAccountChannels.updateSettings, { cursorUsagePolling: true }),
    );
    await waitFor(() => expect(cursorPollingSwitch).toBeChecked());

    const agyPollingSwitch = within(quotaPolling).getByRole("switch", { name: "Antigravity 用量轮询" });
    expect(agyPollingSwitch).not.toBeChecked();
    fireEvent.click(agyPollingSwitch);
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(providerAccountChannels.updateSettings, { antigravityUsagePolling: true }),
    );
    await waitFor(() => expect(agyPollingSwitch).toBeChecked());

    const switchSelect = within(claude).getByRole("combobox", { name: "Claude 在终端中运行期间切换账户时" });
    expect(switchSelect).toHaveValue("ask");
    expect([...switchSelect.querySelectorAll("option")].map((o) => o.value)).toEqual(["ask", "new-sessions-only"]);
    fireEvent.change(switchSelect, { target: { value: "new-sessions-only" } });
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(providerAccountChannels.updateSettings, {
        claudeTerminalSwitchBehavior: "new-sessions-only",
      }),
    );
    await waitFor(() => expect(switchSelect).toHaveValue("new-sessions-only"));

    // Under new-sessions-only, clicking 切换 invokes activate immediately without confirmation bar
    const workRow = within(claude).getByText("工作账号").closest("li")!;
    fireEvent.click(within(workRow).getByRole("button", { name: "切换" }));
    expect(within(claude).queryByRole("region", { name: "切换 Claude 账户" })).toBeNull();
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(providerAccountChannels.activate, {
        provider: "claude",
        accountId: "claude-work",
      }),
    );
  });

  it("prevents a slow Codex refresh from clobbering a concurrent Claude usage polling toggle", async () => {
    const baseSnapshot = makeSnapshot();
    let resolveCodexRefresh!: (snapshot: ProviderAccountsSnapshot) => void;
    const invoke = vi.fn((channel: string, payload?: unknown) => {
      if (channel === providerAccountChannels.get) return Promise.resolve(structuredClone(baseSnapshot));
      if (channel === providerAccountChannels.refresh) {
        return new Promise<ProviderAccountsSnapshot>((resolve) => {
          resolveCodexRefresh = resolve;
        });
      }
      if (channel === providerAccountChannels.updateSettings) {
        const patch = payload as Partial<ProviderAccountsSnapshot["preferences"]>;
        return Promise.resolve({
          ...structuredClone(baseSnapshot),
          preferences: { ...baseSnapshot.preferences, ...patch },
        });
      }
      return Promise.resolve(undefined);
    });

    render(<ProviderAccountsSettingsPage language="zh-CN" invoke={invoke as never} />);
    const claude = await screen.findByRole("region", { name: "Claude" });
    const codex = screen.getByRole("region", { name: "Codex" });

    // Start slow Codex refresh
    fireEvent.click(within(codex).getByRole("button", { name: "刷新" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(providerAccountChannels.refresh, { provider: "codex" }),
    );

    // Toggle Claude usage polling ON while Codex refresh is still in flight
    const pollingSwitch = within(claude).getByRole("switch", { name: "Claude 用量轮询" });
    expect(pollingSwitch).not.toBeDisabled();
    expect(pollingSwitch).not.toBeChecked();
    fireEvent.click(pollingSwitch);
    await waitFor(() => expect(pollingSwitch).toBeChecked());

    // Now resolve slow Codex refresh carrying STALE claudeUsagePolling: false, plus updated Codex plan
    const staleRefreshSnapshot = structuredClone(baseSnapshot);
    staleRefreshSnapshot.preferences.claudeUsagePolling = false;
    staleRefreshSnapshot.providers.codex.systemPlan = "Pro";
    await act(async () => {
      resolveCodexRefresh(staleRefreshSnapshot);
    });

    // Claude usage polling MUST stay ON while Codex's refreshed state is applied!
    expect(pollingSwitch).toBeChecked();
    expect(within(codex).getByText("Pro")).toBeInTheDocument();
  });

  it("renders cleanly without crashing when desktop IPC is unavailable", () => {
    render(
      <ProviderAccountsSettingsPage
        language="zh-CN"
        modelSection={<div data-testid="unbridged-models">API keys</div>}
      />,
    );
    expect(screen.getByText(/需要.*桌面端/u)).toBeInTheDocument();
    expect(screen.getByTestId("unbridged-models")).toBeInTheDocument();
  });

  it("refreshes OpenCode accounts and supports copying setup command", async () => {
    const { invoke, clipboard } = setup();
    const opencode = await screen.findByRole("region", { name: "OpenCode" });

    fireEvent.click(within(opencode).getByRole("button", { name: "复制设置命令" }));
    await waitFor(() => expect(clipboard).toHaveBeenCalledWith("opencode auth login"));

    fireEvent.click(within(opencode).getByRole("button", { name: "刷新账户" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(providerAccountChannels.refresh, { provider: "opencode" }),
    );
  });

  it("renders complete English copy without CJK leakage", async () => {
    const { view } = setup({
      language: "en",
      modelSection: <div>Embedded API providers</div>,
    });
    const claude = await screen.findByRole("region", { name: "Claude" });
    expect(within(claude).getByRole("switch", { name: "Claude usage polling" })).not.toBeChecked();
    expect(
      within(claude).getByRole("combobox", { name: "When switching Claude accounts while terminals are running" }),
    ).toHaveValue("ask");
    expect(screen.getByRole("region", { name: "Gemini" })).toBeInTheDocument();
    const opencode = screen.getByRole("region", { name: "OpenCode" });
    expect(within(opencode).getByRole("switch", { name: "OpenCode Go usage polling" })).not.toBeChecked();
    const quotaPolling = screen.getByRole("region", { name: "External quota polling" });
    expect(within(quotaPolling).getByRole("switch", { name: "Cursor usage polling" })).not.toBeChecked();
    expect(within(quotaPolling).getByRole("switch", { name: "Antigravity usage polling" })).not.toBeChecked();
    expect(screen.getByRole("region", { name: "Model API providers" })).toBeInTheDocument();
    expect(productText(view.container)).not.toMatch(CJK);
  });

  it("handles initial load failure gracefully and allows retry", async () => {
    const invoke = vi
      .fn()
      .mockRejectedValueOnce(new Error("IPC unavailable"))
      .mockResolvedValueOnce(makeSnapshot());
    render(<ProviderAccountsSettingsPage language="zh-CN" invoke={invoke as never} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("IPC unavailable");
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByRole("region", { name: "Claude" })).toBeInTheDocument();
  });
});
