import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { Language } from "../../../shared/contracts";
import type { VoiceRuntimeInstallStatus } from "../../../shared/voice-runtime-manifest";
import { voiceRuntimeChannels, type VoiceActionApprovalMode, type VoiceFeatureSettings } from "../../../shared/voice-settings";
import { SettingsDisclosure } from "../forms/orca-settings-controls";
import { activeLanguage } from "../locale";
import { QwenRuntimeSettings } from "./QwenRuntimeSettings";
import { voiceSettingsText } from "./voice-settings-copy";
import { updateVoiceFeatureSettings, useVoiceFeatureSettings } from "./voice-plugin";
import { publishQwenRuntime, subscribeVoiceCalls, voiceCallActive } from "./voice-shared-state";
import "./VoiceSidebar.css";

export { voiceRuntimeChannels };

type RuntimeAction = Exclude<keyof typeof voiceRuntimeChannels, "status" | "importPackage">;
type LocalizedText = Record<Language, string>;
type FeatureSwitch = Exclude<keyof VoiceFeatureSettings, "providerCrossSessionConsent" | "actionApprovalMode">;

const approvalModeOptions: readonly { value: VoiceActionApprovalMode; label: LocalizedText; help: LocalizedText }[] = [
  { value: "approve-each", label: { "zh-CN": "默认", en: "Default" }, help: { "zh-CN": "默认（写入或派发前询问你）", en: "Default (ask before writes or dispatches)" } },
  { value: "read-only", label: { "zh-CN": "只读", en: "Read-only" }, help: { "zh-CN": "只读（禁止写入与派发）", en: "Read-only (no writes or dispatches)" } },
  { value: "auto-low-risk", label: { "zh-CN": "自动", en: "Auto" }, help: { "zh-CN": "自动（任务自动，跨会话派发前询问你）", en: "Auto (tasks auto, ask before cross-session dispatches)" } },
  { value: "full-auto", label: { "zh-CN": "完全访问", en: "Full access" }, help: { "zh-CN": "完全访问（自动执行并记审计）", en: "Full access (auto-execute with audit)" } },
];

const featureLabels: Record<FeatureSwitch, LocalizedText> = {
  realtimeVoiceEnabled: { "zh-CN": "实时语音", en: "Realtime voice" },
  codexVoiceEnabled: { "zh-CN": "Codex 订阅语音", en: "Codex subscription voice" },
  geminiLiveEnabled: { "zh-CN": "Gemini Live（灰度）", en: "Gemini Live (preview)" },
  localVoiceEnabled: { "zh-CN": "本地语音（LiveKit + Qwen）", en: "Local voice (LiveKit + Qwen)" },
  nativeToolsWriteEnabled: { "zh-CN": "原生项目写入", en: "Native project writes" },
  crossSessionReadEnabled: { "zh-CN": "跨会话只读", en: "Cross-session read access" },
  writeActionsEnabled: { "zh-CN": "动作写操作", en: "Write actions" },
  localRuntimeAutoStart: { "zh-CN": "自动启动本地语音运行时", en: "Start local voice runtime automatically" },
};

const featureDescriptions: Record<FeatureSwitch, LocalizedText> = {
  realtimeVoiceEnabled: { "zh-CN": "启用工作台的实时语音讨论。", en: "Enable live voice discussions in the workspace." },
  codexVoiceEnabled: { "zh-CN": "复用本机 ChatGPT 订阅，WebRTC 直连，无需本地运行时。", en: "Uses your local ChatGPT subscription over WebRTC without a local runtime." },
  geminiLiveEnabled: { "zh-CN": "在通话引擎中开放 Gemini Live。", en: "Make Gemini Live available as a call engine." },
  localVoiceEnabled: { "zh-CN": "离线私密运行，依赖下方本地运行时与语音模型组件。", en: "Runs locally and relies on the local runtime and speech components below." },
  crossSessionReadEnabled: { "zh-CN": "仅授权的 Provider 可读取其他会话。", en: "Only approved providers can read other sessions." },
  nativeToolsWriteEnabled: { "zh-CN": "允许原生语音工具写入项目。", en: "Allow native voice tools to write to the project." },
  writeActionsEnabled: { "zh-CN": "允许语音提出需审批的写操作。", en: "Allow voice to propose writes for approval." },
  localRuntimeAutoStart: { "zh-CN": "实时语音开启时随 ELO 启动。", en: "Start with ELO when realtime voice is enabled." },
};

const runtimeStateLabels: Record<VoiceRuntimeInstallStatus["state"], LocalizedText> = {
  ready: { "zh-CN": "已就绪", en: "Ready" },
  "not-installed": { "zh-CN": "未安装", en: "Not installed" },
  installing: { "zh-CN": "正在安装…", en: "Installing…" },
  "protocol-mismatch": { "zh-CN": "运行时协议不匹配", en: "Runtime protocol mismatch" },
  "unsupported-platform": { "zh-CN": "当前平台不支持", en: "Unsupported platform" },
  error: { "zh-CN": "运行时出错", en: "Runtime error" },
};

const runtimeSourceLabels: Record<Extract<VoiceRuntimeInstallStatus, { state: "ready" }>["source"], LocalizedText> = {
  extension: { "zh-CN": "外置运行时", en: "External runtime" },
  bundled: { "zh-CN": "内置运行时", en: "Bundled runtime" },
  custom: { "zh-CN": "自定义运行时", en: "Custom runtime" },
};

const defaultProviders: readonly { id: string; name: string }[] = [
  { id: "codex", name: "Codex" },
  { id: "claude", name: "Claude" },
  { id: "ollama", name: "Ollama" },
  { id: "openai-api", name: "OpenAI API" },
  { id: "gemini-live", name: "Gemini Live" },
];

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error
    ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "") || fallback
    : fallback;
}

interface VoiceRuntimePanelProps {
  language?: Language;
  disabled?: boolean;
  showLocalService?: boolean;
  providers?: readonly { id: string; name: string }[];
}

export function VoiceRuntimePanel({
  language, disabled = false, showLocalService = true, providers = defaultProviders,
}: VoiceRuntimePanelProps): React.JSX.Element {
  const titleId = useId();
  const lang = activeLanguage(language);
  const settings = useVoiceFeatureSettings();
  const [saving, setSaving] = useState(false);
  const [featureError, setFeatureError] = useState("");
  const t = (zh: string, en: string): string => lang === "en" ? en : zh;
  const featureDisabled = disabled || saving;
  const approvalHintId = useId();
  const approvalHint = approvalModeOptions.find((option) => option.value === settings.actionApprovalMode)?.help[lang];
  const consent = settings.providerCrossSessionConsent;
  const providerNames = new Map(providers.map(({ id, name }) => [id, name]));
  for (const id of Object.keys(consent)) {
    if (!providerNames.has(id)) providerNames.set(id, id);
  }

  const update = async (patch: Partial<VoiceFeatureSettings>): Promise<void> => {
    setSaving(true);
    setFeatureError("");
    try {
      await updateVoiceFeatureSettings(patch);
    } catch (error) {
      setFeatureError(errorMessage(error, t("无法保存语音设置。", "Could not save voice settings.")));
    } finally {
      setSaving(false);
    }
  };

  const renderSwitch = (key: FeatureSwitch): React.JSX.Element => (
    <RuntimeFeatureSwitch
      label={featureLabels[key][lang]}
      description={featureDescriptions[key][lang]}
      checked={settings[key]}
      disabled={featureDisabled}
      onChange={(checked) => void update({ [key]: checked })}
    />
  );

  return (
    <section className="voice-runtime-panel" aria-labelledby={titleId}>
      <h3 id={titleId} className="settings-section-title">{t("语音功能与权限", "Voice features and permissions")}</h3>
      <section className="settings-box" aria-labelledby={`${titleId}-engines`}>
        <h4 id={`${titleId}-engines`} className="settings-section-title voice-runtime-panel__heading">
          {t("通话引擎与基础能力", "Call engines and core features")}
        </h4>
        {renderSwitch("realtimeVoiceEnabled")}
        {renderSwitch("codexVoiceEnabled")}
        {renderSwitch("geminiLiveEnabled")}
        {renderSwitch("localVoiceEnabled")}
      </section>
      <section className="settings-box" aria-labelledby={`${titleId}-permissions`}>
        <h4 id={`${titleId}-permissions`} className="settings-section-title voice-runtime-panel__heading">
          {t("上下文与动作权限", "Context and action permissions")}
        </h4>
        <div className="voice-runtime-panel__consent">
          {renderSwitch("crossSessionReadEnabled")}
          {settings.crossSessionReadEnabled && (
            <fieldset className="voice-provider-consent" disabled={featureDisabled}>
              <legend>{t("跨会话只读的 Provider 授权", "Provider consent for cross-session reads")}</legend>
              <div className="voice-provider-chips">
                {[...providerNames].map(([id, name]) => {
                  const allowed = Object.hasOwn(consent, id) && consent[id] === true;
                  return (
                    <button key={id} type="button" aria-pressed={allowed}
                      onClick={() => void update({ providerCrossSessionConsent: { [id]: !allowed } })}>
                      {name}
                    </button>
                  );
                })}
              </div>
            </fieldset>
          )}
        </div>
        {renderSwitch("nativeToolsWriteEnabled")}
        {renderSwitch("writeActionsEnabled")}
        {settings.writeActionsEnabled && (
          <label className="settings-row settings-row--stack voice-runtime-panel__switch voice-runtime-panel__approval">
            <span>
              <strong>{t("跨会话推进审批策略", "Cross-session approval mode")}</strong>
              <small id={approvalHintId}>{approvalHint}</small>
            </span>
            <select
              aria-label={t("跨会话推进审批策略", "Cross-session approval mode")}
              aria-describedby={approvalHintId}
              title={approvalHint}
              value={settings.actionApprovalMode}
              disabled={featureDisabled}
              onChange={(event) => {
                const mode = event.target.value as VoiceActionApprovalMode;
                void update({ actionApprovalMode: mode, writeActionsEnabled: mode !== "read-only" });
              }}
            >
              {approvalModeOptions.map((option) => (
                <option key={option.value} value={option.value} title={option.help[lang]}>{option.label[lang]}</option>
              ))}
            </select>
          </label>
        )}
      </section>
      {featureError && <p role="alert" className="voice-runtime-panel__error">{voiceSettingsText(featureError, lang)}</p>}
      <RuntimeInstallationSettings language={lang} disabled={disabled} showLocalService={showLocalService}
        autoStartSwitch={renderSwitch("localRuntimeAutoStart")} />
    </section>
  );
}

function RuntimeFeatureSwitch({ label, description, checked, disabled, onChange }: {
  label: string;
  description: string;
  checked: boolean;
  disabled: boolean;
  onChange(checked: boolean): void;
}): React.JSX.Element {
  const id = useId();
  return (
    <label className="settings-row settings-row--switch voice-runtime-panel__switch">
      <span>
        <strong id={`${id}-label`}>{label}</strong>
        <small id={`${id}-description`} title={description}>{description}</small>
      </span>
      <input type="checkbox" role="switch" className="orca-switch" checked={checked} disabled={disabled}
        aria-labelledby={`${id}-label`} aria-describedby={`${id}-description`}
        onChange={(event) => onChange(event.currentTarget.checked)} />
    </label>
  );
}

function LocalServiceSettings({ language, disabled }: { language: Language; disabled: boolean }): React.JSX.Element {
  const [talking, setTalking] = useState(voiceCallActive);
  useEffect(() => {
    const unsubscribe = subscribeVoiceCalls(setTalking);
    setTalking(voiceCallActive());
    return unsubscribe;
  }, []);

  return (
    <div className="voice-runtime-panel__service">
      <QwenRuntimeSettings language={language} disabled={disabled || talking} onStatus={publishQwenRuntime}
        onMode={() => undefined} onVoices={() => undefined} onHealth={() => undefined} />
      {talking && <p className="voice-runtime-panel__warning">
        {language === "en" ? "A voice call is live. End it to switch or restart the voice service." : "正在语音通话，结束后才能切换或重启语音服务。"}
      </p>}
    </div>
  );
}

function RuntimeInstallationSettings({ language, disabled, showLocalService, autoStartSwitch }: {
  language: Language;
  disabled: boolean;
  showLocalService: boolean;
  autoStartSwitch: React.JSX.Element;
}): React.JSX.Element {
  const titleId = useId();
  const activeAction = useRef<RuntimeAction | null>(null);
  const requestId = useRef(0);
  const [status, setStatus] = useState<VoiceRuntimeInstallStatus>();
  const [statusError, setStatusError] = useState(false);
  const [action, setAction] = useState<RuntimeAction | null>(null);
  const [actionError, setActionError] = useState("");
  const t = (zh: string, en: string): string => language === "en" ? en : zh;

  const refresh = useCallback(async (): Promise<void> => {
    const id = ++requestId.current;
    try {
      const latest = await window.moshi?.invoke?.<VoiceRuntimeInstallStatus>(voiceRuntimeChannels.status);
      if (id !== requestId.current) return;
      if (!latest || !Object.hasOwn(runtimeStateLabels, latest.state)) {
        setStatusError(true);
        return;
      }
      setStatus(latest);
      setStatusError(false);
    } catch {
      if (id === requestId.current) setStatusError(true);
    }
  }, []);

  useEffect(() => {
    const onFocus = (): void => { if (!activeAction.current) void refresh(); };
    void refresh();
    window.addEventListener("focus", onFocus);
    return () => {
      requestId.current++;
      window.removeEventListener("focus", onFocus);
    };
  }, [refresh]);

  useEffect(() => {
    if (status?.state !== "installing" || action) return;
    const timer = window.setInterval(() => { void refresh(); }, 1500);
    return () => window.clearInterval(timer);
  }, [status?.state, action, refresh]);

  const run = async (operation: RuntimeAction): Promise<void> => {
    if (activeAction.current) return;
    activeAction.current = operation;
    requestId.current++;
    setAction(operation);
    setActionError("");
    try {
      await window.moshi.invoke(voiceRuntimeChannels[operation]);
    } catch (error) {
      setActionError(errorMessage(error, t("运行时操作失败。", "Runtime operation failed.")));
    } finally {
      await refresh();
      activeAction.current = null;
      setAction(null);
    }
  };

  const installing = action === "install" || status?.state === "installing";
  const controlsDisabled = disabled || statusError || !status || !!action || installing || status.state === "unsupported-platform";
  const state = installing ? "installing" : status?.state;
  const statusLabel = statusError
    ? t("运行时管理不可用", "Runtime management unavailable")
    : state ? runtimeStateLabels[state][language] : t("正在检查运行时…", "Checking runtime…");
  const runtimeDetail = state === "ready" && status?.state === "ready"
    ? `${runtimeSourceLabels[status.source][language]}${status.activeVersion ? ` · ${status.activeVersion}` : ""}`
    : state === "protocol-mismatch" && status?.state === "protocol-mismatch"
      ? `${t("已安装协议", "Installed protocol")} ${status.installedProtocol} · ${t("应用所需协议", "Required protocol")} ${status.runtimeProtocol}`
      : status?.activeVersion
        ? `${t("当前版本", "Active version")} ${status.activeVersion}`
        : t("包含 uv 与 LiveKit 本地语音基础运行时。", "Includes uv and the LiveKit local voice base runtime.");

  return (
    <section className="settings-box" aria-labelledby={titleId}>
      <h4 id={titleId} className="settings-section-title voice-runtime-panel__heading">
        {t("本地语音运行时", "Local voice runtime")} <small>darwin-arm64</small>
      </h4>
      <div className="settings-row voice-runtime-panel__runtime-row">
        <span>
          <strong>{t("基础运行时（uv + LiveKit）", "Base runtime (uv + LiveKit)")}</strong>
          <small>{runtimeDetail}</small>
          {!statusError && status?.pendingVersion !== undefined && (
            <small>
              {t("通话结束后切换至", "Switches after the call to")}{" "}
              {status.pendingVersion ?? t("内置运行时", "the bundled runtime")}
            </small>
          )}
        </span>
        <div className="voice-runtime-panel__row-actions">
          <span className="voice-status-chip" role="status" data-state={statusError ? "unavailable" : state}>{statusLabel}</span>
          {statusError ? (
            <button type="button" className="settings-button" disabled={disabled || !!action}
              onClick={() => void refresh()}>{t("重试检查", "Check again")}</button>
          ) : (
            <button type="button" className="settings-button settings-button--primary" disabled={controlsDisabled}
              onClick={() => void run("install")}>{t("下载安装", "Download & install")}</button>
          )}
        </div>
      </div>
      {state === "error" && status?.state === "error" && <p role="alert" className="voice-runtime-panel__error">{voiceSettingsText(status.message, language)}</p>}
      {showLocalService && <LocalServiceSettings language={language} disabled={disabled} />}
      <SettingsDisclosure label={t("高级维护与清理", "Advanced maintenance and cleanup")}>
        {autoStartSwitch}
        <div className="settings-row voice-runtime-panel__maintenance">
          <button type="button" className="settings-button" disabled={controlsDisabled || !status?.supportsRollback}
            onClick={() => void run("rollback")}>{t("回滚上一版", "Roll back to previous version")}</button>
          <button type="button" className="settings-button settings-button--danger"
            disabled={controlsDisabled || status?.state === "not-installed"}
            onClick={() => void run("uninstall")}>{t("卸载本地运行时", "Uninstall local runtime")}</button>
        </div>
        <div className="settings-row voice-runtime-panel__maintenance">
          <button type="button" className="settings-button settings-button--danger" disabled={controlsDisabled}
            onClick={() => void run("clearModelCaches")}>{t("清理本地模型缓存（Qwen + Whisper）", "Clear local model caches (Qwen + Whisper)")}</button>
          <p className="voice-runtime-panel__detail">{t("清理后，下次使用本地模型时需重新下载。", "Local models will need to download again before use.")}</p>
        </div>
      </SettingsDisclosure>
      {actionError && <p role="alert" className="voice-runtime-panel__error">{voiceSettingsText(actionError, language)}</p>}
    </section>
  );
}
