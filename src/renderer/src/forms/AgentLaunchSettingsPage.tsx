// 设置 › Agent Client: Orca-aligned overview (how agents open, global default permissions,
// compact Installed / Available agent rows with inline Chat/CLI switch, direct Install drawer,
// enable toggle, overflow menu) and per-agent detail subpage.
//
// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { useEffect, useMemo, useRef, useState } from "react";
import { isStructuredChatAgentId, terminalAgent, terminalAgents, type TerminalAgentId, type TerminalAgentSpec } from "../../../shared/agent-catalog";
import {
  agentCatalogChannels,
  formatEnv,
  isAgentModelId,
  normalizeAgentLaunchDefaults,
  parseCommandOverride,
  parseEnv,
  parseExtraArgs,
  type AgentDetection,
  type AgentLaunchDefault,
  type AgentLaunchDefaults,
} from "../../../shared/agent-launch-defaults";
import { botChannels, type BrainModelOption } from "../../../shared/bot-contracts";
import { ipcChannels, type AppSnapshot, type HostRecord, type Language, type NewSessionPermission } from "../../../shared/contracts";
import {
  acceptLaunchDefaults, detectionState, getCachedAgentDetection, getCachedModelOptions, loadAgentDetection, loadModelOptions, loadLaunchDefaults,
  subscribeAgentDetection, subscribeModelOptions, type DetectionState,
} from "../lib/model-catalog-store";
import { agentDefaultSurface, setAgentSurface, useChatSettings, type ChatAgent } from "../chat/chat-settings";
import { AgentGlyph, ChevronIcon, MoreIcon, SearchIcon, SyncIcon } from "../shell/icons";
import { AgentDetailSubpage, type AgentTextField } from "./AgentDetailSubpage";
import { AgentOpenModeCards } from "./AgentOpenModeCards";
import {
  AgentCliUpdateFailedDialog,
  AgentCliUpdateInlineButton,
  copyAgentCliUpdateCommand,
  useAgentCliUpdates,
} from "../agent-cli-update";
import "./agent-launch-settings.css";

type Invoke = <T>(channel: string, payload?: unknown) => Promise<T>;
const bridgeInvoke: Invoke = async (channel, payload) => window.moshi.invoke(channel, payload);
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "");

export interface AgentLaunchSettingsPageProps {
  language: Language;
  invoke?: Invoke;
  /** Controlled subpage selection driven by SettingsWindow breadcrumb; falls back to internal state when omitted. */
  selectedAgent?: TerminalAgentId;
  onSelectAgent?(agent: TerminalAgentId | undefined): void;
  onInstallAgent?(input: { hostId: string; agent: TerminalAgentSpec }): Promise<void>;
}

const copy = {
  "zh-CN": {
    loading: "正在读取…",
    newAgents: "新智能体",
    newAgentsHint: "新建会话时新 Agent Client 的默认设置",
    permission: "权限",
    globalPermissionHint: "每个智能体无需询问即可执行的操作。你可以在下方为单个智能体单独设置。",
    globalFullWarning: "完全访问会跳过支持该模式的 Agent 的工具确认（如 Claude 的 --dangerously-skip-permissions），且作用于本机与远程新会话；不支持该模式的 Agent 会沿用自身默认。",
    globalPermissionOptions: {
      "": "各智能体自己的设置",
      "read-only": "只读",
      auto: "Auto",
      full: "完全访问",
    } as Record<"" | Exclude<NewSessionPermission, "default">, string>,
    host: "检测主机",
    refresh: "刷新",
    checking: "正在检测…",
    unknown: "检测状态未知",
    installed: "已安装",
    available: "可安装",
    detectedBadge: (count: number) => `${count} 已检测`,
    availableBadge: (count: number) => `${count} 可安装`,
    agentsBadge: (count: number) => `${count} 个 Agent Client`,
    empty: "没有检测到 Agent",
    noHosts: "没有可检测的主机",
    localHostFallback: "本机",
    search: "搜索 Agent",
    noMatch: "没有匹配的 Agent",
    defaultBadge: "默认",
    customized: "已自定义",
    enabled: "启用",
    openMode: "默认打开方式",
    chat: "聊天",
    cli: "CLI",
    install: "安装",
    installGuide: "安装指南",
    guideShort: "安装指南",
    installTarget: (hostName: string) => `将在 ${hostName} 上安装`,
    installInTerminal: "在终端自动安装",
    installingInTerminal: "正在启动终端…",
    copyCommand: "复制命令",
    copied: "已复制",
    moreActions: "更多操作",
    configure: "配置",
    makeDefault: "设为默认",
    clearDefault: "取消默认",
    copyInstallCommand: "复制安装命令",
    guide: "安装说明",
    reset: "恢复默认",
    copyFailed: "复制失败，请手动复制命令。",
    badCommand: "请填写有效的启动命令，路径带空格时加引号。",
    badModel: "模型 ID 只能用字母、数字和 . _ : / @ -",
    saveFailed: "保存失败：",
  },
  en: {
    loading: "Reading…",
    newAgents: "New agents",
    newAgentsHint: "Default settings for new Agent Clients",
    permission: "Permissions",
    globalPermissionHint: "What each agent can do without asking. You can override this per agent below.",
    globalFullWarning: "Full access skips tool confirmations for Agents that support it (such as Claude's --dangerously-skip-permissions) across local and remote new sessions; Agents without support keep their own default.",
    globalPermissionOptions: {
      "": "Each agent's own setting",
      "read-only": "Read only",
      auto: "Auto",
      full: "Full access",
    } as Record<"" | Exclude<NewSessionPermission, "default">, string>,
    host: "Detection host",
    refresh: "Refresh",
    checking: "Checking…",
    unknown: "Detection unknown",
    installed: "Installed",
    available: "Available to install",
    detectedBadge: (count: number) => `${count} detected`,
    availableBadge: (count: number) => `${count} available`,
    agentsBadge: (count: number) => `${count} Agent Clients`,
    empty: "No Agents detected",
    noHosts: "No hosts to check",
    localHostFallback: "this Mac",
    search: "Search Agents",
    noMatch: "No matching Agent",
    defaultBadge: "Default",
    customized: "Customized",
    enabled: "Enabled",
    openMode: "Default open mode",
    chat: "Chat",
    cli: "CLI",
    install: "Install",
    installGuide: "Install guide",
    guideShort: "Guide",
    installTarget: (hostName: string) => `Install on ${hostName}`,
    installInTerminal: "Install in terminal",
    installingInTerminal: "Opening terminal…",
    copyCommand: "Copy command",
    copied: "Copied",
    moreActions: "More actions",
    configure: "Configure",
    makeDefault: "Set as default",
    clearDefault: "Clear default",
    copyInstallCommand: "Copy install command",
    guide: "Installation guide",
    reset: "Reset",
    copyFailed: "Copy failed. Select and copy the command.",
    badCommand: "Enter a valid launch command; quote paths with spaces.",
    badModel: "A model id may use letters, digits and . _ : / @ - only",
    saveFailed: "Could not save: ",
  },
} as const;

const SUMMARY_FIELDS = ["commandOverride", "enabled", "model", "effort", "permission", "extraArgs", "env"] as const;
const GLOBAL_PERMISSION_VALUES = ["", "read-only", "auto", "full"] as const;

function isChatAgentId(id: TerminalAgentId): id is ChatAgent {
  return isStructuredChatAgentId(id);
}

function hasCustomLaunchSettings(entry: AgentLaunchDefault | undefined): boolean {
  if (!entry) return false;
  return Boolean(entry.commandOverride || entry.model || entry.effort || entry.permission || entry.extraArgs || entry.env);
}

export function AgentLaunchSettingsPage(props: AgentLaunchSettingsPageProps): React.JSX.Element {
  const { language, invoke = bridgeInvoke, onSelectAgent, onInstallAgent } = props;
  const isControlled = Object.prototype.hasOwnProperty.call(props, "selectedAgent");
  const t = copy[language];
  const chat = useChatSettings();
  const cliUpdates = useAgentCliUpdates({ invoke });

  const [defaults, setDefaults] = useState<AgentLaunchDefaults>();
  const bridge = invoke === bridgeInvoke ? window.moshi : undefined;
  const [models, setModels] = useState<BrainModelOption[]>(() => getCachedModelOptions(bridge) ?? []);
  const [hosts, setHosts] = useState<HostRecord[]>([]);
  const [hostId, setHostId] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [detection, setDetection] = useState<DetectionState>();
  const [customModels, setCustomModels] = useState<Partial<Record<TerminalAgentId, boolean>>>({});
  const [query, setQuery] = useState("");
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [saveError, setSaveError] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const [internalSelected, setInternalSelected] = useState<TerminalAgentId | undefined>(undefined);
  const [openMenu, setOpenMenu] = useState<TerminalAgentId | undefined>(undefined);
  const [installAgentId, setInstallAgentId] = useState<TerminalAgentId | undefined>(undefined);
  const [installingAgentId, setInstallingAgentId] = useState<TerminalAgentId | undefined>(undefined);
  const [copiedAgentId, setCopiedAgentId] = useState<TerminalAgentId | undefined>(undefined);

  const listRef = useRef<HTMLDivElement>(null);
  const menuAnchorRef = useRef<HTMLDivElement | null>(null);
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const installTriggerRef = useRef<HTMLButtonElement | null>(null);
  const copyTimerRef = useRef<number | undefined>(undefined);

  const activeAgentId = isControlled ? props.selectedAgent : internalSelected;
  const selectAgent = (next: TerminalAgentId | undefined): void => {
    setOpenMenu(undefined);
    setInstallAgentId(undefined);
    setActionError(undefined);
    if (!isControlled) setInternalSelected(next);
    onSelectAgent?.(next);
  };

  /**
   * What the user last asked for, ahead of any save still on its way: each change is built on it,
   * so a change made while an earlier save is pending keeps that earlier change.
   */
  const intended = useRef<AgentLaunchDefaults | undefined>(undefined);
  /** Counts saves; only the answer to the latest one may replace what the page shows. */
  const revision = useRef(0);
  const show = (value: AgentLaunchDefaults): void => {
    intended.current = value;
    setDefaults(value);
  };

  useEffect(() => {
    let current = true;
    void Promise.resolve().then(() => bridge ? loadLaunchDefaults(bridge) : invoke<AgentLaunchDefaults>(agentCatalogChannels.defaultsGet)).then(
      // A save made before the page finished reading wins over what was read.
      (value) => { if (current && revision.current === 0) show(normalizeAgentLaunchDefaults(value)); },
      (reason) => { if (current && revision.current === 0) { show({ agents: {} }); setSaveError(errorText(reason)); } },
    );
    void invoke<AppSnapshot>(ipcChannels.snapshotGet).then((snapshot) => {
      if (!current) return;
      const entries = snapshot?.hosts?.map((entry) => entry.host) ?? [];
      setHosts(entries);
      setHostId((previous) => entries.some((entry) => entry.id === previous) ? previous : entries[0]?.id ?? "");
    }).catch(() => undefined);
    // Claude and Codex use this Mac's local catalogs.
    const unsubscribe = bridge && subscribeModelOptions(bridge, setModels);
    void Promise.resolve().then(() => bridge ? loadModelOptions(bridge) : invoke<BrainModelOption[]>(botChannels.modelOptions)).then(
      (value) => { if (current && Array.isArray(value)) setModels(getCachedModelOptions(bridge) ?? value); },
      () => undefined,
    );
    return () => { current = false; unsubscribe?.(); };
  }, [bridge, invoke]);

  useEffect(() => {
    if (!hostId) return;
    let current = true;
    const cached = getCachedAgentDetection(bridge, hostId);
    setDetection((prev) => ({ hostId, loading: Boolean(refresh) || !cached,
      result: cached ?? (prev?.hostId === hostId ? prev.result : undefined) }));
    let pushed = false;
    const receive = (result: AgentDetection): void => {
      if (current && result?.hostId === hostId) setDetection((prev) => detectionState(prev, result));
    };
    const unsubscribe = bridge && subscribeAgentDetection(bridge, hostId, (result) => {
      pushed = true;
      receive(result);
    });
    const request = bridge ? loadAgentDetection(bridge, hostId, { refresh: Boolean(refresh) })
      : invoke<AgentDetection>(agentCatalogChannels.detect, { hostId, ...(refresh ? { refresh: true } : {}) });
    void request.then(
      (result) => { if (!pushed) receive(result); },
      (reason) => { if (!pushed) receive({ hostId, installed: [], checkedAt: "", error: errorText(reason) }); },
    );
    void cliUpdates.checkHost(hostId, refresh ? { force: true } : undefined);
    return () => { current = false; unsubscribe?.(); };
  }, [bridge, hostId, refresh, invoke, cliUpdates.checkHost]);

  useEffect(() => {
    if (!openMenu) return;
    const onPointerDown = (event: MouseEvent): void => {
      if (menuAnchorRef.current && event.target instanceof Node && menuAnchorRef.current.contains(event.target)) return;
      setOpenMenu(undefined);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        const trigger = menuTriggerRef.current;
        setOpenMenu(undefined);
        trigger?.focus();
        return;
      }
      if (event.key === "Tab") {
        setOpenMenu(undefined);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [openMenu]);

  useEffect(() => {
    if (!installAgentId || openMenu) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      const trigger = installTriggerRef.current;
      setInstallAgentId(undefined);
      trigger?.focus();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [installAgentId, openMenu]);

  useEffect(() => () => {
    if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
  }, []);

  const shown = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return needle
      ? terminalAgents.filter((agent) => agent.label.toLocaleLowerCase().includes(needle) || agent.id.includes(needle) || agent.launch[0].includes(needle))
      : terminalAgents;
  }, [query]);

  if (!defaults) return <p className="settings-hint">{t.loading}</p>;

  /**
   * Shows the change at once and saves it. What the main process kept (normalized) replaces the
   * page only while no later save was asked for: an older answer would undo the newer change, and
   * the newer save carries everything the user asked for anyway (saves reach the file in order).
   */
  const save = (next: AgentLaunchDefaults): void => {
    const mine = ++revision.current;
    show(next);
    setSaveError(undefined);
    const latest = (): boolean => mine === revision.current;
    void invoke<AgentLaunchDefaults>(agentCatalogChannels.defaultsSet, next).then(
      (saved) => {
        if (latest()) show(bridge ? acceptLaunchDefaults(bridge, saved ?? next) : normalizeAgentLaunchDefaults(saved ?? next));
      },
      (reason) => {
        if (!latest()) return;
        setSaveError(errorText(reason));
        // The page shows what is in force again: the main process kept the last saved defaults.
        void invoke<AgentLaunchDefaults>(agentCatalogChannels.defaultsGet).then(
          (value) => { if (latest()) show(bridge ? acceptLaunchDefaults(bridge, value) : normalizeAgentLaunchDefaults(value)); },
          () => undefined,
        );
      },
    );
  };

  const update = (agent: TerminalAgentId, patch: Partial<AgentLaunchDefault>): void => {
    const base = intended.current ?? defaults;
    const entry: AgentLaunchDefault = { ...base.agents[agent], ...patch };
    const hasGlobalPermission = Boolean(base.defaultPermission && base.defaultPermission !== "default");
    for (const key of SUMMARY_FIELDS) {
      const value = entry[key];
      if (
        value === undefined
        || value === ""
        || (key === "permission" && value === "default" && !hasGlobalPermission)
        || (key === "env" && !Object.keys(value as object).length)
      ) {
        delete entry[key];
      }
    }
    const agents = { ...base.agents };
    if (Object.keys(entry).length) agents[agent] = entry;
    else delete agents[agent];
    save({ ...base, agents, ...(patch.enabled === false && base.defaultAgent === agent ? { defaultAgent: undefined } : {}) });
  };

  const resetAgent = (agent: TerminalAgentId): void => {
    setDrafts((current) => Object.fromEntries(Object.entries(current).filter(([id]) => !id.startsWith(`${agent}:`))));
    setFieldErrors((current) => Object.fromEntries(Object.entries(current).filter(([id]) => !id.startsWith(`${agent}:`))));
    setCustomModels((current) => ({ ...current, [agent]: false }));
    const base = intended.current ?? defaults;
    const agents = { ...base.agents };
    delete agents[agent];
    save({ ...base, agents });
  };

  const keyOf = (agent: TerminalAgentId, field: AgentTextField): string => `${agent}:${field}`;
  const savedField = (agent: TerminalAgentId, field: AgentTextField): string => {
    const entry = (intended.current ?? defaults).agents[agent];
    return field === "env" ? formatEnv(entry?.env) : entry?.[field] ?? "";
  };
  const editField = (agent: TerminalAgentId, field: AgentTextField, text: string): void => {
    setDrafts((current) => ({ ...current, [keyOf(agent, field)]: text }));
  };
  const commitField = (agent: TerminalAgentId, field: AgentTextField): void => {
    const id = keyOf(agent, field);
    const text = drafts[id];
    if (text === undefined) return;
    try {
      const trimmed = text.trim();
      if (field === "model" && trimmed && !isAgentModelId(trimmed)) throw new Error(t.badModel);
      if (field === "commandOverride" && trimmed) {
        try { parseCommandOverride(trimmed); } catch { throw new Error(t.badCommand); }
      }
      if (field === "extraArgs" && trimmed) parseExtraArgs(trimmed);
      const patch: Partial<AgentLaunchDefault> = field === "env" ? { env: parseEnv(trimmed) } : { [field]: trimmed || undefined };
      setFieldErrors(({ [id]: _dropped, ...rest }) => rest);
      setDrafts(({ [id]: _dropped, ...rest }) => rest);
      if (trimmed !== savedField(agent, field)) update(agent, patch);
    } catch (reason) {
      setFieldErrors((current) => ({ ...current, [id]: errorText(reason) }));
    }
  };

  const copyInstallCommand = async (command: string): Promise<boolean> => {
    setActionError(undefined);
    try {
      await navigator.clipboard.writeText(command);
      return true;
    } catch {
      setActionError(t.copyFailed);
      return false;
    }
  };

  const openGuide = (agent: TerminalAgentSpec): void => {
    setActionError(undefined);
    void invoke(ipcChannels.externalOpen, { url: agent.homepage }).catch((reason) => setActionError(errorText(reason)));
  };

  const runInstallInTerminal = async (agent: TerminalAgentSpec, targetHostId = hostId): Promise<void> => {
    if (!onInstallAgent || !targetHostId || !agent.install) return;
    setActionError(undefined);
    setInstallingAgentId(agent.id);
    try {
      await onInstallAgent({ hostId: targetHostId, agent });
    } catch (reason) {
      setActionError(errorText(reason));
    } finally {
      setInstallingAgentId((current) => (current === agent.id ? undefined : current));
    }
  };

  const selectedHostName = hosts.find((entry) => entry.id === hostId)?.displayName ?? t.localHostFallback;
  const detectionReady = Boolean(detection?.hostId === hostId && detection.result && !detection.result.error);
  const selectedSpec = activeAgentId ? terminalAgent(activeAgentId) : undefined;

  if (selectedSpec) {
    const isInstalled = detectionReady ? detection!.result!.installed.includes(selectedSpec.id) : undefined;
    return (
      <div className="agent-launch-settings">
        {saveError ? <p className="settings-hint agent-launch-settings__error" role="alert">{t.saveFailed}{saveError}</p> : null}
        {actionError ? <p className="settings-hint agent-launch-settings__error" role="alert">{actionError}</p> : null}
        <AgentDetailSubpage
          language={language}
          agent={selectedSpec}
          defaults={defaults}
          globalPermission={defaults.defaultPermission}
          installed={isInstalled}
          hostId={hostId || undefined}
          hostName={selectedHostName}
          models={models}
          customModelOpen={Boolean(customModels[selectedSpec.id])}
          onToggleCustomModel={(open) => setCustomModels((current) => ({ ...current, [selectedSpec.id]: open }))}
          drafts={drafts}
          fieldErrors={fieldErrors}
          onEditField={(field, text) => editField(selectedSpec.id, field, text)}
          onCommitField={(field) => commitField(selectedSpec.id, field)}
          onUpdateAgent={(patch) => update(selectedSpec.id, patch)}
          onToggleDefault={() => {
            const base = intended.current ?? defaults;
            save({ ...base, defaultAgent: base.defaultAgent === selectedSpec.id ? undefined : selectedSpec.id });
          }}
          onResetAgent={() => resetAgent(selectedSpec.id)}
          onOpenGuide={() => openGuide(selectedSpec)}
          onCopyInstall={copyInstallCommand}
          onInstallAgent={onInstallAgent ? (input) => runInstallInTerminal(input.agent, input.hostId) : undefined}
          onBack={() => selectAgent(undefined)}
        />
      </div>
    );
  }

  const groups = detectionReady
    ? [
        {
          key: "installed",
          title: t.installed,
          agents: shown.filter((agent) => detection!.result!.installed.includes(agent.id)),
          badge: t.detectedBadge(shown.filter((agent) => detection!.result!.installed.includes(agent.id)).length),
        },
        {
          key: "available",
          title: t.available,
          agents: shown.filter((agent) => !detection!.result!.installed.includes(agent.id)),
          badge: t.availableBadge(shown.filter((agent) => !detection!.result!.installed.includes(agent.id)).length),
        },
      ]
    : [
        {
          key: "unknown",
          title: t.unknown,
          agents: shown,
          badge: t.agentsBadge(shown.length),
        },
      ];

  const globalPermissionValue: "" | Exclude<NewSessionPermission, "default"> =
    defaults.defaultPermission && defaults.defaultPermission !== "default" ? defaults.defaultPermission : "";

  return (
    <div className="agent-launch-settings">
      <AgentOpenModeCards
        language={language}
        onFocusList={() => listRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" })}
      />

      <section className="agent-launch-settings__section" aria-label={t.newAgents}>
        <div className="agent-launch-settings__section-head">
          <div>
            <h3 className="agent-launch-settings__section-title">{t.newAgents}</h3>
            <p className="settings-hint">{t.newAgentsHint}</p>
          </div>
        </div>
        <div className="settings-box">
          <div className="settings-row">
            <span>
              <strong>{t.permission}</strong>
              <small>{t.globalPermissionHint}</small>
            </span>
            <select
              aria-label={t.permission}
              value={globalPermissionValue}
              onChange={(event) => {
                const nextPermission = (event.target.value || undefined) as NewSessionPermission | undefined;
                const base = intended.current ?? defaults;
                save({ ...base, defaultPermission: nextPermission });
              }}
            >
              {GLOBAL_PERMISSION_VALUES.map((option) => (
                <option key={option || "each"} value={option}>
                  {t.globalPermissionOptions[option]}
                </option>
              ))}
            </select>
          </div>
          {defaults.defaultPermission === "full" ? (
            <div className="settings-row">
              <small className="agent-launch-settings__note" role="note">{t.globalFullWarning}</small>
            </div>
          ) : null}
        </div>
      </section>

      <div ref={listRef} className="agent-launch-settings__catalog">
        <div className="agent-launch-settings__toolbar">
          <label className="agent-launch-settings__host-select">
            <span className="agent-launch-settings__host-label">{t.host}</span>
            <select
              aria-label={t.host}
              value={hostId}
              onChange={(event) => {
                setHostId(event.target.value);
                setRefresh(0);
                setInstallAgentId(undefined);
              }}
            >
              {!hosts.length ? (
                <option value="">{t.noHosts}</option>
              ) : (
                hosts.map((host) => (
                  <option key={host.id} value={host.id}>{host.displayName}</option>
                ))
              )}
            </select>
          </label>

          <label className="settings-filter agent-launch-settings__search">
            <SearchIcon size={14} />
            <input
              type="search"
              aria-label={t.search}
              placeholder={t.search}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>

          <button
            type="button"
            className="settings-button settings-button--small"
            disabled={!hostId || (detection?.hostId === hostId && detection.loading)}
            onClick={() => {
              setRefresh((count) => count + 1);
              if (bridge) void loadModelOptions(bridge, { refresh: true }).catch(() => undefined);
            }}
          >
            <SyncIcon size={13} />
            <span>{t.refresh}</span>
          </button>
        </div>

        {detection?.hostId === hostId && detection.loading && !detection.result ? <p role="status" className="settings-hint">{t.checking}</p> : null}
        {detection?.hostId === hostId && detection.error ? <p role="alert" className="agent-launch-settings__error">{detection.error}</p> : null}
        {saveError ? <p className="settings-hint agent-launch-settings__error" role="alert">{t.saveFailed}{saveError}</p> : null}
        {actionError ? <p className="settings-hint agent-launch-settings__error" role="alert">{actionError}</p> : null}
        {shown.length === 0 ? <p className="settings-hint">{t.noMatch}</p> : null}

        {shown.length > 0 && groups.map((group) => (
          <section key={group.key} className="agent-launch-settings__group" role="region" aria-label={group.title}>
            <div className="agent-launch-settings__group-head">
              <h3 className="agent-launch-settings__heading">{group.title}</h3>
              <span className="settings-chip">{group.badge}</span>
            </div>
            {!group.agents.length ? (
              <p className="settings-hint">{t.empty}</p>
            ) : (
              <div className="settings-box agent-launch-settings__list">
                {group.agents.map((agent) => {
                  const entry = defaults.agents[agent.id];
                  const isDisabled = entry?.enabled === false;
                  const isDefault = defaults.defaultAgent === agent.id;
                  const customized = hasCustomLaunchSettings(entry);
                  const chatCapable = isChatAgentId(agent.id);
                  const surface = chatCapable ? agentDefaultSurface(agent.id, chat) : "cli";
                  const menuIsOpen = openMenu === agent.id;
                  const isAvailable = group.key === "available";
                  const installDrawerOpen = isAvailable && installAgentId === agent.id && Boolean(agent.install);

                  return (
                    <div
                      key={agent.id}
                      className={`agent-launch-settings__item${isAvailable ? " agent-launch-settings__item--available" : ""}${installDrawerOpen ? " agent-launch-settings__item--installing" : ""}`}
                    >
                      <div
                        className={`agent-launch-settings__row${isDisabled ? " agent-launch-settings__row--disabled" : ""}${isAvailable ? " agent-launch-settings__row--available" : ""}`}
                      >
                        <button
                          type="button"
                          className="agent-launch-settings__row-main"
                          onClick={() => selectAgent(agent.id)}
                        >
                          <AgentGlyph agent={agent.id} />
                          <span className="agent-launch-settings__row-info">
                            <span className="agent-launch-settings__row-name">
                              <strong>{agent.label}</strong>
                              {isDefault ? <span className="settings-chip settings-chip--ok">{t.defaultBadge}</span> : null}
                              {customized ? <span className="settings-chip">{t.customized}</span> : null}
                            </span>
                            <small className="agent-launch-settings__row-command mono">
                              {entry?.commandOverride ?? agent.launch.join(" ")}
                            </small>
                          </span>
                        </button>

                        <div className="agent-launch-settings__row-controls" onClick={(event) => event.stopPropagation()}>
                          {isAvailable ? (
                            agent.install ? (
                              <button
                                type="button"
                                ref={installDrawerOpen ? (node) => { installTriggerRef.current = node; } : undefined}
                                className={`settings-button settings-button--small agent-launch-settings__install-btn${installDrawerOpen ? " active" : ""}`}
                                aria-expanded={installDrawerOpen}
                                onClick={() => {
                                  setOpenMenu(undefined);
                                  setInstallAgentId((current) => current === agent.id ? undefined : agent.id);
                                }}
                              >
                                {t.install}
                              </button>
                            ) : (
                              <button
                                type="button"
                                className="settings-button settings-button--small settings-button--ghost agent-launch-settings__install-btn"
                                onClick={() => openGuide(agent)}
                              >
                                {t.installGuide}
                              </button>
                            )
                          ) : (
                            <>
                              {hostId ? (
                                <AgentCliUpdateInlineButton
                                  hostId={hostId}
                                  agent={agent.id}
                                  snapshot={cliUpdates.snapshot}
                                  language={language}
                                  onRun={(targetHostId, targetAgent, installId) => void cliUpdates.runUpdate(targetHostId, targetAgent, installId)}
                                  onCopy={copyAgentCliUpdateCommand}
                                  onOpenFailure={cliUpdates.openFailure}
                                />
                              ) : null}
                              {isChatAgentId(agent.id) ? (
                                <div
                                  className="settings-segmented agent-launch-settings__surface"
                                  role="radiogroup"
                                  aria-label={`${agent.label} · ${t.openMode}`}
                                >
                                  {(["chat", "cli"] as const).map((option) => (
                                    <button
                                      key={option}
                                      type="button"
                                      role="radio"
                                      aria-checked={surface === option}
                                      className={surface === option ? "active" : ""}
                                      onClick={() => setAgentSurface(agent.id as ChatAgent, option)}
                                    >
                                      {option === "chat" ? t.chat : t.cli}
                                    </button>
                                  ))}
                                </div>
                              ) : null}

                              <input
                                type="checkbox"
                                role="switch"
                                className="agent-launch-settings__switch"
                                aria-label={`${agent.label} · ${t.enabled}`}
                                checked={!isDisabled}
                                onChange={(event) => update(agent.id, { enabled: event.target.checked ? undefined : false })}
                              />
                            </>
                          )}

                          <div
                            className="settings-menu-anchor"
                            ref={menuIsOpen ? (node) => { menuAnchorRef.current = node; } : undefined}
                          >
                            <button
                              type="button"
                              ref={menuIsOpen ? (node) => { menuTriggerRef.current = node; } : undefined}
                              className={`settings-icon-button${menuIsOpen ? " active" : ""}`}
                              aria-label={`${agent.label} · ${t.moreActions}`}
                              aria-haspopup="menu"
                              aria-expanded={menuIsOpen}
                              onClick={() => setOpenMenu((current) => current === agent.id ? undefined : agent.id)}
                            >
                              <MoreIcon size={15} />
                            </button>

                            {menuIsOpen ? (
                              <div className="settings-menu" role="menu">
                                <button
                                  type="button"
                                  role="menuitem"
                                  disabled={isDisabled}
                                  onClick={() => {
                                    setOpenMenu(undefined);
                                    const base = intended.current ?? defaults;
                                    save({ ...base, defaultAgent: base.defaultAgent === agent.id ? undefined : agent.id });
                                  }}
                                >
                                  {isDefault ? t.clearDefault : t.makeDefault}
                                </button>
                                {agent.install ? (
                                  <button
                                    type="button"
                                    role="menuitem"
                                    onClick={() => {
                                      setOpenMenu(undefined);
                                      void copyInstallCommand(agent.install!);
                                    }}
                                  >
                                    {t.copyInstallCommand}
                                  </button>
                                ) : null}
                                <button
                                  type="button"
                                  role="menuitem"
                                  onClick={() => {
                                    setOpenMenu(undefined);
                                    openGuide(agent);
                                  }}
                                >
                                  {t.guide}
                                </button>
                                {entry ? (
                                  <>
                                    <hr />
                                    <button
                                      type="button"
                                      role="menuitem"
                                      className="danger"
                                      onClick={() => {
                                        setOpenMenu(undefined);
                                        resetAgent(agent.id);
                                      }}
                                    >
                                      {t.reset}
                                    </button>
                                  </>
                                ) : null}
                              </div>
                            ) : null}
                          </div>

                          <button
                            type="button"
                            className="settings-icon-button agent-launch-settings__chevron"
                            aria-label={`${agent.label} · ${t.configure}`}
                            onClick={() => selectAgent(agent.id)}
                          >
                            <ChevronIcon size={15} />
                          </button>
                        </div>
                      </div>

                      {installDrawerOpen && agent.install ? (
                        <div
                          className="agent-launch-settings__install-drawer"
                          role="region"
                          aria-label={`${agent.label} · ${t.install}`}
                        >
                          <div className="agent-launch-settings__install-drawer-head">
                            <span className="agent-launch-settings__install-target">
                              {t.installTarget(selectedHostName)}
                            </span>
                          </div>
                          <code className="agent-launch-settings__install mono">{agent.install}</code>
                          <div className="agent-launch-settings__install-drawer-actions">
                            {onInstallAgent && hostId ? (
                              <button
                                type="button"
                                className="settings-button settings-button--small settings-button--primary"
                                disabled={installingAgentId === agent.id}
                                onClick={() => void runInstallInTerminal(agent)}
                              >
                                {installingAgentId === agent.id ? t.installingInTerminal : t.installInTerminal}
                              </button>
                            ) : null}
                            <button
                              type="button"
                              className="settings-button settings-button--small"
                              onClick={() => {
                                void copyInstallCommand(agent.install!).then((ok) => {
                                  if (!ok) return;
                                  setCopiedAgentId(agent.id);
                                  if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
                                  copyTimerRef.current = window.setTimeout(
                                    () => setCopiedAgentId((current) => current === agent.id ? undefined : current),
                                    1600,
                                  );
                                });
                              }}
                            >
                              {copiedAgentId === agent.id ? t.copied : t.copyCommand}
                            </button>
                            <button
                              type="button"
                              className="settings-button settings-button--small settings-button--ghost"
                              onClick={() => openGuide(agent)}
                            >
                              {t.guideShort}
                            </button>
                          </div>
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        ))}
      </div>
      <AgentCliUpdateFailedDialog
        language={language}
        failure={cliUpdates.activeFailure}
        onRetry={(targetHostId, targetAgent, installId) => void cliUpdates.runUpdate(targetHostId, targetAgent, installId)}
        onClose={cliUpdates.closeFailure}
        onCopy={copyAgentCliUpdateCommand}
      />
    </div>
  );
}
