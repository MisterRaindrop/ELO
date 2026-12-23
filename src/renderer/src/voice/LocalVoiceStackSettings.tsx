import { useEffect, useState } from "react";
import type { Language } from "../../../shared/contracts";
import { activeLanguage } from "../locale";
import { voiceSettingsText } from "./voice-settings-copy";
import { OLLAMA_DISCUSSION_MODEL, voiceChannels, type LocalVoiceStackStatus } from "../../../shared/voice";

const stateLabel: Record<LocalVoiceStackStatus["steps"][number]["state"], string> = {
  pending: "待下载", running: "进行中", done: "已就绪", skipped: "不下载", error: "需要处理",
};

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "") : "操作失败，请重试。";
}

/** Everything local voice needs, deployed with one button: each step and its size is shown before anything downloads. */
export function LocalVoiceStackSettings({ disabled, active, onChanged, language }: { language?: Language; disabled: boolean; active: boolean; onChanged(): void }): React.JSX.Element {
  const lang = activeLanguage(language);
  const t = (zh: string, en: string): string => lang === "en" ? en : zh;
  const detail = (text: string): string => voiceSettingsText(text, lang);
  const states = { pending: "Waiting to download", running: "In progress", done: "Ready", skipped: "Skipped", error: "Needs attention" };
  const [status, setStatus] = useState<LocalVoiceStackStatus>();
  const [includeModel, setIncludeModel] = useState<boolean>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const refresh = async (): Promise<void> => {
    const result = await window.moshi.invoke<LocalVoiceStackStatus>(voiceChannels.localStackStatus);
    if (result && Array.isArray(result.steps)) setStatus(result);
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
      const result = await window.moshi.invoke<LocalVoiceStackStatus>(channel, payload);
      if (result && Array.isArray(result.steps)) setStatus(result);
      onChanged();
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setBusy(false); }
  };

  const withModel = includeModel ?? status?.includeModel ?? true;
  const steps = status?.steps ?? [];
  const pending = steps.some((step) => step.state !== "done" && step.state !== "skipped");
  const started = steps.some((step) => step.state === "done" || step.state === "error");
  return <div className="local-voice-stack" aria-label={t("本地语音部署", "Local voice setup")}>
    <p>{t("一键装好语音输出、语音识别和本地模型，不需要提前安装任何软件。需要网络；文件都放在 ELO 自己的数据目录里。", "Set up speech output, recognition and a local model in one step. No other software is needed. Requires internet; files stay in ELO’s data folder.")}</p>
    <ol className="local-voice-stack__steps">
      {steps.map((step) => <li key={step.id} data-state={step.state}>
        <span className="local-voice-stack__name">{detail(step.label)}</span>
        <span className="local-voice-stack__size">{detail(step.size)}</span>
        <span className="local-voice-stack__state">{lang === "en" ? states[step.state] : stateLabel[step.state]}</span>
        {step.detail && (step.state === "running" || step.state === "error") ? <small>{detail(step.detail)}</small> : null}
      </li>)}
    </ol>
    {status?.ollama === "external" ? <p>{t("已在使用本机正在运行的 Ollama，不再另装一份。", "Using Ollama already running on this Mac.")}</p> : null}
    <label className="local-voice-stack__option">
      <input type="checkbox" checked={withModel} disabled={disabled || busy || status?.installing} onChange={(event) => setIncludeModel(event.target.checked)} />
      {t(`同时下载本地模型 ${OLLAMA_DISCUSSION_MODEL}（用于识别纠错和本地回复，最大的一项）`, `Also download ${OLLAMA_DISCUSSION_MODEL} for recognition correction and local replies (the largest download)`) }
    </label>
    {status?.detail ? <p className={status.error ? "qwen-runtime-settings__error" : ""} role={status.error ? "alert" : undefined}>{detail(status.detail)}</p> : null}
    <div className="qwen-runtime-settings__actions">
      {status?.installing
        ? <button type="button" disabled={busy} onClick={() => void act(voiceChannels.localStackCancel)}>{t("暂停部署", "Pause setup")}</button>
        : <button type="button" className="qwen-runtime-settings__action" disabled={!status || disabled || busy || (!pending && withModel === status.includeModel)}
          onClick={() => void act(voiceChannels.localStackInstall, { includeModel: withModel })}>
          {!pending && withModel === status?.includeModel ? t("已全部部署", "Setup complete") : started ? t("继续部署", "Resume setup") : t("一键部署本地语音", "Set up local voice")}
        </button>}
    </div>
    {status?.error && status.logDirectory ? <p>{t("部署日志：", "Setup logs: ")}{status.logDirectory}</p> : null}
    {error ? <p className="qwen-runtime-settings__error" role="alert">{detail(error)}</p> : null}
  </div>;
}
