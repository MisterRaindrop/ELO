import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ipcChannels, type HostSnapshot, type Language } from "../../../shared/contracts";
import { isLocalHost } from "../../../shared/session-keeper";
import type { PluginSummary } from "../../../shared/plugins/plugin-ipc";
import type { RateLimitsSnapshot } from "../../../shared/rate-limits";
import { ipcBotClient, type BotClient } from "../bot/bot-client";
import type { DisplaySettings } from "../display-settings";
import { VOICE_ASSISTANT_PLUGIN_KEY } from "../plugins/builtin-keys";
import { lazyPage, PageBoundary } from "../app/PageBoundary";
import { useFocusScope } from "../focus-scope";
import type { MobilePairingProjectOption } from "./PhoneSettingsPage";
import type { HostView, SshHostsData } from "./SshHostsPage";
import { terminalAgentLabel, type TerminalAgentId, type TerminalAgentSpec } from "../../../shared/agent-catalog";
import {
  botsSubpageIds,
  botsSubpageInfo,
  botsSubpageOf,
  isBotSettingsPage,
  isBotsSubpage,
  resolveSettingsPage,
  searchSettings,
  settingsGroups,
  settingsPageInfo,
  topLevelCorePages,
  type CoreSettingsPage,
  type SettingsPage,
  type StaticSettingsPage,
  type SettingsSearchHit,
} from "./settings-catalog";
import { botSettingsPageId } from "../bot/settings/bot-settings-navigation";
import { useSettingsBots } from "./use-settings-bots";
import { SettingsIcon } from "./settings-icons";
import { RuntimeProfileBadge } from "./RuntimeProfileBadge";
import "./dialogs.css";
import "./settings-page.css";

type Invoke = <T>(channel: string, payload?: unknown) => Promise<T>;
const bridgeInvoke: Invoke = async (channel, payload) => window.moshi.invoke(channel, payload);

const AppearancePage = lazyPage(() => import("./AppearancePage").then((m) => ({ default: m.AppearancePage })));
const SidebarPage = lazyPage(() => import("./SidebarPage").then((m) => ({ default: m.SidebarPage })));
const TerminalPage = lazyPage(() => import("./TerminalPage").then((m) => ({ default: m.TerminalPage })));
const NotificationsPage = lazyPage(() => import("./NotificationsPage").then((m) => ({ default: m.NotificationsPage })));
const ProfileSettingsPage = lazyPage(() => import("./ProfileSettingsPage").then((m) => ({ default: m.ProfileSettingsPage })));
const ChatSettingsPage = lazyPage(() => import("../chat/ChatSettingsPage").then((m) => ({ default: m.ChatSettingsPage })));
const ShortcutsPage = lazyPage(() => import("./ShortcutsPage").then((m) => ({ default: m.ShortcutsPage })));
const PluginsSettingsPage = lazyPage(() => import("../plugins/PluginsSettingsPage").then((m) => ({ default: m.PluginsSettingsPage })));
const KnowledgePage = lazyPage(() => import("./KnowledgePage").then((m) => ({ default: m.KnowledgePage })));
const AgentLaunchSettingsPage = lazyPage(() => import("./AgentLaunchSettingsPage").then((m) => ({ default: m.AgentLaunchSettingsPage })));
const CodeEditorSettingsPage = lazyPage(() => import("./CodeEditorSettingsPage").then((m) => ({ default: m.CodeEditorSettingsPage })));
const AutomationSettingsPage = lazyPage(() => import("./AutomationSettingsPage").then((m) => ({ default: m.AutomationSettingsPage })));
const SshHostsPage = lazyPage(() => import("./SshHostsPage").then((m) => ({ default: m.SshHostsPage })));
const PhoneSettingsPage = lazyPage(() => import("./PhoneSettingsPage").then((m) => ({ default: m.PhoneSettingsPage })));
const BotsSettingsPage = lazyPage(() => import("../bot/settings/BotsSettingsPage").then((m) => ({ default: m.BotsSettingsPage })));
const ProviderAccountsSettingsPage = lazyPage(() => import("./ProviderAccountsSettingsPage").then((m) => ({ default: m.ProviderAccountsSettingsPage })));
const FloatingWorkspaceSettingsPage = lazyPage(() => import("../floating-workspace/FloatingWorkspaceSettingsPage").then((m) => ({ default: m.FloatingWorkspaceSettingsPage })));
const SessionSearchSettingsPage = lazyPage(() => import("./SessionSearchSettingsPage").then((m) => ({ default: m.SessionSearchSettingsPage })));
const StatsSettingsPage = lazyPage(() => import("./StatsSettingsPage").then((m) => ({ default: m.StatsSettingsPage })));
const GitSettingsPage = lazyPage(() => import("./GitSettingsPage").then((m) => ({ default: m.GitSettingsPage })));
const WorktreeCleanupSettingsPage = lazyPage(() => import("../cleanup/WorktreeCleanupSettingsPage").then((m) => ({ default: m.WorktreeCleanupSettingsPage })));
const OutsideAgentsOAuthSection = lazyPage(() => import("./OutsideAgentsOAuthSection").then((m) => ({ default: m.OutsideAgentsOAuthSection })));
const DiagnosticsSection = lazyPage(() => import("./DiagnosticsSection").then((m) => ({ default: m.DiagnosticsSection })));
const SandboxSettingsSection = lazyPage(() => import("./SandboxSettingsSection").then((m) => ({ default: m.SandboxSettingsSection })));
const CustomAgentsSection = lazyPage(() => import("./CustomAgentsSection").then((m) => ({ default: m.CustomAgentsSection })));

const tabPreloads: Partial<Record<StaticSettingsPage, () => void>> = {
  appearance: AppearancePage.preload,
  sidebar: SidebarPage.preload,
  terminal: TerminalPage.preload,
  notifications: NotificationsPage.preload,
  profile: ProfileSettingsPage.preload,
  chat: ChatSettingsPage.preload,
  shortcuts: ShortcutsPage.preload,
  plugins: PluginsSettingsPage.preload,
  knowledge: KnowledgePage.preload,
  agentLaunch: AgentLaunchSettingsPage.preload,
  codeEditor: CodeEditorSettingsPage.preload,
  automation: AutomationSettingsPage.preload,
  hosts: SshHostsPage.preload,
  phone: PhoneSettingsPage.preload,
  bots: BotsSettingsPage.preload,
  providerAccounts: ProviderAccountsSettingsPage.preload,
  floatingWorkspace: FloatingWorkspaceSettingsPage.preload,
  search: SessionSearchSettingsPage.preload,
  stats: StatsSettingsPage.preload,
  git: GitSettingsPage.preload,
  worktrees: WorktreeCleanupSettingsPage.preload,
  agents: OutsideAgentsOAuthSection.preload,
  updates: DiagnosticsSection.preload,
};

export interface SettingsPluginsData {
  list: readonly PluginSummary[];
  hosts: readonly HostSnapshot[];
  onChange(plugins: PluginSummary[]): void;
  /** Opens a plugin's panel in the main area (知识库 › 打开知识库); the window closes first. */
  onOpenPanel?(pluginKey: string, panelId: string): void;
}

export interface SettingsWindowProps {
  language: Language;
  value: DisplaySettings;
  onChange(value: DisplaySettings): void;
  onLanguageChange(language: Language): void;
  /** 返回应用 and Escape. */
  onClose(): void;
  onOpenSkinStudio?(): void;
  onOpenVoice?(): void;
  /** The active skin's name; undefined while the look is 原生. */
  skinName?: string;
  /**
   * The page to show, by id (see `settingsPageIds` in settings-catalog.ts: "hosts", "phone",
   * "automation", "models", …). Changing it while open turns to that page. An unknown id, or a
   * page this window does not offer, shows 外观.
   */
  initialPage?: string;
  initialPluginKey?: string | null;
  /** Incremented on each explicit open request so repeated deep links re-navigate cleanly. */
  openRequest?: number;
  /** The page the user turned to, so the window can open on it again. */
  onPageChange?(page: SettingsPage): void;
  /** Bot Core's pages; without it the window has none of them, nor 自动化. */
  renderCorePage?(page: CoreSettingsPage): ReactNode;
  /** Software update settings page; shown when provided. */
  renderUpdatesPage?(): ReactNode;
  /** 插件 and 知识库; without it neither page is offered. */
  plugins?: SettingsPluginsData;
  /** SSH 主机; without it the page is not offered. */
  hosts?: SshHostsData;
  /** 自动化's Bot Core client; the window's own by default. */
  botClient?: BotClient;
  /** Worktree 清理 › 打开: the app's cleanup dialog over 设置; resolves when it closes. */
  onOpenWorktreeCleanup?(): Promise<void>;
  /** Called when an in-page destructive operation (e.g. inline worktree deletion) locks navigation. */
  onBusyChange?(busy: boolean): void;
  /** Live context for inline Worktree 清理 inside 设置. */
  worktreeCleanup?: {
    sessionCwds?: Record<string, string>;
    onOpenDirectory?(hostId: string, path: string): void;
    onRemoved?(removed: Array<{ hostId: string; path: string }>): void;
  };
  /** 自动化 › 打开对话; the window closes first. */
  onOpenBotConversation?(conversationId: string): void;
  /** 对话搜索 › 打开; the window closes first. */
  onOpenSessionSearch?(): void;
  /** Live quota / rate-limit snapshot (5h / weekly windows) for 统计和使用情况. */
  rateLimits?: RateLimitsSnapshot;
  onRefreshRateLimits?(): void;
  /** Agent Client › 在终端自动安装: opens a shell session running the install command and closes Settings. */
  onInstallAgent?(input: { hostId: string; agent: TerminalAgentSpec }): Promise<void>;
  /**
   * Calls to the main process for SSH 主机, 手机, 统计和使用情况, Git and 对话搜索; the window's
   * bridge by default. With neither (a test without one) 手机, 统计和使用情况, Git and 对话搜索 are
   * not offered.
   */
  /** Optional list of projects selectable for least-privilege mobile pairing scope. */
  mobileProjects?: readonly MobilePairingProjectOption[];
  invoke?: Invoke;
}

const chrome = {
  "zh-CN": { title: "设置", back: "返回应用", search: "搜索设置", noMatch: "没有匹配的设置", pages: "设置页面", match: (term: string) => `含「${term}」`, newHost: "添加主机", bots: "Bots", botHint: "这个 Bot 的身份、Agent、计划、记忆和访问设置。", botsLoading: "正在读取 Bots…", botsError: "暂时无法读取 Bots" },
  en: { title: "Settings", back: "Back to app", search: "Search settings", noMatch: "No matching settings", pages: "Settings pages", match: (term: string) => `Has “${term}”`, newHost: "Add host", bots: "Bots", botHint: "Identity, Agent, schedule, memory and access for this Bot.", botsLoading: "Loading Bots…", botsError: "Bots are unavailable" },
} as const;

const alwaysOffered: readonly SettingsPage[] = ["profile", "appearance", "chat", "sidebar", "terminal", "codeEditor", "notifications", "shortcuts"];

/**
 * 设置 as a page over the whole window (Orca's layout): grouped pages on the left with 返回应用 and
 * a search, a breadcrumb, and the page. Display settings apply at once; Bot Core's save on their
 * own; hosts, plugins, the phone and automation act through the same calls as before.
 */
export function SettingsWindow({
  language,
  value,
  onChange,
  onLanguageChange,
  onClose,
  onOpenSkinStudio,
  onOpenVoice,
  skinName,
  initialPage,
  initialPluginKey,
  openRequest,
  onPageChange,
  renderCorePage,
  renderUpdatesPage,
  plugins,
  hosts,
  botClient,
  onOpenBotConversation,
  onOpenSessionSearch,
  onInstallAgent,
  onOpenWorktreeCleanup,
  onBusyChange,
  worktreeCleanup,
  rateLimits,
  onRefreshRateLimits,
  mobileProjects,
  invoke,
}: SettingsWindowProps): React.JSX.Element {
  const t = chrome[language];
  const profileInvoke = invoke ?? (window.moshi ? bridgeInvoke : undefined);
  const [runtimeProfile, setRuntimeProfile] = useState<string>();
  useEffect(() => {
    let active = true;
    if (profileInvoke) void profileInvoke<string>(ipcChannels.runtimeProfileGet).then(
      (profile) => { if (active && typeof profile === "string") setRuntimeProfile(profile); },
      () => undefined,
    );
    return () => { active = false; };
  }, [profileInvoke]);
  const bridged = Boolean(invoke) || Boolean(window.moshi);
  const hasCore = Boolean(renderCorePage);
  const automationClient = useMemo(() => botClient ?? (hasCore && window.moshi ? ipcBotClient() : undefined), [botClient, hasCore]);
  const botSettings = useSettingsBots(automationClient, language);
  const botsEnabled = value.botsEnabled !== false;
  const visibleBotEntries = useMemo(() => botsEnabled ? botSettings.entries : [], [botsEnabled, botSettings.entries]);
  const offered = useMemo(() => {
    const pages = new Set<SettingsPage>(alwaysOffered);
    if (renderCorePage) for (const page of topLevelCorePages) pages.add(page);
    if (renderCorePage || automationClient || bridged) {
      pages.add("bots");
      for (const subpage of botsSubpageIds) pages.add(subpage);
    }
    if (renderUpdatesPage) pages.add("updates");
    if (automationClient) {
      pages.add("automation");
      for (const entry of visibleBotEntries) pages.add(entry.id as SettingsPage);
    }
    if (plugins) {
      pages.add("plugins");
      pages.add("knowledge");
    }
    if (hosts) pages.add("hosts");
    if (bridged || renderCorePage) pages.add("providerAccounts");
    if (bridged) {
      pages.add("phone");
      pages.add("stats");
      pages.add("git");
      pages.add("agentLaunch");
      pages.add("search");
      pages.add("worktrees");
      pages.add("floatingWorkspace");
    }
    return pages;
  }, [renderCorePage, renderUpdatesPage, automationClient, plugins, hosts, bridged, visibleBotEntries]);

  const requested = (id: string | undefined): SettingsPage => resolveSettingsPage(id) ?? "appearance";
  const [chosen, setChosen] = useState<SettingsPage>(() => requested(initialPage));
  const [hostView, setHostView] = useState<HostView>({ kind: "list" });
  const [worktreeDeleting, setWorktreeDeleting] = useState(false);
  const worktreeDeletingRef = useRef(false);
  worktreeDeletingRef.current = worktreeDeleting;
  const [selectedAgent, setSelectedAgent] = useState<TerminalAgentId | undefined>(undefined);
  useEffect(() => {
    onBusyChange?.(worktreeDeleting);
    return () => {
      if (worktreeDeleting) onBusyChange?.(false);
    };
  }, [worktreeDeleting, onBusyChange]);
  useEffect(() => {
    if (worktreeDeletingRef.current) return;
    setChosen(requested(initialPage));
    setHostView({ kind: "list" });
    setSelectedAgent(undefined);
  }, [initialPage, openRequest]);
  const requestedPage = chosen === "voice" ? "plugins" : chosen;
  // A page that is not offered (Core pages without Core) shows 外观.
  const page: SettingsPage = offered.has(requestedPage) ? requestedPage : "appearance";
  const botsSubpage = botsEnabled ? botsSubpageOf(page) : undefined;
  const choose = (next: SettingsPage): void => {
    if (worktreeDeleting && next !== page) return;
    setChosen(next);
    setHostView({ kind: "list" });
    setSelectedAgent(undefined);
    onPageChange?.(next);
  };

  // Wait for the first Bot snapshot before discarding a remembered Bot page.
  useEffect(() => {
    if (requestedPage !== page && (!isBotSettingsPage(requestedPage) || !botsEnabled || (botSettings.loaded && !botSettings.error))) {
      setChosen(page);
      onPageChange?.(page);
    }
  }, [requestedPage, page, botsEnabled, botSettings.loaded, botSettings.error, onPageChange]);

  const [query, setQuery] = useState("");
  const hits = useMemo<SettingsSearchHit[]>(() => {
    const needle = query.trim().toLocaleLowerCase();
    const staticHits = searchSettings(query, offered, language);
    const botHits = visibleBotEntries.flatMap((entry) => {
      if (!needle || entry.label.toLocaleLowerCase().includes(needle)) return [{ page: entry.id as SettingsPage }];
      const term = entry.keywords.find((word) => word.toLocaleLowerCase().includes(needle));
      return term ? [{ page: entry.id as SettingsPage, term }] : [];
    });
    return [...staticHits, ...botHits];
  }, [query, offered, language, visibleBotEntries]);
  const searching = query.trim() !== "";

  const root = useRef<HTMLElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    root.current?.querySelector<HTMLElement>('.settings-screen__item[aria-current="page"]')
      ?.scrollIntoView?.({ block: "nearest" });
  }, [page, openRequest, searching, visibleBotEntries.length]);
  useEffect(() => {
    scroller.current?.scrollTo?.({ top: 0 });
  }, [page, hostView.kind, selectedAgent]);

  // Escape steps back (a search, a host's editor, a Bots subpage, an agent detail subpage) and then leaves; ⌘F searches. On the window, so
  // they work wherever the focus is; whatever handles a key first (a menu, a dialog) keeps it.
  const nestedDialog = (): HTMLElement | null => root.current?.querySelector<HTMLElement>('[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]') ?? null;
  useFocusScope(root, {
    kind: "modal",
    initialFocus: "first",
    allowCommandPalette: !worktreeDeleting,
    onEscape: () => {
      if (worktreeDeleting) return;
      if (document.activeElement === search.current && query) setQuery("");
      else if (page === "hosts" && hostView.kind !== "list") setHostView({ kind: "list" });
      else if (botsSubpage) choose("bots");
      else if (page === "agentLaunch" && selectedAgent) setSelectedAgent(undefined);
      else onClose();
    },
  });
  useEffect(() => {
    const listener = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "f") {
        if (nestedDialog()) return;
        event.preventDefault();
        search.current?.focus();
        search.current?.select();
      }
    };
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);

  const botEntry = visibleBotEntries.find((entry) => entry.id === page);
  const staticPage: StaticSettingsPage | undefined = botEntry ? undefined : isBotsSubpage(page) ? "bots" : (page as StaticSettingsPage);
  const info = botEntry ? { label: botEntry.label, hint: t.botHint } : settingsPageInfo(staticPage!)[language];
  const groupLabel = botEntry ? t.bots : settingsGroups.find((group) => group.pages.includes(staticPage!))?.label[language];
  const editingHost = hostView.kind === "edit" ? hosts?.hosts.find((snapshot) => snapshot.host.id === hostView.hostId)?.host : undefined;
  const hostCrumb = page === "hosts" && hostView.kind !== "list" ? (hostView.kind === "new" ? t.newHost : editingHost?.displayName) : undefined;
  const botsCrumb = botsSubpage ? botsSubpageInfo(botsSubpage)[language].label : undefined;
  const agentCrumb = page === "agentLaunch" && selectedAgent ? (terminalAgentLabel(selectedAgent) ?? selectedAgent) : undefined;

  let content: ReactNode;
  switch (page) {
    case "floatingWorkspace":
      content = <FloatingWorkspaceSettingsPage language={language} invoke={invoke} />;
      break;
    case "profile":
      content = (
        <ProfileSettingsPage
          language={language}
          value={value}
          onChange={onChange}
          onOpenProviderAccounts={offered.has("providerAccounts") ? () => choose("providerAccounts") : undefined}
        />
      );
      break;
    case "appearance":
      content = <AppearancePage language={language} value={value} onChange={onChange} onLanguageChange={onLanguageChange} />;
      break;
    case "chat": {
      const localHost = hosts?.hosts.find((snapshot) => isLocalHost(snapshot.host, window.moshi?.localUser))?.host.id;
      content = <ChatSettingsPage language={language} localHostId={localHost} onOpenAgents={() => choose("agentLaunch")} invoke={invoke} />;
      break;
    }
    case "sidebar":
      content = <SidebarPage language={language} value={value} onChange={onChange} />;
      break;
    case "terminal":
      content = <TerminalPage language={language} value={value} onChange={onChange} skinName={skinName} />;
      break;
    case "codeEditor":
      content = <CodeEditorSettingsPage language={language} invoke={invoke} />;
      break;
    case "notifications":
      content = <NotificationsPage language={language} value={value} onChange={onChange} />;
      break;
    case "shortcuts":
      content = <ShortcutsPage language={language} value={value} onChange={(next) => onChange({ ...value, ...next })} />;
      break;
    case "plugins": {
      const pluginKey = chosen === "voice" ? VOICE_ASSISTANT_PLUGIN_KEY : initialPluginKey;
      content = plugins ? (
        <PluginsSettingsPage
          key={`${openRequest ?? 0}:${pluginKey ?? ""}`}
          language={language}
          plugins={[...plugins.list]}
          hosts={plugins.hosts}
          onChange={plugins.onChange}
          onOpenSkinStudio={onOpenSkinStudio}
          onOpenVoice={onOpenVoice}
          initialSelectedKey={pluginKey}
          enableThirdPartyInstall={bridged}
          {...(invoke ? { invoke } : {})}
        />
      ) : null;
      break;
    }
    case "knowledge":
      content = plugins ? <KnowledgePage language={language} plugins={plugins.list} hosts={plugins.hosts} onChange={plugins.onChange} onOpenPanel={plugins.onOpenPanel} /> : null;
      break;
    case "hosts":
      content = hosts ? <SshHostsPage language={language} data={hosts} view={hostView} onView={setHostView} invoke={invoke} runtimeProfile={runtimeProfile} /> : null;
      break;
    case "automation":
      content = automationClient ? <AutomationSettingsPage language={language} client={automationClient} plugins={plugins?.list} onPluginsChange={plugins?.onChange} onOpenConversation={onOpenBotConversation} /> : null;
      break;
    case "phone": {
      const derivedProjects: MobilePairingProjectOption[] = [];
      if (!mobileProjects && hosts) {
        const seen = new Set<string>();
        const localUser = window.moshi?.localUser;
        for (const item of hosts.hosts) {
          const itemHostId = (item.host?.id ?? (item as { id?: string }).id ?? "").trim();
          const isLocal = item.host
            ? localUser
              ? isLocalHost(item.host, localUser)
              : ["localhost", "127.0.0.1", "::1", "[::1]"].includes((item.host.address ?? "").trim().toLowerCase()) &&
                (item.host.sshPort === undefined || item.host.sshPort === 22)
            : false;
          const hostName = item.host?.displayName?.trim() || item.host?.address?.trim() || itemHostId;
          for (const session of item.sessions) {
            const cwd = session.cwd?.trim();
            if (!cwd || cwd === "~") continue;
            const hostId = itemHostId || session.hostId?.trim() || "";
            const scopedId = hostId ? `${hostId}::${cwd}` : cwd;
            if (seen.has(scopedId)) continue;
            seen.add(scopedId);
            const baseLabel = cwd.split("/").filter(Boolean).pop() || cwd;
            const label = !isLocal && hostName ? `${baseLabel} (${hostName})` : baseLabel;
            const hostLabel = !isLocal && hostName ? `SSH: ${hostName}` : undefined;
            derivedProjects.push({
              id: scopedId,
              label,
              path: cwd,
              ...(hostLabel ? { hostLabel } : {}),
            });
          }
        }
      }
      content = (
        <PhoneSettingsPage
          language={language}
          invoke={invoke}
          availableProjects={mobileProjects ?? derivedProjects}
        />
      );
      break;
    }
    case "stats":
      content = (
        <>
          <StatsSettingsPage language={language} invoke={invoke} rateLimits={rateLimits} onRefreshRateLimits={onRefreshRateLimits} />
          <DiagnosticsSection language={language} invoke={invoke} />
        </>
      );
      break;
    case "git":
      content = <GitSettingsPage language={language} invoke={invoke} />;
      break;
    case "agents":
      content = (
        <>
          {renderCorePage?.("agents")}
          <OutsideAgentsOAuthSection language={language} invoke={invoke} />
        </>
      );
      break;
    case "agentLaunch": {
      const defaultWorkspaceRoot =
        mobileProjects?.[0]?.path ??
        hosts?.hosts.flatMap((item) => item.sessions).find((session) => session.cwd && session.cwd.trim() !== "~")?.cwd?.trim() ??
        "";
      content = (
        <>
          <AgentLaunchSettingsPage
            language={language}
            selectedAgent={selectedAgent}
            onSelectAgent={setSelectedAgent}
            {...(onInstallAgent ? { onInstallAgent } : {})}
            {...(invoke ? { invoke } : {})}
          />
          {!selectedAgent ? (
            <>
              <CustomAgentsSection language={language} invoke={invoke} />
              <SandboxSettingsSection language={language} invoke={invoke} defaultWorkspaceRoot={defaultWorkspaceRoot} />
            </>
          ) : null}
        </>
      );
      break;
    }
    case "providerAccounts":
      content = (
        <ProviderAccountsSettingsPage
          language={language}
          modelSection={renderCorePage?.("models")}
          {...(invoke ? { invoke } : {})}
        />
      );
      break;
    case "search":
      content = <SessionSearchSettingsPage language={language} invoke={invoke} onOpenSearch={onOpenSessionSearch} />;
      break;
    case "bots":
    case "bots:progress":
    case "bots:runtime":
    case "bots:connectors":
    case "bots:connector:slack":
    case "bots:connector:discord":
    case "bots:connector:linear":
    case "bots:connector:github":
    case "bots:connector:gitlab":
    case "bots:connector:webhooks":
      content = (
        <BotsSettingsPage
          language={language}
          botsEnabled={botsEnabled}
          onBotsEnabledChange={(next) => onChange({ ...value, botsEnabled: next })}
          bots={botSettings.bots}
          botsLoaded={botSettings.loaded}
          botsError={botSettings.error}
          onSelectBot={(botId) => choose(botSettingsPageId(botId) as SettingsPage)}
          initialSubpage={botsSubpage}
          onSubpageChange={(subpage) => choose(subpage ? `bots:${subpage}` : "bots")}
          client={automationClient}
          renderCorePage={renderCorePage}
          {...(invoke ? { invoke } : {})}
        />
      );
      break;
    case "updates":
      content = (
        <>
          {renderUpdatesPage?.()}
          {bridged ? <DiagnosticsSection language={language} invoke={invoke} /> : null}
        </>
      );
      break;
    case "worktrees":
      content = (
        <WorktreeCleanupSettingsPage
          language={language}
          worktreeDrivenMode={value.worktreeDrivenMode}
          onWorktreeDrivenModeChange={(worktreeDrivenMode) => onChange({ ...value, worktreeDrivenMode })}
          onBusyChange={setWorktreeDeleting}
          {...(invoke ? { invoke } : {})}
          {...(onOpenWorktreeCleanup ? { onOpen: onOpenWorktreeCleanup } : {})}
          {...(worktreeCleanup?.sessionCwds ? { sessionCwds: worktreeCleanup.sessionCwds } : {})}
          {...(worktreeCleanup?.onOpenDirectory ? { onOpenDirectory: worktreeCleanup.onOpenDirectory } : {})}
          {...(worktreeCleanup?.onRemoved ? { onRemoved: worktreeCleanup.onRemoved } : {})}
        />
      );
      break;
    default:
      // Every Core page is the same panel in the same place, so its unsaved draft survives turning pages.
      content = botEntry ? botEntry.render() : renderCorePage?.(page as CoreSettingsPage);
  }

  return (
    <section
      className="settings-screen"
      role="dialog"
      aria-modal="true"
      aria-label={t.title}
      data-no-swipe-navigation=""
      tabIndex={-1}
      ref={root}
    >
      <nav className="settings-screen__nav" aria-label={t.pages}>
        <div className="settings-screen__titlebar" />
        <button type="button" className="settings-screen__back" disabled={worktreeDeleting} onClick={onClose}>
          <SettingsIcon name="back" />{t.back}
        </button>
        <RuntimeProfileBadge profile={runtimeProfile} language={language} />
        <label className="settings-screen__search">
          <SettingsIcon name="search" />
          <input
            ref={search}
            type="search"
            value={query}
            placeholder={t.search}
            aria-label={t.search}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.nativeEvent.isComposing || !hits[0]) return;
              event.preventDefault();
              choose(hits[0].page);
            }}
          />
          <span className="settings-screen__keys" aria-hidden="true"><kbd>⌘</kbd><kbd>F</kbd></span>
        </label>
        <div className="settings-screen__groups">
          {settingsGroups.map((group) => {
            const items = group.pages.filter((id) => offered.has(id) && (!searching || hits.some((hit) => hit.page === id || (id === "bots" && isBotsSubpage(hit.page)))));
            if (!items.length) return null;
            return (
              <div key={group.id} className="settings-screen__group" role="group" aria-label={group.label[language]}>
                <h2>{group.label[language]}</h2>
                {items.map((id) => {
                  const item = settingsPageInfo(id);
                  const hit = hits.find((entry) => entry.page === id || (id === "bots" && isBotsSubpage(entry.page)));
                  const term = hit?.term;
                  const active = page === id || (id === "bots" && isBotsSubpage(page));
                  const target: SettingsPage = searching && hit ? hit.page : id;
                  return (
                    <button key={id} type="button" className={`settings-screen__item${active ? " active" : ""}`} aria-current={active ? "page" : undefined} disabled={worktreeDeleting && !active}
                      onPointerEnter={tabPreloads[id]} onFocus={tabPreloads[id]} onClick={() => choose(target)}>
                      <SettingsIcon name={item.icon} />
                      <span className="settings-screen__item-label">
                        {item[language].label}
                        {searching && term ? <small>{t.match(term)}</small> : null}
                      </span>
                      {item.badge ? <span className="settings-screen__badge">{item.badge[language]}</span> : null}
                      {id === "hosts" && hosts?.hosts.length ? <span className="settings-screen__count">{hosts.hosts.length}</span> : null}
                    </button>
                  );
                })}
              </div>
            );
          })}
          {visibleBotEntries.some((entry) => hits.some((hit) => hit.page === entry.id)) ? (
            <div className="settings-screen__group" role="group" aria-label={t.bots}>
              <h2>{t.bots}</h2>
              {visibleBotEntries.filter((entry) => hits.some((hit) => hit.page === entry.id)).map((entry) => {
                const term = hits.find((hit) => hit.page === entry.id)?.term;
                return <button key={entry.id} type="button" className={`settings-screen__item${page === entry.id ? " active" : ""}`} aria-current={page === entry.id ? "page" : undefined} disabled={worktreeDeleting && page !== entry.id} onClick={() => choose(entry.id as SettingsPage)}>
                  {entry.avatar}<span className="settings-screen__item-label">{entry.label}{searching && term ? <small>{t.match(term)}</small> : null}</span>
                </button>;
              })}
            </div>
          ) : null}
          {automationClient && botsEnabled && (!botSettings.loaded || botSettings.error) ? <p className="settings-screen__empty" role="status">{botSettings.error ? t.botsError : t.botsLoading}</p> : null}
          {searching && !hits.length ? <p className="settings-screen__empty">{t.noMatch}</p> : null}
        </div>
      </nav>

      <div className="settings-screen__content">
        <header className="settings-screen__crumb">
          <span>{t.title}</span>
          <span aria-hidden="true">/</span>
          {groupLabel ? <><span>{groupLabel}</span><span aria-hidden="true">/</span></> : null}
          {hostCrumb ? (
            <>
              <button type="button" onClick={() => setHostView({ kind: "list" })}>{info.label}</button>
              <span aria-hidden="true">/</span>
              <b aria-current="page">{hostCrumb}</b>
            </>
          ) : botsCrumb ? (
            <>
              <button type="button" onClick={() => choose("bots")}>{info.label}</button>
              <span aria-hidden="true">/</span>
              <b aria-current="page">{botsCrumb}</b>
            </>
          ) : agentCrumb ? (
            <>
              <button type="button" onClick={() => setSelectedAgent(undefined)}>{info.label}</button>
              <span aria-hidden="true">/</span>
              <b aria-current="page">{agentCrumb}</b>
            </>
          ) : <b aria-current="page">{info.label}</b>}
        </header>
        <div className="settings-screen__scroll" ref={scroller}>
          <div className="settings-screen__inner">
            {page === "hosts" || (page === "agentLaunch" && selectedAgent) ? null : (
              <div className="settings-page-title">
                <div>
                  <h1>{info.label}</h1>
                  {info.hint ? <p>{info.hint}</p> : null}
                </div>
              </div>
            )}
            <div className="settings-screen__page">
              <PageBoundary key={page} language={language} label={info.label}>
                {content}
              </PageBoundary>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
