import { useCallback, useEffect, useRef, useState } from "react";
import type { Language } from "../../../shared/contracts";
import type { PluginModelCatalog } from "../../../shared/plugins/plugin-model-catalog";
import { providerAccountChannels, SYSTEM_ACCOUNT_ID, type ProviderAccountsSnapshot } from "../../../shared/provider-accounts";
import { pluginModelChannels } from "../../../shared/settings/plugin-model-channels";
import {
  defaultPluginCliFallbackSettings, isPluginCliBudget, isPluginReasoningEffort, normalizePluginModelBaseUrl,
  pluginModelBaseUrlProblem, pluginModelNameProblem, pluginModelProviderInfo, pluginModelProviders, pluginModelPurposes,
  pluginReasoningEfforts, type PluginCliFallbackSettings, type PluginModelSettings,
} from "../../../shared/plugins/plugin-model-settings";
import type { BotClient } from "./bot-client";
import type { SecretsUpdate } from "./SecretKeyField";
import { PluginModelKeyField } from "./PluginModelKeyField";
import { PluginModelPicker } from "./PluginModelPicker";
import { pluginModelCopy, type PluginModelCopy } from "./plugin-model-copy";
import "./plugin-model-settings.css";

/** Existing `models` settings page. Catalog discovery never writes the selected model. */
export function PluginModelSection({ value, onChange, client, agentSecrets, onSecretsChange, language = "zh-CN" }: {
  value: PluginModelSettings; onChange(value: PluginModelSettings): void;
  client: BotClient; agentSecrets: Record<string, boolean>; onSecretsChange: SecretsUpdate; language?: Language;
}): React.JSX.Element {
  const t = pluginModelCopy[language];
  const info = pluginModelProviderInfo[value.provider];
  const provider = value.provider;
  const custom = provider === "custom";
  const baseUrl = custom ? normalizePluginModelBaseUrl(value.customBaseUrl) : undefined;
  const identity = JSON.stringify([provider, baseUrl]);
  const [catalog, setCatalog] = useState<{ identity: string; data: PluginModelCatalog }>();
  const [loading, setLoading] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const sequence = useRef(0);
  const opened = useRef(false);
  const opening = useRef<{ identity: string; client: BotClient; pending: Promise<PluginModelCatalog> } | undefined>(undefined);
  const modelInput = useRef<HTMLInputElement>(null);
  const load = useCallback(async (refresh: boolean, pending?: Promise<PluginModelCatalog>): Promise<void> => {
    const current = ++sequence.current;
    setLoading(true);
    try {
      const data = await (pending ?? client.invoke<PluginModelCatalog>(pluginModelChannels.catalog, { provider, ...(baseUrl === undefined ? {} : { customBaseUrl: baseUrl }), refresh }));
      if (current === sequence.current) setCatalog({ identity, data: data ?? { models: [], status: "unavailable", fetchedAt: null } });
    } catch {
      if (current === sequence.current) setCatalog((previous) => ({ identity, data: { ...(previous?.identity === identity ? previous.data : { models: [], status: "unavailable", fetchedAt: null }), problem: "request-failed" } }));
    } finally {
      if (current === sequence.current) setLoading(false);
    }
  }, [client, provider, baseUrl, identity]);
  useEffect(() => {
    if (!opened.current) {
      opened.current = true;
      opening.current = { identity, client, pending: client.invoke<PluginModelCatalog>(pluginModelChannels.catalog, { provider, ...(baseUrl === undefined ? {} : { customBaseUrl: baseUrl }), refresh: true }) };
    }
    // Reuse opening discovery when StrictMode replays effects while it is still in flight.
    if (opening.current?.identity !== identity || opening.current.client !== client) opening.current = undefined;
    void load(false, opening.current?.pending);
    return () => { sequence.current++; };
  }, [load, identity, client, provider, baseUrl]);
  const data = catalog?.identity === identity ? catalog.data : undefined;
  const model = value.models[provider];
  const setModel = (next: string): void => onChange({ ...value, models: { ...value.models, [provider]: next } });
  const label = provider === "deepseek" ? "DeepSeek" : custom ? t.compatible : "OpenAI";
  const keyLabel = provider === "deepseek" ? t.deepseekKey : custom ? t.customKey : t.openaiKey;
  const saved = Boolean(agentSecrets[info.secretId]);
  const source = data?.status === "fetched" ? t.fetched : data?.status === "cached" ? t.cached : data?.status === "built-in-fallback" ? t.fallback : t.unavailable;
  return <section className="display-settings__section plugin-model-settings">
    <div><strong>{t.title}</strong><p>{t.intro}</p></div>
    <div className="plugin-model-settings__providers" role="radiogroup" aria-label={t.providers}>
      {pluginModelProviders.map((id) => <button type="button" role="radio" key={id} aria-checked={provider === id}
        className={`settings-core__button ${provider === id ? "active" : ""}`} onClick={() => { setAdvanced(false); onChange({ ...value, provider: id }); }}>
        {id === "custom" ? t.compatible : pluginModelProviderInfo[id].name}
      </button>)}
    </div>
    <div className="plugin-model-settings__panel">
      <section><h3>{t.provider}</h3><dl>
        <dt>{t.provider}</dt><dd>{label}</dd><dt>{t.endpoint}</dt><dd>{(info.baseUrl ?? baseUrl) || t.unset}</dd><dt>{t.apiKey}</dt><dd>{saved ? t.saved : t.unset}</dd>
      </dl></section>
      <section><h3>{t.apiKey}</h3>
        {provider === "deepseek" ? <p>{t.shared}</p> : custom ? <p>{t.dummy}</p> : null}
        <PluginModelKeyField key={info.secretId} client={client} secretId={info.secretId} label={keyLabel} saved={saved} onChange={onSecretsChange} t={t} onCommitted={() => void load(false)} />
      </section>
      <section><h3>{t.model}</h3>
        <div className="plugin-model-settings__model-row">
          <PluginModelPicker key={provider} model={model} models={data?.models ?? []} deepseek={provider === "deepseek"} onSelect={setModel} t={t}
            onCustom={() => { setAdvanced(true); requestAnimationFrame(() => modelInput.current?.focus()); }} />
          <button type="button" className="settings-core__button" disabled={loading} onClick={() => void load(true)}>{t.refresh}</button>
        </div>
        <p aria-live="polite">{t.source}：{loading ? t.loading : source} · {t.lastRefresh}：{data?.fetchedAt ? new Date(data.fetchedAt).toLocaleString(language) : t.never}</p>
        {data?.problem ? (
          <p role="alert">
            {data.problem === "missing-key"
              ? t.missingKey
              : data.problem === "keychain-error"
                ? t.keychainError
                : data.problem === "invalid-endpoint"
                  ? t.invalidEndpoint
                  : (data.reason ? t.failedReason[data.reason] : t.failed)}
          </p>
        ) : null}
        <p>{provider === "deepseek" ? t.blank : t.required}</p><p>{t.discovery}</p>
        <label className="settings-core__field"><span>{t.reasoningEffort}</span>
          <select
            aria-label={t.reasoningEffort}
            value={value.reasoningEffort ?? ""}
            onChange={(event) => {
              const next = event.target.value;
              onChange({ ...value, reasoningEffort: isPluginReasoningEffort(next) ? next : "" });
            }}
          >
            <option value="">{t.reasoningEfforts.default}</option>
            {pluginReasoningEfforts.map((effort) => (
              <option key={effort} value={effort}>{t.reasoningEfforts[effort]}</option>
            ))}
          </select>
          <small>{t.reasoningEffortHint}</small>
        </label>
      </section>
      <details open={advanced} onToggle={(event) => setAdvanced(event.currentTarget.open)}><summary>{t.advanced}</summary>
        <label className="settings-core__field"><span>{t.modelId}</span>
          <input ref={modelInput} type="text" spellCheck={false} aria-label={t.modelId} value={model} placeholder={provider === "deepseek" ? "deepseek-v4-pro" : "model-id"}
            aria-invalid={Boolean(pluginModelNameProblem(model))} onChange={(event) => setModel(event.target.value)} />
          {pluginModelNameProblem(model) ? <small>{t.badModel}</small> : null}
        </label>
        {custom ? <label className="settings-core__field"><span>{t.baseUrl}</span>
          <input type="text" aria-label={t.baseUrl} spellCheck={false} placeholder="http://127.0.0.1:11434/v1" value={value.customBaseUrl}
            aria-invalid={Boolean(pluginModelBaseUrlProblem(value.customBaseUrl))} onChange={(event) => onChange({ ...value, customBaseUrl: event.target.value })} />
          <small>{t.endpointHint}</small>{pluginModelBaseUrlProblem(value.customBaseUrl) ? <small>{t.badEndpoint}</small> : null}
        </label> : null}
      </details>
      <CliFallbackFields value={value.cliFallback ?? defaultPluginCliFallbackSettings} client={client} t={t.cli}
        onChange={(cliFallback) => onChange({ ...value, cliFallback })} />
    </div>
  </section>;
}

function CliFallbackFields({ value, onChange, client, t }: {
  value: PluginCliFallbackSettings;
  onChange(value: PluginCliFallbackSettings): void;
  client: BotClient;
  t: PluginModelCopy["cli"];
}): React.JSX.Element {
  const [accounts, setAccounts] = useState<ProviderAccountsSnapshot>();
  const [accountError, setAccountError] = useState(false);
  useEffect(() => {
    if (!value.enabled) return;
    let current = true;
    setAccountError(false);
    void client.invoke<ProviderAccountsSnapshot>(providerAccountChannels.get).then((snapshot) => {
      if (current) setAccounts(snapshot);
    }, () => {
      if (current) setAccountError(true);
    });
    return () => { current = false; };
  }, [client, value.enabled]);
  const state = accounts?.providers?.[value.provider];
  const missingAccount = state && value.accountId && value.accountId !== SYSTEM_ACCOUNT_ID
    && !state.accounts.some((account) => account.id === value.accountId);
  return <section>
    <h3>{t.title}</h3>
    <label><input type="checkbox" checked={value.enabled} onChange={(event) => onChange({ ...value, enabled: event.target.checked })} /> {t.enable}</label>
    <p>{t.trigger}</p>
    {value.enabled && <>
      <label className="settings-core__field"><span>{t.provider}</span>
        <select value={value.provider} onChange={(event) => onChange({
          ...value, provider: event.target.value === "codex" ? "codex" : "claude", accountId: undefined, consented: false,
        })}>
          <option value="claude">Claude Code</option>
          <option value="codex">Codex</option>
        </select>
      </label>
      <label className="settings-core__field"><span>{t.account}</span>
        <select value={value.accountId ?? ""} onChange={(event) => onChange({ ...value, accountId: event.target.value || undefined, consented: false })}>
          <option value="">{t.chooseAccount}</option>
          <option value={SYSTEM_ACCOUNT_ID}>{t.system}{state?.systemAuthenticated === false ? ` · ${t.signedOut}` : ""}</option>
          {state?.accounts.map((account) => <option key={account.id} value={account.id}>
            {account.label}{account.authenticated ? "" : ` · ${t.signedOut}`}
          </option>)}
          {value.accountId && value.accountId !== SYSTEM_ACCOUNT_ID && (!state || missingAccount)
            ? <option value={value.accountId} disabled>{missingAccount ? t.removed : value.accountId}</option> : null}
        </select>
      </label>
      {accountError && <p role="status">{t.unavailable}</p>}
      <p><label><input type="checkbox" checked={value.consented} disabled={!value.accountId || Boolean(missingAccount)}
        onChange={(event) => onChange({ ...value, consented: event.target.checked })} /> {t.consent}</label></p>
      <fieldset>
        <legend>{t.budgets}</legend>
        <p>{t.budgetHint}</p>
        <div className="plugin-model-settings__model-row">
          {pluginModelPurposes.map((purpose) => <label key={purpose} className="settings-core__field">
            <span>{t.purposes[purpose]}</span>
            <input type="number" min={0} step={1} value={value.budgets[purpose]}
              onChange={(event) => {
                const limit = Number(event.target.value);
                if (isPluginCliBudget(limit)) onChange({ ...value, budgets: { ...value.budgets, [purpose]: limit } });
              }} />
          </label>)}
        </div>
      </fieldset>
    </>}
  </section>;
}
