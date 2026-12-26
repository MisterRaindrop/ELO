import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { isBuiltinAgent, terminalAgent, terminalAgentIds, type TerminalAgentId } from "../../../shared/agent-catalog";
import type { HostSnapshot, Language } from "../../../shared/contracts";
import type { HostHookStatus } from "../../../shared/hook-contracts";
import {
  displayPercent,
  formatResetCountdown,
  formatUpdatedAgo,
  quotaSeverity,
  type ProviderQuotaSnapshot,
  type QuotaDensityMode,
  type QuotaDisplayMode,
  type QuotaWindow,
  type RateLimitsSnapshot,
} from "../../../shared/rate-limits";
import { AgentGlyph, ArrowUpDownIcon, ChevronIcon, SyncIcon, WarnIcon } from "./icons";
import { outdatedHookHosts, shortAgentName, summarizeAgent } from "./StatusBar";
import "./usage-quota.css";

const DISPLAY_MODE_STORAGE_KEY = "moshi.quota.displayMode";
const DENSITY_MODE_STORAGE_KEY = "moshi.quota.densityMode";
const FLYOUT_CLOSE_DELAY_MS = 160;

export function readStoredDisplayMode(): QuotaDisplayMode {
  try {
    const raw = window.localStorage.getItem(DISPLAY_MODE_STORAGE_KEY);
    return raw === "remaining" ? "remaining" : "used";
  } catch {
    return "used";
  }
}

export function writeStoredDisplayMode(mode: QuotaDisplayMode): void {
  try {
    window.localStorage.setItem(DISPLAY_MODE_STORAGE_KEY, mode);
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

export function readStoredDensityMode(): QuotaDensityMode {
  try {
    const raw = window.localStorage.getItem(DENSITY_MODE_STORAGE_KEY);
    return raw === "compact" ? "compact" : "detailed";
  } catch {
    return "detailed";
  }
}

export function writeStoredDensityMode(mode: QuotaDensityMode): void {
  try {
    window.localStorage.setItem(DENSITY_MODE_STORAGE_KEY, mode);
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

export function pickPrimaryWindow(windows: readonly QuotaWindow[]): QuotaWindow | undefined {
  if (!windows.length) return undefined;
  let primary = windows[0];
  for (let i = 1; i < windows.length; i += 1) {
    if (windows[i].usedPercent > primary.usedPercent) primary = windows[i];
  }
  return primary;
}

/**
 * Picks the soonest upcoming reset timestamp (matching Orca's `soonestResetLabel`):
 * a passed reset in a stale window never hides the next pending reset.
 */
export function pickNearestReset(windows: readonly QuotaWindow[], nowMs = Date.now()): string | undefined {
  let bestFutureIso: string | undefined;
  let bestFutureMs = Number.POSITIVE_INFINITY;
  let bestAnyIso: string | undefined;
  let bestAnyMs = Number.POSITIVE_INFINITY;

  for (const win of windows) {
    if (!win.resetsAt) continue;
    const ms = Date.parse(win.resetsAt);
    if (!Number.isFinite(ms)) continue;
    if (ms > nowMs && ms < bestFutureMs) {
      bestFutureMs = ms;
      bestFutureIso = win.resetsAt;
    }
    if (ms < bestAnyMs) {
      bestAnyMs = ms;
      bestAnyIso = win.resetsAt;
    }
  }
  return bestFutureIso ?? bestAnyIso;
}

/** Returns true only when a provider actually has displayable quota data (windows or unlimited/plan note). */
export function hasDisplayableQuota(snapshot: ProviderQuotaSnapshot): boolean {
  return snapshot.status === "ok" && (snapshot.windows.length > 0 || Boolean(snapshot.note || snapshot.noteEn));
}

interface PopoverProviderEntry {
  snapshot: ProviderQuotaSnapshot;
}

const catalogOrder = new Map<TerminalAgentId, number>(terminalAgentIds.map((id, index) => [id, index]));

function maxUsedPercent(snapshot: ProviderQuotaSnapshot): number {
  let best = -1;
  for (const win of snapshot.windows) {
    if (win.usedPercent > best) best = win.usedPercent;
  }
  return best;
}

function buildPopoverEntries(
  rateLimits: RateLimitsSnapshot | undefined,
  disabledAgents: ReadonlySet<TerminalAgentId> | undefined,
): PopoverProviderEntry[] {
  const entries: PopoverProviderEntry[] = [];
  for (const snapshot of rateLimits?.providers ?? []) {
    if (disabledAgents?.has(snapshot.provider)) continue;
    if (!hasDisplayableQuota(snapshot)) continue;
    entries.push({ snapshot });
  }

  // Match Orca's UsageRosterPanel ordering: highest used percentage first, then catalog order.
  return entries.sort((a, b) => {
    const usedDiff = maxUsedPercent(b.snapshot) - maxUsedPercent(a.snapshot);
    if (usedDiff !== 0) return usedDiff;
    return (catalogOrder.get(a.snapshot.provider) ?? 999) - (catalogOrder.get(b.snapshot.provider) ?? 999);
  });
}

function windowCompactLabel(window: QuotaWindow, zh: boolean): string {
  return zh ? window.label : (window.labelEn ?? window.label);
}

function windowDetailLabel(window: QuotaWindow, zh: boolean): string {
  return zh ? window.detailLabel : (window.detailLabelEn ?? window.detailLabel);
}

function providerNote(snapshot: ProviderQuotaSnapshot, zh: boolean): string | undefined {
  return zh ? (snapshot.note ?? snapshot.noteEn) : (snapshot.noteEn ?? snapshot.note);
}

export interface UsageQuotaPopoverProps {
  id?: string;
  language: Language;
  rateLimits?: RateLimitsSnapshot;
  disabledAgents?: ReadonlySet<TerminalAgentId>;
  hosts?: readonly HostSnapshot[];
  hookStatuses?: Readonly<Record<string, HostHookStatus>>;
  displayMode?: QuotaDisplayMode;
  onDisplayModeChange?: (mode: QuotaDisplayMode) => void;
  onRefresh?: () => void;
  onOpenUsageStats?: () => void;
  onOpenAgentsSettings?: () => void;
  onOpenHost?: (hostId: string) => void;
  onOpenHosts?: () => void;
  onClose: () => void;
  triggerRef?: React.RefObject<HTMLElement | null>;
  nowMs?: number;
}

export function UsageQuotaPopover({
  id,
  language,
  rateLimits,
  disabledAgents,
  hosts = [],
  hookStatuses = {},
  displayMode: controlledDisplayMode,
  onDisplayModeChange,
  onRefresh,
  onOpenUsageStats,
  onOpenAgentsSettings,
  onOpenHost,
  onOpenHosts,
  onClose,
  triggerRef,
  nowMs,
}: UsageQuotaPopoverProps): React.JSX.Element {
  const zh = language === "zh-CN";
  const mainCardRef = useRef<HTMLElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const detailFlyoutRef = useRef<HTMLDivElement | null>(null);
  const detailCardRef = useRef<HTMLElement | null>(null);
  const closeFlyoutTimerRef = useRef<number | undefined>(undefined);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const lockedOrderRef = useRef<TerminalAgentId[]>([]);

  useEffect(() => {
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }, []);

  const [uncontrolledDisplayMode, setUncontrolledDisplayMode] = useState<QuotaDisplayMode>(() => readStoredDisplayMode());
  const displayMode = controlledDisplayMode ?? uncontrolledDisplayMode;

  const [densityMode, setDensityMode] = useState<QuotaDensityMode>(() => readStoredDensityMode());

  const entries = useMemo(() => {
    const sorted = buildPopoverEntries(rateLimits, disabledAgents);
    if (sorted.length === 0) return sorted;

    const lockedOrder = lockedOrderRef.current;
    if (lockedOrder.length === 0) {
      lockedOrderRef.current = sorted.map((entry) => entry.snapshot.provider);
      return sorted;
    }

    const orderIndex = new Map<TerminalAgentId, number>(lockedOrder.map((providerId, index) => [providerId, index]));
    for (const entry of sorted) {
      if (!orderIndex.has(entry.snapshot.provider)) {
        const nextIndex = lockedOrder.length;
        lockedOrder.push(entry.snapshot.provider);
        orderIndex.set(entry.snapshot.provider, nextIndex);
      }
    }

    return [...sorted].sort(
      (a, b) => (orderIndex.get(a.snapshot.provider) ?? 999) - (orderIndex.get(b.snapshot.provider) ?? 999),
    );
  }, [rateLimits, disabledAgents]);

  // Only reveal the right detail flyout when the user actively hovers or focuses a provider row (matching Orca).
  const [hoveredAgent, setHoveredAgent] = useState<TerminalAgentId | undefined>(undefined);
  const [focusedAgent, setFocusedAgent] = useState<TerminalAgentId | undefined>(undefined);

  const cancelFlyoutClose = useCallback((): void => {
    if (closeFlyoutTimerRef.current !== undefined) {
      window.clearTimeout(closeFlyoutTimerRef.current);
      closeFlyoutTimerRef.current = undefined;
    }
  }, []);

  const isWithinFlyoutRegion = useCallback((node: EventTarget | null): boolean => {
    if (!(node instanceof Node)) return false;
    return Boolean(listRef.current?.contains(node) || detailFlyoutRef.current?.contains(node));
  }, []);

  const scheduleFlyoutClose = useCallback((): void => {
    cancelFlyoutClose();
    closeFlyoutTimerRef.current = window.setTimeout(() => {
      closeFlyoutTimerRef.current = undefined;
      setHoveredAgent(undefined);
    }, FLYOUT_CLOSE_DELAY_MS);
  }, [cancelFlyoutClose]);

  const handleFlyoutRegionMouseLeave = useCallback((event: ReactMouseEvent<HTMLElement>): void => {
    if (isWithinFlyoutRegion(event.relatedTarget)) {
      cancelFlyoutClose();
      return;
    }
    scheduleFlyoutClose();
  }, [cancelFlyoutClose, isWithinFlyoutRegion, scheduleFlyoutClose]);

  const handleFlyoutRegionBlur = useCallback((event: ReactFocusEvent<HTMLElement>): void => {
    if (isWithinFlyoutRegion(event.relatedTarget)) return;
    setFocusedAgent(undefined);
  }, [isWithinFlyoutRegion]);

  const hoverFlyout = useCallback((agentId: TerminalAgentId): void => {
    cancelFlyoutClose();
    setHoveredAgent(agentId);
    setFocusedAgent((prev) => (prev && prev !== agentId ? undefined : prev));
  }, [cancelFlyoutClose]);

  const focusFlyout = useCallback((agentId: TerminalAgentId): void => {
    cancelFlyoutClose();
    setFocusedAgent(agentId);
    setHoveredAgent(undefined);
  }, [cancelFlyoutClose]);

  const clickFlyout = useCallback((agentId: TerminalAgentId): void => {
    cancelFlyoutClose();
    setHoveredAgent(agentId);
    setFocusedAgent(agentId);
  }, [cancelFlyoutClose]);

  useEffect(() => () => cancelFlyoutClose(), [cancelFlyoutClose]);

  useEffect(() => {
    const present = new Set(entries.map((entry) => entry.snapshot.provider));
    setHoveredAgent((prev) => (prev && !present.has(prev) ? undefined : prev));
    setFocusedAgent((prev) => (prev && !present.has(prev) ? undefined : prev));
  }, [entries]);

  const activeAgentId = hoveredAgent ?? focusedAgent;
  const activeEntry = useMemo(
    () => (activeAgentId ? entries.find((entry) => entry.snapshot.provider === activeAgentId) : undefined),
    [entries, activeAgentId],
  );

  useEffect(() => {
    const handleOutside = (event: MouseEvent | PointerEvent): void => {
      const target = event.target as Node | null;
      if (!target) return;
      if (mainCardRef.current?.contains(target)) return;
      if (detailCardRef.current?.contains(target)) return;
      if (triggerRef?.current?.contains(target)) return;
      onClose();
    };
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      onClose();
      const restoreTarget = previousFocusRef.current?.isConnected
        ? previousFocusRef.current
        : triggerRef?.current?.querySelector<HTMLElement>("button");
      restoreTarget?.focus();
    };
    // Capture phase ensures clicking anywhere outside the cards (including xterm canvases or blank area above flyout) closes reliably.
    window.addEventListener("pointerdown", handleOutside, true);
    window.addEventListener("mousedown", handleOutside, true);
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", handleOutside, true);
      window.removeEventListener("mousedown", handleOutside, true);
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [onClose, triggerRef]);

  const toggleDisplayMode = (): void => {
    const next: QuotaDisplayMode = displayMode === "used" ? "remaining" : "used";
    writeStoredDisplayMode(next);
    if (onDisplayModeChange) onDisplayModeChange(next);
    else setUncontrolledDisplayMode(next);
  };

  const changeDensityMode = (next: QuotaDensityMode): void => {
    setDensityMode(next);
    writeStoredDensityMode(next);
  };

  const modeLabel = displayMode === "used"
    ? (zh ? "已用" : "Used")
    : (zh ? "剩余" : "Left");
  const modeToggleTitle = displayMode === "used"
    ? (zh ? "当前显示已用百分比，点击切换为剩余百分比" : "Showing used percentage; click to switch to remaining")
    : (zh ? "当前显示剩余百分比，点击切换为已用百分比" : "Showing remaining percentage; click to switch to used");

  const activeProvider = activeEntry?.snapshot.provider;
  const activeHookSummary = activeProvider && isBuiltinAgent(activeProvider)
    ? summarizeAgent(activeProvider, hosts, hookStatuses, language)
    : undefined;
  const outdatedHosts = useMemo(() => outdatedHookHosts(hosts, hookStatuses), [hosts, hookStatuses]);
  const online = hosts.filter((snapshot) => snapshot.runtimeState === "online").length;
  const hookIssues = outdatedHosts.length;
  const hookActionHostId = useMemo(() => {
    if (!activeProvider || !isBuiltinAgent(activeProvider)) return undefined;
    const outdatedForAgent = outdatedHosts.find((snapshot) => {
      const st = hookStatuses[snapshot.host.id];
      if (!st) return false;
      const agentSt = st[activeProvider];
      return !st.scriptCurrent || (agentSt.available && !agentSt.complete) || (activeProvider === "codex" && agentSt.untrustedEvents.length > 0);
    });
    if (outdatedForAgent) return outdatedForAgent.host.id;
    const incompleteHost = hosts.find((snapshot) => {
      const st = hookStatuses[snapshot.host.id];
      return Boolean(st && st[activeProvider].available && !st[activeProvider].complete);
    });
    return incompleteHost?.host.id;
  }, [activeProvider, hosts, hookStatuses, outdatedHosts]);

  const hookBadgeLabel = (state: "ok" | "partial" | "none" | "unknown"): string => {
    if (state === "ok") return zh ? "已接入" : "Connected";
    if (state === "partial") return zh ? "需更新" : "Needs update";
    if (state === "none") return zh ? "未安装" : "Not installed";
    return zh ? "未检查" : "Not checked";
  };

  const handleListboxKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>): void => {
    const options = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"]'));
    if (!options.length) return;
    const current = options.findIndex((option) => option === document.activeElement);
    let next: number;
    switch (event.key) {
      case "ArrowDown":
        next = current < 0 ? 0 : (current + 1) % options.length;
        break;
      case "ArrowUp":
        next = current <= 0 ? options.length - 1 : current - 1;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = options.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    options[next]?.focus();
  }, []);

  const effectiveNowMs = nowMs ?? Date.now();

  return (
    <div
      id={id}
      className="usage-quota-popover"
      role="dialog"
      aria-modal="false"
      aria-label={zh ? "使用量与代理额度" : "Agent usage and quotas"}
      data-no-swipe-navigation=""
    >
      {/* Left main roster card (Orca UsageRosterPanel style) */}
      <section ref={mainCardRef} className="usage-quota-card usage-quota-card--main">
        <header className="usage-quota__header">
          <div className="usage-quota__title-group">
            <h2 className="usage-quota__title">
              <span>{zh ? "使用量" : "Usage"}</span>
              <span className="usage-quota__title-sub">· {zh ? "所有代理" : "all agents"}</span>
            </h2>
            <button
              type="button"
              className={`usage-quota__icon-btn${rateLimits?.refreshing ? " usage-quota__icon-btn--spinning" : ""}`}
              aria-label={zh ? "刷新使用量" : "Refresh usage"}
              title={zh ? "刷新使用量" : "Refresh usage"}
              aria-busy={Boolean(rateLimits?.refreshing) || undefined}
              disabled={!onRefresh || Boolean(rateLimits?.refreshing)}
              onClick={() => onRefresh?.()}
            >
              <SyncIcon size={13} />
            </button>
          </div>
          <button
            type="button"
            className="usage-quota__mode-btn"
            title={modeToggleTitle}
            aria-label={modeToggleTitle}
            onClick={toggleDisplayMode}
          >
            <span>{modeLabel}</span>
            <ArrowUpDownIcon size={12} />
          </button>
        </header>

        <div className="usage-quota__segmented-wrap">
          <div className="usage-quota__segmented" role="group" aria-label={zh ? "显示密度" : "Display density"}>
            <button
              type="button"
              aria-pressed={densityMode === "detailed"}
              onClick={() => changeDensityMode("detailed")}
            >
              {zh ? "详细" : "Detailed"}
            </button>
            <button
              type="button"
              aria-pressed={densityMode === "compact"}
              onClick={() => changeDensityMode("compact")}
            >
              {zh ? "精简" : "Compact"}
            </button>
          </div>
        </div>

        <div
          ref={listRef}
          className="usage-quota__list"
          role="listbox"
          aria-label={zh ? "代理列表" : "Agents"}
          onKeyDown={handleListboxKeyDown}
          onMouseLeave={handleFlyoutRegionMouseLeave}
          onBlur={handleFlyoutRegionBlur}
        >
          {entries.length === 0 ? (
            <div className="usage-quota__roster-empty" role="status" aria-live="polite">
              {rateLimits?.refreshing
                ? (zh ? "正在读取代理额度…" : "Loading agent quotas…")
                : (zh ? "暂无可展示的实时额度" : "No live quotas available")}
            </div>
          ) : entries.map((entry) => {
            const { snapshot } = entry;
            const isHovered = activeEntry?.snapshot.provider === snapshot.provider;
            const name = shortAgentName(snapshot.provider);
            const hasLiveWindows = snapshot.windows.length > 0;
            const nearestReset = hasLiveWindows
              ? formatResetCountdown(pickNearestReset(snapshot.windows, effectiveNowMs), language, effectiveNowMs)
              : undefined;
            const primary = hasLiveWindows ? pickPrimaryWindow(snapshot.windows) : undefined;
            const note = providerNote(snapshot, zh);

            return (
              <button
                key={snapshot.provider}
                type="button"
                role="option"
                aria-selected={isHovered}
                className={`usage-quota__row${isHovered ? " usage-quota__row--active" : ""}`}
                onMouseEnter={() => hoverFlyout(snapshot.provider)}
                onFocus={() => focusFlyout(snapshot.provider)}
                onClick={() => clickFlyout(snapshot.provider)}
              >
                <div className="usage-quota__row-body">
                  <div className="usage-quota__row-head">
                    <span className="usage-quota__row-icon">
                      <AgentGlyph agent={snapshot.provider} size="sm" />
                    </span>
                    <span className="usage-quota__row-name">
                      {name}
                      {snapshot.plan ? <span className="usage-quota__plan"> · {snapshot.plan}</span> : null}
                    </span>
                    {densityMode === "detailed" ? (
                      nearestReset ? <span className="usage-quota__row-reset">{nearestReset}</span> : null
                    ) : primary ? (
                      <span className="usage-quota__compact-summary">
                        <span className="usage-quota__mini-label">{windowCompactLabel(primary, zh)}</span>
                        <span className="usage-quota__inline-track" aria-hidden="true">
                          <span
                            className="usage-quota__inline-fill"
                            style={{ width: `${displayPercent(primary.usedPercent, displayMode)}%` }}
                          />
                        </span>
                        <span className="usage-quota__inline-pct">
                          {displayPercent(primary.usedPercent, displayMode)}%
                        </span>
                      </span>
                    ) : note ? (
                      <span className="usage-quota__row-reset">{note}</span>
                    ) : null}
                  </div>

                  {densityMode === "detailed" ? (
                    hasLiveWindows ? (
                      <div className="usage-quota__inline-metrics">
                        {snapshot.windows.map((win) => {
                          const pct = displayPercent(win.usedPercent, displayMode);
                          return (
                            <span key={win.id} className="usage-quota__inline-metric">
                              <span className="usage-quota__mini-label">{windowCompactLabel(win, zh)}</span>
                              <span className="usage-quota__inline-track" aria-hidden="true">
                                <span className="usage-quota__inline-fill" style={{ width: `${pct}%` }} />
                              </span>
                              <span className="usage-quota__inline-pct">{pct}%</span>
                            </span>
                          );
                        })}
                      </div>
                    ) : note ? (
                      <div className="usage-quota__row-note">{note}</div>
                    ) : null
                  ) : null}
                </div>
                <ChevronIcon size={13} className="usage-quota__chevron" />
              </button>
            );
          })}
        </div>

        {onOpenHosts && (
          <button type="button" className="usage-quota__host-health"
            onClick={() => { onClose(); onOpenHosts(); }}>
            <span>{zh ? `主机在线 ${online} / ${hosts.length}` : `Hosts online ${online} / ${hosts.length}`}</span>
            {hookIssues > 0 && <span className="usage-quota__host-warning">
              {zh ? `${hookIssues} 台需更新钩子` : `${hookIssues} need hook updates`}
            </span>}
            <span>{zh ? "管理主机" : "Manage hosts"}</span>
            <ChevronIcon size={13} />
          </button>
        )}
        <footer className="usage-quota__footer">
          <button
            type="button"
            className="usage-quota__footer-btn"
            onClick={() => {
              onClose();
              onOpenUsageStats?.();
            }}
          >
            <span>{zh ? "使用详情与历史" : "Usage details & history"}</span>
            <ChevronIcon size={13} />
          </button>
          <button
            type="button"
            className="usage-quota__footer-btn"
            onClick={() => {
              onClose();
              onOpenAgentsSettings?.();
            }}
          >
            <span>{zh ? "管理账户…" : "Manage accounts…"}</span>
            <ChevronIcon size={13} />
          </button>
        </footer>
      </section>

      {/* Right detail flyout card: absolutely positioned so its height never shifts the main card */}
      {activeEntry ? (
        <div
          ref={detailFlyoutRef}
          className="usage-quota-flyout"
          onMouseEnter={cancelFlyoutClose}
          onMouseLeave={handleFlyoutRegionMouseLeave}
          onBlur={handleFlyoutRegionBlur}
        >
          <section
            ref={detailCardRef}
            className="usage-quota-card usage-quota-card--detail"
            aria-label={zh ? `${shortAgentName(activeEntry.snapshot.provider)} 详情` : `${shortAgentName(activeEntry.snapshot.provider)} details`}
          >
          <header className="usage-quota__detail-head">
            <div className="usage-quota__detail-brand">
              <AgentGlyph agent={activeEntry.snapshot.provider} size="md" />
              <span className="usage-quota__detail-name">{terminalAgent(activeEntry.snapshot.provider).label}</span>
            </div>
            <span className="usage-quota__detail-updated">
              {formatUpdatedAgo(activeEntry.snapshot.updatedAt, language, effectiveNowMs)
                ?? (zh ? "尚未检查额度" : "Not checked yet")}
            </span>
          </header>

          <div className="usage-quota__detail-subhead">
            <span className="usage-quota__detail-plan">
              {activeEntry.snapshot.plan ?? shortAgentName(activeEntry.snapshot.provider)}
            </span>
            <button
              type="button"
              className="usage-quota__mode-btn"
              title={modeToggleTitle}
              aria-label={modeToggleTitle}
              onClick={toggleDisplayMode}
            >
              <span>{modeLabel}</span>
              <ArrowUpDownIcon size={12} />
            </button>
          </div>

          <div className="usage-quota__detail-body">
            {activeEntry.snapshot.windows.length > 0 ? (
              <div className="usage-quota__detail-windows">
                {activeEntry.snapshot.windows.map((win) => {
                  const pct = displayPercent(win.usedPercent, displayMode);
                  const severity = quotaSeverity(win.usedPercent);
                  const resetText = formatResetCountdown(win.resetsAt, language, effectiveNowMs);
                  return (
                    <div key={win.id} className="usage-quota__detail-window">
                      <div className="usage-quota__detail-window-head">
                        <span className="usage-quota__detail-window-label">
                          <strong>{windowDetailLabel(win, zh)}</strong>
                          {resetText ? <span className="usage-quota__detail-window-reset"> · {resetText}</span> : null}
                        </span>
                        <span className="usage-quota__detail-pct">{pct}%</span>
                      </div>
                      <div
                        className="usage-quota__track usage-quota__track--detail"
                        role="progressbar"
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={pct}
                        aria-label={`${windowDetailLabel(win, zh)} ${pct}%`}
                      >
                        <span className={`usage-quota__fill usage-quota__fill--${severity}`} style={{ width: `${pct}%` }} />
                      </div>
                    </div>
                  );
                })}
                {providerNote(activeEntry.snapshot, zh) ? (
                  <div className="usage-quota__detail-note">{providerNote(activeEntry.snapshot, zh)}</div>
                ) : null}
              </div>
            ) : providerNote(activeEntry.snapshot, zh) ? (
              <div className="usage-quota__empty">
                <strong>{providerNote(activeEntry.snapshot, zh)}</strong>
                <span>{zh ? "该计划没有固定周期配额限制。" : "This plan has no fixed-window quota cap."}</span>
              </div>
            ) : null}

            {activeHookSummary ? (
              <div className="usage-quota__hooks">
                <div className="usage-quota__hooks-head">
                  <span className="usage-quota__hooks-title">{zh ? "主机钩子状态" : "Host hooks"}</span>
                  <span className={`usage-quota__hooks-badge usage-quota__hooks-badge--${activeHookSummary.state}`}>
                    {hookBadgeLabel(activeHookSummary.state)}
                  </span>
                </div>
                {activeHookSummary.lines.length > 0 ? (
                  <ul className="usage-quota__hooks-lines">
                    {activeHookSummary.lines.map((line) => <li key={line}>{line}</li>)}
                  </ul>
                ) : (
                  <p className="usage-quota__hooks-lines">
                    {zh ? "还没检查主机上的钩子" : "Hooks not checked yet"}
                  </p>
                )}
                {hookActionHostId && onOpenHost ? (
                  <button
                    type="button"
                    className="usage-quota__hooks-action"
                    onClick={() => {
                      onClose();
                      onOpenHost(hookActionHostId);
                    }}
                  >
                    <WarnIcon size={12} />
                    {zh ? "前往主机修复钩子" : "Open host settings"}
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
          </section>
        </div>
      ) : null}
    </div>
  );
}
