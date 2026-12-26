import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { terminalAgent, terminalAgentIds, type TerminalAgentId } from "../../../shared/agent-catalog";
import type { HostSnapshot, Language } from "../../../shared/contracts";
import type { HostHookStatus } from "../../../shared/hook-contracts";
import { clampPercent, type RateLimitsSnapshot } from "../../../shared/rate-limits";
import { isLocalHost } from "../../../shared/session-keeper";
import { VOICE_COMPANION_DEFAULT_SHORTCUT } from "../../../shared/voice-companion";
import type { StatusBarUsagePercentageDisplay } from "../display-settings";
import type { SettingsPage } from "../forms/settings-catalog";
import { AccountMenuPopover, computeInitials } from "./AccountMenuPopover";
import { ChevronIcon, VoiceWaveIcon } from "./icons";
import { hasDisplayableQuota, pickPrimaryWindow, UsageQuotaPopover } from "./UsageQuotaPopover";
import "./sidebar-footer.css";

export { computeInitials };

export interface SidebarFooterVoiceCompanion {
  open: boolean;
  mode: "orb" | "expanded";
  callActive: boolean;
  pendingApprovalCount: number;
  shortcut?: string;
  onToggle(): void;
  onToggleOrb(): void;
}

export interface SidebarFooterProps {
  language: Language;
  userName: string;
  avatarDataUrl?: string;
  avatarColor?: string;
  hosts: readonly HostSnapshot[];
  hookStatuses?: Readonly<Record<string, HostHookStatus>>;
  rateLimits?: RateLimitsSnapshot;
  disabledAgents?: ReadonlySet<TerminalAgentId>;
  usageDisplay?: StatusBarUsagePercentageDisplay;
  onUsageDisplayChange?(mode: StatusBarUsagePercentageDisplay): void;
  onRefreshRateLimits?(): void;
  voiceCompanion?: SidebarFooterVoiceCompanion;
  onOpenFloatingChat(): void;
  onOpenCommandPalette?(): void;
  onOpenSettings(page?: SettingsPage): void;
  onOpenHost?(hostId: string): void;
  onDisconnectAllRemoteHosts?(): void;
}

interface QuotaRingData {
  provider: TerminalAgentId;
  usedPercent: number;
}

const providerColors: Partial<Record<TerminalAgentId, string>> = {
  codex: "#3b82f6",
  claude: "#e2865f",
  antigravity: "#8b5cf6",
  gemini: "#30d158",
};
const fallbackColors = ["#3b82f6", "#30d158", "#8b5cf6"];

// The empty track uses a distinct activity glyph when no percentage is available.
const ringLayouts = [
  [{ r: 8.5, strokeWidth: 2.4 }],
  [{ r: 8.5, strokeWidth: 2.6 }],
  [{ r: 9, strokeWidth: 2.4 }, { r: 5.4, strokeWidth: 2.2 }],
  [{ r: 9.5, strokeWidth: 2 }, { r: 6.4, strokeWidth: 2 }, { r: 3.3, strokeWidth: 2 }],
];

function selectQuotaRings(rateLimits?: RateLimitsSnapshot, disabledAgents?: ReadonlySet<TerminalAgentId>): QuotaRingData[] {
  const rings: QuotaRingData[] = [];
  for (const snapshot of rateLimits?.providers ?? []) {
    if (disabledAgents?.has(snapshot.provider) || !hasDisplayableQuota(snapshot)) continue;
    const usedPercent = pickPrimaryWindow(snapshot.windows)?.usedPercent;
    if (typeof usedPercent !== "number" || !Number.isFinite(usedPercent)) continue;
    rings.push({ provider: snapshot.provider, usedPercent });
  }
  return rings.sort((a, b) =>
    b.usedPercent - a.usedPercent || terminalAgentIds.indexOf(a.provider) - terminalAgentIds.indexOf(b.provider),
  ).slice(0, 3);
}

function QuotaRing({ rings }: { rings: readonly QuotaRingData[] }): React.JSX.Element {
  return (
    <svg
      className="sidebar-footer__quota-ring" data-quota-ring-count={rings.length}
      width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true"
    >
      {!rings.length && (
        <path d="M2 12h5l3-5 4 10 3-5h5" transform="rotate(90 12 12)" stroke="currentColor"
          strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
      )}
      {ringLayouts[rings.length].map(({ r, strokeWidth }, index) => {
        const ring = rings[index];
        const circumference = 2 * Math.PI * r;
        return (
          <g key={r}>
            <circle className="sidebar-footer__quota-ring-track" cx="12" cy="12" r={r} strokeWidth={strokeWidth} />
            {ring && (
              <circle
                data-quota-provider={ring.provider} cx="12" cy="12" r={r} strokeWidth={strokeWidth}
                stroke={providerColors[ring.provider] ?? fallbackColors[index]} strokeLinecap="round"
                strokeDasharray={circumference} strokeDashoffset={circumference * (1 - clampPercent(ring.usedPercent) / 100)}
              />
            )}
          </g>
        );
      })}
    </svg>
  );
}

export function SidebarFooter({
  language, userName, avatarDataUrl, avatarColor, hosts, hookStatuses, rateLimits, disabledAgents, usageDisplay, onUsageDisplayChange,
  onRefreshRateLimits, voiceCompanion, onOpenFloatingChat, onOpenCommandPalette, onOpenSettings, onOpenHost, onDisconnectAllRemoteHosts,
}: SidebarFooterProps): React.JSX.Element {
  const accountBtnRef = useRef<HTMLButtonElement>(null);
  const quotaBtnRef = useRef<HTMLButtonElement>(null);
  const accountId = useId();
  const quotaId = useId();
  const [open, setOpen] = useState<"account" | "quota" | null>(null);
  const accountOpen = open === "account";
  const quotaOpen = open === "quota";
  const close = useCallback(() => setOpen(null), []);
  const displayName = userName.trim() || "ELO";
  const voiceLabel = language === "zh-CN" ? "语音聊天" : "Voice Chat";
  const shortcut = voiceCompanion?.shortcut;
  const voiceShortcut = !shortcut || shortcut === VOICE_COMPANION_DEFAULT_SHORTCUT ? "⌘⇧Space" : shortcut;
  const pending = voiceCompanion?.pendingApprovalCount ?? 0;
  const approvalLabel = language === "zh-CN" ? `${pending} 项待审批` : `${pending} pending approval${pending === 1 ? "" : "s"}`;
  const quotaLabel = language === "zh-CN" ? "模型额度与主机健康" : "Model quota & host health";
  const activeQuotaRings = useMemo(() => selectQuotaRings(rateLimits, disabledAgents), [rateLimits, disabledAgents]);
  const quotaSummary = activeQuotaRings.map(({ provider, usedPercent }) =>
    `${terminalAgent(provider)?.label ?? provider} ${clampPercent(usedPercent)}%`,
  ).join(" · ");
  const noQuota = rateLimits?.refreshing
    ? (language === "zh-CN" ? "正在读取额度…" : "Loading quotas…")
    : (language === "zh-CN" ? "暂无实时额度百分比" : "No live quota percentage available");
  const quotaTitle = `${quotaLabel}\n${quotaSummary ? `${language === "zh-CN" ? "已用" : "Used"} · ${quotaSummary}` : noQuota}`;
  const online = accountOpen ? hosts.filter((snapshot) => snapshot.runtimeState === "online") : [];
  const hasRemote = online.some(({ host }) => !isLocalHost(host, window.moshi?.localUser));

  // The quota dialog's default bottom offset assumes a trigger in the classic status bar.
  useLayoutEffect(() => {
    if (!quotaOpen) return;
    const trigger = quotaBtnRef.current;
    const dialog = document.getElementById(quotaId);
    if (!trigger || !dialog) return;
    const reposition = (): void => {
      const bottom = window.innerHeight - trigger.getBoundingClientRect().top + 6;
      dialog.style.bottom = `${Math.max(8, Math.min(bottom, window.innerHeight - dialog.offsetHeight - 8))}px`;
    };
    reposition();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(reposition);
    observer?.observe(dialog);
    window.addEventListener("resize", reposition);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", reposition);
    };
  }, [quotaId, quotaOpen]);

  return (
    <footer className="sidebar-footer">
      <button
        type="button"
        ref={accountBtnRef}
        className="sidebar-footer__account"
        aria-haspopup="menu"
        aria-expanded={accountOpen}
        aria-controls={accountOpen ? accountId : undefined}
        onClick={() => setOpen(accountOpen ? null : "account")}
      >
        <span
          className="sidebar-footer__avatar"
          aria-hidden="true"
          style={!avatarDataUrl && avatarColor ? { background: avatarColor } : undefined}
        >
          {avatarDataUrl
            ? <img className="sidebar-footer__avatar-img" src={avatarDataUrl} alt="" />
            : computeInitials(displayName)}
        </span>
        <span className="sidebar-footer__name">{displayName}</span>
        <ChevronIcon size={12} open className="sidebar-footer__chevron" />
      </button>
      <div className="sidebar-footer__actions">
        {voiceCompanion && (
          <button
            type="button"
            className={`sidebar-footer__voice-btn${voiceCompanion.open ? " sidebar-footer__voice-btn--active" : ""}${voiceCompanion.callActive ? " sidebar-footer__voice-btn--live" : ""}`}
            aria-label={voiceLabel}
            aria-pressed={voiceCompanion.open}
            title={`${voiceLabel} (${voiceShortcut})${pending > 0 ? ` · ${approvalLabel}` : ""}`}
            onClick={voiceCompanion.onToggle}
          >
            <VoiceWaveIcon size={16} />
            {pending > 0 && (
              <span className="sidebar-footer__voice-badge" aria-hidden="true">{pending > 9 ? "9+" : pending}</span>
            )}
          </button>
        )}
        <button
          type="button"
          ref={quotaBtnRef}
          className="sidebar-footer__quota-btn"
          aria-haspopup="dialog"
          aria-expanded={quotaOpen}
          aria-controls={quotaOpen ? quotaId : undefined}
          title={quotaTitle}
          aria-label={quotaLabel}
          onClick={() => setOpen(quotaOpen ? null : "quota")}
        >
          <QuotaRing rings={activeQuotaRings} />
        </button>
      </div>
      {accountOpen && (
        <AccountMenuPopover
          id={accountId}
          language={language}
          userName={displayName}
          avatarDataUrl={avatarDataUrl}
          avatarColor={avatarColor}
          onlineHostsCount={hasRemote ? online.length : 0}
          triggerRef={accountBtnRef}
          onOpenFloatingChat={onOpenFloatingChat}
          onOpenCommandPalette={onOpenCommandPalette}
          onToggleVoiceCompanionOrb={voiceCompanion?.onToggleOrb}
          voiceOrbActive={Boolean(voiceCompanion?.open && voiceCompanion?.mode === "orb")}
          onOpenSettings={onOpenSettings}
          onDisconnectAllRemoteHosts={onDisconnectAllRemoteHosts}
          onClose={close}
        />
      )}
      {/* The transformed sidebar clips fixed descendants, including the quota detail flyout. */}
      {quotaOpen && createPortal(
        <UsageQuotaPopover
          id={quotaId}
          language={language}
          rateLimits={rateLimits}
          disabledAgents={disabledAgents}
          hosts={hosts}
          hookStatuses={hookStatuses}
          displayMode={usageDisplay}
          onDisplayModeChange={onUsageDisplayChange}
          onRefresh={onRefreshRateLimits}
          onOpenUsageStats={() => { close(); onOpenSettings("stats"); }}
          onOpenAgentsSettings={() => { close(); onOpenSettings("providerAccounts"); }}
          onOpenHost={onOpenHost}
          onOpenHosts={() => onOpenSettings("hosts")}
          onClose={close}
          triggerRef={quotaBtnRef}
        />,
        document.body,
      )}
    </footer>
  );
}
