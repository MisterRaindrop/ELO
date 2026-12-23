import { useEffect, useRef, useState } from "react";
import type { Language } from "../../../shared/contracts";
import { activeLanguage } from "../locale";
import { voiceSettingsText } from "./voice-settings-copy";
import { LocalVoiceStackSettings } from "./LocalVoiceStackSettings";
import {
  DEFAULT_QWEN_VOICE_PORT,
  voiceChannels,
  type LocalVoiceOption,
  type QwenRuntimeMode,
  type QwenRuntimeStatus,
} from "../../../shared/voice";

const phaseLabel: Record<QwenRuntimeStatus["phase"], string> = {
  idle: "未启动", python: "安装 Python", dependencies: "安装语音依赖",
  models: "下载 Qwen 模型", starting: "正在启动", ready: "运行中", error: "需要处理",
};

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "") : "操作失败，请重试。";
}

function portFromEndpoint(endpoint: string | undefined): number {
  if (!endpoint) return DEFAULT_QWEN_VOICE_PORT;
  try {
    const parsed = Number(new URL(endpoint).port);
    if (Number.isInteger(parsed) && parsed >= 1024 && parsed <= 65535) return parsed;
  } catch { /* fall back to default */ }
  return DEFAULT_QWEN_VOICE_PORT;
}

function parsePortInput(value: string): number | undefined {
  if (!/^\d+$/u.test(value.trim())) return undefined;
  const parsed = Number(value.trim());
  return Number.isInteger(parsed) && parsed >= 1024 && parsed <= 65535 ? parsed : undefined;
}

export function QwenRuntimeSettings({ onMode, onStatus, onHealth, onVoices, disabled, active = true, language }: { language?: Language; onMode(mode: QwenRuntimeMode): void; onStatus(status: QwenRuntimeStatus): void; onHealth(): void; onVoices(voices: LocalVoiceOption[]): void; disabled: boolean; active?: boolean }): React.JSX.Element {
  const lang = activeLanguage(language);
  const t = (zh: string, en: string): string => lang === "en" ? en : zh;
  const detail = (text: string): string => voiceSettingsText(text, lang);
  const phases: Record<QwenRuntimeStatus["phase"], string> = { idle: "Not started", python: "Installing Python", dependencies: "Installing voice dependencies", models: "Downloading Qwen models", starting: "Starting", ready: "Running", error: "Needs attention" };
  const [status, setStatus] = useState<QwenRuntimeStatus>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState<Record<QwenRuntimeMode, boolean>>({ external: false, managed: false });
  const [portDrafts, setPortDrafts] = useState<Record<QwenRuntimeMode, string>>({
    external: String(DEFAULT_QWEN_VOICE_PORT),
    managed: String(DEFAULT_QWEN_VOICE_PORT),
  });
  const portDirtyRef = useRef<Record<QwenRuntimeMode, boolean>>({ external: false, managed: false });
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const syncPortDrafts = (result: QwenRuntimeStatus): void => {
    const nextExternal = result.externalPort ?? (result.mode === "external" ? portFromEndpoint(result.endpoint) : DEFAULT_QWEN_VOICE_PORT);
    const nextManaged = result.managedPort ?? (result.mode === "managed" ? portFromEndpoint(result.endpoint) : DEFAULT_QWEN_VOICE_PORT);
    setPortDrafts((current) => ({
      external: portDirtyRef.current.external ? current.external : String(nextExternal),
      managed: portDirtyRef.current.managed ? current.managed : String(nextManaged),
    }));
  };

  const refresh = async (): Promise<void> => {
    const result = await window.moshi.invoke<QwenRuntimeStatus>(voiceChannels.qwenRuntimeStatus);
    if (!mountedRef.current || !result || typeof result.mode !== "string") return;
    setStatus(result);
    syncPortDrafts(result);
    onStatus(result);
    onMode(result.mode);
    if (result.mode === "managed" && result.phase !== "ready") onVoices([]);
    else if (result.available) {
      void window.moshi.invoke<LocalVoiceOption[]>(voiceChannels.localVoices)
        .then((voices) => { if (mountedRef.current) onVoices(Array.isArray(voices) ? voices : []); })
        .catch(() => { if (mountedRef.current) onVoices([]); });
    }
    if (result.running) onHealth();
  };

  useEffect(() => {
    void refresh().catch((reason) => setError(errorMessage(reason)));
    if (!active) return;
    const timer = setInterval(() => void refresh().catch(() => undefined), status?.installing ? 1500 : 8000);
    return () => clearInterval(timer);
  }, [active, status?.installing]);

  const act = async (channel: string, payload?: unknown): Promise<void> => {
    setBusy(true);
    setError("");
    try {
      const result = await window.moshi.invoke<QwenRuntimeStatus>(channel, payload);
      if (result && typeof result.mode === "string") {
        setStatus(result);
        syncPortDrafts(result);
        onStatus(result);
        onMode(result.mode);
      }
      await refresh();
      onHealth();
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setBusy(false); }
  };

  const mode = status?.mode ?? "external";
  const externalPort = status?.externalPort ?? (mode === "external" ? portFromEndpoint(status?.endpoint) : DEFAULT_QWEN_VOICE_PORT);
  const managedPort = status?.managedPort ?? (mode === "managed" ? portFromEndpoint(status?.endpoint) : DEFAULT_QWEN_VOICE_PORT);
  const connected = mode === "managed" ? status?.running && status?.available && status.phase === "ready" : status?.available;

  const toggleExpand = (target: QwenRuntimeMode): void => {
    setExpanded((current) => ({ ...current, [target]: !current[target] }));
  };

  const selectMode = (target: QwenRuntimeMode): void => {
    setExpanded((current) => ({ ...current, [target]: true }));
    if (mode !== target) void act(voiceChannels.qwenRuntimeMode, { mode: target });
  };

  const savePort = async (target: QwenRuntimeMode): Promise<void> => {
    const parsed = parsePortInput(portDrafts[target]);
    if (parsed === undefined) {
      setError(t("端口必须是 1024 到 65535 之间的整数。", "Port must be an integer between 1024 and 65535."));
      return;
    }
    portDirtyRef.current[target] = false;
    await act(voiceChannels.qwenRuntimePort, { mode: target, port: parsed });
  };

  const externalPortChanged = portDrafts.external.trim() !== String(externalPort);
  const managedPortChanged = portDrafts.managed.trim() !== String(managedPort);
  const modeLocked = disabled || busy || status?.installing;

  return <section className="qwen-runtime-settings" aria-label={t("本地语音服务", "Local voice service")}>
    <div className="local-voice-settings__heading">
      <h3>{t("本地语音服务", "Local voice service")}</h3>
      <span className={`settings-chip${connected ? " settings-chip--ok" : status?.installing ? " settings-chip--blue" : " qwen-runtime-settings__off"}`}>
        {connected ? t("已连接", "Connected") : status?.installing ? t("部署中", "Setting up") : t("未连接", "Disconnected")}
      </span>
    </div>
    <div className="qwen-runtime-settings__list" role="group" aria-label={t("语音服务部署方式", "Voice service setup")}>
      <div className={`qwen-runtime-settings__item${mode === "external" ? " is-active" : ""}`}>
        <div className="qwen-runtime-settings__item-header">
          <button type="button" className="qwen-runtime-settings__disclosure" aria-expanded={expanded.external}
            onClick={() => toggleExpand("external")}>
            <span className="qwen-runtime-settings__chevron" aria-hidden="true">{expanded.external ? "▾" : "▸"}</span>
            <span className="qwen-runtime-settings__item-copy">
              <strong>{t("本地语音（已有服务）", "Local voice (existing service)")}</strong>
              <small>{t(`连接本机自行运行的 Qwen 服务，不随应用启停 · 127.0.0.1:${externalPort}`, `Connect to a Qwen service you run on this Mac · 127.0.0.1:${externalPort}`)}</small>
            </span>
          </button>
          <div className="qwen-runtime-settings__item-actions">
            <button type="button" className={`settings-button${mode === "external" ? " is-active" : ""}`}
              aria-pressed={mode === "external"} disabled={modeLocked}
              aria-label={t("连接已有服务", "Connect to existing service")}
              onClick={() => selectMode("external")}>
              {mode === "external" ? t("使用中", "Active") : t("切换使用", "Use")}
            </button>
          </div>
        </div>
        {expanded.external ? <div className="qwen-runtime-settings__item-body">
          <p className="qwen-runtime-settings__hint">{t("连接你自己在本机运行的兼容 Qwen 语音服务（ELO 不会启动或停止它）。语音输入仍需 LiveKit 服务。", "Connect to a compatible Qwen voice service you run yourself (not managed by ELO). Voice input still needs LiveKit.")}</p>
          <div className="qwen-runtime-settings__port-row">
            <label className="qwen-runtime-settings__port-field">
              <span>{t("外部服务端口", "External service port")}</span>
              <span className="qwen-runtime-settings__port-control">
                <code>127.0.0.1:</code>
                <input type="number" min={1024} max={65535} inputMode="numeric"
                  aria-label={t("外部服务端口", "External service port")}
                  value={portDrafts.external} disabled={modeLocked}
                  onChange={(event) => {
                    portDirtyRef.current.external = true;
                    setPortDrafts((current) => ({ ...current, external: event.target.value }));
                  }} />
              </span>
            </label>
            <button type="button" className="settings-button" disabled={modeLocked || !externalPortChanged}
              onClick={() => void savePort("external")}>{t("保存端口", "Save port")}</button>
            <button type="button" className="qwen-runtime-settings__action" disabled={busy}
              onClick={() => void act(voiceChannels.qwenRuntimeStatus)}>{t("检查连接", "Check connection")}</button>
          </div>
        </div> : null}
      </div>

      <div className={`qwen-runtime-settings__item${mode === "managed" ? " is-active" : ""}`}>
        <div className="qwen-runtime-settings__item-header">
          <button type="button" className="qwen-runtime-settings__disclosure" aria-expanded={expanded.managed}
            onClick={() => toggleExpand("managed")}>
            <span className="qwen-runtime-settings__chevron" aria-hidden="true">{expanded.managed ? "▾" : "▸"}</span>
            <span className="qwen-runtime-settings__item-copy">
              <strong>{t("ELO 内置部署", "ELO built-in deployment")}</strong>
              <small>{t(`由 ELO 独立部署并托管启停全套本地语音 · 127.0.0.1:${managedPort}`, `Installed and managed by ELO in its own data folder · 127.0.0.1:${managedPort}`)}</small>
            </span>
          </button>
          <div className="qwen-runtime-settings__item-actions">
            <button type="button" className={`settings-button${mode === "managed" ? " is-active" : ""}`}
              aria-pressed={mode === "managed"} disabled={modeLocked}
              aria-label={t("ELO 部署", "Deploy with ELO")}
              onClick={() => selectMode("managed")}>
              {mode === "managed" ? t("使用中", "Active") : t("切换使用", "Use")}
            </button>
          </div>
        </div>
        {expanded.managed ? <div className="qwen-runtime-settings__item-body">
          <p className="qwen-runtime-settings__hint">{t("由 ELO 在应用数据目录内独立安装并托管运行 Qwen 语音输出、语音识别与本地模型；如端口与本机已有服务冲突，可在下方修改端口。", "ELO installs and manages Qwen speech output, recognition and local models in its own data folder. Change the port below if it conflicts with an existing service.")}</p>
          <div className="qwen-runtime-settings__port-row">
            <label className="qwen-runtime-settings__port-field">
              <span>{t("内置服务端口", "Built-in service port")}</span>
              <span className="qwen-runtime-settings__port-control">
                <code>127.0.0.1:</code>
                <input type="number" min={1024} max={65535} inputMode="numeric"
                  aria-label={t("内置服务端口", "Built-in service port")}
                  value={portDrafts.managed} disabled={modeLocked}
                  onChange={(event) => {
                    portDirtyRef.current.managed = true;
                    setPortDrafts((current) => ({ ...current, managed: event.target.value }));
                  }} />
              </span>
            </label>
            <button type="button" className="settings-button" disabled={modeLocked || !managedPortChanged}
              onClick={() => void savePort("managed")}>{t("保存端口", "Save port")}</button>
          </div>
          <div className="qwen-runtime-settings__state">
            <strong>{status?.installing ? (lang === "en" ? phases[status.phase] : phaseLabel[status.phase]) : status?.running ? t("Qwen 服务运行中", "Qwen is running") : status?.installed ? t("Qwen 已安装 · 未运行", "Qwen installed · Stopped") : t("Qwen 尚未安装", "Qwen is not installed")}</strong>
            <span>{status?.installed ? "Python · Qwen Base / CustomVoice" : t("在下面一起部署", "Set up all services below")}</span>
          </div>
          {status?.installing && status.phase === "models" ? <p>{t(`Qwen 模型已下载 ${(status.downloadedBytes / 1024 ** 3).toFixed(2)} GB。中断后可继续。`, `Qwen models: ${(status.downloadedBytes / 1024 ** 3).toFixed(2)} GB downloaded. Downloads can resume.`)}</p> : null}
          {status?.detail && status.phase !== "error" ? <p>{detail(status.detail)}</p> : null}
          {status?.installed && !status.installing ? <div className="qwen-runtime-settings__actions">
            <button type="button" disabled={disabled || busy} onClick={() => void act(voiceChannels.qwenRuntimeRestart)}>{status.running ? t("重启 Qwen 服务", "Restart Qwen") : t("启动 Qwen 服务", "Start Qwen")}</button>
          </div> : null}
          <LocalVoiceStackSettings language={lang} disabled={disabled} active={active && expanded.managed} onChanged={() => void refresh().catch(() => undefined)} />
          {status?.phase === "error" && status.logPath ? <p>{t("服务日志：", "Service log: ")}{status.logPath}</p> : null}
        </div> : null}
      </div>
    </div>
    {status?.detail && status.phase === "error" ? <p className="qwen-runtime-settings__error" role="alert">{detail(status.detail)}</p> : null}
    {error ? <p className="qwen-runtime-settings__error" role="alert">{detail(error)}</p> : null}
  </section>;
}
