import { useEffect, useRef, useState } from "react";
import type { Language } from "../../../shared/contracts";
import {
  SettingsGroupCard,
  SettingsRowControl,
  SettingsSwitchRowControl,
} from "./orca-settings-controls";
import "./cloud-vm-settings.css";

/** Mirrors `HibernationPolicy` in `crates/elo-agents/src/hibernation_policy.rs`. */
export interface HibernationPolicy {
  enabled: boolean;
  idleMinutes: number;
}

export interface AgentHibernationSettings extends HibernationPolicy {
  hideSleepingWorkspaces: boolean;
}

export type HibernationInvoke = <T>(channel: string, payload?: unknown) => Promise<T>;

export interface AgentHibernationSectionProps {
  language: Language;
  invoke?: HibernationInvoke;
  /** Optional controlled override for hiding sleeping workspaces in the sidebar. */
  hideSleepingWorkspaces?: boolean;
  onHideSleepingWorkspacesChange?: (hidden: boolean) => void;
  onPolicyChange?: (policy: HibernationPolicy) => void;
}

export const AGENT_HIBERNATION_STORAGE_KEY = "elo.agent-hibernation.settings";
export const AGENT_HIBERNATION_CHANGE_EVENT = "elo:agent-hibernation-settings-changed";

export const MIN_HIBERNATION_IDLE_MINUTES = 1;
export const MAX_HIBERNATION_IDLE_MINUTES = 1440;
export const DEFAULT_HIBERNATION_IDLE_MINUTES = 30;

export const HIBERNATION_IDLE_PRESETS = [
  { minutes: 15, label: { en: "15m", "zh-CN": "15 分钟" } },
  { minutes: 30, label: { en: "30m", "zh-CN": "30 分钟" } },
  { minutes: 60, label: { en: "1h", "zh-CN": "1 小时" } },
  { minutes: 240, label: { en: "4h", "zh-CN": "4 小时" } },
] as const;

export const HIBERNATION_CHANNELS = {
  getPolicy: "hibernation:getPolicy",
  setPolicy: "hibernation:setPolicy",
} as const;

export const DEFAULT_AGENT_HIBERNATION_SETTINGS: AgentHibernationSettings = {
  enabled: false,
  idleMinutes: DEFAULT_HIBERNATION_IDLE_MINUTES,
  hideSleepingWorkspaces: false,
};

/** Clamp idle minutes to `1..=1440`, matching `HibernationPolicy` in Rust. */
export function clampHibernationIdleMinutes(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_HIBERNATION_IDLE_MINUTES;
  const rounded = Math.trunc(value);
  return Math.max(MIN_HIBERNATION_IDLE_MINUTES, Math.min(MAX_HIBERNATION_IDLE_MINUTES, rounded));
}

function browserStorage(): Pick<Storage, "getItem" | "setItem"> | undefined {
  try {
    const candidate = globalThis.window?.localStorage;
    if (candidate && typeof candidate.getItem === "function" && typeof candidate.setItem === "function") {
      return candidate;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function normalizeAgentHibernationSettings(
  raw: Partial<AgentHibernationSettings> | null | undefined,
): AgentHibernationSettings {
  return {
    enabled: raw?.enabled === true,
    idleMinutes:
      typeof raw?.idleMinutes === "number"
        ? clampHibernationIdleMinutes(raw.idleMinutes)
        : DEFAULT_HIBERNATION_IDLE_MINUTES,
    hideSleepingWorkspaces: raw?.hideSleepingWorkspaces === true,
  };
}

export function loadAgentHibernationSettings(
  storage: Pick<Storage, "getItem"> | undefined = browserStorage(),
): AgentHibernationSettings {
  if (!storage) return { ...DEFAULT_AGENT_HIBERNATION_SETTINGS };
  try {
    const raw = storage.getItem(AGENT_HIBERNATION_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_AGENT_HIBERNATION_SETTINGS };
    return normalizeAgentHibernationSettings(JSON.parse(raw) as Partial<AgentHibernationSettings>);
  } catch {
    return { ...DEFAULT_AGENT_HIBERNATION_SETTINGS };
  }
}

export function saveAgentHibernationSettings(
  settings: AgentHibernationSettings,
  storage: Pick<Storage, "setItem"> | undefined = browserStorage(),
): AgentHibernationSettings {
  const normalized = normalizeAgentHibernationSettings(settings);
  if (storage) {
    try {
      storage.setItem(AGENT_HIBERNATION_STORAGE_KEY, JSON.stringify(normalized));
    } catch {
      // Keep running even when localStorage is unavailable or full.
    }
  }
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(new CustomEvent(AGENT_HIBERNATION_CHANGE_EVENT, { detail: normalized }));
  }
  return normalized;
}

const bridgeInvoke: HibernationInvoke = async (channel, payload) => window.moshi.invoke(channel, payload);

function resolveInvoke(invoke?: HibernationInvoke): HibernationInvoke | undefined {
  if (invoke) return invoke;
  if (typeof window !== "undefined" && typeof window.moshi?.invoke === "function") {
    return bridgeInvoke;
  }
  return undefined;
}

function isPolicyPayload(value: unknown): value is HibernationPolicy {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.enabled === "boolean" && typeof candidate.idleMinutes === "number";
}

interface SafetyGuardItem {
  id: string;
  title: string;
  description: string;
}

const SAFETY_GUARDS: Record<Language, readonly SafetyGuardItem[]> = {
  en: [
    {
      id: "done-only",
      title: "1. Done sessions only",
      description: "Never hibernates agents that are still working, waiting for approval, or waiting for user input.",
    },
    {
      id: "background-only",
      title: "2. Background sessions only",
      description: "Visible workspace panes stay awake while you are viewing or interacting with them.",
    },
    {
      id: "idle-threshold",
      title: "3. Full idle threshold met",
      description: "Checks done time, keystroke time, and terminal output time before hibernating.",
    },
    {
      id: "resumable-id",
      title: "4. Resumable session ID required",
      description: "Only hibernates supported providers with a verified native resume session ID.",
    },
    {
      id: "no-subagents",
      title: "5. No active subagents or dispatch",
      description: "Keeps parent sessions awake while subagents or orchestrated dispatches are active.",
    },
    {
      id: "no-mobile",
      title: "6. No mobile client attached",
      description: "Never disconnects a session while a Mobile or Web Remote client is attached.",
    },
  ],
  "zh-CN": [
    {
      id: "done-only",
      title: "1. 仅限已完成的会话",
      description: "绝不休眠仍在工作、等待审批或等待用户输入的 Agent。",
    },
    {
      id: "background-only",
      title: "2. 仅限后台会话",
      description: "当前前台正在查看或交互的工作区窗格始终保持唤醒。",
    },
    {
      id: "idle-threshold",
      title: "3. 满足完整空闲时长",
      description: "综合检查完成时间、按键时间与终端输出时间，全部超过阈值才休眠。",
    },
    {
      id: "resumable-id",
      title: "4. 必须具备可恢复会话 ID",
      description: "仅休眠受支持的 Agent 提供方且已记录有效原生恢复 ID 的会话。",
    },
    {
      id: "no-subagents",
      title: "5. 无活跃子 Agent 或待处理调度",
      description: "存在运行中的子 Agent 或编排调度任务时保持父会话唤醒。",
    },
    {
      id: "no-mobile",
      title: "6. 无移动端远程连接",
      description: "当手机或 Web Remote 客户端已连接时绝不中断会话。",
    },
  ],
};

const copy = {
  en: {
    title: "Idle Agent Auto-Hibernation",
    description:
      "Automatically snapshot and stop idle background agent PTYs to reclaim memory, then resume seamlessly on click.",
    enableLabel: "Enable auto-hibernation",
    enableDesc: "Snapshot idle background sessions and stop their PTY processes after the idle threshold.",
    idleLabel: "Idle threshold (minutes)",
    idleDesc: "Clamped between 1 and 1,440 minutes (24 hours). Default is 30 minutes.",
    idleInputLabel: "Idle threshold minutes",
    idleUnit: "min",
    presetsLabel: "Quick idle presets",
    hideSleepingLabel: "Hide sleeping workspaces in sidebar",
    hideSleepingDesc: "Collapse hibernated and sleeping worktrees from the sidebar until you wake them or clear the filter.",
    guardsTitle: "6 Safety Guards",
    guardsHint: "All six guards must pass before an idle agent is hibernated:",
    synced: "Synced with Core",
  },
  "zh-CN": {
    title: "空闲 Agent 自动休眠",
    description:
      "自动为后台空闲 Agent 保存快照并停止 PTY 进程以释放内存，点击即可无缝恢复原会话。",
    enableLabel: "启用空闲自动休眠",
    enableDesc: "当后台会话超过空闲阈值时保存恢复元数据并停止 PTY 进程。",
    idleLabel: "空闲阈值（分钟）",
    idleDesc: "有效范围 1–1440 分钟（24 小时），默认 30 分钟。",
    idleInputLabel: "空闲休眠分钟数",
    idleUnit: "分钟",
    presetsLabel: "快捷时长预设",
    hideSleepingLabel: "在侧栏中隐藏休眠的工作区",
    hideSleepingDesc: "在侧栏隐藏已休眠或睡眠中的工作树，直到手动唤醒或关闭筛选。",
    guardsTitle: "6 重安全保护机制",
    guardsHint: "只有同时满足以下全部 6 项条件时，Agent 才会被自动休眠：",
    synced: "已同步至 Core",
  },
} as const;

export function AgentHibernationSection({
  language,
  invoke,
  hideSleepingWorkspaces,
  onHideSleepingWorkspacesChange,
  onPolicyChange,
}: AgentHibernationSectionProps): React.JSX.Element {
  const c = copy[language];
  const caller = resolveInvoke(invoke);
  const [settings, setSettings] = useState<AgentHibernationSettings>(() => loadAgentHibernationSettings());
  const [idleDraft, setIdleDraft] = useState<string>(() => String(loadAgentHibernationSettings().idleMinutes));
  const [syncedWithCore, setSyncedWithCore] = useState(false);
  const aliveRef = useRef(true);

  const effectiveHideSleeping =
    hideSleepingWorkspaces !== undefined ? hideSleepingWorkspaces : settings.hideSleepingWorkspaces;

  useEffect(() => {
    aliveRef.current = true;
    if (!caller) return () => { aliveRef.current = false; };
    void caller<unknown>(HIBERNATION_CHANNELS.getPolicy)
      .then((result) => {
        if (!aliveRef.current || !isPolicyPayload(result)) return;
        const clamped = clampHibernationIdleMinutes(result.idleMinutes);
        setSettings((current) => {
          const next = saveAgentHibernationSettings({
            ...current,
            enabled: result.enabled,
            idleMinutes: clamped,
          });
          setIdleDraft(String(next.idleMinutes));
          return next;
        });
        setSyncedWithCore(true);
      })
      .catch(() => undefined);
    return () => {
      aliveRef.current = false;
    };
  }, [caller]);

  const commit = (patch: Partial<AgentHibernationSettings>): void => {
    const next = saveAgentHibernationSettings({
      ...settings,
      ...patch,
      idleMinutes:
        patch.idleMinutes !== undefined
          ? clampHibernationIdleMinutes(patch.idleMinutes)
          : settings.idleMinutes,
    });
    setSettings(next);
    setIdleDraft(String(next.idleMinutes));

    if (patch.hideSleepingWorkspaces !== undefined) {
      onHideSleepingWorkspacesChange?.(next.hideSleepingWorkspaces);
    }
    if (patch.enabled !== undefined || patch.idleMinutes !== undefined) {
      const policy: HibernationPolicy = {
        enabled: next.enabled,
        idleMinutes: next.idleMinutes,
      };
      onPolicyChange?.(policy);
      if (caller) {
        void caller<unknown>(HIBERNATION_CHANNELS.setPolicy, policy)
          .then(() => {
            if (aliveRef.current) setSyncedWithCore(true);
          })
          .catch(() => undefined);
      }
    }
  };

  return (
    <div className="hibernation-section" role="region" aria-label={c.title}>
      <SettingsGroupCard
        title={c.title}
        description={c.description}
        action={syncedWithCore ? <span className="settings-chip settings-chip--ok">{c.synced}</span> : undefined}
      >
        <SettingsSwitchRowControl
          label={c.enableLabel}
          description={c.enableDesc}
          checked={settings.enabled}
          onChange={(enabled) => commit({ enabled })}
        />

        <SettingsRowControl
          alignTop
          label={c.idleLabel}
          description={c.idleDesc}
          control={
            <div className="hibernation-idle-controls">
              <div className="orca-stepper">
                <button
                  type="button"
                  className="orca-stepper__btn"
                  aria-label={`${c.idleInputLabel} -`}
                  disabled={settings.idleMinutes <= MIN_HIBERNATION_IDLE_MINUTES}
                  onClick={() => commit({ idleMinutes: settings.idleMinutes - 1 })}
                >
                  −
                </button>
                <input
                  type="number"
                  aria-label={c.idleInputLabel}
                  min={MIN_HIBERNATION_IDLE_MINUTES}
                  max={MAX_HIBERNATION_IDLE_MINUTES}
                  step={1}
                  value={idleDraft}
                  onChange={(event) => {
                    const raw = event.currentTarget.value;
                    setIdleDraft(raw);
                    if (raw.trim() === "") return;
                    const parsed = Number(raw);
                    if (!Number.isFinite(parsed)) return;
                    if (parsed < MIN_HIBERNATION_IDLE_MINUTES || parsed > MAX_HIBERNATION_IDLE_MINUTES) {
                      commit({ idleMinutes: clampHibernationIdleMinutes(parsed) });
                    } else {
                      commit({ idleMinutes: parsed });
                    }
                  }}
                  onBlur={() => {
                    const parsed = idleDraft.trim() === "" ? Number.NaN : Number(idleDraft);
                    if (!Number.isFinite(parsed)) {
                      setIdleDraft(String(settings.idleMinutes));
                    } else {
                      commit({ idleMinutes: clampHibernationIdleMinutes(parsed) });
                    }
                  }}
                />
                <button
                  type="button"
                  className="orca-stepper__btn"
                  aria-label={`${c.idleInputLabel} +`}
                  disabled={settings.idleMinutes >= MAX_HIBERNATION_IDLE_MINUTES}
                  onClick={() => commit({ idleMinutes: settings.idleMinutes + 1 })}
                >
                  +
                </button>
                <span className="orca-stepper__suffix">{c.idleUnit}</span>
              </div>

              <div className="hibernation-presets" role="group" aria-label={c.presetsLabel}>
                {HIBERNATION_IDLE_PRESETS.map((preset) => (
                  <button
                    key={preset.minutes}
                    type="button"
                    className="hibernation-preset-chip"
                    aria-pressed={settings.idleMinutes === preset.minutes}
                    onClick={() => commit({ idleMinutes: preset.minutes })}
                  >
                    {preset.label[language]}
                  </button>
                ))}
              </div>
            </div>
          }
        />

        <SettingsSwitchRowControl
          label={c.hideSleepingLabel}
          description={c.hideSleepingDesc}
          checked={effectiveHideSleeping}
          onChange={(hideSleeping) => commit({ hideSleepingWorkspaces: hideSleeping })}
        />

        <div className="orca-settings-subhead">
          <h4>{c.guardsTitle}</h4>
        </div>

        <div className="orca-settings-block">
          <div className="hibernation-guards">
            <p className="settings-hint">{c.guardsHint}</p>
            <ul className="hibernation-guards__list" role="list" aria-label={c.guardsTitle}>
              {SAFETY_GUARDS[language].map((guard) => (
                <li key={guard.id} className="hibernation-guard-item" role="listitem">
                  <strong>{guard.title}</strong>
                  <span>{guard.description}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </SettingsGroupCard>
    </div>
  );
}
