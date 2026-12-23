import { useEffect, useRef, useState } from "react";
import type { Language } from "../../../../shared/contracts";
import type { TerminalDaemonDiagnostic } from "../../../../shared/settings/terminal-channels";
import {
  SettingsDisclosure,
  SettingsGroupCard,
  SettingsRowControl,
  SettingsSegmented,
} from "../orca-settings-controls";
import {
  analyzeDaemonFallback,
  countRustDomains,
  ENGINE_ROLLOUT_DOMAINS,
  engineRoutingChannels,
  hasAnyRustEnabled,
  loadEngineRolloutSettings,
  normalizeEngineRolloutSettings,
  resolveDomainTarget,
  rollbackAllToLegacyNode,
  saveEngineRolloutSettings,
  type EngineRolloutDomainId,
  type EngineRolloutSettings,
  type EngineRolloutStorage,
  type EngineTarget,
} from "./engine-rollout-settings";

export type EngineRolloutInvoke = (channel: string, payload?: unknown) => Promise<unknown>;

export interface EngineRolloutSectionProps {
  language: Language;
  /** Optional live daemon diagnostics reported by TerminalSessionsSection. */
  diagnostics?: readonly TerminalDaemonDiagnostic[] | null;
  /** Optional IPC invoker for syncing persisted domain routing with the backend. */
  invoke?: EngineRolloutInvoke;
  /** Optional storage override for deterministic tests. */
  storage?: EngineRolloutStorage;
  /** Optional observer notified whenever rollout settings change. */
  onSettingsChange?: (settings: EngineRolloutSettings) => void;
}

const DOMAIN_LABELS: Record<EngineRolloutDomainId, Record<Language, string>> = {
  knowledge: { "zh-CN": "知识库", en: "Knowledge" },
  worktrees: { "zh-CN": "Worktree 管理", en: "Worktrees" },
  "cli-update": { "zh-CN": "Agent CLI 更新", en: "Agent CLI updates" },
  search: { "zh-CN": "会话搜索", en: "Session search" },
  "usage-stats": { "zh-CN": "统计与用量", en: "Usage stats" },
  "agent-hub": { "zh-CN": "Agent Hub", en: "Agent Hub" },
  "terminal-delivery": { "zh-CN": "终端传输", en: "Terminal delivery" },
  "core-db": { "zh-CN": "核心数据库", en: "Core database" },
  bots: { "zh-CN": "Bots 引擎", en: "Bots engine" },
  "connectors-mcp": { "zh-CN": "连接器与 MCP", en: "Connectors & MCP" },
  autopilot: { "zh-CN": "Autopilot", en: "Autopilot" },
  agents: { "zh-CN": "Agent 运行时", en: "Agent runtime" },
  mobile: { "zh-CN": "移动端同步", en: "Mobile sync" },
  "voice-control": { "zh-CN": "语音控制", en: "Voice control" },
};

const copy = {
  "zh-CN": {
    title: "引擎灰度与回退",
    description: "管理 Rust 原生引擎（elo-core）与传统 Node 引擎之间的路由切换，并在异常时一键安全回退。",
    defaultEngineLabel: "默认本地引擎",
    defaultEngineDesc: "控制新建本地后台进程与运行时能力优先使用的引擎；切换后不会删除现有会话或数据。",
    engineLegacyNode: "传统 Node",
    engineRust: "Rust (elo-core)",
    rollbackAll: "全部回退到传统 Node",
    rollbackTitle: "即时安全回退",
    rollbackActiveNotice: "当前已启用 Rust 路由。如遇兼容性或稳定性问题，可随时点击「全部回退到传统 Node」立即恢复传统 Node 路径；已在运行的 Rust 终端会平滑排空，也可在上方会话管理中重启后台进程。",
    rollbackLegacyNotice: "当前所有领域均运行在传统 Node 回退路径上。现有终端、数据库与设置完全兼容，可按需逐步开启 Rust 引擎。",
    rollbackCompleted: "已全部回退到传统 Node，新请求与新会话将立即使用传统 Node 引擎。",
    chipLegacyOnly: "传统 Node",
    chipFallback: "已回退至传统 Node",
    chipRustActive: (count: number, total: number) => `Rust · ${count}/${total} 领域`,
    domainsDisclosure: (count: number, total: number) => `按领域精细路由（${count}/${total} 已启用 Rust）`,
    domainsHint: "每个领域可独立在传统 Node 与 Rust 间切换；未显式启用的领域默认保持在传统 Node。",
    diagnosticHeading: "Rust 与传统 Node 回退诊断",
    diagnosticFallback: (version: string, terminals: number) =>
      `已配置优先使用 Rust，但当前活跃后台进程已回退到传统 Node（版本 ${version}，活跃终端 ${terminals}）。建议保持回退或点击下方按钮将配置同步回传统 Node。`,
    diagnosticBlockedMissingProof: (engine: "rust" | "node", version: string) =>
      `引擎切换被阻止：后台进程（${engine === "rust" ? "Rust" : "传统 Node"} ${version}）无法验证终端归属。请重启后台进程或回退到传统 Node。`,
    diagnosticBlockedUnreachable: (engine: "rust" | "node", version: string) =>
      `引擎切换被阻止：后台进程（${engine === "rust" ? "Rust" : "传统 Node"} ${version}）当前不可连接。请刷新诊断或回退到传统 Node。`,
    diagnosticCoexistence: (count: number, rustTerminals: number, nodeTerminals: number) =>
      `检测到 ${count} 个后台进程并存（Rust 活跃终端 ${rustTerminals}，传统 Node 活跃终端 ${nodeTerminals}）。旧进程会在终端结束后自动排空释放。`,
    diagnosticRustActive: (version: string, terminals: number) =>
      `Rust 后台进程运行正常（版本 ${version}，活跃终端 ${terminals}）。`,
    diagnosticNodeActive: (version: string, terminals: number) =>
      `传统 Node 后台进程运行正常（版本 ${version}，活跃终端 ${terminals}）。`,
    diagnosticUnavailable: "当前无法读取后台进程诊断，已保留本地持久化的引擎路由配置。",
    syncError: "无法将引擎路由同步到后台进程，更改已保存在本地。",
    domainAria: (name: string) => `${name} 引擎目标`,
  },
  en: {
    title: "Engine rollout & rollback",
    description: "Manage routing between the native Rust engine (elo-core) and Legacy Node, with instant safe rollback.",
    defaultEngineLabel: "Preferred local engine",
    defaultEngineDesc: "Chooses the engine for new local daemon and runtime operations without deleting existing sessions or data.",
    engineLegacyNode: "Legacy Node",
    engineRust: "Rust (elo-core)",
    rollbackAll: "Roll back all to Legacy Node",
    rollbackTitle: "Instant safe rollback",
    rollbackActiveNotice: "Rust routing is enabled. If you hit any compatibility or stability issue, choose Roll back all to Legacy Node to route new operations back immediately. Existing Rust daemon terminals drain gracefully or can be restarted in Session management above.",
    rollbackLegacyNotice: "All domains are currently routed to the Legacy Node fallback path. Existing terminals, databases, and settings remain intact, and you can opt into Rust incrementally.",
    rollbackCompleted: "Rolled back all domains to Legacy Node. New requests and sessions will use Legacy Node immediately.",
    chipLegacyOnly: "Legacy Node",
    chipFallback: "Fallback to Legacy Node",
    chipRustActive: (count: number, total: number) => `Rust · ${count}/${total} domains`,
    domainsDisclosure: (count: number, total: number) => `Per-domain routing (${count}/${total} on Rust)`,
    domainsHint: "Toggle individual domains between Legacy Node and Rust. Unspecified domains default to Legacy Node.",
    diagnosticHeading: "Rust vs Legacy Node fallback diagnostics",
    diagnosticFallback: (version: string, terminals: number) =>
      `Rust is preferred, but the active daemon fell back to Legacy Node (version ${version}, active terminals ${terminals}). You can keep running on Legacy Node or align persisted settings back to Legacy Node below.`,
    diagnosticBlockedMissingProof: (engine: "rust" | "node", version: string) =>
      `Engine switch blocked: daemon (${engine === "rust" ? "Rust" : "Legacy Node"} ${version}) cannot verify terminal ownership. Restart the daemon or roll back to Legacy Node.`,
    diagnosticBlockedUnreachable: (engine: "rust" | "node", version: string) =>
      `Engine switch blocked: daemon (${engine === "rust" ? "Rust" : "Legacy Node"} ${version}) is unreachable. Refresh diagnostics or roll back to Legacy Node.`,
    diagnosticCoexistence: (count: number, rustTerminals: number, nodeTerminals: number) =>
      `${count} daemon instances are coexisting (Rust terminals: ${rustTerminals}, Legacy Node terminals: ${nodeTerminals}). Draining daemons release resources automatically once their terminals finish.`,
    diagnosticRustActive: (version: string, terminals: number) =>
      `Rust daemon is active and healthy (version ${version}, active terminals ${terminals}).`,
    diagnosticNodeActive: (version: string, terminals: number) =>
      `Legacy Node daemon is active (version ${version}, active terminals ${terminals}).`,
    diagnosticUnavailable: "Daemon diagnostics could not be read; persisted local engine routing settings remain active.",
    syncError: "Could not sync engine routing to the background service; changes were saved locally.",
    domainAria: (name: string) => `${name} engine target`,
  },
} as const;

export function EngineRolloutSection({
  language,
  diagnostics,
  invoke,
  storage,
  onSettingsChange,
}: EngineRolloutSectionProps): React.JSX.Element {
  const c = copy[language];
  const [settings, setSettings] = useState<EngineRolloutSettings>(() => loadEngineRolloutSettings(storage));
  const [rolledBackJustNow, setRolledBackJustNow] = useState(false);
  const [syncError, setSyncError] = useState(false);
  const [saving, setSaving] = useState(false);
  const aliveRef = useRef(true);
  const writeSequenceRef = useRef(0);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!invoke) return;
    let active = true;
    const sequenceAtStart = writeSequenceRef.current;
    void invoke(engineRoutingChannels.get)
      .then((remote) => {
        if (!active || !aliveRef.current || writeSequenceRef.current !== sequenceAtStart) return;
        if (!remote || typeof remote !== "object") return;
        const normalized = saveEngineRolloutSettings(normalizeEngineRolloutSettings(remote), storage);
        setSettings(normalized);
        setSyncError(false);
      })
      .catch(() => {
        // Keep local persisted settings when backend engine-routing IPC is unavailable.
      });
    return () => {
      active = false;
    };
  }, [invoke, storage]);

  const persist = async (next: EngineRolloutSettings, fromRollback = false): Promise<void> => {
    const requestId = ++writeSequenceRef.current;
    const normalized = saveEngineRolloutSettings(next, storage);
    setSettings(normalized);
    setRolledBackJustNow(fromRollback);
    setSyncError(false);
    onSettingsChange?.(normalized);

    if (!invoke) return;
    setSaving(true);
    try {
      const response = await invoke(engineRoutingChannels.set, normalized);
      if (!aliveRef.current || requestId !== writeSequenceRef.current) return;
      if (response && typeof response === "object") {
        const synced = saveEngineRolloutSettings(normalizeEngineRolloutSettings(response), storage);
        setSettings(synced);
      }
    } catch {
      if (aliveRef.current && requestId === writeSequenceRef.current) setSyncError(true);
    } finally {
      if (aliveRef.current && requestId === writeSequenceRef.current) setSaving(false);
    }
  };

  const rustDomainCount = countRustDomains(settings);
  const anyRust = hasAnyRustEnabled(settings);
  const fallback = analyzeDaemonFallback(settings, diagnostics);
  const isFallbackWarning = fallback.kind === "fallback-to-node" || fallback.kind === "routing-blocked";

  const chipLabel = isFallbackWarning
    ? c.chipFallback
    : anyRust
      ? c.chipRustActive(rustDomainCount, ENGINE_ROLLOUT_DOMAINS.length)
      : c.chipLegacyOnly;

  const chipClass = isFallbackWarning
    ? "settings-chip settings-chip--warn"
    : anyRust
      ? "settings-chip settings-chip--ok"
      : "settings-chip";

  const renderDiagnosticSummary = (): React.JSX.Element | null => {
    if (fallback.kind === "idle") return null;

    let message: string;
    let toneClass = "engine-rollout__diagnostic";
    if (fallback.kind === "fallback-to-node") {
      message = c.diagnosticFallback(fallback.daemonVersion, fallback.terminals);
      toneClass = "engine-rollout__diagnostic engine-rollout__diagnostic--warn";
    } else if (fallback.kind === "routing-blocked") {
      message = fallback.reason === "missing-owner-proof"
        ? c.diagnosticBlockedMissingProof(fallback.activeEngine, fallback.daemonVersion)
        : c.diagnosticBlockedUnreachable(fallback.activeEngine, fallback.daemonVersion);
      toneClass = "engine-rollout__diagnostic engine-rollout__diagnostic--warn";
    } else if (fallback.kind === "coexistence") {
      message = c.diagnosticCoexistence(fallback.daemonCount, fallback.rustTerminals, fallback.nodeTerminals);
    } else if (fallback.kind === "rust-active") {
      message = c.diagnosticRustActive(fallback.daemonVersion, fallback.terminals);
      toneClass = "engine-rollout__diagnostic engine-rollout__diagnostic--ok";
    } else if (fallback.kind === "node-active") {
      message = c.diagnosticNodeActive(fallback.daemonVersion, fallback.terminals);
    } else {
      message = c.diagnosticUnavailable;
    }

    return (
      <div className="orca-settings-block">
        <div className={toneClass}>
          <strong className="engine-rollout__heading">{c.diagnosticHeading}</strong>
          <p className="settings-hint">{message}</p>
        </div>
      </div>
    );
  };

  return (
    <div className="engine-rollout" role="region" aria-label={c.title}>
      <SettingsGroupCard
        title={c.title}
        description={c.description}
        action={<span className={chipClass}>{chipLabel}</span>}
      >
        <SettingsRowControl
          label={c.defaultEngineLabel}
          description={c.defaultEngineDesc}
          control={
            <SettingsSegmented<EngineTarget>
              ariaLabel={c.defaultEngineLabel}
              value={settings.defaultEngine}
              disabled={saving}
              onChange={(engine) => void persist({ ...settings, defaultEngine: engine }, false)}
              options={[
                { value: "legacy-node", label: c.engineLegacyNode },
                { value: "rust", label: c.engineRust },
              ]}
            />
          }
        />

        {renderDiagnosticSummary()}

        <div className="orca-settings-block">
          <div className={`engine-rollout__notice${anyRust ? " engine-rollout__notice--active" : ""}`}>
            <div className="engine-rollout__notice-copy">
              <strong className="engine-rollout__heading">{c.rollbackTitle}</strong>
              <p className="settings-hint">
                {rolledBackJustNow
                  ? c.rollbackCompleted
                  : anyRust
                    ? c.rollbackActiveNotice
                    : c.rollbackLegacyNotice}
              </p>
            </div>
            {anyRust ? (
              <button
                type="button"
                className="settings-button settings-button--small"
                disabled={saving}
                onClick={() => void persist(rollbackAllToLegacyNode(), true)}
              >
                {c.rollbackAll}
              </button>
            ) : null}
          </div>
          {syncError ? <p className="orca-settings-error" role="alert">{c.syncError}</p> : null}
        </div>

        <div className="orca-settings-block">
          <SettingsDisclosure
            label={c.domainsDisclosure(rustDomainCount, ENGINE_ROLLOUT_DOMAINS.length)}
            defaultOpen={rustDomainCount > 0}
          >
            <div className="engine-rollout__domains">
              <p className="settings-hint">{c.domainsHint}</p>
              {ENGINE_ROLLOUT_DOMAINS.map((domain) => {
                const target = resolveDomainTarget(settings, domain);
                const domainName = DOMAIN_LABELS[domain][language];
                return (
                  <SettingsRowControl
                    key={domain}
                    label={domainName}
                    description={<code className="mono">{domain}</code>}
                    control={
                      <SettingsSegmented<EngineTarget>
                        ariaLabel={c.domainAria(domainName)}
                        value={target}
                        disabled={saving}
                        onChange={(nextTarget) => {
                          const nextDomains = { ...settings.domains };
                          if (nextTarget === "legacy-node") delete nextDomains[domain];
                          else nextDomains[domain] = nextTarget;
                          void persist({ ...settings, domains: nextDomains }, false);
                        }}
                        options={[
                          { value: "legacy-node", label: c.engineLegacyNode },
                          { value: "rust", label: c.engineRust },
                        ]}
                      />
                    }
                  />
                );
              })}
            </div>
          </SettingsDisclosure>
        </div>
      </SettingsGroupCard>
    </div>
  );
}
