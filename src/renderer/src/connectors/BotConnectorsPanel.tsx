// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// A Bot's 连接器 tab (Orca's BotConnectorsPanel, BotConnectorRow, BotWhoCanAskPage and the GitHub card):
// who can ask it (you always; other Bots, its webhooks, GitHub and GitLab events as chosen, with the
// people listed), its access requests, its webhooks, and how it reads and replies on GitHub and GitLab.
import { botPanelMessage } from "../bot/bot-panel-message";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ACCESS_SOURCE_NAMES,
  ACCESS_SOURCES,
  BOT_FORGE_RULES,
  connectorChannels,
  type AccessSource,
  type BotAccessPolicy,
  type BotConnectorSettings,
  type BotConnectorsView,
} from "../../../shared/bot-connectors";
import { isChatSource } from "../../../shared/chat-connectors";
import type { Language } from "../../../shared/contracts";
import { GitHubIcon, GitLabIcon } from "../bot/settings/BotConnectorIcons";
import { BotConnectorChannel } from "./BotConnectorChannel";
import { AccessRequestList } from "./AccessRequestList";
import { BotWebhooksCard } from "./BotWebhooksCard";
import { BotChatConnectorsCards } from "./ChatConnectorCards";
import { bridgeInvoke, connectorCopy, errorText, type ConnectorInvoke } from "./connector-copy";
import { botChannels } from "../../../shared/bot-contracts";
import type { RepoRuleRecord } from "../../../shared/repo-rules";
import { RepoRulesCard } from "./RepoRulesCard";
import "./connectors.css";

function Segmented<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: ReadonlyArray<{ id: T; text: string }>; onChange(value: T): void }): React.JSX.Element {
  return (
    <div className="settings-segmented" role="radiogroup" aria-label={label}>
      {options.map((option) => (
        <button key={option.id} type="button" role="radio" aria-checked={value === option.id} className={value === option.id ? "active" : ""} onClick={() => onChange(option.id)}>{option.text}</button>
      ))}
    </div>
  );
}

function WhoCanAsk({ view, invoke, language, onPolicy, onError }: { view: BotConnectorsView; invoke: ConnectorInvoke; language?: Language; onPolicy(policy: BotAccessPolicy): void; onError(error: string): void }): React.JSX.Element {
  const t = connectorCopy(language);
  const { policy } = view;
  const [person, setPerson] = useState<{ source: AccessSource; host: string; login: string }>({ source: "github", host: "github.com", login: "" });
  const set = (change: Partial<Pick<BotAccessPolicy, "bots" | "webhooks" | AccessSource>>): void => {
    void invoke<BotAccessPolicy>(connectorChannels.accessSet, { botId: view.botId, ...change }).then(onPolicy, (reason: unknown) => onError(errorText(reason)));
  };
  const allowOptions = [{ id: "allow" as const, text: t.who.allow }, { id: "off" as const, text: t.who.off }];
  const ruleOptions = BOT_FORGE_RULES.map((rule) => ({ id: rule, text: t.who.rules[rule] }));
  const forgeRow = (source: AccessSource): React.JSX.Element => {
    const rule = policy[source];
    const chat = isChatSource(source);
    const label = t.who[source];
    return (
      <div className="settings-row connector-row connector-who-row" key={source}>
        <span className="connector-who-label"><strong>{label}</strong>
          <small className={rule === "anyone" ? "connector-warn" : undefined}>{rule === "anyone" ? (chat ? t.who.chatAnyoneHint : t.who.anyoneHint) : rule === "off" ? t.who.offHint : chat ? t.who.chatListedHint : t.who.listedHint}</small></span>
        <Segmented label={label} value={rule} options={ruleOptions} onChange={(next) => set({ [source]: next })} />
      </div>
    );
  };
  return (
    <section className="connector-card" aria-label={t.who.title}>
      <h3 className="settings-section-title">{t.who.title}<small> · {t.who.hint}</small></h3>
      <div className="settings-box">
        <div className="settings-row connector-row connector-who-row">
          <span className="connector-who-label"><strong>{t.who.you}</strong></span>
          <span className="connector-pill">{t.who.always}</span>
        </div>
        <div className="settings-row connector-row connector-who-row">
          <span className="connector-who-label"><strong>{t.who.bots}</strong><small>{t.who.botsHint}</small></span>
          <Segmented label={t.who.bots} value={policy.bots} options={allowOptions} onChange={(bots) => set({ bots })} />
        </div>
        <div className="settings-row connector-row connector-who-row">
          <span className="connector-who-label"><strong>{t.who.webhooks}</strong><small>{t.who.webhooksHint}</small></span>
          <Segmented label={t.who.webhooks} value={policy.webhooks} options={allowOptions} onChange={(webhooks) => set({ webhooks })} />
        </div>
        {ACCESS_SOURCES.map((source) => forgeRow(source))}
        <h4 className="connector-subtitle">{t.who.people}</h4>
        {policy.people.length ? (
          <ul className="connector-list" aria-label={t.who.people}>
            {policy.people.map((entry) => (
              <li key={`${entry.source}/${entry.host}/${entry.login}`}>
                <strong>{isChatSource(entry.source) ? entry.name ?? entry.login : entry.name ? `${entry.name} (@${entry.login})` : `@${entry.login}`}</strong>
                <small>{ACCESS_SOURCE_NAMES[entry.source]} · {entry.host}{isChatSource(entry.source) ? ` · ${entry.login}` : ""}</small>
                <button type="button" className="settings-button settings-button--small settings-button--ghost" aria-label={`${t.remove} @${entry.login}`}
                  onClick={() => void invoke<BotAccessPolicy>(connectorChannels.accessPersonRemove, { botId: view.botId, source: entry.source, host: entry.host, login: entry.login }).then(onPolicy, (reason: unknown) => onError(errorText(reason)))}>{t.remove}</button>
              </li>
            ))}
          </ul>
        ) : <p className="settings-hint">{t.who.noPeople}</p>}
        <form className="connector-inline-form" onSubmit={(event) => {
          event.preventDefault();
          void invoke<BotAccessPolicy>(connectorChannels.accessPersonAdd, { botId: view.botId, ...person })
            .then((next) => { onPolicy(next); setPerson({ ...person, login: "" }); }, (reason: unknown) => onError(errorText(reason)));
        }}>
          <select aria-label={t.who.people} value={person.source} onChange={(event) => {
            const source = event.target.value as AccessSource;
            setPerson({ ...person, source, host: source === "github" ? "github.com" : source === "discord" ? "discord.com" : source === "gitlab" ? view.gitlab[0]?.host ?? "" : "" });
          }}>
            {ACCESS_SOURCES.map((source) => <option key={source} value={source}>{ACCESS_SOURCE_NAMES[source]}</option>)}
          </select>
          <input aria-label={t.who.hostPlaceholder} placeholder={t.who.hosts[person.source]} value={person.host} onChange={(event) => setPerson({ ...person, host: event.target.value })} />
          <input aria-label={t.who.loginPlaceholder} placeholder={t.who.logins[person.source]} value={person.login} onChange={(event) => setPerson({ ...person, login: event.target.value })} />
          <button type="submit" className="settings-button settings-button--small" disabled={!person.login.trim() || !person.host.trim()}>{t.who.addPerson}</button>
        </form>
      </div>
    </section>
  );
}

function ForgeCards({ view, invoke, language, onSettings, onError }: { view: BotConnectorsView; invoke: ConnectorInvoke; language?: Language; onSettings(settings: BotConnectorSettings): void; onError(error: string): void }): React.JSX.Element {
  const t = connectorCopy(language);
  const { settings, github } = view;
  const save = (change: { github?: Partial<BotConnectorSettings["github"]>; gitlab?: Partial<BotConnectorSettings["gitlab"]> }): void => {
    void invoke<BotConnectorSettings>(connectorChannels.botSettingsSet, { botId: view.botId, ...change }).then(onSettings, (reason: unknown) => onError(errorText(reason)));
  };
  const keyring = github.accounts.filter((account) => account.source === "keyring");
  const accountValue = settings.github.account ? `${settings.github.account.host}/${settings.github.account.user}` : "";
  return (
    <>
      <BotConnectorChannel icon={<GitHubIcon />} title={t.ghCard.title}>
        <div className="bot-connector-control">
          <span><strong>{t.ghCard.account}</strong></span>
          <select aria-label={t.ghCard.account} value={accountValue} onChange={(event) => {
            const [host, user] = event.target.value.split("/");
            save({ github: { account: host && user ? { host, user } : null } });
          }}>
            <option value="">{t.ghCard.accountDefault}</option>
            {keyring.map((account) => <option key={`${account.host}/${account.user}`} value={`${account.host}/${account.user}`}>{account.user} · {account.host}</option>)}
            {accountValue && !keyring.some((account) => `${account.host}/${account.user}` === accountValue) ? <option value={accountValue}>{accountValue}</option> : null}
          </select>
        </div>
        <label className="bot-connector-control">
          <span><strong>{t.ghCard.replies}</strong><small>{t.ghCard.repliesHint}</small></span>
          <input type="checkbox" className="bot-settings__switch" role="switch" aria-label={t.ghCard.replies} checked={settings.github.replies} onChange={(event) => save({ github: { replies: event.target.checked } })} />
        </label>
        {github.orgs.length ? (
          <fieldset className="connector-orgs">
            <legend><strong>{t.ghCard.orgs}</strong><small> · {t.ghCard.orgsHint}</small></legend>
            {github.orgs.map((org) => {
              const key = `${org.host}/${org.login}`.toLowerCase();
              const on = settings.github.orgs.includes(key);
              return (
                <label key={key} className="connector-check">
                  <input type="checkbox" checked={on} onChange={() => save({ github: { orgs: on ? settings.github.orgs.filter((entry) => entry !== key) : [...settings.github.orgs, key] } })} />
                  <span>{org.login}<small> · {org.host}</small></span>
                </label>
              );
            })}
          </fieldset>
        ) : null}
      </BotConnectorChannel>
      <BotConnectorChannel icon={<GitLabIcon />} title={t.glCard.title}>
        {view.gitlab.length === 0 && !(view.gitlabCli?.accounts.length) ? <p className="settings-hint">{t.glCard.noHosts}</p> : null}
        <label className="bot-connector-control">
          <span><strong>{t.glCard.replies}</strong><small>{t.glCard.repliesHint}</small></span>
          <input type="checkbox" className="bot-settings__switch" role="switch" aria-label={t.glCard.replies} checked={settings.gitlab.replies} onChange={(event) => save({ gitlab: { replies: event.target.checked } })} />
        </label>
      </BotConnectorChannel>
    </>
  );
}

export function BotConnectorsPanel({ botId, language, invoke = bridgeInvoke, section }: { botId: string; language?: Language; invoke?: ConnectorInvoke; section?: "connectors" | "who-can-ask" }): React.JSX.Element {
  const t = connectorCopy(language);
  const [view, setView] = useState<BotConnectorsView>();
  const [rules, setRules] = useState<RepoRuleRecord[]>([]);
  const rulesRequest = useRef(0);
  const currentBotId = useRef(botId);
  currentBotId.current = botId;
  const loadRules = useCallback(async (): Promise<void> => {
    const request = ++rulesRequest.current;
    try {
      const next = await invoke<RepoRuleRecord[]>(botChannels.repoRulesList, { botId });
      if (botId === currentBotId.current && request === rulesRequest.current) setRules(Array.isArray(next) ? next : []);
    } catch {
      // Older Core versions may not expose repository rules yet.
      if (botId === currentBotId.current && request === rulesRequest.current) setRules([]);
    }
  }, [botId, invoke]);
  const [error, setError] = useState<string>();
  const load = useCallback(async (): Promise<void> => {
    try {
      setView(await invoke<BotConnectorsView>(connectorChannels.bot, { botId }));
    } catch (reason) {
      setError(errorText(reason));
    }
  }, [botId, invoke]);
  useEffect(() => {
    setView(undefined);
    setRules([]);
    void load();
    void loadRules();
    const timer = setInterval(() => { void load(); void loadRules(); }, 15_000);
    return () => { clearInterval(timer); rulesRequest.current += 1; };
  }, [load, loadRules]);
  if (!view) return <p className="settings-hint">{error ? `${t.failed}${botPanelMessage(error, language)}` : t.loading}</p>;
  const waiting = view.requests.filter((request) => request.state === "waiting");
  return (
    <div className="bot-connectors">
      {error ? <p className="connector-error" role="alert">{t.failed}{botPanelMessage(error, language)}</p> : null}
      {section === "connectors" ? null : <WhoCanAsk view={view} invoke={invoke} language={language} onPolicy={(policy) => { setError(undefined); setView({ ...view, policy }); }} onError={setError} />}
      {section !== "connectors" && view.requests.length ? (
        <section className="connector-card" aria-label={t.requests.title}>
          <h3 className="settings-section-title">{t.requests.title}{waiting.length ? <small> · {waiting.length}</small> : null}</h3>
          <div className="settings-box">
            <AccessRequestList requests={view.requests} invoke={invoke} language={language} onChanged={() => void load()} />
          </div>
        </section>
      ) : null}
      {section !== "who-can-ask" && (
        <div className="bot-connector-channels">
          <BotWebhooksCard botId={view.botId} hooks={view.hooks} listening={view.server.listening} invoke={invoke} language={language} onChanged={() => void load()} />
          <ForgeCards view={view} invoke={invoke} language={language} onSettings={(settings) => { setError(undefined); setView({ ...view, settings }); }} onError={setError} />
          <RepoRulesCard botId={view.botId} language={language} rules={rules}
            githubConnected={view.github.ghAvailable && view.github.accounts.length > 0}
            gitlabHosts={[...view.gitlab.filter((host) => host.tokenSaved || host.source === "glab"), ...(view.gitlabCli?.accounts ?? [])]}
            onSave={async (draft) => { await invoke(botChannels.repoRulesSave, draft); await loadRules(); }}
            onDelete={async (id) => { await invoke(botChannels.repoRulesDelete, { id }); await loadRules(); }}
            onRunNow={async (id) => { await invoke(botChannels.repoRulesRunNow, { id }); await loadRules(); }} />
          <BotChatConnectorsCards botId={view.botId} language={language} invoke={invoke} />
        </div>
      )}
    </div>
  );
}
