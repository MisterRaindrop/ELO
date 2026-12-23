// 设置 › AI 提供商账户: Orca-style vertical SettingsGroup layout for AI provider accounts
// (1. Claude, 2. Codex, 3. Gemini, 4. OpenCode, 5. Devin) plus consolidated Bot Core direct
// Model API providers (6. Model API providers).
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { Language } from "../../../shared/contracts";
import {
  providerAccountChannels,
  providerAccountSpec,
  SYSTEM_ACCOUNT_ID,
  type AccountProviderId,
  type AddProviderAccountResult,
  type ManagedProviderAccount,
  type ProviderAccountsSnapshot,
  type ProviderAccountState,
  type TerminalSwitchBehavior,
} from "../../../shared/provider-accounts";
import { AgentGlyph, SyncIcon } from "../shell/icons";
import "./provider-accounts-settings.css";

export type Invoke = <T>(channel: string, payload?: unknown) => Promise<T>;
const bridgeInvoke: Invoke = async (channel, payload) => window.moshi.invoke(channel, payload);

const errorText = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error))
    .replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "");

type SupportedSwitchBehavior = "ask" | "new-sessions-only";
type BusyKey = AccountProviderId | "preferences";

const copy = {
  "zh-CN": {
    loading: "正在读取提供商账户…",
    loadFailed: "无法读取提供商账户。",
    desktopRequired: "提供商账户管理需要在桌面端环境中运行（当前未连接桌面 IPC）。",
    retry: "重试",
    accountsTitle: "账户",
    accountsHint: "正在显示当前设备的账户，新账户会添加到此处",
    addAccount: "+ 添加账户",
    refresh: "刷新",
    refreshAccounts: "刷新账户",
    refreshing: "刷新中…",
    accountNameLabel: "账户名称",
    accountNamePlaceholder: "例如：工作账户",
    createAccount: "创建账户",
    creating: "创建中…",
    cancel: "取消",
    systemDefault: "系统默认",
    currentBadge: "当前",
    activeUseBadge: "当前使用",
    useAccount: "切换",
    loginCommand: "登录命令",
    deleteAccount: "删除",
    confirmDelete: "确认删除",
    deleteConfirmText: "删除此受管理账户？",
    signedIn: "已登录",
    notSignedIn: "未检测到登录",
    pendingLogin: "待登录",
    copied: "已复制",
    copyFailed: "复制失败，请手动复制命令。",
    copyLoginCommand: "复制登录命令",
    copySetupCommand: "复制设置命令",
    dismiss: "关闭",
    loginCallout: "请在本机终端运行以下命令完成该账户登录，完成后点击“刷新”",
    claudeDesc: "可选。ELO 默认使用本机系统 Claude 登录；添加受管账户会使用独立的配置目录（不共享默认 ~/.claude 设置与钩子），便于快速切换账号。",
    claudeSystemDesc: "使用当前设备默认 Claude 登录",
    claudeEmpty: "当前设备没有受管理的 Claude 账户，ELO 将使用该环境的系统默认 Claude 登录，直到您在此处添加一个",
    claudeUsagePolling: "Claude 用量轮询",
    claudeUsagePollingHint: "开启后将读取本机 Claude 凭据并定期检查当前 Claude 账户的用量配额与限额状态。",
    opencodeUsagePolling: "OpenCode Go 用量轮询",
    opencodeUsagePollingHint: "开启后将读取本机 OpenCode 凭据并定期查询 OpenCode Go 用量配额。",
    quotaPollingTitle: "第三方用量轮询",
    quotaPollingDesc: "默认关闭以保护本机凭据隐私；仅在您明确开启后，ELO 才会读取对应工具的本机认证数据或调用其 CLI 查询用量配额。",
    cursorUsagePolling: "Cursor 用量轮询",
    cursorUsagePollingHint: "开启后将读取本机 Cursor 认证数据并定期查询 Cursor 用量配额。",
    antigravityUsagePolling: "Antigravity 用量轮询",
    antigravityUsagePollingHint: "开启后将调用本机 agy CLI 并定期查询 Antigravity 用量配额。",
    autoFailoverTitle: "达到用量上限时自动切换账户",
    autoFailoverHint: "本机结构化聊天触及用量上限时，自动选择同一提供商下其他有剩余额度的已登录账户并压缩上下文继续执行。",
    claudeSwitchBehavior: "Claude 在终端中运行期间切换账户时",
    claudeSwitchBehaviorHint: "已运行中的终端会话将继续使用原账户，切换仅对新启动的会话和聊天生效。",
    claudeSwitchConfirmTitle: "切换 Claude 账户",
    claudeSwitchConfirmText: "切换 Claude 账户？已运行中的终端会话将继续使用原账户，新启动的会话和聊天将使用新账户。",
    confirmSwitch: "确认切换",
    switchOptions: {
      ask: "切换前询问确认",
      "new-sessions-only": "直接切换（仅对新会话生效）",
    } as Record<SupportedSwitchBehavior, string>,
    codexDesc: "可选。ELO 默认使用本机系统 Codex 登录；添加受管账户将通过隔离的 CODEX_HOME 保留各自在本机的登录状态。",
    codexSystemDesc: "使用当前设备默认 Codex 登录",
    codexEmpty: "当前设备没有受管理的 Codex 账户，ELO 将使用该环境的系统默认 Codex 登录，直到您在此处添加一个",
    geminiDesc: "ELO 可使用系统默认 Gemini CLI 登录，仅当需要在多个 Google 账户间快速切换时再添加受管账户。",
    geminiSystemDesc: "使用当前设备默认 Gemini 登录",
    geminiEmpty: "当前设备没有受管理的 Gemini 账户，ELO 将使用该环境的系统默认 Gemini 登录，直到您在此处添加一个",
    cliProviderDesc: "在本机终端中运行此命令以添加或登录账户，选择适用于本机上新启动的代理，直接 SSH 连接使用远端主机各自的凭据",
    cliSystemDesc: (label: string) => `使用当前设备默认 ${label} 登录`,
    apiProvidersTitle: "模型 API 提供商",
    apiProvidersSubtitle: "供插件（例如知识库）和 DeepSeek Agent 直接调用的模型服务与 API 密钥；密钥仅保存在本机钥匙串。",
  },
  en: {
    loading: "Loading provider accounts…",
    loadFailed: "Could not load provider accounts.",
    desktopRequired: "Provider account management requires the desktop app environment (desktop IPC is unavailable).",
    retry: "Retry",
    accountsTitle: "Accounts",
    accountsHint: "Showing accounts on this device. New accounts are added here.",
    addAccount: "+ Add account",
    refresh: "Refresh",
    refreshAccounts: "Refresh accounts",
    refreshing: "Refreshing…",
    accountNameLabel: "Account name",
    accountNamePlaceholder: "e.g. Work account",
    createAccount: "Create account",
    creating: "Creating…",
    cancel: "Cancel",
    systemDefault: "System default",
    currentBadge: "Current",
    activeUseBadge: "Active",
    useAccount: "Use",
    loginCommand: "Login command",
    deleteAccount: "Delete",
    confirmDelete: "Confirm delete",
    deleteConfirmText: "Remove this managed account?",
    signedIn: "Signed in",
    notSignedIn: "Not signed in",
    pendingLogin: "Sign-in required",
    copied: "Copied",
    copyFailed: "Could not copy. Select and copy the command manually.",
    copyLoginCommand: "Copy login command",
    copySetupCommand: "Copy setup command",
    dismiss: "Dismiss",
    loginCallout: "Run this command in your local terminal to sign in to this account, then click “Refresh”.",
    claudeDesc: "Optional. ELO uses this device's system Claude login by default; managed accounts use isolated config directories (separate from default ~/.claude settings and hooks) for quick switching.",
    claudeSystemDesc: "Uses this device's default Claude login",
    claudeEmpty: "No managed Claude accounts on this device. ELO will use this environment's system default Claude login until you add one here.",
    claudeUsagePolling: "Claude usage polling",
    claudeUsagePollingHint: "Opt in to read local Claude credentials and periodically check usage quota and limits for the active Claude account.",
    opencodeUsagePolling: "OpenCode Go usage polling",
    opencodeUsagePollingHint: "Opt in to read local OpenCode credentials and periodically check OpenCode Go usage quota.",
    quotaPollingTitle: "External quota polling",
    quotaPollingDesc: "Off by default to keep local credentials private. ELO only reads another tool's local auth data or runs its CLI for quota checks when you opt in below.",
    cursorUsagePolling: "Cursor usage polling",
    cursorUsagePollingHint: "Opt in to read local Cursor auth data and periodically check Cursor usage quota.",
    antigravityUsagePolling: "Antigravity usage polling",
    antigravityUsagePollingHint: "Opt in to run the local agy CLI and periodically check Antigravity usage quota.",
    autoFailoverTitle: "Auto-failover on usage limit",
    autoFailoverHint: "When a local structured chat hits a usage limit, automatically switch to another authenticated account with available quota and carry over compacted context.",
    claudeSwitchBehavior: "When switching Claude accounts while terminals are running",
    claudeSwitchBehaviorHint: "Running terminal sessions keep their existing account; switching applies to newly started sessions and chats.",
    claudeSwitchConfirmTitle: "Switch Claude account",
    claudeSwitchConfirmText: "Switch Claude account? Running terminal sessions will continue using the previous account; newly started sessions and chats will use the new account.",
    confirmSwitch: "Confirm switch",
    switchOptions: {
      ask: "Ask before switching",
      "new-sessions-only": "Switch immediately (new sessions only)",
    } as Record<SupportedSwitchBehavior, string>,
    codexDesc: "Optional. ELO uses this device's system Codex login by default; managed accounts keep isolated CODEX_HOME login contexts on this device.",
    codexSystemDesc: "Uses this device's default Codex login",
    codexEmpty: "No managed Codex accounts on this device. ELO will use this environment's system default Codex login until you add one here.",
    geminiDesc: "ELO can use your system default Gemini CLI login; add managed accounts only when you want to switch quickly between multiple Google accounts.",
    geminiSystemDesc: "Uses this device's default Gemini login",
    geminiEmpty: "No managed Gemini accounts on this device. ELO will use this environment's system default Gemini login until you add one here.",
    cliProviderDesc: "Run this command in your local terminal to add or sign in to an account. Selections apply to newly started local agents; direct SSH connections use the remote host's own credentials.",
    cliSystemDesc: (label: string) => `Uses this device's default ${label} login`,
    apiProvidersTitle: "Model API providers",
    apiProvidersSubtitle: "Model services and API keys called directly by plugins (such as Knowledge Base) and DeepSeek Agent; keys stay in this device's Keychain.",
  },
} as const;

export interface ProviderAccountsSettingsPageProps {
  language: Language;
  invoke?: Invoke;
  /** Optional Bot Core plugin/API model section (DeepSeek / OpenAI / OpenAI-compatible) rendered in the API Providers section. */
  modelSection?: ReactNode;
}

interface ActiveLoginCommand {
  accountId?: string;
  label?: string;
  command: string;
}

function emptyProviderState(provider: AccountProviderId): ProviderAccountState {
  return {
    provider,
    activeAccountId: SYSTEM_ACCOUNT_ID,
    systemAuthenticated: false,
    accounts: [],
  };
}

export function ProviderAccountsSettingsPage({
  language,
  invoke,
  modelSection,
}: ProviderAccountsSettingsPageProps): React.JSX.Element {
  const t = copy[language];
  const effectiveInvoke: Invoke | undefined =
    invoke ?? (typeof window !== "undefined" && window.moshi ? bridgeInvoke : undefined);

  const [snapshot, setSnapshot] = useState<ProviderAccountsSnapshot>();
  const [loading, setLoading] = useState(Boolean(effectiveInvoke));
  const [loadError, setLoadError] = useState<string>();
  const [busyCounts, setBusyCounts] = useState<Partial<Record<BusyKey, number>>>({});

  const [addingProvider, setAddingProvider] = useState<AccountProviderId | null>(null);
  const [newLabel, setNewLabel] = useState("");
  const [confirmDelete, setConfirmDelete] = useState<{ provider: AccountProviderId; accountId: string } | null>(null);
  const [pendingClaudeSwitch, setPendingClaudeSwitch] = useState<{ accountId: string } | null>(null);

  const [loginCommands, setLoginCommands] = useState<Partial<Record<AccountProviderId, ActiveLoginCommand>>>({});
  const [providerErrors, setProviderErrors] = useState<Partial<Record<AccountProviderId, string>>>({});
  const [quotaPollingError, setQuotaPollingError] = useState<string>();
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const mutationSeqRef = useRef(0);
  const refreshSeqRef = useRef<Partial<Record<AccountProviderId, number>>>({});

  const beginBusy = useCallback((key: BusyKey): void => {
    setBusyCounts((current) => ({ ...current, [key]: (current[key] ?? 0) + 1 }));
  }, []);

  const endBusy = useCallback((key: BusyKey): void => {
    setBusyCounts((current) => {
      const nextCount = (current[key] ?? 1) - 1;
      if (nextCount <= 0) {
        const { [key]: _dropped, ...rest } = current;
        return rest;
      }
      return { ...current, [key]: nextCount };
    });
  }, []);

  const isKeyBusy = (key: BusyKey): boolean => (busyCounts[key] ?? 0) > 0;
  const savingPrefs = isKeyBusy("preferences");

  const loadSnapshot = useCallback(async (): Promise<void> => {
    if (!effectiveInvoke) {
      setLoading(false);
      return;
    }
    const seq = ++mutationSeqRef.current;
    setLoading(true);
    setLoadError(undefined);
    try {
      const next = await effectiveInvoke<ProviderAccountsSnapshot>(providerAccountChannels.get);
      if (mutationSeqRef.current === seq) setSnapshot(next);
    } catch (error) {
      if (mutationSeqRef.current === seq) setLoadError(errorText(error) || t.loadFailed);
    } finally {
      if (mutationSeqRef.current === seq) setLoading(false);
    }
  }, [effectiveInvoke, t.loadFailed]);

  useEffect(() => {
    void loadSnapshot();
  }, [loadSnapshot]);

  const setProviderError = (provider: AccountProviderId, message?: string): void => {
    setProviderErrors((current) => {
      if (!message) {
        const { [provider]: _dropped, ...rest } = current;
        return rest;
      }
      return { ...current, [provider]: message };
    });
  };

  const copyCommandText = async (provider: AccountProviderId, key: string, command: string): Promise<void> => {
    setProviderError(provider, undefined);
    try {
      await navigator.clipboard.writeText(command);
      setCopiedKey(key);
    } catch {
      setProviderError(provider, t.copyFailed);
    }
  };

  const handleRefresh = async (provider: AccountProviderId): Promise<void> => {
    if (!effectiveInvoke) return;
    const startSeq = mutationSeqRef.current;
    const myRefreshSeq = (refreshSeqRef.current[provider] ?? 0) + 1;
    refreshSeqRef.current[provider] = myRefreshSeq;
    beginBusy(provider);
    setProviderError(provider, undefined);
    try {
      const next = await effectiveInvoke<ProviderAccountsSnapshot>(providerAccountChannels.refresh, { provider });
      if (refreshSeqRef.current[provider] !== myRefreshSeq) return;
      setSnapshot((current) => {
        if (!current) return next;
        const nextProviderState = next?.providers?.[provider];
        if (!nextProviderState) return current;
        if (mutationSeqRef.current !== startSeq) {
          return {
            ...current,
            providers: {
              ...current.providers,
              [provider]: nextProviderState,
            },
          };
        }
        return {
          ...current,
          checkedAt: next.checkedAt,
          providers: {
            ...current.providers,
            [provider]: nextProviderState,
          },
        };
      });
    } catch (error) {
      setProviderError(provider, errorText(error));
    } finally {
      endBusy(provider);
    }
  };

  const handleAddAccount = async (provider: AccountProviderId): Promise<void> => {
    if (!effectiveInvoke) return;
    const label = newLabel.trim();
    if (!label) return;
    const seq = ++mutationSeqRef.current;
    beginBusy(provider);
    setProviderError(provider, undefined);
    try {
      const result = await effectiveInvoke<AddProviderAccountResult>(providerAccountChannels.add, { provider, label });
      if (mutationSeqRef.current === seq) setSnapshot(result.snapshot);
      setAddingProvider(null);
      setNewLabel("");
      setLoginCommands((current) => ({
        ...current,
        [provider]: {
          accountId: result.account.id,
          label: result.account.label,
          command: result.loginCommand,
        },
      }));
      setCopiedKey(null);
    } catch (error) {
      setProviderError(provider, errorText(error));
    } finally {
      endBusy(provider);
    }
  };

  const handleActivate = async (provider: AccountProviderId, accountId: string): Promise<void> => {
    if (!effectiveInvoke) return;
    const seq = ++mutationSeqRef.current;
    beginBusy(provider);
    setProviderError(provider, undefined);
    try {
      const next = await effectiveInvoke<ProviderAccountsSnapshot>(providerAccountChannels.activate, { provider, accountId });
      if (mutationSeqRef.current === seq) setSnapshot(next);
    } catch (error) {
      setProviderError(provider, errorText(error));
    } finally {
      endBusy(provider);
    }
  };

  const requestActivate = (provider: AccountProviderId, accountId: string): void => {
    setProviderError(provider, undefined);
    setConfirmDelete(null);
    if (provider === "claude" && snapshot?.preferences.claudeTerminalSwitchBehavior === "ask") {
      setPendingClaudeSwitch({ accountId });
      return;
    }
    setPendingClaudeSwitch(null);
    void handleActivate(provider, accountId);
  };

  const handleFetchLoginCommand = async (provider: AccountProviderId, account: ManagedProviderAccount): Promise<void> => {
    if (!effectiveInvoke) return;
    beginBusy(provider);
    setProviderError(provider, undefined);
    try {
      const result = await effectiveInvoke<{ command: string }>(providerAccountChannels.loginCommand, { provider, accountId: account.id });
      setLoginCommands((current) => ({
        ...current,
        [provider]: {
          accountId: account.id,
          label: account.label,
          command: result.command,
        },
      }));
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(result.command);
          setCopiedKey(`${provider}:${account.id}`);
        }
      } catch {
        // Still display the command in the callout banner even if clipboard write is blocked.
      }
    } catch (error) {
      setProviderError(provider, errorText(error));
    } finally {
      endBusy(provider);
    }
  };

  const handleRemove = async (provider: AccountProviderId, accountId: string): Promise<void> => {
    if (!effectiveInvoke) return;
    const seq = ++mutationSeqRef.current;
    beginBusy(provider);
    setProviderError(provider, undefined);
    try {
      const next = await effectiveInvoke<ProviderAccountsSnapshot>(providerAccountChannels.remove, { provider, accountId });
      if (mutationSeqRef.current === seq) setSnapshot(next);
      setConfirmDelete(null);
      if (provider === "claude" && pendingClaudeSwitch?.accountId === accountId) {
        setPendingClaudeSwitch(null);
      }
      setLoginCommands((current) => {
        if (current[provider]?.accountId !== accountId) return current;
        const { [provider]: _dropped, ...rest } = current;
        return rest;
      });
    } catch (error) {
      setProviderError(provider, errorText(error));
    } finally {
      endBusy(provider);
    }
  };

  const handleUpdatePreferences = async (
    patch: Partial<ProviderAccountsSnapshot["preferences"]>,
    errorTarget: AccountProviderId | "quotaPolling" = "claude",
  ): Promise<void> => {
    if (!effectiveInvoke || !snapshot) return;
    const seq = ++mutationSeqRef.current;
    beginBusy("preferences");
    if (errorTarget === "quotaPolling") setQuotaPollingError(undefined);
    else setProviderError(errorTarget, undefined);
    if (patch.claudeTerminalSwitchBehavior === "new-sessions-only") {
      setPendingClaudeSwitch(null);
    }
    const previousPreferences = snapshot.preferences;
    setSnapshot((current) =>
      current
        ? { ...current, preferences: { ...current.preferences, ...patch } }
        : current,
    );
    try {
      const next = await effectiveInvoke<ProviderAccountsSnapshot>(providerAccountChannels.updateSettings, patch);
      if (mutationSeqRef.current === seq) setSnapshot(next);
    } catch (error) {
      if (mutationSeqRef.current === seq) {
        setSnapshot((current) => (current ? { ...current, preferences: previousPreferences } : current));
      }
      if (errorTarget === "quotaPolling") setQuotaPollingError(errorText(error));
      else setProviderError(errorTarget, errorText(error));
    } finally {
      endBusy("preferences");
    }
  };

  const openAddForm = (provider: AccountProviderId): void => {
    setProviderError(provider, undefined);
    setConfirmDelete(null);
    if (provider === "claude") setPendingClaudeSwitch(null);
    setAddingProvider(provider);
    setNewLabel("");
  };

  const getProviderState = (provider: AccountProviderId): ProviderAccountState =>
    snapshot?.providers?.[provider] ?? emptyProviderState(provider);

  const renderAddForm = (provider: AccountProviderId): React.JSX.Element | null => {
    if (addingProvider !== provider) return null;
    const isBusy = isKeyBusy(provider);
    return (
      <form
        className="provider-accounts__add-form"
        onSubmit={(event) => {
          event.preventDefault();
          void handleAddAccount(provider);
        }}
      >
        <input
          type="text"
          aria-label={t.accountNameLabel}
          placeholder={t.accountNamePlaceholder}
          value={newLabel}
          disabled={isBusy}
          autoFocus
          onChange={(event) => setNewLabel(event.target.value)}
        />
        <button
          type="submit"
          className="settings-button settings-button--primary settings-button--small"
          disabled={isBusy || !newLabel.trim()}
        >
          {isBusy ? t.creating : t.createAccount}
        </button>
        <button
          type="button"
          className="settings-button settings-button--small"
          disabled={isBusy}
          onClick={() => {
            setAddingProvider(null);
            setNewLabel("");
          }}
        >
          {t.cancel}
        </button>
      </form>
    );
  };

  const renderManagedAccountRow = (
    provider: AccountProviderId,
    account: ManagedProviderAccount,
    activeBadgeText: string,
    variant: "inset" | "flat",
  ): React.JSX.Element => {
    const state = getProviderState(provider);
    const isActive = state.activeAccountId === account.id;
    const isBusy = isKeyBusy(provider);
    const isConfirming = confirmDelete?.provider === provider && confirmDelete.accountId === account.id;
    const rowClass =
      variant === "inset"
        ? `provider-accounts__inset-row${isActive ? " provider-accounts__inset-row--active" : ""}`
        : "provider-accounts__flat-row";

    return (
      <li key={account.id} className={rowClass}>
        <div className="provider-accounts__row-main">
          <div className="provider-accounts__row-title">
            <strong>{account.label}</strong>
            {variant === "inset" && isActive ? (
              <span className="settings-chip settings-chip--ok">{activeBadgeText}</span>
            ) : null}
            {account.plan ? <span className="settings-chip">{account.plan}</span> : null}
          </div>
          <div className="provider-accounts__row-meta">
            <span
              className={`settings-dot ${account.authenticated ? "settings-dot--ok" : "settings-dot--off"}`}
              aria-hidden="true"
            />
            <span>{account.authenticated ? t.signedIn : t.pendingLogin}</span>
          </div>
        </div>
        <div className="provider-accounts__row-actions">
          {isConfirming ? (
            <>
              <span className="provider-accounts__confirm-note">{t.deleteConfirmText}</span>
              <button
                type="button"
                className="settings-button settings-button--danger settings-button--small"
                disabled={isBusy}
                onClick={() => void handleRemove(provider, account.id)}
              >
                {t.confirmDelete}
              </button>
              <button
                type="button"
                className="settings-button settings-button--small"
                disabled={isBusy}
                onClick={() => setConfirmDelete(null)}
              >
                {t.cancel}
              </button>
            </>
          ) : (
            <>
              {variant === "flat" && isActive ? (
                <span className="settings-chip settings-chip--ok">{activeBadgeText}</span>
              ) : !isActive ? (
                <button
                  type="button"
                  className="settings-button settings-button--small"
                  disabled={isBusy}
                  onClick={() => requestActivate(provider, account.id)}
                >
                  {t.useAccount}
                </button>
              ) : null}
              <button
                type="button"
                className="settings-button settings-button--small"
                disabled={isBusy}
                onClick={() => void handleFetchLoginCommand(provider, account)}
              >
                {t.loginCommand}
              </button>
              <button
                type="button"
                className="settings-button settings-button--danger settings-button--small"
                disabled={isBusy}
                onClick={() => setConfirmDelete({ provider, accountId: account.id })}
              >
                {t.deleteAccount}
              </button>
            </>
          )}
        </div>
      </li>
    );
  };

  const renderManagedProviderGroup = (
    provider: "claude" | "codex" | "gemini",
    description: string,
    systemDesc: string,
    emptyHint: string,
    extraRows?: ReactNode,
  ): React.JSX.Element => {
    const spec = providerAccountSpec(provider);
    const state = getProviderState(provider);
    const isBusy = isKeyBusy(provider);
    const isSystemActive = state.activeAccountId === SYSTEM_ACCOUNT_ID;
    const activeCmd = loginCommands[provider];
    const copyId = `${provider}:callout`;
    const providerError = providerErrors[provider];

    return (
      <section className="provider-accounts__group" aria-label={spec.label}>
        <header className="provider-accounts__group-head">
          <h3 className="provider-accounts__group-title">
            <AgentGlyph agent={provider} size="sm" />
            <span>{spec.label}</span>
          </h3>
          <p className="provider-accounts__group-desc">{description}</p>
        </header>

        <div className="provider-accounts__card">
          <div className="provider-accounts__section">
            <div className="provider-accounts__accounts-head">
              <div className="provider-accounts__accounts-title">
                <strong>{t.accountsTitle}</strong>
                <p>{t.accountsHint}</p>
              </div>
              <div className="provider-accounts__head-actions">
                <button
                  type="button"
                  className="settings-button settings-button--small"
                  disabled={isBusy}
                  onClick={() => openAddForm(provider)}
                >
                  {t.addAccount}
                </button>
                <button
                  type="button"
                  className="settings-button settings-button--ghost settings-button--small provider-accounts__refresh-btn"
                  disabled={isBusy}
                  onClick={() => void handleRefresh(provider)}
                >
                  <SyncIcon size={13} />
                  <span>{isBusy ? t.refreshing : t.refresh}</span>
                </button>
              </div>
            </div>

            {renderAddForm(provider)}

            {provider === "claude" && pendingClaudeSwitch ? (
              <div className="provider-accounts__switch-confirm" role="region" aria-label={t.claudeSwitchConfirmTitle}>
                <p className="provider-accounts__callout-text">{t.claudeSwitchConfirmText}</p>
                <div className="provider-accounts__callout-actions">
                  <button
                    type="button"
                    className="settings-button settings-button--primary settings-button--small"
                    disabled={isBusy}
                    onClick={() => {
                      const target = pendingClaudeSwitch;
                      setPendingClaudeSwitch(null);
                      void handleActivate("claude", target.accountId);
                    }}
                  >
                    {t.confirmSwitch}
                  </button>
                  <button
                    type="button"
                    className="settings-button settings-button--small"
                    disabled={isBusy}
                    onClick={() => setPendingClaudeSwitch(null)}
                  >
                    {t.cancel}
                  </button>
                </div>
              </div>
            ) : null}

            {activeCmd ? (
              <div className="provider-accounts__callout" role="status">
                <p className="provider-accounts__callout-text">{t.loginCallout}</p>
                <code className="provider-accounts__callout-code">{activeCmd.command}</code>
                <div className="provider-accounts__callout-actions">
                  <button
                    type="button"
                    className="settings-button settings-button--primary settings-button--small"
                    onClick={() => void copyCommandText(provider, copyId, activeCmd.command)}
                  >
                    {copiedKey === copyId ? t.copied : t.copyLoginCommand}
                  </button>
                  <button
                    type="button"
                    className="settings-button settings-button--small"
                    disabled={isBusy}
                    onClick={() => void handleRefresh(provider)}
                  >
                    {t.refreshAccounts}
                  </button>
                  <button
                    type="button"
                    className="settings-button settings-button--ghost settings-button--small"
                    onClick={() => setLoginCommands(({ [provider]: _dropped, ...rest }) => rest)}
                  >
                    {t.dismiss}
                  </button>
                </div>
              </div>
            ) : null}

            <ul className="provider-accounts__inset-list">
              <li
                className={`provider-accounts__inset-row${
                  isSystemActive ? " provider-accounts__inset-row--active" : ""
                }`}
              >
                <div className="provider-accounts__row-main">
                  <div className="provider-accounts__row-title">
                    <strong>{t.systemDefault}</strong>
                    {isSystemActive ? <span className="settings-chip settings-chip--ok">{t.currentBadge}</span> : null}
                    {state.systemPlan ? <span className="settings-chip">{state.systemPlan}</span> : null}
                  </div>
                  <div className="provider-accounts__row-meta">
                    <span
                      className={`settings-dot ${state.systemAuthenticated ? "settings-dot--ok" : "settings-dot--off"}`}
                      aria-hidden="true"
                    />
                    <span>{systemDesc}</span>
                    <span>·</span>
                    <span>{state.systemAuthenticated ? t.signedIn : t.notSignedIn}</span>
                  </div>
                </div>
                <div className="provider-accounts__row-actions">
                  {!isSystemActive ? (
                    <button
                      type="button"
                      className="settings-button settings-button--small"
                      disabled={isBusy}
                      onClick={() => requestActivate(provider, SYSTEM_ACCOUNT_ID)}
                    >
                      {t.useAccount}
                    </button>
                  ) : null}
                </div>
              </li>
              {state.accounts.map((account) =>
                renderManagedAccountRow(provider, account, t.currentBadge, "inset"),
              )}
            </ul>

            {state.accounts.length === 0 ? <div className="provider-accounts__empty">{emptyHint}</div> : null}

            {providerError ? (
              <p className="provider-accounts__feedback provider-accounts__feedback--error" role="alert">
                {providerError}
              </p>
            ) : null}
          </div>

          {extraRows}
        </div>
      </section>
    );
  };

  const renderCliProviderGroup = (provider: "opencode" | "devin", extraRows?: ReactNode): React.JSX.Element => {
    const spec = providerAccountSpec(provider);
    const state = getProviderState(provider);
    const isBusy = isKeyBusy(provider);
    const isSystemActive = state.activeAccountId === SYSTEM_ACCOUNT_ID;
    const activeCmd = loginCommands[provider];
    const commandText = activeCmd?.command ?? spec.setupCommandHint;
    const copyId = `${provider}:setup`;
    const providerError = providerErrors[provider];

    return (
      <section className="provider-accounts__group" aria-label={spec.label}>
        <header className="provider-accounts__group-head">
          <h3 className="provider-accounts__group-title">
            <AgentGlyph agent={provider} size="sm" />
            <span>{spec.label}</span>
          </h3>
          <p className="provider-accounts__group-desc">{t.cliProviderDesc}</p>
        </header>

        <div className="provider-accounts__card">
          <div className="provider-accounts__section">
            {activeCmd ? <p className="provider-accounts__callout-text">{t.loginCallout}</p> : null}
            <code className="provider-accounts__cmd-code">{commandText}</code>
            <div className="provider-accounts__cmd-actions">
              <button
                type="button"
                className="settings-button settings-button--small"
                onClick={() => void copyCommandText(provider, copyId, commandText)}
              >
                {copiedKey === copyId ? t.copied : t.copySetupCommand}
              </button>
              <button
                type="button"
                className="settings-button settings-button--ghost settings-button--small"
                disabled={isBusy}
                onClick={() => void handleRefresh(provider)}
              >
                {isBusy ? t.refreshing : t.refreshAccounts}
              </button>
              {spec.supportsManagedProfiles ? (
                <button
                  type="button"
                  className="settings-button settings-button--small"
                  disabled={isBusy}
                  onClick={() => openAddForm(provider)}
                >
                  {t.addAccount}
                </button>
              ) : null}
            </div>

            {spec.supportsManagedProfiles ? renderAddForm(provider) : null}

            {providerError ? (
              <p className="provider-accounts__feedback provider-accounts__feedback--error" role="alert">
                {providerError}
              </p>
            ) : null}
          </div>

          <ul className="provider-accounts__flat-list">
            <li className="provider-accounts__flat-row">
              <div className="provider-accounts__row-main">
                <div className="provider-accounts__row-title">
                  <strong>{t.systemDefault}</strong>
                  {state.systemPlan ? <span className="settings-chip">{state.systemPlan}</span> : null}
                </div>
                <div className="provider-accounts__row-meta">
                  <span
                    className={`settings-dot ${state.systemAuthenticated ? "settings-dot--ok" : "settings-dot--off"}`}
                    aria-hidden="true"
                  />
                  <span>{t.cliSystemDesc(spec.label)}</span>
                  <span>·</span>
                  <span>{state.systemAuthenticated ? t.signedIn : t.notSignedIn}</span>
                </div>
              </div>
              <div className="provider-accounts__row-actions">
                {isSystemActive ? (
                  <span className="settings-chip settings-chip--ok">{t.activeUseBadge}</span>
                ) : (
                  <button
                    type="button"
                    className="settings-button settings-button--small"
                    disabled={isBusy}
                    onClick={() => requestActivate(provider, SYSTEM_ACCOUNT_ID)}
                  >
                    {t.useAccount}
                  </button>
                )}
              </div>
            </li>
            {spec.supportsManagedProfiles
              ? state.accounts.map((account) =>
                  renderManagedAccountRow(provider, account, t.activeUseBadge, "flat"),
                )
              : null}
          </ul>

          {extraRows}
        </div>
      </section>
    );
  };

  const renderQuotaPollingGroup = (): React.JSX.Element => (
    <section className="provider-accounts__group" aria-label={t.quotaPollingTitle}>
      <header className="provider-accounts__group-head">
        <h3 className="provider-accounts__group-title">
          <span>{t.quotaPollingTitle}</span>
        </h3>
        <p className="provider-accounts__group-desc">{t.quotaPollingDesc}</p>
      </header>
      <div className="provider-accounts__card">
        <label className="provider-accounts__divider-row provider-accounts__switch-row">
          <span className="provider-accounts__pref-copy">
            <strong>{t.cursorUsagePolling}</strong>
            <small>{t.cursorUsagePollingHint}</small>
          </span>
          <input
            type="checkbox"
            role="switch"
            className="provider-accounts__switch"
            aria-label={t.cursorUsagePolling}
            checked={snapshot?.preferences.cursorUsagePolling === true}
            disabled={savingPrefs}
            onChange={(event) =>
              void handleUpdatePreferences({ cursorUsagePolling: event.target.checked }, "quotaPolling")
            }
          />
        </label>
        <label className="provider-accounts__divider-row provider-accounts__switch-row">
          <span className="provider-accounts__pref-copy">
            <strong>{t.antigravityUsagePolling}</strong>
            <small>{t.antigravityUsagePollingHint}</small>
          </span>
          <input
            type="checkbox"
            role="switch"
            className="provider-accounts__switch"
            aria-label={t.antigravityUsagePolling}
            checked={snapshot?.preferences.antigravityUsagePolling === true}
            disabled={savingPrefs}
            onChange={(event) =>
              void handleUpdatePreferences({ antigravityUsagePolling: event.target.checked }, "quotaPolling")
            }
          />
        </label>
        {quotaPollingError ? (
          <div className="provider-accounts__section">
            <p className="provider-accounts__feedback provider-accounts__feedback--error" role="alert">
              {quotaPollingError}
            </p>
          </div>
        ) : null}
      </div>
    </section>
  );

  const renderApiProvidersGroup = (): React.JSX.Element | null => {
    if (!modelSection) return null;
    return (
      <section className="provider-accounts__group" aria-label={t.apiProvidersTitle}>
        <header className="provider-accounts__group-head">
          <h3 className="provider-accounts__group-title">
            <span>{t.apiProvidersTitle}</span>
          </h3>
          <p className="provider-accounts__group-desc">{t.apiProvidersSubtitle}</p>
        </header>
        <div className="provider-accounts__card">
          <div className="provider-accounts__api-body">{modelSection}</div>
        </div>
      </section>
    );
  };

  if (!effectiveInvoke) {
    return (
      <div className="provider-accounts">
        <div className="provider-accounts__card">
          <div className="provider-accounts__section">
            <p className="settings-hint">{t.desktopRequired}</p>
          </div>
        </div>
        {renderApiProvidersGroup()}
      </div>
    );
  }

  if (loading && !snapshot) {
    return <p className="settings-hint">{t.loading}</p>;
  }

  if (!snapshot) {
    return (
      <div className="provider-accounts">
        <div className="provider-accounts__card">
          <div className="provider-accounts__section">
            <p className="provider-accounts__feedback provider-accounts__feedback--error" role="alert">
              {loadError || t.loadFailed}
            </p>
            <div>
              <button type="button" className="settings-button settings-button--small" onClick={() => void loadSnapshot()}>
                {t.retry}
              </button>
            </div>
          </div>
        </div>
        {renderApiProvidersGroup()}
      </div>
    );
  }

  const switchBehaviorValue: SupportedSwitchBehavior =
    snapshot.preferences.claudeTerminalSwitchBehavior === "new-sessions-only" ? "new-sessions-only" : "ask";

  return (
    <div className="provider-accounts">
      {/* 1. Claude */}
      {renderManagedProviderGroup(
        "claude",
        t.claudeDesc,
        t.claudeSystemDesc,
        t.claudeEmpty,
        <>
          <label className="provider-accounts__divider-row provider-accounts__switch-row">
            <span className="provider-accounts__pref-copy">
              <strong>{t.claudeUsagePolling}</strong>
              <small>{t.claudeUsagePollingHint}</small>
            </span>
            <input
              type="checkbox"
              role="switch"
              className="provider-accounts__switch"
              aria-label={t.claudeUsagePolling}
              checked={snapshot.preferences.claudeUsagePolling}
              disabled={savingPrefs}
              onChange={(event) => void handleUpdatePreferences({ claudeUsagePolling: event.target.checked })}
            />
          </label>
          <div className="provider-accounts__divider-row">
            <div className="provider-accounts__pref-copy">
              <strong>{t.claudeSwitchBehavior}</strong>
              <small>{t.claudeSwitchBehaviorHint}</small>
            </div>
            <select
              className="provider-accounts__select"
              aria-label={t.claudeSwitchBehavior}
              value={switchBehaviorValue}
              disabled={savingPrefs}
              onChange={(event) =>
                void handleUpdatePreferences({
                  claudeTerminalSwitchBehavior: event.target.value as TerminalSwitchBehavior,
                })
              }
            >
              <option value="ask">{t.switchOptions.ask}</option>
              <option value="new-sessions-only">{t.switchOptions["new-sessions-only"]}</option>
            </select>
          </div>
        </>,
      )}

      {/* 2. Codex */}
      {renderManagedProviderGroup(
        "codex",
        t.codexDesc,
        t.codexSystemDesc,
        t.codexEmpty,
        <label className="provider-accounts__divider-row provider-accounts__switch-row">
          <span className="provider-accounts__pref-copy">
            <strong>{t.autoFailoverTitle}</strong>
            <small>{t.autoFailoverHint}</small>
          </span>
          <input
            type="checkbox"
            role="switch"
            className="provider-accounts__switch"
            aria-label={t.autoFailoverTitle}
            checked={snapshot.preferences.autoFailoverOnUsageLimit === true}
            disabled={savingPrefs}
            onChange={(event) => void handleUpdatePreferences({ autoFailoverOnUsageLimit: event.target.checked }, "codex")}
          />
        </label>,
      )}

      {/* 3. Gemini */}
      {renderManagedProviderGroup("gemini", t.geminiDesc, t.geminiSystemDesc, t.geminiEmpty)}

      {/* 4. OpenCode */}
      {renderCliProviderGroup(
        "opencode",
        <label className="provider-accounts__divider-row provider-accounts__switch-row">
          <span className="provider-accounts__pref-copy">
            <strong>{t.opencodeUsagePolling}</strong>
            <small>{t.opencodeUsagePollingHint}</small>
          </span>
          <input
            type="checkbox"
            role="switch"
            className="provider-accounts__switch"
            aria-label={t.opencodeUsagePolling}
            checked={snapshot.preferences.opencodeUsagePolling === true}
            disabled={savingPrefs}
            onChange={(event) =>
              void handleUpdatePreferences({ opencodeUsagePolling: event.target.checked }, "opencode")
            }
          />
        </label>,
      )}

      {/* 5. Devin */}
      {renderCliProviderGroup("devin")}

      {/* 6. 第三方用量轮询 (Cursor / Antigravity) */}
      {renderQuotaPollingGroup()}

      {/* 7. 模型 API 提供商 */}
      {renderApiProvidersGroup()}
    </div>
  );
}
