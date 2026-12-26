import { useCallback, useEffect, useRef, useState } from "react";
import {
  activityChannels,
  DEFAULT_ACTIVITY_AI_SUMMARY_SETTINGS,
  formatActivityModelLabel,
  type ActivityAiSummaryConcreteProvider,
  type ActivityAiSummaryProvider,
  type ActivityAiSummarySettings,
  type ActivityAiSummarySettingsSnapshot,
} from "../../../shared/activity";
import type { Language } from "../../../shared/contracts";
import type { PluginModelCatalog } from "../../../shared/plugins/plugin-model-catalog";
import {
  DEEPSEEK_DEFAULT_PLUGIN_MODEL,
  normalizePluginModelBaseUrl,
  pluginModelProviderInfo,
  type PluginModelSettings,
} from "../../../shared/plugins/plugin-model-settings";
import { pluginModelChannels } from "../../../shared/settings/plugin-model-channels";
import type { BotClient } from "./bot-client";
import { PluginModelPicker } from "./PluginModelPicker";
import { pluginModelCopy } from "./plugin-model-copy";

export const ACTIVITY_AI_SUMMARY_CHANGED_EVENT = "moshi:activity-ai-summary-changed";

const copy = {
  "zh-CN": {
    title: "收件箱智能摘要",
    intro: "在侧边栏和收件箱卡片视图下，调用轻量模型归纳简洁的任务标题与进度并本地缓存；关闭或未配密钥时优先读取 Agent 原生标题，否则使用本地规则提取。",
    enable: "启用收件箱智能摘要",
    provider: "摘要模型来源",
    followDefault: "跟随默认模型",
    followSummary: (provider: string, model: string) => `当前沿用上方默认模型：${provider}${model ? ` · ${model}` : ""}`,
    compatible: "自定义兼容",
    model: "指定模型（可选）",
    modelHint: "留空则沿用上方该供应商已配置的模型（DeepSeek 默认使用内置模型）。",
    customModelPlaceholder: "输入模型名，例如 deepseek-chat 或 gpt-4o-mini",
    keySaved: "已配密钥",
    keyMissing: "未配密钥",
    ready: (provider: string, model: string) => `已就绪 · ${provider}${model ? ` · ${model}` : ""}`,
    notReady: (reason: string) => `暂不可用 · ${reason}`,
    loading: "正在读取设置…",
    saving: "正在保存…",
    saved: "已保存",
    saveFailed: "保存失败",
    refresh: "刷新列表",
  },
  en: {
    title: "Inbox AI summary",
    intro: "Summarize concise task titles and progress for the sidebar and inbox card view using a lightweight model, cached locally; uses native agent titles or local rules when off or unconfigured.",
    enable: "Enable inbox AI summary",
    provider: "Summary model source",
    followDefault: "Follow default model",
    followSummary: (provider: string, model: string) => `Inherits default model above: ${provider}${model ? ` · ${model}` : ""}`,
    compatible: "OpenAI-compatible",
    model: "Model override (optional)",
    modelHint: "Leave empty to inherit the provider model configured above.",
    customModelPlaceholder: "Enter model ID, e.g. deepseek-chat or gpt-4o-mini",
    keySaved: "Key saved",
    keyMissing: "No key",
    ready: (provider: string, model: string) => `Ready · ${provider}${model ? ` · ${model}` : ""}`,
    notReady: (reason: string) => `Not ready · ${reason}`,
    loading: "Loading settings…",
    saving: "Saving…",
    saved: "Saved",
    saveFailed: "Save failed",
    refresh: "Refresh",
  },
} as const;

const PROVIDERS: readonly ActivityAiSummaryProvider[] = ["follow-default", "deepseek", "openai", "custom"];

function providerTitle(provider: ActivityAiSummaryProvider, t: (typeof copy)["zh-CN"] | (typeof copy)["en"]): string {
  if (provider === "follow-default") return t.followDefault;
  if (provider === "custom") return t.compatible;
  return pluginModelProviderInfo[provider].name;
}

export function ActivityAiSummarySettingsSection({
  client,
  pluginModel,
  agentSecrets,
  savedRevision = 0,
  language = "zh-CN",
}: {
  client: BotClient;
  pluginModel: PluginModelSettings;
  agentSecrets: Record<string, boolean>;
  /** Incremented by CoreSettingsPanel after PluginModelSettings finishes saving. */
  savedRevision?: number;
  language?: Language;
}): React.JSX.Element {
  const t = copy[language];
  const pickerCopy = pluginModelCopy[language];
  const [snapshot, setSnapshot] = useState<ActivityAiSummarySettingsSnapshot>();
  const [catalog, setCatalog] = useState<{ key: string; data: PluginModelCatalog }>();
  const [loadingCatalog, setLoadingCatalog] = useState(false);
  const [customInputOpen, setCustomInputOpen] = useState(false);
  /** Kept separate from saved snapshot.settings so an invalid draft never blocks toggling enabled/provider. */
  const [customModelDraft, setCustomModelDraft] = useState<string>();
  const [saveState, setSaveState] = useState<"" | "saving" | "saved" | "error">("");
  const [saveError, setSaveError] = useState<string>();
  const customInputRef = useRef<HTMLInputElement>(null);

  const secretsSignature = `${Boolean(agentSecrets.deepseek)}:${Boolean(agentSecrets.openai)}:${Boolean(agentSecrets["openai-compatible"])}`;

  useEffect(() => {
    let cancelled = false;
    void client.invoke<ActivityAiSummarySettingsSnapshot>(activityChannels.aiSummarySettingsGet)
      .then((next) => {
        if (!cancelled && next) setSnapshot(next);
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [client, secretsSignature, savedRevision]);

  const loaded = snapshot !== undefined;
  const settings: ActivityAiSummarySettings = snapshot?.settings ?? {
    ...DEFAULT_ACTIVITY_AI_SUMMARY_SETTINGS,
    models: { ...DEFAULT_ACTIVITY_AI_SUMMARY_SETTINGS.models },
  };
  const selectedProvider = settings.provider;
  const concreteProvider: ActivityAiSummaryConcreteProvider | undefined =
    selectedProvider === "follow-default" ? undefined : selectedProvider;
  const baseUrl = concreteProvider === "custom" ? normalizePluginModelBaseUrl(pluginModel.customBaseUrl) : undefined;
  const catalogKey = concreteProvider ? `${concreteProvider}:${baseUrl ?? ""}` : "";

  const loadCatalog = useCallback(async (refresh: boolean): Promise<void> => {
    if (!concreteProvider) return;
    setLoadingCatalog(true);
    try {
      const data = await client.invoke<PluginModelCatalog>(pluginModelChannels.catalog, {
        provider: concreteProvider,
        ...(baseUrl === undefined ? {} : { customBaseUrl: baseUrl }),
        refresh,
      });
      setCatalog({ key: catalogKey, data: data ?? { models: [], status: "unavailable", fetchedAt: null } });
    } catch {
      setCatalog({ key: catalogKey, data: { models: [], status: "unavailable", fetchedAt: null } });
    } finally {
      setLoadingCatalog(false);
    }
  }, [client, concreteProvider, baseUrl, catalogKey]);

  useEffect(() => {
    if (!concreteProvider) return;
    void loadCatalog(false);
  }, [concreteProvider, loadCatalog]);

  const commitSettings = useCallback(async (next: ActivityAiSummarySettings, clearDraft = false): Promise<boolean> => {
    setSaveState("saving");
    setSaveError(undefined);
    try {
      const updated = await client.invoke<ActivityAiSummarySettingsSnapshot>(activityChannels.aiSummarySettingsSave, next);
      if (updated) setSnapshot(updated);
      if (clearDraft) setCustomModelDraft(undefined);
      setSaveState("saved");
      window.dispatchEvent(new CustomEvent(ACTIVITY_AI_SUMMARY_CHANGED_EVENT, { detail: updated }));
      return true;
    } catch (error: unknown) {
      setSaveState("error");
      setSaveError(error instanceof Error && error.message ? error.message : t.saveFailed);
      return false;
    }
  }, [client, t.saveFailed]);

  const availableProviders = snapshot?.availableProviders ?? {
    deepseek: Boolean(agentSecrets.deepseek),
    openai: Boolean(agentSecrets.openai),
    custom: Boolean(agentSecrets["openai-compatible"]),
  };
  const resolved = snapshot?.resolved;
  const catalogData = catalog?.key === catalogKey ? catalog.data : undefined;
  const savedOverrideModel = concreteProvider ? settings.models[concreteProvider] : "";
  const inputModelValue = customModelDraft ?? savedOverrideModel;
  const busy = !loaded || saveState === "saving";

  const statusLine = !loaded ? (
    <p className="activity-ai-settings__status" aria-live="polite">{t.loading}</p>
  ) : resolved ? (
    <p className={`activity-ai-settings__status${saveState === "error" || !resolved.ready ? " activity-ai-settings__status--warn" : " activity-ai-settings__status--ready"}`} aria-live="polite">
      {resolved.ready
        ? t.ready(resolved.providerLabel, formatActivityModelLabel(resolved.model) || resolved.model)
        : t.notReady(resolved.reason || "")}
      {saveState === "saving" ? ` · ${t.saving}` : saveState === "saved" ? ` · ${t.saved}` : saveState === "error" ? ` · ${saveError || t.saveFailed}` : ""}
    </p>
  ) : null;

  return (
    <section className="display-settings__section activity-ai-settings" aria-label={t.title}>
      <div className="activity-ai-settings__head">
        <div>
          <strong>{t.title}</strong>
          <p>{t.intro}</p>
        </div>
        <button
          type="button"
          role="switch"
          aria-label={t.enable}
          aria-checked={settings.enabled}
          disabled={busy}
          className={`activity-ai-settings__switch${settings.enabled ? " activity-ai-settings__switch--on" : ""}`}
          onClick={() => {
            if (!snapshot) return;
            void commitSettings({ ...snapshot.settings, enabled: !snapshot.settings.enabled });
          }}
        >
          <span className="activity-ai-settings__switch-thumb" aria-hidden="true" />
        </button>
      </div>

      <div className="activity-ai-settings__row">
        <label className="activity-ai-settings__label" htmlFor="activity-ai-summary-provider">
          {t.provider}
        </label>
        <select
          id="activity-ai-summary-provider"
          aria-label={t.provider}
          className="activity-ai-settings__select"
          disabled={busy}
          value={selectedProvider}
          onChange={(event) => {
            if (!snapshot) return;
            const nextProvider = event.currentTarget.value as ActivityAiSummaryProvider;
            setCustomInputOpen(false);
            setCustomModelDraft(undefined);
            void commitSettings({ ...snapshot.settings, provider: nextProvider }, true);
          }}
        >
          {PROVIDERS.map((id) => {
            const label = providerTitle(id, t);
            const suffix = id === "follow-default"
              ? ""
              : `（${availableProviders[id] ? t.keySaved : t.keyMissing}）`;
            return (
              <option key={id} value={id}>
                {label}{suffix}
              </option>
            );
          })}
        </select>
      </div>

      <div className="activity-ai-settings__page" key={selectedProvider}>
        {concreteProvider ? (
          <>
            <div className="activity-ai-settings__field-label">{t.model}</div>
            <div className="plugin-model-settings__model-row">
              <PluginModelPicker
                key={concreteProvider}
                model={savedOverrideModel}
                models={catalogData?.models ?? []}
                deepseek={concreteProvider === "deepseek"}
                onSelect={(modelId) => {
                  if (!snapshot) return;
                  setCustomInputOpen(false);
                  setCustomModelDraft(undefined);
                  void commitSettings({
                    ...snapshot.settings,
                    models: { ...snapshot.settings.models, [concreteProvider]: modelId },
                  }, true);
                }}
                onCustom={() => {
                  setCustomModelDraft(savedOverrideModel);
                  setCustomInputOpen(true);
                  requestAnimationFrame(() => customInputRef.current?.focus());
                }}
                t={pickerCopy}
              />
              <button
                type="button"
                className="settings-core__button"
                disabled={loadingCatalog || !loaded}
                onClick={() => void loadCatalog(true)}
              >
                {t.refresh}
              </button>
            </div>
            {customInputOpen ? (
              <input
                ref={customInputRef}
                type="text"
                className="activity-ai-settings__model-input"
                aria-label={t.model}
                disabled={!loaded}
                placeholder={concreteProvider === "deepseek" ? `默认 ${DEEPSEEK_DEFAULT_PLUGIN_MODEL}` : t.customModelPlaceholder}
                value={inputModelValue}
                onChange={(event) => setCustomModelDraft(event.currentTarget.value)}
                onBlur={(event) => {
                  if (!snapshot) return;
                  const trimmed = event.currentTarget.value.trim();
                  if (trimmed === savedOverrideModel) {
                    setCustomModelDraft(undefined);
                    return;
                  }
                  void commitSettings({
                    ...snapshot.settings,
                    models: { ...snapshot.settings.models, [concreteProvider]: trimmed },
                  }, true);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.currentTarget.blur();
                  }
                }}
              />
            ) : null}
            <p className="activity-ai-settings__hint">{t.modelHint}</p>
            {statusLine}
          </>
        ) : (
          <>
            {resolved ? (
              <p className="activity-ai-settings__follow-info">
                {t.followSummary(resolved.providerLabel, formatActivityModelLabel(resolved.model) || resolved.model)}
              </p>
            ) : null}
            {statusLine}
          </>
        )}
      </div>
    </section>
  );
}
