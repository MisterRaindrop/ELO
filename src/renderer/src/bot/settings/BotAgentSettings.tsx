import { getCachedModelOptions, loadModelOptions, subscribeModelOptions } from "../../lib/model-catalog-store";
import { findModelOption } from "../../../../shared/agent-launch-selection";
import { useEffect, useState } from "react";
import { botChannels, type BotRecord, type BrainModelOption, type ReasoningEffort } from "../../../../shared/bot-contracts";
import type { Language } from "../../../../shared/contracts";
import type { AgentBackendDescription, AgentBackendId } from "../../../../shared/execution-contracts";
import type { BotClient } from "../bot-client";
import { botRunsOnBackends } from "../bot-runs-on";
import { botEfforts } from "../workspace/workspace-helpers";
import { botSettingsCopy } from "./bot-settings-copy";
import type { UpdateBot } from "./BotIdentitySettings";

export function BotAgentSettings({ bot, client, language, update }: { bot: BotRecord; client: BotClient; language?: Language; update: UpdateBot }): React.JSX.Element {
  const t = botSettingsCopy(language);
  const [models, setModels] = useState<BrainModelOption[]>(() => getCachedModelOptions(client.catalogBridge) ?? []);
  const [backends, setBackends] = useState<AgentBackendDescription[]>([]);
  const [choice, setChoice] = useState(`${bot.defaultAgent ?? ""}|${bot.model ?? ""}`);
  const [effort, setEffort] = useState(bot.reasoningEffort ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    const bridge = client.catalogBridge;
    const unsubscribe = bridge && subscribeModelOptions(bridge, setModels);
    const request = bridge ? loadModelOptions(bridge) : client.invoke<BrainModelOption[]>(botChannels.modelOptions);
    void request.then((value) => { if (live && Array.isArray(value)) setModels(getCachedModelOptions(bridge) ?? value); }, (reason: unknown) => { if (live) setError(String(reason)); });
    void client.invoke<AgentBackendDescription[]>(botChannels.agentBackends).then((value) => { if (live && Array.isArray(value)) setBackends(value); }, (reason: unknown) => { if (live) setError(String(reason)); });
    return () => { live = false; unsubscribe?.(); };
  }, [client]);
  const options = new Map<string, string>([["|", t.followChat]]);
  const available = botRunsOnBackends(backends, bot.defaultAgent);
  for (const backend of available) options.set(`${backend.id}|`, backend.label);
  for (const model of models) {
    if (available.length && !available.some((backend) => backend.id === model.provider)) continue;
    options.set(`${model.provider}|${model.id}`, `${model.provider} · ${language === "en" ? model.labelEn ?? model.label : model.label}`);
  }
  const [agent, model = ""] = choice.split("|");
  const match = findModelOption(models, agent, model);
  const selected = match ? `${agent}|${match.option.id}` : choice;
  const level = match?.embeddedEffort ?? effort;
  if (!options.has(selected)) options.set(selected, [agent, match?.option.id ?? model].filter(Boolean).join(" · ") || t.followChat);
  const efforts = botEfforts(models, agent, model);
  return <form className="bot-settings__form" onSubmit={(event) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    void update({
      defaultAgent: agent ? agent as AgentBackendId : undefined,
      model: (match?.option.id ?? model) || undefined,
      reasoningEffort: level ? level as ReasoningEffort : undefined,
    }).finally(() => setBusy(false));
  }}>
    <label>{t.model}<select value={selected} onChange={(event) => {
      setChoice(event.target.value);
      const [provider, id] = event.target.value.split("|");
      const next = botEfforts(models, provider, id);
      setEffort(provider === agent && next.includes(level as ReasoningEffort) ? level : "");
    }}>{[...options].map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>
    <label>
      {t.effort}
      <select value={level} onChange={(event) => {
        setChoice(selected);
        setEffort(event.target.value);
      }}>
        <option value="">{t.followChat}</option>
        {level && !efforts.includes(level as ReasoningEffort) ? (
          <option disabled value={level}>{level} ({language === "en" ? "unsupported" : "不支持"})</option>
        ) : null}
        {efforts.map((value) => <option key={value} value={value}>{value}</option>)}
      </select>
    </label>
    {error ? <p role="alert">{error}</p> : null}
    <button type="submit" className="settings-button" disabled={busy}>{busy ? t.saving : t.save}</button>
  </form>;
}
