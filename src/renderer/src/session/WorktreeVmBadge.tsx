import { useEffect, useRef, useState } from "react";
import type { Language } from "../../../shared/contracts";
import type { EnvironmentProvider, EnvironmentDiagnostic } from "../forms/CloudVmEnvironmentsSection";
import "./worktree-vm-badge.css";

/** Mirrors `VmLifecycleState` in `crates/elo-core-infra/src/sandbox/cloud_vm.rs`. */
export type VmLifecycleState =
  | "unprovisioned"
  | "creating"
  | "running"
  | "suspending"
  | "suspended"
  | "resuming"
  | "destroying"
  | "error";

/** Mirrors `KeepAliveReason` in `crates/elo-agents/src/hibernation_policy.rs`. */
export type KeepAliveReason =
  | "disabled"
  | "agentNotDone"
  | "visible"
  | "idleThresholdNotReached"
  | "unsupportedAgent"
  | "missingResumeSession"
  | "mobileAttached"
  | "activeSubagents"
  | "pendingDispatch";

export interface WorktreeHibernationInfo {
  hibernated: boolean;
  agentId?: string;
  hibernatedReason?: string;
  keepAliveReason?: KeepAliveReason;
  hibernatedAt?: number;
  onWake?: () => void | Promise<void>;
}

export interface WorktreeVmBadgeProps {
  language: Language;
  /** Current VM lifecycle state (omit to only render the hibernation pill if provided). */
  state?: VmLifecycleState;
  provider?: EnvironmentProvider;
  recipeLabel?: string;
  lastError?: string;
  supportsSuspend?: boolean;
  supportsResume?: boolean;
  onSuspend?: () => Promise<VmLifecycleState | void> | VmLifecycleState | void;
  onResume?: () => Promise<VmLifecycleState | void> | VmLifecycleState | void;
  onDestroy?: () => Promise<VmLifecycleState | void> | VmLifecycleState | void;
  onDoctor?: () => Promise<EnvironmentDiagnostic[] | void> | EnvironmentDiagnostic[] | void;
  /** Optional Hibernated / Sleeping Agent pill metadata. */
  hibernation?: WorktreeHibernationInfo;
}

const PROVIDER_SHORT: Record<EnvironmentProvider, string> = {
  docker: "Docker",
  devcontainer: "DevContainer",
  modal: "Modal",
  fly: "Fly.io",
  ssh: "SSH",
  custom: "VM",
};

const STATE_LABELS: Record<VmLifecycleState, Record<Language, string>> = {
  unprovisioned: { en: "Unprovisioned", "zh-CN": "未创建" },
  creating: { en: "Creating", "zh-CN": "创建中" },
  running: { en: "Running", "zh-CN": "运行中" },
  suspending: { en: "Suspending", "zh-CN": "挂起中" },
  suspended: { en: "Suspended", "zh-CN": "已挂起" },
  resuming: { en: "Resuming", "zh-CN": "恢复中" },
  destroying: { en: "Destroying", "zh-CN": "销毁中" },
  error: { en: "Error", "zh-CN": "异常" },
};

const KEEP_ALIVE_TOOLTIPS: Record<KeepAliveReason, Record<Language, string>> = {
  disabled: {
    en: "Kept awake: auto-hibernation is disabled.",
    "zh-CN": "保持唤醒：自动休眠已关闭。",
  },
  agentNotDone: {
    en: "Kept awake: agent is still working or waiting for input/approval.",
    "zh-CN": "保持唤醒：Agent 仍在运行或等待审批/输入。",
  },
  visible: {
    en: "Kept awake: workspace is currently visible in the foreground.",
    "zh-CN": "保持唤醒：工作区当前正在前台显示。",
  },
  idleThresholdNotReached: {
    en: "Kept awake: idle threshold has not been reached yet.",
    "zh-CN": "保持唤醒：尚未达到空闲休眠阈值。",
  },
  unsupportedAgent: {
    en: "Kept awake: this agent does not support resumable hibernation.",
    "zh-CN": "保持唤醒：该 Agent 不支持可恢复休眠。",
  },
  missingResumeSession: {
    en: "Kept awake: no resumable provider session ID was recorded.",
    "zh-CN": "保持唤醒：缺少可恢复的会话 ID。",
  },
  mobileAttached: {
    en: "Kept awake: a mobile or web remote client is currently attached.",
    "zh-CN": "保持唤醒：当前有移动端或远程客户端已连接。",
  },
  activeSubagents: {
    en: "Kept awake: active subagents are still running.",
    "zh-CN": "保持唤醒：仍有子 Agent 正在运行。",
  },
  pendingDispatch: {
    en: "Kept awake: an orchestrated dispatch is pending.",
    "zh-CN": "保持唤醒：存在待处理的调度任务。",
  },
};

const copy = {
  en: {
    vmMenuLabel: (provider: string, state: string) => `${provider} VM (${state})`,
    actionsLabel: "VM lifecycle actions",
    suspend: "Suspend VM",
    resume: "Resume VM",
    destroy: "Destroy VM",
    doctor: "Doctor",
    doctorPass: (passed: number, total: number) => `Doctor: ${passed}/${total} checks passed`,
    hibernatedPill: "Hibernated · Click to Resume",
    wakingPill: "Resuming…",
    hibernatedDefaultReason: "Idle background session hibernated to save memory. Click to resume.",
    awakePill: "Awake",
  },
  "zh-CN": {
    vmMenuLabel: (provider: string, state: string) => `${provider} VM（${state}）`,
    actionsLabel: "VM 生命周期操作",
    suspend: "挂起 VM",
    resume: "恢复 VM",
    destroy: "销毁 VM",
    doctor: "运行诊断",
    doctorPass: (passed: number, total: number) => `诊断：${passed}/${total} 项通过`,
    hibernatedPill: "已休眠 · 点击恢复",
    wakingPill: "正在恢复…",
    hibernatedDefaultReason: "后台空闲会话已休眠以释放内存，点击恢复会话。",
    awakePill: "保持唤醒",
  },
} as const;

function isTransitional(state: VmLifecycleState): boolean {
  return (
    state === "creating" ||
    state === "suspending" ||
    state === "resuming" ||
    state === "destroying"
  );
}

function ProviderIcon({ provider }: { provider: EnvironmentProvider }): React.JSX.Element {
  if (provider === "ssh") {
    return (
      <svg aria-hidden="true" viewBox="0 0 16 16" width={11} height={11} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
        <path d="M3 4.5 6.5 8 3 11.5M8 11.5h5" />
      </svg>
    );
  }
  if (provider === "docker" || provider === "devcontainer") {
    return (
      <svg aria-hidden="true" viewBox="0 0 16 16" width={11} height={11} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        <rect x="2.2" y="3.2" width="11.6" height="9.6" rx="2" />
        <path d="M5.5 6.5h5M5.5 9.5h3" />
      </svg>
    );
  }
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" width={11} height={11} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4.5 12h7a2.5 2.5 0 0 0 .4-4.96A3.75 3.75 0 0 0 4.6 5.9 2.75 2.75 0 0 0 4.5 12Z" />
    </svg>
  );
}

function SleepMoonIcon(): React.JSX.Element {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" width={10} height={10} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="M13 9.5A5.5 5.5 0 1 1 6.5 3a4.2 4.2 0 0 0 6.5 6.5Z" />
    </svg>
  );
}

export function keepAliveReasonTooltip(reason: KeepAliveReason, language: Language): string {
  return KEEP_ALIVE_TOOLTIPS[reason][language];
}

/** Compact pill for a hibernated agent (click to wake) or an awake agent's KeepAlive reason tooltip. */
export function HibernatedAgentPill({
  language,
  hibernation,
}: {
  language: Language;
  hibernation: WorktreeHibernationInfo;
}): React.JSX.Element | null {
  const c = copy[language];
  const [waking, setWaking] = useState(false);

  if (hibernation.hibernated) {
    const tooltipParts = [
      hibernation.hibernatedReason || c.hibernatedDefaultReason,
      hibernation.agentId ? `(${hibernation.agentId})` : undefined,
    ].filter(Boolean);
    return (
      <button
        type="button"
        className="worktree-vm-pill worktree-vm-pill--hibernated"
        disabled={waking}
        title={tooltipParts.join(" ")}
        aria-label={waking ? c.wakingPill : c.hibernatedPill}
        onClick={(event) => {
          event.stopPropagation();
          if (!hibernation.onWake || waking) return;
          setWaking(true);
          void Promise.resolve(hibernation.onWake()).finally(() => setWaking(false));
        }}
      >
        <SleepMoonIcon />
        <span>{waking ? c.wakingPill : c.hibernatedPill}</span>
      </button>
    );
  }

  if (hibernation.keepAliveReason) {
    const tooltip = keepAliveReasonTooltip(hibernation.keepAliveReason, language);
    return (
      <span
        className="worktree-vm-pill worktree-vm-pill--keep-alive"
        role="status"
        title={tooltip}
        aria-label={`${c.awakePill}: ${tooltip}`}
      >
        <span>{c.awakePill}</span>
      </span>
    );
  }

  return null;
}

/** Compact Worktree Cloud VM lifecycle status badge with quick actions + optional Hibernated pill. */
export function WorktreeVmBadge({
  language,
  state,
  provider = "docker",
  recipeLabel,
  lastError,
  supportsSuspend = true,
  supportsResume = true,
  onSuspend,
  onResume,
  onDestroy,
  onDoctor,
  hibernation,
}: WorktreeVmBadgeProps): React.JSX.Element | null {
  const c = copy[language];
  const [internalState, setInternalState] = useState<VmLifecycleState | undefined>(state);
  const [errorDetail, setErrorDetail] = useState<string | undefined>(lastError);
  const [menuOpen, setMenuOpen] = useState(false);
  const [doctorSummary, setDoctorSummary] = useState<string | null>(null);
  const containerRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    setInternalState(state);
  }, [state]);

  useEffect(() => {
    setErrorDetail(lastError);
  }, [lastError]);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: Event): void => {
      if (event.target instanceof Node && !containerRef.current?.contains(event.target)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setMenuOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [menuOpen]);

  if (!internalState && !hibernation) return null;

  const providerName = recipeLabel || PROVIDER_SHORT[provider];
  const stateLabel = internalState ? STATE_LABELS[internalState][language] : "";
  const busy = internalState ? isTransitional(internalState) : false;

  const runTransition = async (
    transitional: VmLifecycleState,
    fallbackTarget: VmLifecycleState,
    action?: () => Promise<VmLifecycleState | void> | VmLifecycleState | void,
  ): Promise<void> => {
    if (!action || busy) return;
    setMenuOpen(false);
    setErrorDetail(undefined);
    setInternalState(transitional);
    try {
      const next = await action();
      setInternalState(next ?? fallbackTarget);
    } catch (reason) {
      setInternalState("error");
      setErrorDetail(reason instanceof Error ? reason.message : String(reason));
    }
  };

  const runDoctorAction = async (): Promise<void> => {
    if (!onDoctor || busy) return;
    try {
      const result = await onDoctor();
      if (Array.isArray(result) && result.length > 0) {
        const passed = result.filter((item) => item.passed).length;
        setDoctorSummary(c.doctorPass(passed, result.length));
      } else {
        setMenuOpen(false);
      }
    } catch (reason) {
      setErrorDetail(reason instanceof Error ? reason.message : String(reason));
    }
  };

  const canSuspend = internalState === "running" && supportsSuspend && Boolean(onSuspend);
  const canResume = internalState === "suspended" && supportsResume && Boolean(onResume);
  const canDestroy = Boolean(internalState && internalState !== "unprovisioned" && !busy && onDestroy);
  const canDoctor = Boolean(!busy && onDoctor);

  return (
    <span ref={containerRef} className="worktree-vm-badges">
      {internalState ? (
        <>
          <button
            type="button"
            className={`worktree-vm-pill worktree-vm-pill--${internalState}`}
            data-vm-state={internalState}
            data-vm-provider={provider}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-label={c.vmMenuLabel(providerName, stateLabel)}
            title={errorDetail ? `${providerName}: ${stateLabel} — ${errorDetail}` : `${providerName}: ${stateLabel}`}
            onClick={(event) => {
              event.stopPropagation();
              setMenuOpen((open) => !open);
            }}
          >
            <ProviderIcon provider={provider} />
            <span className="worktree-vm-pill__dot" aria-hidden="true" />
            <span>{providerName}</span>
            <span>·</span>
            <span>{stateLabel}</span>
          </button>

          {menuOpen ? (
            <div
              className="worktree-vm-menu"
              role="menu"
              aria-label={c.actionsLabel}
              onClick={(event) => event.stopPropagation()}
            >
              <div className="worktree-vm-menu__header">
                <span>{providerName}</span>
                <span>{stateLabel}</span>
              </div>
              {errorDetail ? (
                <div className="worktree-vm-menu__error" role="alert">
                  {errorDetail}
                </div>
              ) : null}
              <button
                type="button"
                role="menuitem"
                className="worktree-vm-menu__item"
                disabled={!canSuspend}
                onClick={() => void runTransition("suspending", "suspended", onSuspend)}
              >
                {c.suspend}
              </button>
              <button
                type="button"
                role="menuitem"
                className="worktree-vm-menu__item"
                disabled={!canResume}
                onClick={() => void runTransition("resuming", "running", onResume)}
              >
                {c.resume}
              </button>
              <button
                type="button"
                role="menuitem"
                className="worktree-vm-menu__item worktree-vm-menu__item--danger"
                disabled={!canDestroy}
                onClick={() => void runTransition("destroying", "unprovisioned", onDestroy)}
              >
                {c.destroy}
              </button>
              <button
                type="button"
                role="menuitem"
                className="worktree-vm-menu__item"
                disabled={!canDoctor}
                onClick={() => void runDoctorAction()}
              >
                {c.doctor}
              </button>
              {doctorSummary ? (
                <div className="worktree-vm-menu__diag" role="status">
                  {doctorSummary}
                </div>
              ) : null}
            </div>
          ) : null}
        </>
      ) : null}

      {hibernation ? <HibernatedAgentPill language={language} hibernation={hibernation} /> : null}
    </span>
  );
}
