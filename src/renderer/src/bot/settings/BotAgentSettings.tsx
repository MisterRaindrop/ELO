import { useEffect, useState } from "react";
import { botChannels, reasoningEfforts, type BotRecord, type BrainModelOption, type ReasoningEffort } from "../../../../shared/bot-contracts";
import type { Language } from "../../../../shared/contracts";
import type { AgentBackendDescription, AgentBackendId } from "../../../../shared/execution-contracts";
import type { BotClient } from "../bot-client";
import { botRunsOnBackends } from "../bot-runs-on";
import { brainModel } from "../workspace/workspace-helpers";
import { botSettingsCopy } from "./bot-settings-copy";
import type { UpdateBot } from "./BotIdentitySettings";

export function BotAgentSettings({ bot, client, language, update }: { bot: BotRecord; client: BotClient; language?: Language; update: UpdateBot }): React.JSX.Element {
  const t = botSettingsCopy(language);
  const [models, setModels] = useState<BrainModelOption[]>([]);
  const [backends, setBackends] = useState<AgentBackendDescription[]>([]);
  const [choice, setChoice] = useState(`${bot.defaultAgent ?? ""}|${bot.model ?? ""}`);
  const [effort, setEffort] = useState(bot.reasoningEffort ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    void client.invoke<BrainModelOption[]>(botChannels.modelOptions).then((value) => { if (live && Array.isArray(value)) setModels(value); }, (reason: unknown) => { if (live) setError(String(reason)); });
    void client.invoke<AgentBackendDescription[]>(botChannels.agentBackends).then((value) => { if (live && Array.isArray(value)) setBackends(value); }, (reason: unknown) => { if (live) setError(String(reason)); });
    return () => { live = false; };
  }, [client]);
  const options = new Map<string, string>([["|", t.followChat]]);
  const available = botRunsOnBackends(backends, bot.defaultAgent);
  for (const backend of available) options.set(`${backend.id}|`, backend.label);
  for (const model of models) {
    if (available.length && !available.some((backend) => backend.id === model.provider)) continue;
    options.set(`${model.provider}|${model.id}`, `${model.provider} · ${language === "en" ? model.labelEn ?? model.label : model.label}`);
  }
  // A saved or just-selected choice stays visible if discovery is unavailable or changes.
  if (!options.has(choice)) options.set(choice, choice.replace("|", " · "));
  const [agent, model = ""] = choice.split("|");
  const supported = (agent ? brainModel(models, agent, model)?.supportedEfforts : undefined) ?? reasoningEfforts;
  const efforts = [...new Set(["auto", ...supported, ...(effort ? [effort] : [])])];
  return <form className="bot-settings__form" onSubmit={(event) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    void update({ defaultAgent: agent ? agent as AgentBackendId : undefined, model: model || undefined, reasoningEffort: effort ? effort as ReasoningEffort : undefined }).finally(() => setBusy(false));
  }}>
    <label>{t.model}<select value={choice} onChange={(event) => {
      setChoice(event.target.value);
      const [provider, id] = event.target.value.split("|");
      const next = provider ? brainModel(models, provider, id)?.supportedEfforts : undefined;
      if (next && effort && effort !== "auto" && !next.includes(effort as ReasoningEffort)) setEffort("");
    }}>{[...options].map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>
    <label>{t.effort}<select value={effort} onChange={(event) => setEffort(event.target.value)}><option value="">{t.followChat}</option>{efforts.map((value) => <option key={value} value={value}>{value}</option>)}</select></label>
    {error ? <p role="alert">{error}</p> : null}
    <button type="submit" className="settings-button" disabled={busy}>{busy ? t.saving : t.save}</button>
  </form>;
}
