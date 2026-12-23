// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// Unified Settings › Bots page (Orca layout): flat top enable switch, hairline-separated collapsible
// groups (平台账号 / 本地 Mac / 推进、校验与运行), unboxed platform account subsections with auto-detected
// GitHub (gh) & GitLab (glab) accounts, 2-line Bot rows, and inline-expandable dropdown panels for
// both per-channel Connectors and global Progress / Verification / Runtime rules.
import { useCallback, useEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
import {
  connectorChannels,
  type ConnectorsOverview,
  type GitHubConnectorView,
  type GitLabConnectorView,
} from "../../../../shared/bot-connectors";
import { chatConnectorChannels, type ChatConnectorsOverview } from "../../../../shared/chat-connectors";
import type { BotRecord } from "../../../../shared/bot-contracts";
import type { Language } from "../../../../shared/contracts";
import { agentBackendLabel, executionChannels, type CoreSettings } from "../../../../shared/execution-contracts";
import {
  botsConnectorFocusOf,
  botsSubpageInfo,
  type BotsConnectorFocus,
  type BotsSettingsSubpage,
} from "../../forms/settings-catalog";
import { SettingsIcon } from "../../forms/settings-icons";
import { ConnectorsSettingsPage } from "../../connectors/ConnectorsSettingsPage";
import { errorText, type ConnectorInvoke } from "../../connectors/connector-copy";
import { AvatarContent, avatarStyle } from "../avatars";
import type { BotClient } from "../bot-client";
import { CoreSettingsPanel } from "../CoreSettingsPanel";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  DiscordIcon,
  GitHubIcon,
  GitLabIcon,
  LaptopIcon,
  LinearIcon,
  SlackIcon,
  SlidersIcon,
  UserRoundIcon,
  WebhookIcon,
} from "./BotConnectorIcons";
import "./bot-settings.css";

export interface BotsSettingsPageProps {
  language: Language;
  botsEnabled: boolean;
  onBotsEnabledChange(enabled: boolean): void;
  bots: readonly BotRecord[];
  botsLoaded: boolean;
  botsError: boolean;
  onSelectBot(botId: string): void;
  initialSubpage?: BotsSettingsSubpage;
  onSubpageChange?(subpage: BotsSettingsSubpage | undefined): void;
  client?: BotClient;
  renderCorePage?(page: "progress" | "runtime"): ReactNode;
  invoke?: ConnectorInvoke;
}

const copy = {
  "zh-CN": {
    enableBots: "启用 Bots",
    enableHint: "在主界面侧边栏、命令面板和设置快捷入口中显示 Bots。关闭后仅隐藏界面入口，已开启的后台任务和连接器仍会继续运行；文件夹、记忆和聊天保留在原处。",
    accountsGroup: "平台账号",
    thisMac: "本地 Mac",
    linearDesc: "你在工作区中的 Linear 账号，让 Bot 知道哪些请求是你发出的",
    githubDesc: "你的 GitHub 账号，让你的 Bots 知道哪些评论是你发的",
    gitlabDesc: "你的 GitLab 账号，让你的 Bots 知道哪些 MR 评论是你发的",
    botsList: "Bots",
    botEnabled: "已启用",
    defaultAgentAuto: "自动（默认 Agent）",
    botsLoading: "正在读取 Bots…",
    botsError: "暂时无法读取 Bots",
    botsEmpty: "还没有创建 Bot。",
    connectors: "连接器",
    connectorsDesc: "人们可以通过这些渠道联系你的 Bots",
    webhookListener: "Webhook 监听",
    rulesGroup: "推进与运行",
    rulesDesc: "所有 Bot 共用的任务上限与恢复策略；单个 Bot 的校验与操作红线在对应 Bot 设置中管理。",
    backToBots: "返回 Bots",
    refresh: "刷新",
    refreshing: "正在刷新…",
    retry: "重试",
    manage: "管理",
    configure: "配置",
    connectedAs: (name: string) => `已连接为 ${name}`,
    connected: (count: number) => `已连接 (${count})`,
    connectedSingle: (label: string) => `已连接 · ${label}`,
    configured: (count: number) => `已配置 (${count})`,
    notConnected: "尚未连接",
    noSlackWorkspaces: "还没有 Slack 工作区",
    noLinearWorkspaces: "尚未连接 Linear 工作区",
    listening: "监听中",
    off: "未开启",
    pendingRequests: (count: number) => `待处理请求 ${count}`,
    defaultAccount: "默认账号",
    signedIn: "已登录",
    viaGh: "通过本机 gh",
    viaEnv: "环境变量",
    viaGlab: "通过本机 glab 自动连接",
    viaToken: "访问令牌已保存",
    ghMissing: "未安装 gh，请安装后运行 gh auth login 再刷新。",
    ghNotSignedIn: "尚未登录，运行 gh auth login 后点刷新。",
    ghUnchecked: "使用本机 gh 自动检测 GitHub 账号，点击刷新立即检查。",
    glabMissing: "未安装 glab，可运行 glab auth login 或在管理中手动添加令牌。",
    glabNotSignedIn: "尚未登录 glab，可运行 glab auth login 或手动添加令牌。",
    glabUnchecked: "支持通过本机 glab 自动连接，也可手动添加访问令牌。",
    progressSummary: (settings: CoreSettings) => `${settings.maxDurationHours} 小时 · ${settings.maxRounds} 轮`,
    specSummary: (settings: CoreSettings) => `交叉审核：${settings.crossReview ? "开" : "关"}`,
    runtimeSummary: (settings: CoreSettings) =>
      [settings.preventSleep ? "保持唤醒" : null, settings.resumeWorkOnRestart ? "自动续跑" : null].filter(Boolean).join(" · ") || "默认",
  },
  en: {
    enableBots: "Enable bots",
    enableHint: "Show Bots in the sidebar, command palette, and settings shortcuts. Turning this off hides them from the UI while keeping existing background tasks, connectors, folders, memory, and chats intact.",
    accountsGroup: "Platform accounts",
    thisMac: "This Mac",
    linearDesc: "Your Linear account in each workspace, so Bots know which requests are yours.",
    githubDesc: "Your GitHub account, so your Bots know which comments are yours.",
    gitlabDesc: "Your GitLab account, so your Bots know which MR comments are yours.",
    botsList: "Bots",
    botEnabled: "Enabled",
    defaultAgentAuto: "Auto (default Agent)",
    botsLoading: "Loading Bots…",
    botsError: "Bots are unavailable",
    botsEmpty: "No Bots yet.",
    connectors: "Connectors",
    connectorsDesc: "Where people can reach your Bots.",
    webhookListener: "Webhook listener",
    rulesGroup: "Progress & runtime",
    rulesDesc: "Shared task limits and recovery policies. Verification and safety rules are configured per Bot.",
    backToBots: "Back to Bots",
    refresh: "Refresh",
    refreshing: "Refreshing…",
    retry: "Retry",
    manage: "Manage",
    configure: "Configure",
    connectedAs: (name: string) => `Connected as ${name}`,
    connected: (count: number) => `Connected (${count})`,
    connectedSingle: (label: string) => `Connected · ${label}`,
    configured: (count: number) => `Configured (${count})`,
    notConnected: "Not connected",
    noSlackWorkspaces: "No Slack workspaces yet",
    noLinearWorkspaces: "No Linear workspace connected yet",
    listening: "Listening",
    off: "Off",
    pendingRequests: (count: number) => `${count} pending`,
    defaultAccount: "Default account",
    signedIn: "Signed in",
    viaGh: "via local gh",
    viaEnv: "env token",
    viaGlab: "Auto-connected via glab",
    viaToken: "Access token saved",
    ghMissing: "gh is not installed. Install gh, run gh auth login, then refresh.",
    ghNotSignedIn: "Not signed in yet. Run gh auth login, then refresh.",
    ghUnchecked: "Auto-detects GitHub accounts from local gh CLI. Click Refresh to check.",
    glabMissing: "glab is not installed. Run glab auth login or add a token in Manage.",
    glabNotSignedIn: "Not signed in to glab yet. Run glab auth login or add a token manually.",
    glabUnchecked: "Auto-connects via local glab CLI, or add an access token manually.",
    progressSummary: (settings: CoreSettings) => `${settings.maxDurationHours}h · ${settings.maxRounds} rounds`,
    specSummary: (settings: CoreSettings) => `Cross review: ${settings.crossReview ? "On" : "Off"}`,
    runtimeSummary: (settings: CoreSettings) =>
      [settings.preventSleep ? "Keep awake" : null, settings.resumeWorkOnRestart ? "Auto-resume" : null].filter(Boolean).join(" · ") || "Default",
  },
} as const;

const defaultInvoke: ConnectorInvoke | undefined =
  typeof window !== "undefined" && window.moshi
    ? (channel, payload) => window.moshi.invoke(channel, payload) as Promise<never>
    : undefined;

function isConnectorsOverview(value: unknown): value is ConnectorsOverview {
  return Boolean(value && typeof value === "object" && "settings" in value && "server" in value && "github" in value);
}

function isChatOverview(value: unknown): value is ChatConnectorsOverview {
  return Boolean(value && typeof value === "object" && "slack" in value && "discord" in value && "linear" in value);
}

function isCoreSettings(value: unknown): value is CoreSettings {
  return Boolean(value && typeof value === "object" && "maxDurationHours" in value && "maxRounds" in value);
}

interface GitLabDisplayEntry {
  key: string;
  host: string;
  user: string | null;
  source: "glab" | "token";
  error: string | null;
}

const normalizeBaseUrl = (url: string): string => url.trim().replace(/\/+$/u, "").toLowerCase();

function collectGitLabEntries(overview: ConnectorsOverview | undefined): GitLabDisplayEntry[] {
  if (!overview) return [];
  const entries: GitLabDisplayEntry[] = [];
  const coveredBaseUrls = new Set<string>();
  const coveredHosts = new Set<string>();
  const seenGlab = new Set<string>();

  for (const host of overview.gitlab ?? []) {
    if (host.source === "glab") continue;
    const baseUrlKey = normalizeBaseUrl(host.baseUrl);
    const hostKey = host.host.toLowerCase();
    if (coveredBaseUrls.has(baseUrlKey)) continue;
    coveredBaseUrls.add(baseUrlKey);
    coveredHosts.add(hostKey);
    entries.push({
      key: `token:${baseUrlKey}`,
      host: host.host,
      user: host.username ?? null,
      source: "token",
      error: host.lastError ?? null,
    });
  }

  for (const account of overview.gitlabCli?.accounts ?? []) {
    const baseUrlKey = normalizeBaseUrl(account.baseUrl);
    const hostKey = account.host.toLowerCase();
    if (coveredBaseUrls.has(baseUrlKey) || coveredHosts.has(hostKey) || seenGlab.has(baseUrlKey)) continue;
    seenGlab.add(baseUrlKey);
    entries.push({
      key: `glab:${baseUrlKey}`,
      host: account.host,
      user: account.user,
      source: "glab",
      error: null,
    });
  }

  for (const host of overview.gitlab ?? []) {
    if (host.source !== "glab") continue;
    const baseUrlKey = normalizeBaseUrl(host.baseUrl);
    const hostKey = host.host.toLowerCase();
    if (coveredBaseUrls.has(baseUrlKey) || coveredHosts.has(hostKey) || seenGlab.has(baseUrlKey)) continue;
    seenGlab.add(baseUrlKey);
    entries.push({
      key: `glab:${baseUrlKey}`,
      host: host.host,
      user: host.username ?? null,
      source: "glab",
      error: host.lastError ?? null,
    });
  }

  return entries;
}

function BotsCollapsibleGroup({
  icon: Icon,
  title,
  detail,
  open,
  onOpenChange,
  children,
}: {
  icon: ComponentType<{ className?: string }>;
  title: string;
  detail?: string;
  open?: boolean;
  onOpenChange?(next: boolean): void;
  children: ReactNode;
}): React.JSX.Element {
  const [localOpen, setLocalOpen] = useState(true);
  const isOpen = open ?? localOpen;
  const setOpen = (next: boolean): void => {
    setLocalOpen(next);
    onOpenChange?.(next);
  };
  return (
    <section className="bots-group">
      <button
        type="button"
        className="bots-group__trigger"
        aria-expanded={isOpen}
        onClick={() => setOpen(!isOpen)}
      >
        <span className="bots-group__heading">
          <Icon className="bots-group__icon" />
          <h3>{title}</h3>
          {detail ? <span className="bots-group__detail">· {detail}</span> : null}
        </span>
        {isOpen ? <ChevronDownIcon className="bots-group__chevron" /> : <ChevronRightIcon className="bots-group__chevron" />}
      </button>
      {isOpen ? <div className="bots-group__body">{children}</div> : null}
    </section>
  );
}

export function BotsSettingsPage({
  language,
  botsEnabled,
  onBotsEnabledChange,
  bots,
  botsLoaded,
  botsError,
  onSelectBot,
  initialSubpage,
  onSubpageChange,
  client,
  renderCorePage,
  invoke,
}: BotsSettingsPageProps): React.JSX.Element {
  const t = copy[language];
  const effectiveInvoke = invoke ?? (typeof window !== "undefined" && window.moshi ? defaultInvoke : undefined);
  const [activeSubpage, setActiveSubpage] = useState<BotsSettingsSubpage | undefined>(initialSubpage);
  const [thisMacOpen, setThisMacOpen] = useState(true);
  const [rulesOpen, setRulesOpen] = useState(true);
  const [overview, setOverview] = useState<ConnectorsOverview>();
  const [chatOverview, setChatOverview] = useState<ChatConnectorsOverview>();
  const [coreSettings, setCoreSettings] = useState<CoreSettings>();
  const [refreshingGh, setRefreshingGh] = useState(false);
  const [refreshingGlab, setRefreshingGlab] = useState(false);
  const [ghActionError, setGhActionError] = useState<string>();
  const [glabActionError, setGlabActionError] = useState<string>();

  const rootRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const ghRefreshSeqRef = useRef(0);
  const glabRefreshSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    setActiveSubpage(initialSubpage);
    if (initialSubpage && botsConnectorFocusOf(initialSubpage)) setThisMacOpen(true);
    if (initialSubpage === "progress" || initialSubpage === "runtime") setRulesOpen(true);
  }, [initialSubpage]);

  const navigateSubpage = useCallback((next: BotsSettingsSubpage | undefined): void => {
    setActiveSubpage(next);
    if (next && botsConnectorFocusOf(next)) setThisMacOpen(true);
    if (next === "progress" || next === "runtime") setRulesOpen(true);
    onSubpageChange?.(next);
  }, [onSubpageChange]);

  const toggleInlineSubpage = useCallback((target: Exclude<BotsSettingsSubpage, "connectors">): void => {
    navigateSubpage(activeSubpage === target ? undefined : target);
  }, [activeSubpage, navigateSubpage]);

  const openConnectorInline = useCallback((focus: BotsConnectorFocus): void => {
    const target: BotsSettingsSubpage = `connector:${focus}`;
    setThisMacOpen(true);
    navigateSubpage(target);
    requestAnimationFrame(() => {
      rootRef.current?.querySelector<HTMLElement>(`[data-settings-page="connector:${focus}"]`)?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
    });
  }, [navigateSubpage]);

  const loadConnectors = useCallback(async (): Promise<void> => {
    if (!effectiveInvoke) return;
    const seq = ++loadSeqRef.current;
    try {
      const next = await effectiveInvoke<unknown>(connectorChannels.overview);
      if (mountedRef.current && loadSeqRef.current === seq && isConnectorsOverview(next)) setOverview(next);
    } catch {
      // Quiet fallback when connectors service is unavailable.
    }
    try {
      const nextChat = await effectiveInvoke<unknown>(chatConnectorChannels.overview);
      if (mountedRef.current && loadSeqRef.current === seq && isChatOverview(nextChat)) setChatOverview(nextChat);
    } catch {
      // Quiet fallback when chat connectors are unavailable.
    }
  }, [effectiveInvoke]);

  useEffect(() => {
    if (!botsEnabled || activeSubpage === "connectors") return;
    let live = true;
    void loadConnectors();
    if (client) {
      void client.invoke<unknown>(executionChannels.settingsGet).then((settings) => {
        if (live && isCoreSettings(settings)) setCoreSettings(settings);
      }, () => undefined);
    }
    return () => { live = false; };
  }, [botsEnabled, activeSubpage, loadConnectors, client]);

  const refreshGitHub = async (): Promise<void> => {
    if (!effectiveInvoke) return;
    const seq = ++ghRefreshSeqRef.current;
    setGhActionError(undefined);
    setRefreshingGh(true);
    try {
      const github = await effectiveInvoke<GitHubConnectorView>(connectorChannels.githubRefresh);
      if (!mountedRef.current || ghRefreshSeqRef.current !== seq) return;
      if (github && typeof github === "object") {
        setOverview((current) => current ? { ...current, github } : current);
      }
      await loadConnectors();
    } catch (reason) {
      if (mountedRef.current && ghRefreshSeqRef.current === seq) setGhActionError(errorText(reason));
    } finally {
      if (mountedRef.current && ghRefreshSeqRef.current === seq) setRefreshingGh(false);
    }
  };

  const refreshGitLab = async (): Promise<void> => {
    if (!effectiveInvoke) return;
    const seq = ++glabRefreshSeqRef.current;
    setGlabActionError(undefined);
    setRefreshingGlab(true);
    try {
      const gitlabCli = await effectiveInvoke<GitLabConnectorView>(connectorChannels.gitlabRefresh);
      if (!mountedRef.current || glabRefreshSeqRef.current !== seq) return;
      if (gitlabCli && typeof gitlabCli === "object") {
        setOverview((current) => current ? { ...current, gitlabCli } : current);
      }
      await loadConnectors();
    } catch (reason) {
      if (mountedRef.current && glabRefreshSeqRef.current === seq) setGlabActionError(errorText(reason));
    } finally {
      if (mountedRef.current && glabRefreshSeqRef.current === seq) setRefreshingGlab(false);
    }
  };

  const handleEscape = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (
      activeSubpage &&
      event.key === "Escape" &&
      !event.defaultPrevented &&
      !event.nativeEvent.isComposing &&
      !event.currentTarget.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]')
    ) {
      event.preventDefault();
      event.stopPropagation();
      navigateSubpage(undefined);
    }
  };

  const enableSwitchRow = (
    <label className="display-settings__skin-switch bots-settings__toggle">
      <span>
        <strong>{t.enableBots}</strong>
        <small>{t.enableHint}</small>
      </span>
      <input
        type="checkbox"
        role="switch"
        aria-label={t.enableBots}
        checked={botsEnabled}
        onChange={(event) => onBotsEnabledChange(event.target.checked)}
      />
    </label>
  );

  if (!botsEnabled) {
    return <div className="bot-settings bots-settings">{enableSwitchRow}</div>;
  }

  // Full all-connectors overview (used by legacy deep links, search, and Pending requests badge).
  if (activeSubpage === "connectors") {
    const subInfo = botsSubpageInfo("connectors")[language];
    return (
      <div className="bot-settings bots-settings" ref={rootRef} onKeyDown={handleEscape}>
        <header className="bot-settings__back bots-settings__subpage-head">
          <button type="button" className="settings-button" onClick={() => navigateSubpage(undefined)}>
            ← {t.backToBots}
          </button>
          <div className="bots-settings__subpage-title">
            <h3>{subInfo.label}</h3>
            <small>{subInfo.hint}</small>
          </div>
        </header>
        <ConnectorsSettingsPage language={language} section="all" {...(invoke ? { invoke } : {})} />
      </div>
    );
  }

  const github = overview?.github;
  const gitlabCli = overview?.gitlabCli;
  const gitlabEntries = collectGitLabEntries(overview);
  const healthyGitLabEntries = gitlabEntries.filter((entry) => !entry.error);
  const showGitLabCliError = Boolean(gitlabCli?.error && gitlabEntries.length === 0);
  const waitingRequests = (overview?.requests ?? []).filter((request) => request.state === "waiting").length;

  const slackConnected = (chatOverview?.slack ?? []).filter((entry) => entry.state === "connected").length;
  const slackTotal = chatOverview?.slack.length ?? 0;
  const discordConnected = (chatOverview?.discord ?? []).filter((entry) => entry.state === "connected").length;
  const discordTotal = chatOverview?.discord.length ?? 0;
  const linearAccounts = chatOverview?.linear ?? [];
  const linearTotal = linearAccounts.length;

  const ghAccounts = github?.accounts ?? [];
  const ghErrorMessage = ghActionError ?? github?.error ?? undefined;
  const glabErrorMessage = glabActionError ?? (showGitLabCliError ? gitlabCli?.error ?? undefined : undefined);

  const slackStatus =
    slackConnected > 0
      ? t.connected(slackConnected)
      : slackTotal > 0
        ? t.configured(slackTotal)
        : t.noSlackWorkspaces;
  const discordStatus =
    discordConnected > 0
      ? t.connected(discordConnected)
      : discordTotal > 0
        ? t.configured(discordTotal)
        : t.notConnected;
  const linearStatus =
    linearTotal === 1
      ? t.connectedSingle(linearAccounts[0]!.name)
      : linearTotal > 1
        ? t.connected(linearTotal)
        : t.noLinearWorkspaces;
  const githubStatus =
    ghAccounts.length === 1
      ? t.connectedSingle(`@${ghAccounts[0]!.user}`)
      : ghAccounts.length > 1
        ? t.connected(ghAccounts.length)
        : t.notConnected;
  const gitlabStatus =
    healthyGitLabEntries.length === 1
      ? t.connectedSingle(
          healthyGitLabEntries[0]!.user ? `@${healthyGitLabEntries[0]!.user}` : healthyGitLabEntries[0]!.host,
        )
      : healthyGitLabEntries.length > 1
        ? t.connected(healthyGitLabEntries.length)
        : t.notConnected;

  const connectorRows: ReadonlyArray<{
    id: BotsConnectorFocus;
    label: string;
    Icon: ComponentType<{ className?: string }>;
    value: string;
  }> = [
    { id: "slack", label: "Slack", Icon: SlackIcon, value: slackStatus },
    { id: "discord", label: "Discord", Icon: DiscordIcon, value: discordStatus },
    { id: "linear", label: "Linear", Icon: LinearIcon, value: linearStatus },
    { id: "github", label: "GitHub", Icon: GitHubIcon, value: githubStatus },
    { id: "gitlab", label: "GitLab", Icon: GitLabIcon, value: gitlabStatus },
    { id: "webhooks", label: t.webhookListener, Icon: WebhookIcon, value: overview?.server.listening ? t.listening : t.off },
  ];

  const ruleRows: ReadonlyArray<{
    id: "progress" | "runtime";
    icon: "gauge" | "sync";
    label: string;
    value?: string;
  }> = [
    { id: "progress", icon: "gauge", label: botsSubpageInfo("progress")[language].label, value: coreSettings ? t.progressSummary(coreSettings) : undefined },
    { id: "runtime", icon: "sync", label: botsSubpageInfo("runtime")[language].label, value: coreSettings ? t.runtimeSummary(coreSettings) : undefined },
  ];

  const ghActions = (
    <div className="bots-account__actions">
      {effectiveInvoke ? (
        <button
          type="button"
          className="settings-button settings-button--small"
          aria-label={`${github?.error ? t.retry : t.refresh} GitHub`}
          disabled={refreshingGh}
          onClick={() => void refreshGitHub()}
        >
          {refreshingGh ? t.refreshing : github?.error ? t.retry : t.refresh}
        </button>
      ) : null}
      <button
        type="button"
        className="settings-button settings-button--small settings-button--ghost"
        aria-label={`${t.manage} GitHub`}
        onClick={() => openConnectorInline("github")}
      >
        {t.manage}
      </button>
    </div>
  );

  const glabActions = (
    <div className="bots-account__actions">
      {effectiveInvoke ? (
        <button
          type="button"
          className="settings-button settings-button--small"
          aria-label={`${showGitLabCliError ? t.retry : t.refresh} GitLab`}
          disabled={refreshingGlab}
          onClick={() => void refreshGitLab()}
        >
          {refreshingGlab ? t.refreshing : showGitLabCliError ? t.retry : t.refresh}
        </button>
      ) : null}
      <button
        type="button"
        className="settings-button settings-button--small settings-button--ghost"
        aria-label={`${t.manage} GitLab`}
        onClick={() => openConnectorInline("gitlab")}
      >
        {t.manage}
      </button>
    </div>
  );

  return (
    <div className="bot-settings bots-settings" ref={rootRef} onKeyDown={handleEscape}>
      {enableSwitchRow}

      <BotsCollapsibleGroup icon={UserRoundIcon} title={t.accountsGroup} detail={t.thisMac}>
        <section className="bots-account" aria-label="Linear">
          <div className="bots-subsection-head">
            <div className="bots-subsection-head__text">
              <h4>Linear</h4>
              <p>{t.linearDesc}</p>
            </div>
            {linearTotal > 1 ? (
              <div className="bots-account__actions">
                <button
                  type="button"
                  className="settings-button settings-button--small settings-button--ghost"
                  aria-label={`${t.manage} Linear`}
                  onClick={() => openConnectorInline("linear")}
                >
                  {t.manage}
                </button>
              </div>
            ) : null}
          </div>
          {linearTotal > 0 ? (
            <div className="bots-bordered-list">
              {linearAccounts.map((account) => (
                <div key={account.id} className="bots-account-row">
                  <div className="bots-account-row__text">
                    <strong>{t.connectedAs(account.viewer.displayName || account.viewer.name)}</strong>
                    <small>
                      {account.name} · linear.app/{account.urlKey}
                      {account.lastError ? <span className="bots-account-row__error"> · {account.lastError}</span> : null}
                    </small>
                  </div>
                  {linearTotal === 1 ? (
                    <div className="bots-account__actions">
                      <button
                        type="button"
                        className="settings-button settings-button--small settings-button--ghost"
                        aria-label={`${t.manage} Linear`}
                        onClick={() => openConnectorInline("linear")}
                      >
                        {t.manage}
                      </button>
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          ) : (
            <div className="bots-account__empty-row">
              <p className="bots-account__status">{t.noLinearWorkspaces}</p>
              <button
                type="button"
                className="settings-button settings-button--small"
                aria-label={`${t.configure} Linear`}
                onClick={() => openConnectorInline("linear")}
              >
                {t.configure}
              </button>
            </div>
          )}
        </section>

        <section className="bots-account" aria-label="GitHub">
          <div className="bots-subsection-head">
            <div className="bots-subsection-head__text">
              <h4>GitHub</h4>
              <p>{t.githubDesc}</p>
            </div>
            {ghAccounts.length > 1 ? ghActions : null}
          </div>
          {ghAccounts.length > 0 ? (
            <>
              <div className="bots-bordered-list">
                {ghAccounts.map((account) => {
                  const detail = [
                    account.host,
                    account.active ? t.defaultAccount : t.signedIn,
                    account.source === "env" ? t.viaEnv : t.viaGh,
                  ].join(" · ");
                  return (
                    <div key={`${account.host}/${account.user}`} className="bots-account-row">
                      <div className="bots-account-row__text">
                        <strong>{t.connectedAs(`@${account.user}`)}</strong>
                        <small>{detail}</small>
                      </div>
                      {ghAccounts.length === 1 ? ghActions : null}
                    </div>
                  );
                })}
              </div>
              {ghErrorMessage ? <p className="connector-error" role="alert">{ghErrorMessage}</p> : null}
            </>
          ) : (
            <div className="bots-account__empty-row">
              {ghErrorMessage ? (
                <p className="bots-account__status connector-error" role="alert">{ghErrorMessage}</p>
              ) : (
                <p className="bots-account__status">
                  {github && !github.ghAvailable && github.checkedAt
                    ? t.ghMissing
                    : github?.checkedAt
                      ? t.ghNotSignedIn
                      : t.ghUnchecked}
                </p>
              )}
              {ghActions}
            </div>
          )}
        </section>

        <section className="bots-account" aria-label="GitLab">
          <div className="bots-subsection-head">
            <div className="bots-subsection-head__text">
              <h4>GitLab</h4>
              <p>{t.gitlabDesc}</p>
            </div>
            {gitlabEntries.length > 1 ? glabActions : null}
          </div>
          {gitlabEntries.length > 0 ? (
            <>
              <div className="bots-bordered-list">
                {gitlabEntries.map((entry) => {
                  const sourceText = entry.source === "glab" ? t.viaGlab : t.viaToken;
                  return (
                    <div key={entry.key} className="bots-account-row">
                      <div className="bots-account-row__text">
                        <strong>{entry.user ? t.connectedAs(`@${entry.user}`) : entry.host}</strong>
                        <small>
                          {entry.host} · {sourceText}
                          {entry.error ? <span className="bots-account-row__error"> · {entry.error}</span> : null}
                        </small>
                      </div>
                      {gitlabEntries.length === 1 ? glabActions : null}
                    </div>
                  );
                })}
              </div>
              {glabActionError ? <p className="connector-error" role="alert">{glabActionError}</p> : null}
            </>
          ) : (
            <div className="bots-account__empty-row">
              {glabErrorMessage ? (
                <p className="bots-account__status connector-error" role="alert">{glabErrorMessage}</p>
              ) : (
                <p className="bots-account__status">
                  {gitlabCli && !gitlabCli.glabAvailable && gitlabCli.checkedAt
                    ? t.glabMissing
                    : gitlabCli?.checkedAt
                      ? t.glabNotSignedIn
                      : t.glabUnchecked}
                </p>
              )}
              {glabActions}
            </div>
          )}
        </section>
      </BotsCollapsibleGroup>

      <BotsCollapsibleGroup icon={LaptopIcon} title={t.thisMac} open={thisMacOpen} onOpenChange={setThisMacOpen}>
        <section className="bots-inset-section" aria-label={t.botsList}>
          <h4 className="bots-inset-section__title">{t.botsList}</h4>
          {bots.length > 0 ? (
            <div className="bots-inset-list">
              {bots.map((bot) => {
                const agentText = bot.defaultAgent ? agentBackendLabel(bot.defaultAgent) : t.defaultAgentAuto;
                const subtitle = `${agentText} · ${t.botEnabled}`;
                return (
                  <button
                    key={bot.id}
                    type="button"
                    className="bots-inset-row bots-bot-row"
                    onClick={() => onSelectBot(bot.id)}
                  >
                    <span className="bots-bot-row__avatar" style={avatarStyle(bot.id, bot.avatarColor)} aria-hidden="true">
                      <AvatarContent appearance={bot} name={bot.name} />
                    </span>
                    <span className="bots-bot-row__text">
                      <strong>{bot.name}</strong>
                      <small>{subtitle}</small>
                    </span>
                    <ChevronRightIcon className="bots-row-chevron" />
                  </button>
                );
              })}
            </div>
          ) : (
            <p className="bot-settings__note" role="status">
              {botsError ? t.botsError : !botsLoaded ? t.botsLoading : t.botsEmpty}
            </p>
          )}
        </section>

        <section className="bots-connectors-section" aria-label={t.connectors}>
          <div className="bots-subsection-head">
            <div className="bots-subsection-head__text">
              <h4>{t.connectors}</h4>
              <p>{t.connectorsDesc}</p>
            </div>
            {waitingRequests > 0 ? (
              <button
                type="button"
                className="bots-pending-badge"
                onClick={() => navigateSubpage("connectors")}
              >
                {t.pendingRequests(waitingRequests)}
              </button>
            ) : null}
          </div>
          <div className="bots-bordered-list">
            {connectorRows.map(({ id, label, Icon, value }) => {
              const target: BotsSettingsSubpage = `connector:${id}`;
              const expanded = activeSubpage === target;
              return (
                <div key={id} className={`bots-connector-item${expanded ? " bots-connector-item--open" : ""}`}>
                  <button
                    type="button"
                    className="bots-connector-row"
                    data-settings-page={target}
                    aria-expanded={expanded}
                    onClick={() => toggleInlineSubpage(target)}
                  >
                    <Icon className="bots-connector-row__icon" />
                    <span className="bots-connector-row__label">{label}</span>
                    <span className="bots-connector-row__status">{value}</span>
                    {expanded ? <ChevronDownIcon className="bots-row-chevron" /> : <ChevronRightIcon className="bots-row-chevron" />}
                  </button>
                  {expanded ? (
                    <div className="bots-dropdown-panel bots-dropdown-panel--bordered">
                      <ConnectorsSettingsPage language={language} section={id} {...(invoke ? { invoke } : {})} />
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </section>
      </BotsCollapsibleGroup>

      <BotsCollapsibleGroup icon={SlidersIcon} title={t.rulesGroup} open={rulesOpen} onOpenChange={setRulesOpen}>
        <section className="bots-rules-section" aria-label={t.rulesGroup}>
          <p className="bots-rules-section__desc">{t.rulesDesc}</p>
          <div className="bots-inset-list">
            {ruleRows.map(({ id, icon, label, value }) => {
              const expanded = activeSubpage === id;
              return (
                <div key={id} className={`bots-inset-item${expanded ? " bots-inset-item--open" : ""}`}>
                  <button
                    type="button"
                    className="bots-inset-row bots-rule-row"
                    data-settings-page={id}
                    aria-expanded={expanded}
                    onClick={() => toggleInlineSubpage(id)}
                  >
                    <span className="bots-rule-row__icon"><SettingsIcon name={icon} size={16} /></span>
                    <span className="bots-rule-row__label">{label}</span>
                    {value ? <small className="bots-rule-row__value">{value}</small> : null}
                    {expanded ? <ChevronDownIcon className="bots-row-chevron" /> : <ChevronRightIcon className="bots-row-chevron" />}
                  </button>
                  {expanded ? (
                    <div className="bots-dropdown-panel bots-dropdown-panel--inset">
                      {renderCorePage ? (
                        renderCorePage(id)
                      ) : (
                        <CoreSettingsPanel page={id} language={language} client={client} />
                      )}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </section>
      </BotsCollapsibleGroup>
    </div>
  );
}
