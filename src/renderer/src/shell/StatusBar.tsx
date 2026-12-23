import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { isBuiltinAgent, isTerminalAgentId, terminalAgent, terminalAgentIds, type TerminalAgentId } from "../../../shared/agent-catalog";
import type { HostSnapshot, Language } from "../../../shared/contracts";
import { hookChannels, type AgentHookStatus, type HostHookStatus } from "../../../shared/hook-contracts";
import { displayPercent, quotaSeverity, type QuotaDisplayMode, type RateLimitsSnapshot } from "../../../shared/rate-limits";
import { AgentGlyph, BookIcon, DatabaseIcon, PlugIcon, SyncIcon, TerminalIcon, WarnIcon } from "./icons";
import { hasDisplayableQuota, pickPrimaryWindow, readStoredDisplayMode, UsageQuotaPopover } from "./UsageQuotaPopover";
import { buildUsageFormatValues, renderUsageFormatTemplate } from "./usage-format-template";
import type { StatusBarVisibilitySettings } from "../display-settings";
import type { UpdateState } from "../../../shared/updater-contracts";
import { AgentCliUpdateStatusSegment, type AgentCliUpdatesController } from "../agent-cli-update";
import { AppUpdateStatusSegment } from "../updater/AppUpdateStatusSegment";
import { SkillUpdateStatusSegment } from "../bot/SkillUpdateStatusSegment";
import "./app-shell.css";

type Invoke = <T>(channel: string, payload?: unknown) => Promise<T>;

/** How long after a host first shows up online its hooks are probed (startup has enough to do). */
const FIRST_PROBE_DELAY_MS = 2_500;

/**
 * Each online host's Agent hook state (Claude Code, Codex), probed once when the host first comes
 * online and again on request. Probing runs a few read-only commands on the host over ssh.
 */
export function useHookStatuses(hosts: readonly HostSnapshot[], invoke: Invoke | undefined): {
  statuses: Readonly<Record<string, HostHookStatus>>;
  checking: boolean;
  recheck(): Promise<void>;
} {
  const [statuses, setStatuses] = useState<Record<string, HostHookStatus>>({});
  const statusesRef = useRef(statuses);
  statusesRef.current = statuses;
  const [checking, setChecking] = useState(false);
  const probed = useRef(new Set<string>());
  const hostsRef = useRef(hosts);
  hostsRef.current = hosts;
  const probe = useCallback(async (hostIds: readonly string[]): Promise<void> => {
    if (!invoke) return;
    await Promise.all(hostIds.map(async (hostId) => {
      try {
        const status = await invoke<HostHookStatus>(hookChannels.status, hostId);
        if (status && typeof status === "object") setStatuses((current) => ({ ...current, [hostId]: status }));
      } catch {
        // A host that cannot be probed right now keeps what was known; the host state shows why.
      }
    }));
  }, [invoke]);
  const onlineKey = hosts.filter((snapshot) => snapshot.runtimeState === "online").map((snapshot) => snapshot.host.id).join("\u0000");
  useEffect(() => {
    const fresh = onlineKey ? onlineKey.split("\u0000").filter((id) => !probed.current.has(id)) : [];
    if (!fresh.length) return;
    for (const id of fresh) probed.current.add(id);
    let fired = false;
    const timer = window.setTimeout(() => {
      fired = true;
      void probe(fresh);
    }, FIRST_PROBE_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
      // Hosts whose first probe had not run yet are probed with the next batch instead.
      if (!fired) for (const id of fresh) probed.current.delete(id);
    };
  }, [onlineKey, probe]);
  // A deleted host's state goes with it.
  const hostKey = hosts.map((snapshot) => snapshot.host.id).join("\u0000");
  useEffect(() => {
    const live = new Set(hostKey ? hostKey.split("\u0000") : []);
    // Asked only when there is something to drop: even an update that changes nothing renders the app.
    if (Object.keys(statusesRef.current).every((id) => live.has(id))) return;
    setStatuses((current) => Object.fromEntries(Object.entries(current).filter(([id]) => live.has(id))));
  }, [hostKey]);
  const recheck = useCallback(async (): Promise<void> => {
    setChecking(true);
    try {
      await probe(hostsRef.current.filter((snapshot) => snapshot.runtimeState === "online").map((snapshot) => snapshot.host.id));
    } finally {
      setChecking(false);
    }
  }, [probe]);
  return { statuses, checking, recheck };
}

type AgentKey = "claude" | "codex";

interface AgentSummary {
  /** ok: every host that has the agent reports through Moshi's hooks; partial: some do not; none: no host has it. */
  state: "ok" | "partial" | "none" | "unknown";
  lines: string[];
}

function agentLine(language: Language, host: string, status: AgentHookStatus): string {
  const zh = language === "zh-CN";
  if (!status.available) return zh ? `${host}：未安装` : `${host}: not installed`;
  if (!status.complete) return status.installedEvents.length
    ? zh ? `${host}：钩子不完整` : `${host}: hooks incomplete`
    : zh ? `${host}：未接入钩子` : `${host}: hooks not installed`;
  if (status.untrustedEvents.length) return zh ? `${host}：已接入，需在 Codex 中信任 ${status.untrustedEvents.length} 个钩子` : `${host}: installed; trust ${status.untrustedEvents.length} hooks in Codex`;
  return zh ? `${host}：已接入` : `${host}: connected`;
}

export function summarizeAgent(
  agent: AgentKey,
  hosts: readonly HostSnapshot[],
  statuses: Readonly<Record<string, HostHookStatus>>,
  language: Language,
): AgentSummary {
  const known = hosts.filter((snapshot) => statuses[snapshot.host.id]);
  if (!known.length) return { state: "unknown", lines: [] };
  const lines = known.map((snapshot) => agentLine(language, snapshot.host.displayName, statuses[snapshot.host.id][agent]));
  const present = known.filter((snapshot) => statuses[snapshot.host.id][agent].available);
  if (!present.length) return { state: "none", lines };
  const complete = present.every((snapshot) => statuses[snapshot.host.id][agent].complete);
  return { state: complete ? "ok" : "partial", lines };
}

/** Hosts whose installed hooks are older than this Moshi's, incomplete, or still to be trusted in Codex. */
export function outdatedHookHosts(
  hosts: readonly HostSnapshot[],
  statuses: Readonly<Record<string, HostHookStatus>>,
): HostSnapshot[] {
  return hosts.filter((snapshot) => {
    const status = statuses[snapshot.host.id];
    if (!status || !status.installed) return false;
    const partial = (agent: AgentHookStatus): boolean => agent.available && agent.installedEvents.length > 0 && !agent.complete;
    return !status.scriptCurrent || partial(status.claude) || partial(status.codex) || Boolean(status.antigravity && partial(status.antigravity)) || status.codex.untrustedEvents.length > 0;
  });
}

/** Hosts Moshi cannot reach: offline, or with an error from their last sync. */
export function unreachableHosts(hosts: readonly HostSnapshot[]): HostSnapshot[] {
  return hosts.filter((snapshot) => snapshot.runtimeState === "offline" || Boolean(snapshot.error));
}

const MAX_VISIBLE_STATUS_BAR_AGENTS = 5;
const statusBarCatalogOrder = new Map<TerminalAgentId, number>(terminalAgentIds.map((id, index) => [id, index]));

/** Short label shown on a status-bar chip or quota row. */
export function shortAgentName(id: TerminalAgentId): string {
  if (id === "claude") return "Claude";
  return terminalAgent(id).label;
}

export interface SelectStatusBarAgentsInput {
  installedAgents?: readonly TerminalAgentId[];
  defaultAgent?: TerminalAgentId;
  disabledAgents?: ReadonlySet<TerminalAgentId>;
  activeAgents?: readonly TerminalAgentId[];
  rateLimits?: RateLimitsSnapshot;
  visibility?: Pick<StatusBarVisibilitySettings, "claude" | "codex" | "otherAgents">;
}

/**
 * Dynamically chooses and orders the agents shown on the bottom-left status bar.
 * When live quota data is available (matching Orca), shows only visible providers with displayable
 * quotas sorted by highest utilization first so quota-less agents do not clutter the bar.
 * Falls back to visible built-ins (Claude / Codex) when no visible live quota has loaded yet.
 */
export function selectStatusBarAgents({
  installedAgents,
  defaultAgent,
  disabledAgents,
  activeAgents,
  rateLimits,
  visibility,
}: SelectStatusBarAgentsInput = {}): TerminalAgentId[] {
  const isDisabled = (id: TerminalAgentId): boolean => Boolean(disabledAgents?.has(id));
  const isVisible = (id: TerminalAgentId): boolean => {
    if (!visibility) return true;
    if (id === "claude") return visibility.claude;
    if (id === "codex") return visibility.codex;
    return visibility.otherAgents;
  };
  const liveQuotaProviders = (rateLimits?.providers ?? []).filter(
    (provider) =>
      hasDisplayableQuota(provider)
      && isTerminalAgentId(provider.provider)
      && !isDisabled(provider.provider)
      && isVisible(provider.provider),
  );

  if (liveQuotaProviders.length > 0) {
    const maxUsed = (windows: RateLimitsSnapshot["providers"][number]["windows"]): number => {
      let best = -1;
      for (const win of windows) {
        if (win.usedPercent > best) best = win.usedPercent;
      }
      return best;
    };
    return [...liveQuotaProviders]
      .sort((a, b) => {
        const diff = maxUsed(b.windows) - maxUsed(a.windows);
        if (diff !== 0) return diff;
        return (statusBarCatalogOrder.get(a.provider) ?? 999) - (statusBarCatalogOrder.get(b.provider) ?? 999);
      })
      .map((provider) => provider.provider);
  }

  const installedSet = new Set<TerminalAgentId>((installedAgents ?? []).filter(isTerminalAgentId));
  const activeSet = new Set<TerminalAgentId>((activeAgents ?? []).filter(isTerminalAgentId));
  const candidates = new Set<TerminalAgentId>();

  for (const builtin of ["claude", "codex"] as const) {
    if (isVisible(builtin) && (!isDisabled(builtin) || installedSet.has(builtin) || activeSet.has(builtin))) {
      candidates.add(builtin);
    }
  }
  if (defaultAgent && isTerminalAgentId(defaultAgent) && isVisible(defaultAgent) && !isDisabled(defaultAgent) && installedSet.has(defaultAgent)) {
    candidates.add(defaultAgent);
  }

  return [...candidates].sort((a, b) => (statusBarCatalogOrder.get(a) ?? 999) - (statusBarCatalogOrder.get(b) ?? 999));
}

export interface StatusBarProps {
  language: Language;
  hosts: readonly HostSnapshot[];
  hookStatuses: Readonly<Record<string, HostHookStatus>>;
  checking: boolean;
  syncing: boolean;
  onRecheck(): void;
  /** A host's settings, where its hooks and connection are fixed. */
  onOpenHost(hostId: string): void;
  onOpenHosts(): void;
  knowledge?: { title: string; lastRunAt?: string; lastError?: string; onOpen(): void };
  core: { ok: boolean; label: string };
  terminals: number;
  /** Aggregated installed catalog agents across online hosts. */
  installedAgents?: readonly TerminalAgentId[];
  defaultAgent?: TerminalAgentId;
  disabledAgents?: ReadonlySet<TerminalAgentId>;
  /** Agents currently running in open sessions. */
  activeAgents?: readonly TerminalAgentId[];
  rateLimits?: RateLimitsSnapshot;
  onRefreshRateLimits?: () => void;
  /** Opens 设置 › 统计和使用情况. */
  onOpenUsageStats?: () => void;
  /** Opens 设置 › Agents. */
  onOpenAgentsSettings?: () => void;
  /** Controlled percentage mode from Appearance settings. */
  usageDisplay?: QuotaDisplayMode;
  onUsageDisplayChange?: (mode: QuotaDisplayMode) => void;
  /** Optional Orca-style usage format template. */
  usageFormat?: string;
  /** Visibility flags for real StatusBar items. */
  visibility?: StatusBarVisibilitySettings;
  /** Agent CLI update state and actions for the StatusBar popover. */
  cliUpdates?: Pick<AgentCliUpdatesController, "snapshot" | "checkHost" | "runUpdate" | "runAll" | "openFailure">;
  /** Moshi Hub desktop application update state and dialog trigger. */
  appUpdate?: { state: UpdateState | null; onOpenDialog(): void };
  /** Show bundled Bot Skill conflict updates segment when enabled. */
  showSkillUpdates?: boolean;
}

const timeFormats = new Map<Language, Intl.DateTimeFormat>();
function clock(value: string, language: Language): string {
  let format = timeFormats.get(language);
  if (!format) {
    format = new Intl.DateTimeFormat(language, { hour: "2-digit", minute: "2-digit" });
    timeFormats.set(language, format);
  }
  return format.format(new Date(value));
}

/**
 * The bar across the bottom of the window. Left: installed/active agents with live quota chips and
 * the Orca-style usage popover, hook/network warnings and recheck. Right: the knowledge base's
 * collection, Bot Core, open terminals and connected hosts.
 */
export function StatusBar({
  language,
  hosts,
  hookStatuses,
  checking,
  syncing,
  onRecheck,
  onOpenHost,
  onOpenHosts,
  knowledge,
  core,
  terminals,
  installedAgents,
  defaultAgent,
  disabledAgents,
  activeAgents,
  rateLimits,
  onRefreshRateLimits,
  onOpenUsageStats,
  onOpenAgentsSettings,
  usageDisplay,
  onUsageDisplayChange,
  usageFormat,
  visibility,
  cliUpdates,
  appUpdate,
  showSkillUpdates,
}: StatusBarProps): React.JSX.Element {
  const zh = language === "zh-CN";
  const popoverId = useId();
  const agentsRef = useRef<HTMLDivElement | null>(null);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [localDisplayMode, setLocalDisplayMode] = useState<QuotaDisplayMode>(() => readStoredDisplayMode());
  const displayMode = usageDisplay ?? localDisplayMode;
  const setDisplayMode = (next: QuotaDisplayMode): void => {
    setLocalDisplayMode(next);
    onUsageDisplayChange?.(next);
  };

  const outdated = outdatedHookHosts(hosts, hookStatuses);
  const unreachable = unreachableHosts(hosts);
  const online = hosts.filter((snapshot) => snapshot.runtimeState === "online").length;

  const allAgents = useMemo(
    () => selectStatusBarAgents({ installedAgents, defaultAgent, disabledAgents, activeAgents, rateLimits, visibility }),
    [installedAgents, defaultAgent, disabledAgents, activeAgents, rateLimits, visibility],
  );
  const visibleAgents = allAgents.slice(0, MAX_VISIBLE_STATUS_BAR_AGENTS);
  const overflowAgents = allAgents.slice(MAX_VISIBLE_STATUS_BAR_AGENTS);

  const providerByAgent = useMemo(() => {
    const map = new Map<TerminalAgentId, RateLimitsSnapshot["providers"][number]>();
    for (const provider of rateLimits?.providers ?? []) {
      map.set(provider.provider, provider);
    }
    return map;
  }, [rateLimits]);

  const togglePopover = (): void => {
    setPopoverOpen((open) => !open);
  };

  const knowledgeLabel = !knowledge ? undefined
    : knowledge.lastError ? (zh ? "收集失败" : "Collection failed")
      : knowledge.lastRunAt ? (zh ? `收集于 ${clock(knowledge.lastRunAt, language)}` : `Collected ${clock(knowledge.lastRunAt, language)}`)
        : (zh ? "还没收集" : "Not collected yet");

  return (
    <>
      <footer className="status-bar" aria-label={zh ? "状态栏" : "Status bar"}>
        <div ref={agentsRef} className="status-bar__agents">
          {visibleAgents.map((agentId) => {
            const name = shortAgentName(agentId);
            const isBuiltin = isBuiltinAgent(agentId);
            const summary = isBuiltin ? summarizeAgent(agentId, hosts, hookStatuses, language) : undefined;
            const stateClass = summary ? `status-bar__agent--${summary.state}` : "status-bar__agent--ok";
            const title = summary
              ? (summary.lines.length
                ? `${name} ${zh ? "钩子" : "hooks"}\n${summary.lines.join("\n")}`
                : zh ? `${name}：还没检查主机上的钩子` : `${name}: hooks not checked yet`)
              : (zh ? `${name}：已在主机安装 · 点击查看使用量` : `${name}: installed on host · click to view usage`);

            const provider = providerByAgent.get(agentId);
            const primaryWindow = provider?.status === "ok" ? pickPrimaryWindow(provider.windows) : undefined;
            const pct = primaryWindow ? displayPercent(primaryWindow.usedPercent, displayMode) : undefined;
            const severity = primaryWindow ? quotaSeverity(primaryWindow.usedPercent) : undefined;
            const customLabel = usageFormat?.trim()
              ? renderUsageFormatTemplate(usageFormat.trim(), buildUsageFormatValues(name, provider, displayMode, Date.now(), language))
              : undefined;

            return (
              <button
                key={agentId}
                type="button"
                className={`status-bar__item status-bar__agent ${stateClass}${popoverOpen ? " status-bar__agent--active" : ""}`}
                title={title}
                aria-haspopup="dialog"
                aria-expanded={popoverOpen}
                aria-controls={popoverOpen ? popoverId : undefined}
                onClick={togglePopover}
              >
                <AgentGlyph agent={agentId} />
                {customLabel ? (
                  <span>{customLabel}</span>
                ) : (
                  <>
                    <span>{name}</span>
                    {pct !== undefined && severity ? (
                      <span className={`status-bar__quota-pill status-bar__quota-pill--${severity}`}>{pct}%</span>
                    ) : null}
                  </>
                )}
              </button>
            );
          })}
          {overflowAgents.length > 0 ? (
            <button
              type="button"
              className={`status-bar__item status-bar__agent status-bar__agent--more${popoverOpen ? " status-bar__agent--active" : ""}`}
              title={(zh ? "更多已安装代理：" : "More installed agents: ") + overflowAgents.map(shortAgentName).join(zh ? "、" : ", ")}
              aria-label={zh ? `另外 ${overflowAgents.length} 个代理` : `${overflowAgents.length} more agents`}
              aria-haspopup="dialog"
              aria-expanded={popoverOpen}
              aria-controls={popoverOpen ? popoverId : undefined}
              onClick={togglePopover}
            >
              +{overflowAgents.length}
            </button>
          ) : null}
        </div>
        {outdated.length ? (
          <button
            type="button"
            className="status-bar__item status-bar__item--warn"
            title={(zh ? "这些主机上的钩子要更新：" : "Hooks need updating on: ") + outdated.map((snapshot) => snapshot.host.displayName).join(zh ? "、" : ", ")}
            onClick={() => onOpenHost(outdated[0].host.id)}
          >
            <WarnIcon size={13} />
            {zh ? "钩子要更新" : "Hooks need update"}
          </button>
        ) : null}
        {unreachable.length ? (
          <button
            type="button"
            className="status-bar__item status-bar__item--warn"
            title={unreachable.map((snapshot) => `${snapshot.host.displayName}：${snapshot.error ?? (zh ? "主机离线" : "offline")}`).join("\n")}
            onClick={() => onOpenHost(unreachable[0].host.id)}
          >
            <WarnIcon size={13} />
            {zh ? "网络问题" : "Network problem"}
          </button>
        ) : null}
        <button
          type="button"
          className={`status-bar__item status-bar__icon${checking ? " status-bar__icon--spinning" : ""}`}
          aria-label={zh ? "重新检查主机和钩子" : "Recheck hosts and hooks"}
          title={zh ? "重新检查主机和钩子" : "Recheck hosts and hooks"}
          data-tooltip={zh ? "刷新主机状态" : "Refresh host status"}
          aria-busy={checking || undefined}
          disabled={checking}
          onClick={onRecheck}
        >
          <SyncIcon size={13} />
        </button>
        <span data-floating-workspace-status-slot />
        <span className="status-bar__spacer" />
        {cliUpdates ? <AgentCliUpdateStatusSegment language={language} {...cliUpdates} /> : null}
        {showSkillUpdates ? <SkillUpdateStatusSegment language={language} /> : null}
        {appUpdate ? <AppUpdateStatusSegment language={language} state={appUpdate.state} onOpenDialog={appUpdate.onOpenDialog} /> : null}
        {visibility?.knowledge !== false && knowledge && knowledgeLabel ? (
          <button
            type="button"
            className={`status-bar__item${knowledge.lastError ? " status-bar__item--warn" : ""}`}
            title={knowledge.lastError ? `${knowledge.title}：${knowledge.lastError}` : knowledge.title}
            onClick={knowledge.onOpen}
          >
            <BookIcon size={13} />
            {knowledgeLabel}
          </button>
        ) : null}
        {visibility?.knowledge !== false && knowledge ? <span className="status-bar__separator" aria-hidden="true" /> : null}
        {visibility?.core !== false ? (
          <span
            className={`status-bar__item status-bar__core${core.ok ? "" : " status-bar__core--error"}`}
            title={core.ok ? (zh ? "Bot 数据已保存到本机 ELO Core" : "Bot data is saved in ELO Core on this Mac") : core.label}
            role="status"
            aria-live="polite"
          >
            <DatabaseIcon size={13} />
            Core
            <i aria-hidden="true" />
          </span>
        ) : null}
        {visibility?.terminals !== false ? (
          <span
            className="status-bar__item"
            title={zh ? `打开的终端：${terminals}` : `Open terminals: ${terminals}`}
            aria-label={zh ? `打开的终端：${terminals}` : `Open terminals: ${terminals}`}
          >
            <TerminalIcon size={13} />
            {terminals}
          </span>
        ) : null}
        {visibility?.remoteHosts !== false ? (
          <button
            type="button"
            className="status-bar__item"
            title={zh ? `已连接 ${online} 台，共 ${hosts.length} 台主机${syncing ? "；正在同步" : ""}` : `${online} of ${hosts.length} hosts connected${syncing ? "; syncing" : ""}`}
            onClick={onOpenHosts}
          >
            <PlugIcon size={13} />
            {zh ? `${online} 个主机` : `${online} ${online === 1 ? "host" : "hosts"}`}
            {syncing ? <i className="status-bar__pulse" aria-hidden="true" /> : null}
          </button>
        ) : null}
      </footer>
      {popoverOpen ? (
        <UsageQuotaPopover
          id={popoverId}
          language={language}
          rateLimits={rateLimits}
          disabledAgents={disabledAgents}
          hosts={hosts}
          hookStatuses={hookStatuses}
          displayMode={displayMode}
          onDisplayModeChange={setDisplayMode}
          onRefresh={onRefreshRateLimits}
          onOpenUsageStats={onOpenUsageStats}
          onOpenAgentsSettings={onOpenAgentsSettings}
          onOpenHost={onOpenHost}
          onClose={() => setPopoverOpen(false)}
          triggerRef={agentsRef}
        />
      ) : null}
    </>
  );
}
