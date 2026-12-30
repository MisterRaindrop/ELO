import { useEffect, useId, useRef, useState } from "react";
import type { Language } from "../../../shared/contracts";
import { cloudChannels, type CloudExecutionPolicy } from "../../../shared/cloud-sessions";
import { t } from "../../../shared/i18n";
import type { EnvironmentRecipe } from "../../../shared/project-contract";
import { CloudVmEnvironmentsSection } from "./CloudVmEnvironmentsSection";
import {
  SettingsGroupCard,
  SettingsRowControl,
  SettingsSegmented,
  SettingsSwitchRowControl,
} from "./orca-settings-controls";

export type SandboxMode = "off" | "read-only" | "workspace-write";
export type SandboxNetworkAccess = "none" | "loopback" | "full";

export interface SandboxSettings {
  mode: SandboxMode;
  networkAccess: SandboxNetworkAccess;
  autoApplyProjectContract: boolean;
}

export interface SandboxCapabilities {
  platform: string;
  seatbelt: boolean;
  bubblewrap: boolean;
  devcontainer: boolean;
  defaultBackend: string;
}

export interface ProjectContractInspection {
  found: boolean;
  path?: string;
  valid: boolean;
  errors?: string[];
  contract?: {
    name?: string;
    sandbox?: {
      mode?: string;
      network?: string;
    };
    verify?: {
      commands?: string[];
    };
    environments?: Record<string, EnvironmentRecipe>;
  };
}

export type SandboxInvoke = <T>(channel: string, payload?: unknown) => Promise<T>;

export interface SandboxSettingsSectionProps {
  language: Language;
  invoke?: SandboxInvoke;
  defaultWorkspaceRoot?: string;
}

const SANDBOX_CHANNELS = {
  get: "sandbox:get",
  set: "sandbox:set",
  capabilities: "sandbox:capabilities",
  inspectContract: "projectContract:inspect",
} as const;

const DEFAULT_SETTINGS: SandboxSettings = {
  mode: "off",
  networkAccess: "loopback",
  autoApplyProjectContract: true,
};

const bridgeInvoke: SandboxInvoke = async (channel, payload) => window.moshi.invoke(channel, payload);

function resolveInvoke(invoke?: SandboxInvoke): SandboxInvoke | undefined {
  if (invoke) return invoke;
  if (typeof window !== "undefined" && typeof window.moshi?.invoke === "function") {
    return bridgeInvoke;
  }
  return undefined;
}

function errorText(reason: unknown): string {
  const raw = reason instanceof Error ? reason.message : String(reason);
  return raw.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "");
}

function isSandboxSettings(value: unknown): value is SandboxSettings {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    (candidate.mode === "off" || candidate.mode === "read-only" || candidate.mode === "workspace-write") &&
    (candidate.networkAccess === "none" || candidate.networkAccess === "loopback" || candidate.networkAccess === "full") &&
    typeof candidate.autoApplyProjectContract === "boolean"
  );
}

function isSandboxCapabilities(value: unknown): value is SandboxCapabilities {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.platform === "string" &&
    typeof candidate.seatbelt === "boolean" &&
    typeof candidate.bubblewrap === "boolean" &&
    typeof candidate.devcontainer === "boolean" &&
    typeof candidate.defaultBackend === "string"
  );
}

function isContractInspection(value: unknown): value is ProjectContractInspection {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.found === "boolean" && typeof candidate.valid === "boolean";
}

const copy = {
  "zh-CN": {
    description: "限制 Agent 进程对文件系统与网络的访问权限，并可自动应用仓库根目录的 elo.yaml 项目契约。",
    modeLabel: "隔离模式",
    modeOffDesc: "不启用 OS 沙箱隔离，命令以当前用户默认权限运行。",
    networkDesc: "控制沙箱内进程是否可以访问外部网络。",
    networkLoopback: "仅本地回环",
    backendsLabel: "主机沙箱后端",
    backendsDesc: "检测当前主机可用的操作系统隔离引擎。",
    defaultBackend: (name: string) => `默认后端：${name}`,
    available: "可用",
    unavailableChip: "不可用",
    autoApplyLabel: "自动应用 elo.yaml 项目契约",
    autoApplyDesc: "打开包含 elo.yaml 的工作区时，自动应用其中声明的沙箱与校验规则。",
    cloudLabel: "允许在开启本机 OS 沙箱时启动云端会话（Codex 云端 / AGY 云端）",
    cloudDesc: "云端会话在厂商托管的容器中执行，本机的 Seatbelt 或 bwrap 限制不适用于这些容器。",
    cloudUnavailable: "暂时无法读取云端执行策略。",
    contractDesc: "检查指定工作区根目录的 elo.yaml 配置，预览沙箱策略与校验命令。",
    workspacePlaceholder: "输入工作区绝对路径，例如 /Users/you/project",
    workspaceLabel: "工作区路径",
    inspecting: "正在校验…",
    contractInvalid: "elo.yaml 校验未通过。",
    contractName: "项目名称",
    contractSandbox: "沙箱策略",
    contractVerify: "校验命令",
    noVerifyCommands: "未声明校验命令",
    saved: "沙箱设置已更新",
    unavailable: "当前环境暂不支持沙箱设置（后端未就绪）。",
    inspectEmpty: "请先输入工作区路径。",
    inspectUnavailable: "当前环境暂不支持项目契约检查。",
  },
  en: {
    description: "Restrict Agent filesystem and network access with OS isolation, and optionally apply repository elo.yaml project contracts.",
    modeLabel: "Isolation mode",
    modeOffDesc: "OS sandbox is disabled; commands run with your normal user permissions.",
    networkDesc: "Control whether sandboxed processes can reach the network.",
    networkLoopback: "Loopback only",
    backendsLabel: "Host sandbox backends",
    backendsDesc: "OS isolation engines detected on this host.",
    defaultBackend: (name: string) => `Default backend: ${name}`,
    available: "Available",
    unavailableChip: "Unavailable",
    autoApplyLabel: "Auto-apply elo.yaml project contract",
    autoApplyDesc: "Automatically apply sandbox and verification settings declared in a workspace's elo.yaml.",
    cloudLabel: "Allow Cloud Sessions While Local OS Sandbox Is Enabled",
    cloudDesc: "Codex Cloud and AGY Cloud run in vendor-hosted containers. Local Seatbelt and bwrap restrictions do not apply to those containers.",
    cloudUnavailable: "Cloud execution policy is unavailable.",
    contractDesc: "Inspect a workspace root for elo.yaml and preview its sandbox policy and verification commands.",
    workspacePlaceholder: "Enter workspace path, e.g. /Users/you/project",
    workspaceLabel: "Workspace path",
    inspecting: "Validating…",
    contractInvalid: "elo.yaml failed validation.",
    contractName: "Project",
    contractSandbox: "Sandbox policy",
    contractVerify: "Verification commands",
    noVerifyCommands: "No verification commands declared",
    saved: "Sandbox settings updated",
    unavailable: "Sandbox controls are unavailable in this environment.",
    inspectEmpty: "Enter a workspace root path first.",
    inspectUnavailable: "Project contract inspection is unavailable in this environment.",
  },
} as const;

function backendLabel(language: Language, backend: string): string {
  if (backend === "seatbelt") return t(language, "sandbox.backend.seatbelt");
  if (backend === "bubblewrap") return t(language, "sandbox.backend.bubblewrap");
  if (backend === "devcontainer") return t(language, "sandbox.backend.devcontainer");
  return backend;
}

/** This consent has its own store and must never be part of a sandbox:set patch. */
function CloudExecutionToggle({ language, invoke }: { language: Language; invoke: SandboxInvoke }): React.JSX.Element {
  const c = copy[language];
  const [allowed, setAllowed] = useState<boolean>();
  const [saving, setSaving] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    setAllowed(undefined);
    setUnavailable(false);
    void invoke<CloudExecutionPolicy>(cloudChannels.policyGet).then((policy) => {
      if (!active) return;
      if (typeof policy?.allowCloudExecution === "boolean") setAllowed(policy.allowCloudExecution);
      else setUnavailable(true);
    }, () => { if (active) setUnavailable(true); });
    return () => { active = false; };
  }, [invoke]);

  const updatePolicy = async (allowCloudExecution: boolean): Promise<void> => {
    if (saving || allowed === undefined) return;
    setSaving(true);
    setError("");
    try {
      const updated = await invoke<CloudExecutionPolicy>(cloudChannels.policySet, { allowCloudExecution });
      setAllowed(updated?.allowCloudExecution ?? allowCloudExecution);
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <SettingsSwitchRowControl
        label={c.cloudLabel}
        description={unavailable ? c.cloudUnavailable : c.cloudDesc}
        checked={allowed === true}
        disabled={saving || allowed === undefined}
        onChange={(value) => void updatePolicy(value)}
      />
      {error ? <div className="orca-settings-block">
        <p className="orca-settings-error" role="alert">{t(language, "app.error")}: {error}</p>
      </div> : null}
    </>
  );
}

/** OS Sandbox settings & elo.yaml project contract preview section. */
export function SandboxSettingsSection({
  language,
  invoke,
  defaultWorkspaceRoot = "",
}: SandboxSettingsSectionProps): React.JSX.Element {
  const c = copy[language];
  const caller = resolveInvoke(invoke);
  const workspaceInputId = useId();
  const [settings, setSettings] = useState<SandboxSettings>(DEFAULT_SETTINGS);
  const [capabilities, setCapabilities] = useState<SandboxCapabilities | null>(null);
  const [loading, setLoading] = useState(Boolean(caller));
  const [unavailable, setUnavailable] = useState(!caller);
  const [saving, setSaving] = useState(false);
  const [statusMessage, setStatusMessage] = useState("");
  const [errorMessage, setErrorMessage] = useState("");

  const [workspaceRoot, setWorkspaceRoot] = useState(defaultWorkspaceRoot);
  const [inspecting, setInspecting] = useState(false);
  const [inspection, setInspection] = useState<ProjectContractInspection | null>(null);
  const [inspectError, setInspectError] = useState("");
  const aliveRef = useRef(true);

  useEffect(() => {
    if (defaultWorkspaceRoot && !workspaceRoot) {
      setWorkspaceRoot(defaultWorkspaceRoot);
    }
  }, [defaultWorkspaceRoot, workspaceRoot]);

  useEffect(() => {
    aliveRef.current = true;
    if (!caller) {
      setLoading(false);
      setUnavailable(true);
      return () => {
        aliveRef.current = false;
      };
    }

    setLoading(true);
    setUnavailable(false);
    setErrorMessage("");

    void Promise.allSettled([
      caller<unknown>(SANDBOX_CHANNELS.get),
      caller<unknown>(SANDBOX_CHANNELS.capabilities),
    ]).then(([settingsResult, capsResult]) => {
      if (!aliveRef.current) return;
      const gotSettings = settingsResult.status === "fulfilled" && isSandboxSettings(settingsResult.value);
      const gotCaps = capsResult.status === "fulfilled" && isSandboxCapabilities(capsResult.value);

      if (gotSettings) {
        setSettings(settingsResult.value as SandboxSettings);
      }
      if (gotCaps) {
        setCapabilities(capsResult.value as SandboxCapabilities);
      }
      setUnavailable(!gotSettings && !gotCaps);
      setLoading(false);
    });

    return () => {
      aliveRef.current = false;
    };
  }, [caller]);

  const updateSettings = async (patch: Partial<SandboxSettings>): Promise<void> => {
    if (!caller || unavailable || saving) return;
    const previous = settings;
    const optimistic: SandboxSettings = { ...previous, ...patch };
    setSettings(optimistic);
    setSaving(true);
    setErrorMessage("");
    setStatusMessage("");
    try {
      const updated = await caller<unknown>(SANDBOX_CHANNELS.set, patch);
      if (!aliveRef.current) return;
      if (isSandboxSettings(updated)) {
        setSettings(updated);
      }
      setStatusMessage(c.saved);
    } catch (reason) {
      if (!aliveRef.current) return;
      setSettings(previous);
      setStatusMessage("");
      setErrorMessage(errorText(reason));
    } finally {
      if (aliveRef.current) setSaving(false);
    }
  };

  const inspectContract = async (): Promise<void> => {
    const trimmed = workspaceRoot.trim();
    if (!trimmed) {
      setInspectError(c.inspectEmpty);
      setInspection(null);
      return;
    }
    if (!caller) {
      setInspectError(c.inspectUnavailable);
      setInspection(null);
      return;
    }
    setInspecting(true);
    setInspectError("");
    try {
      const result = await caller<unknown>(SANDBOX_CHANNELS.inspectContract, { workspaceRoot: trimmed });
      if (!aliveRef.current) return;
      if (isContractInspection(result)) {
        setInspection(result);
      } else {
        setInspection(null);
        setInspectError(c.inspectUnavailable);
      }
    } catch (reason) {
      if (!aliveRef.current) return;
      setInspection(null);
      setInspectError(errorText(reason));
    } finally {
      if (aliveRef.current) setInspecting(false);
    }
  };

  const modeDescription =
    settings.mode === "read-only"
      ? t(language, "sandbox.mode.read-only.description")
      : settings.mode === "workspace-write"
        ? t(language, "sandbox.mode.workspace-write.description")
        : c.modeOffDesc;

  const noBackendAvailable =
    capabilities !== null &&
    !capabilities.seatbelt &&
    !capabilities.bubblewrap &&
    !capabilities.devcontainer;

  return (
    <div className="phase2-section" role="region" aria-label={t(language, "sandbox.title")}>
      <SettingsGroupCard
        title={t(language, "sandbox.title")}
        description={c.description}
      >
        {loading ? (
          <div className="orca-settings-block">
            <p className="settings-hint" role="status">{t(language, "app.loading")}</p>
          </div>
        ) : unavailable ? (
          <div className="orca-settings-block">
            <p className="settings-hint" role="status">{c.unavailable}</p>
          </div>
        ) : (
          <>
            {capabilities ? (
              <SettingsRowControl
                alignTop
                label={c.backendsLabel}
                description={
                  <>
                    <span>{c.backendsDesc}</span>
                    {capabilities.defaultBackend && capabilities.defaultBackend !== "none" ? (
                      <span className="phase2-inline-meta">
                        {" · "}
                        {c.defaultBackend(backendLabel(language, capabilities.defaultBackend))}
                        {" ("}
                        {capabilities.platform}
                        {")"}
                      </span>
                    ) : null}
                  </>
                }
                control={
                  <div className="settings-list__chips" aria-label={c.backendsLabel}>
                    <span className={`settings-chip${capabilities.seatbelt ? " settings-chip--ok" : ""}`}>
                      {t(language, "sandbox.backend.seatbelt")} · {capabilities.seatbelt ? c.available : c.unavailableChip}
                    </span>
                    <span className={`settings-chip${capabilities.bubblewrap ? " settings-chip--ok" : ""}`}>
                      {t(language, "sandbox.backend.bubblewrap")} · {capabilities.bubblewrap ? c.available : c.unavailableChip}
                    </span>
                    <span className={`settings-chip${capabilities.devcontainer ? " settings-chip--ok" : ""}`}>
                      {t(language, "sandbox.backend.devcontainer")} · {capabilities.devcontainer ? c.available : c.unavailableChip}
                    </span>
                  </div>
                }
              />
            ) : null}

            {noBackendAvailable ? (
              <div className="orca-settings-block">
                <p className="orca-settings-warn" role="status">
                  {t(language, "sandbox.backend.unavailable", {
                    backend: backendLabel(language, capabilities.defaultBackend || capabilities.platform),
                  })}
                </p>
              </div>
            ) : null}

            <SettingsRowControl
              label={c.modeLabel}
              description={modeDescription}
              control={
                <SettingsSegmented<SandboxMode>
                  ariaLabel={c.modeLabel}
                  value={settings.mode}
                  disabled={saving}
                  onChange={(mode) => void updateSettings({ mode })}
                  options={[
                    { value: "off", label: t(language, "sandbox.mode.off") },
                    { value: "read-only", label: t(language, "sandbox.mode.read-only") },
                    { value: "workspace-write", label: t(language, "sandbox.mode.workspace-write") },
                  ]}
                />
              }
            />

            <SettingsRowControl
              label={t(language, "sandbox.network.label")}
              description={c.networkDesc}
              control={
                <SettingsSegmented<SandboxNetworkAccess>
                  ariaLabel={t(language, "sandbox.network.label")}
                  value={settings.networkAccess}
                  disabled={saving || settings.mode === "off"}
                  onChange={(networkAccess) => void updateSettings({ networkAccess })}
                  options={[
                    { value: "none", label: t(language, "sandbox.network.off") },
                    { value: "loopback", label: c.networkLoopback },
                    { value: "full", label: t(language, "sandbox.network.on") },
                  ]}
                />
              }
            />

            <SettingsSwitchRowControl
              label={c.autoApplyLabel}
              description={c.autoApplyDesc}
              checked={settings.autoApplyProjectContract}
              disabled={saving}
              onChange={(autoApplyProjectContract) => void updateSettings({ autoApplyProjectContract })}
            />

            {settings.mode !== "off" && caller ? <CloudExecutionToggle language={language} invoke={caller} /> : null}

            {errorMessage ? (
              <div className="orca-settings-block">
                <p className="orca-settings-error" role="alert">
                  {t(language, "app.error")}: {errorMessage}
                </p>
              </div>
            ) : statusMessage ? (
              <div className="orca-settings-block">
                <p className="settings-hint settings-list__note--ok" role="status">{statusMessage}</p>
              </div>
            ) : null}
          </>
        )}

        <div className="orca-settings-subhead">
          <h4>{t(language, "contract.title")} (<code>elo.yaml</code>)</h4>
        </div>

        <div className="orca-settings-block">
          <p className="settings-hint">{c.contractDesc}</p>
          <form
            className="phase2-contract-bar"
            onSubmit={(event) => {
              event.preventDefault();
              void inspectContract();
            }}
          >
            <label htmlFor={workspaceInputId} className="phase2-sr-only">
              {c.workspaceLabel}
            </label>
            <input
              id={workspaceInputId}
              type="text"
              className="phase2-contract-bar__input"
              aria-label={c.workspaceLabel}
              placeholder={c.workspacePlaceholder}
              value={workspaceRoot}
              onChange={(event) => setWorkspaceRoot(event.currentTarget.value)}
            />
            <button
              type="submit"
              className="settings-button settings-button--primary"
              disabled={inspecting || !caller}
            >
              {inspecting ? c.inspecting : t(language, "contract.validate")}
            </button>
          </form>

          {inspectError ? (
            <p className="orca-settings-error" role="alert">{inspectError}</p>
          ) : null}

          {inspection ? (
            <div className="phase2-contract-preview" role="status" aria-live="polite">
              {!inspection.found ? (
                <p className="settings-hint">
                  {t(language, "contract.missing", { path: inspection.path || workspaceRoot.trim() })}
                </p>
              ) : !inspection.valid ? (
                <div className="phase2-contract-errors" role="alert">
                  <div className="phase2-contract-header">
                    <span className="settings-chip settings-chip--error">{c.contractInvalid}</span>
                    {inspection.path ? <code className="mono">{inspection.path}</code> : null}
                  </div>
                  {inspection.errors && inspection.errors.length > 0 ? (
                    <ul className="phase2-bullet-list">
                      {inspection.errors.map((err, index) => (
                        <li key={`${index}-${err}`}>{err}</li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              ) : (
                <div className="phase2-contract-valid">
                  <div className="phase2-contract-header">
                    <span className="settings-chip settings-chip--ok">{t(language, "contract.valid")}</span>
                    {inspection.path ? <code className="mono">{inspection.path}</code> : null}
                  </div>
                  {inspection.contract ? (
                    <dl className="phase2-contract-dl">
                      {inspection.contract.name ? (
                        <>
                          <dt>{c.contractName}</dt>
                          <dd>{inspection.contract.name}</dd>
                        </>
                      ) : null}
                      {inspection.contract.sandbox ? (
                        <>
                          <dt>{c.contractSandbox}</dt>
                          <dd className="mono">
                            {[
                              inspection.contract.sandbox.mode ? `mode=${inspection.contract.sandbox.mode}` : null,
                              inspection.contract.sandbox.network ? `network=${inspection.contract.sandbox.network}` : null,
                            ]
                              .filter(Boolean)
                              .join(" · ") || "—"}
                          </dd>
                        </>
                      ) : null}
                      <dt>{c.contractVerify}</dt>
                      <dd>
                        {inspection.contract.verify?.commands && inspection.contract.verify.commands.length > 0 ? (
                          <ul className="phase2-cmd-list">
                            {inspection.contract.verify.commands.map((cmd, idx) => (
                              <li key={`${idx}-${cmd}`}>
                                <code className="mono">{cmd}</code>
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <span className="settings-hint">{c.noVerifyCommands}</span>
                        )}
                      </dd>
                    </dl>
                  ) : null}
                </div>
              )}
            </div>
          ) : null}
        </div>
      </SettingsGroupCard>

      <CloudVmEnvironmentsSection
        language={language}
        recipes={inspection?.valid ? inspection.contract?.environments : undefined}
        workspaceRoot={workspaceRoot.trim() || undefined}
        invoke={invoke}
      />
    </div>
  );
}
