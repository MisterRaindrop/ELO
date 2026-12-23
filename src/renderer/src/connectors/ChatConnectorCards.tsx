// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// Slack, Discord and Linear in 设置 › 连接器 and in each Bot's 连接器 tab (Orca's Slack workspaces
// settings, its bot Slack and Linear cards and their setup dialogs, built for apps the user makes
// themselves): each connection with its state and the Bot that answers as it, the setup steps, a token
// field that empties once saved (no token ever comes back), and the conversations linked to Bot chats.
import { botPanelMessage } from "../bot/bot-panel-message";
import { useCallback, useEffect, useState } from "react";
import {
  chatConnectorChannels,
  slackAppManifest,
  type BotChatConnectorsView,
  type BotLinearSettings,
  type ChatConnectorsOverview,
  type ChatThreadView,
  type DiscordBotView,
  type LinearAccountView,
  type SlackAppView,
} from "../../../shared/chat-connectors";
import type { Language } from "../../../shared/contracts";
import { DiscordIcon, LinearIcon, SlackIcon } from "../bot/settings/BotConnectorIcons";
import { BotConnectorChannel } from "./BotConnectorChannel";
import { chatConnectorCopy } from "./chat-connector-copy";
import { connectorCopy, errorText, timeText, type ConnectorInvoke } from "./connector-copy";

type Bots = ReadonlyArray<{ id: string; name: string }>;

function Steps({ steps, children }: { steps: readonly string[]; children?: React.ReactNode }): React.JSX.Element {
  return <ol className="connector-steps">{steps.map((step) => <li key={step}>{step}</li>)}{children}</ol>;
}

function StatePill({ state, language }: { state: SlackAppView["state"]; language: Language | undefined }): React.JSX.Element {
  return <span className={`connector-pill connector-pill--${state}`}>{chatConnectorCopy(language).states[state]}</span>;
}

function BotSelect({ label, value, bots, language, onChange }: { label: string; value: string | null; bots: Bots; language: Language | undefined; onChange(botId: string | null): void }): React.JSX.Element {
  const t = chatConnectorCopy(language);
  return (
    <select aria-label={label} value={value ?? ""} onChange={(event) => onChange(event.target.value || null)}>
      <option value="">{t.nobody}</option>
      {bots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
    </select>
  );
}

/** The manifest to paste into Slack, with a Copy button. */
function SlackManifest({ botName, language }: { botName: string; language: Language | undefined }): React.JSX.Element {
  const t = chatConnectorCopy(language);
  const [copied, setCopied] = useState(false);
  const text = JSON.stringify(slackAppManifest(botName), null, 2);
  return (
    <div className="connector-manifest">
      <div className="connector-title-row">
        <strong>{t.slack.manifest}</strong>
        <button type="button" className="settings-button settings-button--small" onClick={() => { void navigator.clipboard?.writeText(text).then(() => setCopied(true), () => undefined); }}>{copied ? t.copied : t.copy}</button>
      </div>
      <pre aria-label={t.slack.manifest}>{text}</pre>
    </div>
  );
}

// ---- Setup forms ------------------------------------------------------------------------------

export function SlackSetupForm({ botId, botName, invoke, language, onSaved, onError }: { botId?: string; botName: string; invoke: ConnectorInvoke; language: Language | undefined; onSaved(view: SlackAppView): void; onError(error: string): void }): React.JSX.Element {
  const t = chatConnectorCopy(language);
  const [tokens, setTokens] = useState({ botToken: "", appToken: "" });
  const [checking, setChecking] = useState(false);
  return (
    <details className="connector-setup">
      <summary>{t.setupGuide}</summary>
      <Steps steps={t.slack.steps} />
      <SlackManifest botName={botName} language={language} />
      <form className="connector-inline-form" onSubmit={(event) => {
        event.preventDefault();
        setChecking(true);
        void invoke<SlackAppView>(chatConnectorChannels.slackSave, { ...tokens, ...(botId ? { botId } : {}) })
          .then((view) => { setTokens({ botToken: "", appToken: "" }); onSaved(view); }, (reason: unknown) => onError(errorText(reason)))
          .finally(() => setChecking(false));
      }}>
        <input aria-label={t.slack.botToken} placeholder={t.slack.botTokenPlaceholder} type="password" autoComplete="off" spellCheck={false} value={tokens.botToken} onChange={(event) => setTokens({ ...tokens, botToken: event.target.value })} />
        <input aria-label={t.slack.appToken} placeholder={t.slack.appTokenPlaceholder} type="password" autoComplete="off" spellCheck={false} value={tokens.appToken} onChange={(event) => setTokens({ ...tokens, appToken: event.target.value })} />
        <button type="submit" className="settings-button settings-button--small" aria-label={language === "en" ? `${t.save} (Slack)` : `${t.save}（Slack）`} disabled={checking || !tokens.botToken.trim() || !tokens.appToken.trim()}>{checking ? t.checking : t.save}</button>
      </form>
    </details>
  );
}

export function DiscordSetupForm({ botId, invoke, language, onSaved, onError }: { botId?: string; invoke: ConnectorInvoke; language: Language | undefined; onSaved(view: DiscordBotView): void; onError(error: string): void }): React.JSX.Element {
  const t = chatConnectorCopy(language);
  const [token, setToken] = useState("");
  const [checking, setChecking] = useState(false);
  return (
    <details className="connector-setup">
      <summary>{t.setupGuide}</summary>
      <Steps steps={t.discord.steps} />
      <form className="connector-inline-form" onSubmit={(event) => {
        event.preventDefault();
        setChecking(true);
        void invoke<DiscordBotView>(chatConnectorChannels.discordSave, { token, ...(botId ? { botId } : {}) })
          .then((view) => { setToken(""); onSaved(view); }, (reason: unknown) => onError(errorText(reason)))
          .finally(() => setChecking(false));
      }}>
        <input aria-label={t.discord.token} placeholder={t.discord.tokenPlaceholder} type="password" autoComplete="off" spellCheck={false} value={token} onChange={(event) => setToken(event.target.value)} />
        <button type="submit" className="settings-button settings-button--small" aria-label={language === "en" ? `${t.save} (Discord)` : `${t.save}（Discord）`} disabled={checking || !token.trim()}>{checking ? t.checking : t.save}</button>
      </form>
    </details>
  );
}

function LinearSetupForm({ invoke, language, onSaved, onError }: { invoke: ConnectorInvoke; language: Language | undefined; onSaved(view: LinearAccountView): void; onError(error: string): void }): React.JSX.Element {
  const t = chatConnectorCopy(language);
  const [key, setKey] = useState("");
  const [checking, setChecking] = useState(false);
  return (
    <details className="connector-setup">
      <summary>{t.setupGuide}</summary>
      <Steps steps={t.linear.steps} />
      <form className="connector-inline-form" onSubmit={(event) => {
        event.preventDefault();
        setChecking(true);
        void invoke<LinearAccountView>(chatConnectorChannels.linearSave, { apiKey: key })
          .then((view) => { setKey(""); onSaved(view); }, (reason: unknown) => onError(errorText(reason)))
          .finally(() => setChecking(false));
      }}>
        <input aria-label={t.linear.key} placeholder={t.linear.keyPlaceholder} type="password" autoComplete="off" spellCheck={false} value={key} onChange={(event) => setKey(event.target.value)} />
        <button type="submit" className="settings-button settings-button--small" aria-label={language === "en" ? `${t.save} (Linear)` : `${t.save}（Linear）`} disabled={checking || !key.trim()}>{checking ? t.checking : t.save}</button>
      </form>
    </details>
  );
}

// ---- Connections -------------------------------------------------------------------------------

function SlackOwner({ app, invoke, language, onView, onError }: { app: SlackAppView; invoke: ConnectorInvoke; language: Language | undefined; onView(view: SlackAppView): void; onError(error: string): void }): React.JSX.Element {
  const t = chatConnectorCopy(language);
  const act = (clear: boolean) => void invoke<SlackAppView>(chatConnectorChannels.slackOwner, { id: app.id, clear }).then(onView, (reason: unknown) => onError(errorText(reason)));
  return (
    <div className="connector-owner">
      <small>{t.slack.owner}{language === "en" ? ": " : "："}{app.owner ? t.slack.ownerKnown(app.owner.name ?? app.owner.userId) : t.slack.ownerUnknown}</small>
      {app.pairing ? <small className="connector-pairing" role="status">{t.slack.pairing(app.pairing.code)}</small> : null}
      {app.owner
        ? <button type="button" className="settings-button settings-button--small settings-button--ghost" onClick={() => act(true)}>{t.slack.forget}</button>
        : <button type="button" className="settings-button settings-button--small" onClick={() => act(false)}>{t.slack.pair}</button>}
    </div>
  );
}

function DiscordChannels({ bot, invoke, language, onView, onError }: { bot: DiscordBotView; invoke: ConnectorInvoke; language: Language | undefined; onView(view: DiscordBotView): void; onError(error: string): void }): React.JSX.Element {
  const t = chatConnectorCopy(language);
  const [refreshing, setRefreshing] = useState(false);
  const set = (channels: string[]) => void invoke<DiscordBotView>(chatConnectorChannels.discordChannels, { id: bot.id, channels }).then(onView, (reason: unknown) => onError(errorText(reason)));
  return (
    <fieldset className="connector-orgs">
      <legend><strong>{t.discord.channels}</strong><small> · {t.discord.channelsHint}</small></legend>
      {bot.known.length === 0 ? <p className="settings-hint">{t.discord.noChannels}</p> : bot.known.map((channel) => {
        const on = bot.channels.includes(channel.id);
        return (
          <label key={channel.id} className="connector-check">
            <input type="checkbox" checked={on} onChange={() => set(on ? bot.channels.filter((id) => id !== channel.id) : [...bot.channels, channel.id])} />
            <span>#{channel.name}<small> · {channel.guildName}</small></span>
          </label>
        );
      })}
      <button type="button" className="settings-button settings-button--small" disabled={refreshing}
        onClick={() => { setRefreshing(true); void invoke<DiscordBotView>(chatConnectorChannels.discordRefresh, { id: bot.id }).then(onView, (reason: unknown) => onError(errorText(reason))).finally(() => setRefreshing(false)); }}>{t.discord.refresh}</button>
    </fieldset>
  );
}

export function ChatThreadList({ threads, invoke, language, showBot, onChanged, onError }: { threads: readonly ChatThreadView[]; invoke: ConnectorInvoke; language: Language | undefined; showBot?: boolean; onChanged(): void; onError(error: string): void }): React.JSX.Element {
  const t = chatConnectorCopy(language);
  if (threads.length === 0) return <p className="settings-hint">{t.threads.none}</p>;
  return (
    <ul className="connector-list" aria-label={t.threads.title}>
      {threads.map((thread) => (
        <li key={thread.id}>
          <strong>{thread.title}</strong>
          <small>{thread.source === "slack" ? "Slack" : thread.source === "discord" ? "Discord" : "Linear"} · {thread.place}{showBot && thread.botName ? ` → ${thread.botName}` : ""} · {timeText(thread.updatedAt, language)}</small>
          <span className={`connector-pill connector-pill--thread-${thread.state}`}>{t.threadStates[thread.state]}</span>
          {thread.state === "failed" && thread.source !== "linear" ? (
            <button type="button" className="settings-button settings-button--small" aria-label={`${t.threads.resume} ${thread.title}`}
              onClick={() => void invoke(chatConnectorChannels.threadResume, { threadId: thread.id }).then(onChanged, (reason: unknown) => onError(errorText(reason)))}>{t.threads.resume}</button>
          ) : null}
          <button type="button" className="settings-button settings-button--small settings-button--ghost" aria-label={`${t.threads.unlink} ${thread.title}`}
            onClick={() => void invoke(chatConnectorChannels.threadUnlink, { threadId: thread.id }).then(onChanged, (reason: unknown) => onError(errorText(reason)))}>{t.threads.unlink}</button>
        </li>
      ))}
    </ul>
  );
}

// ---- 设置 › 连接器 --------------------------------------------------------------------------------

export type ChatConnectorSection = "all" | "slack" | "discord" | "linear";

/** Slack, Discord and Linear sections of the connectors page. */
export function ChatConnectorsSettings({
  language,
  invoke,
  section = "all",
}: {
  language: Language | undefined;
  invoke: ConnectorInvoke;
  section?: ChatConnectorSection;
}): React.JSX.Element {
  const t = chatConnectorCopy(language);
  const common = connectorCopy(language);
  const [view, setView] = useState<ChatConnectorsOverview>();
  const [error, setError] = useState<string>();
  const load = useCallback(async () => {
    try {
      setView(await invoke<ChatConnectorsOverview>(chatConnectorChannels.overview));
    } catch (reason) {
      setError(errorText(reason));
    }
  }, [invoke]);
  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 15_000);
    return () => clearInterval(timer);
  }, [load]);
  if (!view) return <p className="settings-hint">{error ? `${common.failed}${error}` : common.loading}</p>;
  const fail = (reason: string) => setError(reason);
  const done = () => { setError(undefined); void load(); };
  const assign = (channel: string, id: string, botId: string | null) => void invoke(channel, { id, botId }).then(done, (reason: unknown) => fail(errorText(reason)));
  const remove = (channel: string, id: string) => void invoke(channel, { id }).then(done, (reason: unknown) => fail(errorText(reason)));
  const showSlack = section === "all" || section === "slack";
  const showDiscord = section === "all" || section === "discord";
  const showLinear = section === "all" || section === "linear";
  const filteredThreads = section === "all" ? view.threads : view.threads.filter((thread) => thread.source === section);
  const showThreads = section === "all" || filteredThreads.length > 0;
  return (
    <div className="chat-connectors">
      {error ? <p className="connector-error" role="alert">{common.failed}{error}</p> : null}

      {showSlack ? (
        <>
          <h3 className="settings-section-title">{t.slack.title}<small> · {t.slack.hint}</small></h3>
          <div className="settings-box">
            {view.slack.length ? (
              <ul className="connector-list connector-list--stacked" aria-label={t.slack.title}>
                {view.slack.map((app) => (
                  <li key={app.id}>
                    <div className="connector-line">
                      <strong>{app.botName}</strong>
                      <small>{t.slack.workspace(app.teamName, app.botName)}</small>
                      <StatePill state={app.state} language={language} />
                      <span className="connector-pill">{t.saved}</span>
                      <BotSelect label={`${t.answersAs} · ${app.botName}`} value={app.botId} bots={view.bots} language={language} onChange={(botId) => assign(chatConnectorChannels.slackAssign, app.id, botId)} />
                      <button type="button" className="settings-button settings-button--small settings-button--ghost" aria-label={`${t.remove} ${app.botName}`} onClick={() => remove(chatConnectorChannels.slackRemove, app.id)}>{t.remove}</button>
                    </div>
                    {app.lastError ? <small className="connector-error">{app.lastError}</small> : null}
                    <SlackOwner app={app} invoke={invoke} language={language} onView={done} onError={fail} />
                  </li>
                ))}
              </ul>
            ) : <p className="settings-hint">{t.slack.none}</p>}
            <SlackSetupForm botName="ELO Bot" invoke={invoke} language={language} onSaved={done} onError={fail} />
          </div>
        </>
      ) : null}

      {showDiscord ? (
        <>
          <h3 className="settings-section-title">{t.discord.title}<small> · {t.discord.hint}</small></h3>
          <div className="settings-box">
            {view.discord.length ? (
              <ul className="connector-list connector-list--stacked" aria-label={t.discord.title}>
                {view.discord.map((bot) => (
                  <li key={bot.id}>
                    <div className="connector-line">
                      <strong>{bot.username}</strong>
                      <StatePill state={bot.state} language={language} />
                      <span className="connector-pill">{t.saved}</span>
                      {bot.inviteUrl ? <a className="settings-button settings-button--small" href={bot.inviteUrl} target="_blank" rel="noreferrer">{t.discord.invite}</a> : null}
                      <BotSelect label={`${t.answersAs} · ${bot.username}`} value={bot.botId} bots={view.bots} language={language} onChange={(botId) => assign(chatConnectorChannels.discordAssign, bot.id, botId)} />
                      <button type="button" className="settings-button settings-button--small settings-button--ghost" aria-label={`${t.remove} ${bot.username}`} onClick={() => remove(chatConnectorChannels.discordRemove, bot.id)}>{t.remove}</button>
                    </div>
                    {bot.lastError ? <small className="connector-error">{bot.lastError}</small> : null}
                    {!bot.messageContent ? <small className="connector-warn">{t.discord.noContent}</small> : null}
                    {bot.owner ? <small>{t.discord.owner(bot.owner.name ?? bot.owner.userId)}</small> : null}
                    <DiscordChannels bot={bot} invoke={invoke} language={language} onView={done} onError={fail} />
                  </li>
                ))}
              </ul>
            ) : <p className="settings-hint">{t.discord.none}</p>}
            <DiscordSetupForm invoke={invoke} language={language} onSaved={done} onError={fail} />
          </div>
        </>
      ) : null}

      {showLinear ? (
        <>
          <h3 className="settings-section-title">{t.linear.title}<small> · {t.linear.hint}</small></h3>
          <div className="settings-box">
            {view.linear.length ? (
              <ul className="connector-list" aria-label={t.linear.title}>
                {view.linear.map((account) => (
                  <li key={account.id}>
                    <strong>{account.name}</strong>
                    <small>linear.app/{account.urlKey} · {t.linear.viewer(account.viewer.displayName || account.viewer.name)}{account.lastPollAt ? ` · ${t.linear.lastPoll(timeText(account.lastPollAt, language))}` : ""}</small>
                    <span className="connector-pill">{t.saved}</span>
                    {account.lastError ? <small className="connector-error">{account.lastError}</small> : null}
                    <button type="button" className="settings-button settings-button--small" onClick={() => void invoke(chatConnectorChannels.linearRefresh, { id: account.id }).then(done, (reason: unknown) => fail(errorText(reason)))}>{t.linear.refresh}</button>
                    <button type="button" className="settings-button settings-button--small settings-button--ghost" aria-label={`${t.remove} ${account.name}`} onClick={() => remove(chatConnectorChannels.linearRemove, account.id)}>{t.remove}</button>
                  </li>
                ))}
              </ul>
            ) : <p className="settings-hint">{t.linear.none}</p>}
            <LinearSetupForm invoke={invoke} language={language} onSaved={done} onError={fail} />
          </div>
        </>
      ) : null}

      {showThreads ? (
        <>
          <h3 className="settings-section-title">{t.threads.title}<small> · {t.threads.hint}</small></h3>
          <div className="settings-box">
            <ChatThreadList threads={filteredThreads} invoke={invoke} language={language} showBot onChanged={done} onError={fail} />
          </div>
        </>
      ) : null}
    </div>
  );
}

// ---- A Bot's 连接器 tab ---------------------------------------------------------------------------

function LinearCard({ view, invoke, language, onSettings, onError }: { view: BotChatConnectorsView; invoke: ConnectorInvoke; language: Language | undefined; onSettings(settings: BotLinearSettings): void; onError(error: string): void }): React.JSX.Element {
  const t = chatConnectorCopy(language);
  const settings = view.linearSettings;
  const account = view.linear.find((entry) => entry.id === settings.accountId);
  const save = (change: Partial<BotLinearSettings>) => void invoke<BotLinearSettings>(chatConnectorChannels.botLinearSet, { botId: view.botId, ...change }).then(onSettings, (reason: unknown) => onError(errorText(reason)));
  const people = account ? [account.viewer, ...account.people.filter((person) => person.id !== account.viewer.id)] : [];
  return (
    <BotConnectorChannel icon={<LinearIcon />} title={t.linear.title}>
      {view.linear.length === 0 ? <p className="settings-hint">{t.linear.noAccounts}</p> : (
        <>
          <div className="bot-connector-control">
            <span><strong>{t.linear.account}</strong></span>
            <select aria-label={t.linear.account} value={settings.accountId ?? ""} onChange={(event) => save({ accountId: event.target.value || null })}>
              <option value="">{t.linear.noAccount}</option>
              {view.linear.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
            </select>
          </div>
          {account ? (
            <>
              <div className="bot-connector-control">
                <span><strong>{t.linear.follow}</strong></span>
                <select aria-label={t.linear.follow} value={settings.userId ?? ""} onChange={(event) => save({ userId: event.target.value || null })}>
                  <option value="">{t.linear.followNone}</option>
                  {people.map((person) => <option key={person.id} value={person.id}>{person.displayName || person.name}{person.id === account.viewer.id ? t.linear.you : ""}</option>)}
                </select>
              </div>
              {account.teams.length ? (
                <fieldset className="connector-orgs">
                  <legend><strong>{t.linear.teams}</strong><small> · {t.linear.teamsHint}</small></legend>
                  {account.teams.map((team) => {
                    const on = settings.teamIds.includes(team.id);
                    return (
                      <label key={team.id} className="connector-check">
                        <input type="checkbox" checked={on} onChange={() => save({ teamIds: on ? settings.teamIds.filter((id) => id !== team.id) : [...settings.teamIds, team.id] })} />
                        <span>{team.name}<small> · {team.key}</small></span>
                      </label>
                    );
                  })}
                </fieldset>
              ) : null}
              <label className="bot-connector-control">
                <span><strong>{t.linear.replies}</strong><small>{t.linear.repliesHint}</small></span>
                <input type="checkbox" className="bot-settings__switch" role="switch" aria-label={t.linear.replies} checked={settings.replies} onChange={(event) => save({ replies: event.target.checked })} />
              </label>
            </>
          ) : null}
        </>
      )}
    </BotConnectorChannel>
  );
}

/** One chat source's card in a Bot's tab: the connections it answers through, the others to choose, and setup. */
function BotChatCard<T extends SlackAppView | DiscordBotView>({ title, icon, connections, view, botName, label, none, howToAsk, assignChannel, invoke, language, extra, setup, onChanged, onError }: {
  title: string;
  icon: React.ReactNode;
  connections: readonly T[];
  view: BotChatConnectorsView;
  botName: string;
  label(connection: T): string;
  none: string;
  howToAsk: string;
  assignChannel: string;
  invoke: ConnectorInvoke;
  language: Language | undefined;
  extra?(connection: T): React.ReactNode;
  setup: React.ReactNode;
  onChanged(): void;
  onError(error: string): void;
}): React.JSX.Element {
  const t = chatConnectorCopy(language);
  const assign = (id: string, botId: string | null) => void invoke(assignChannel, { id, botId }).then(onChanged, (reason: unknown) => onError(errorText(reason)));
  const own = connections.filter((connection) => connection.botId === view.botId);
  return (
    <BotConnectorChannel icon={icon} title={title} hint={connections.length === 0 ? none : own.length ? howToAsk : undefined}>
      {connections.length > 0 && (
        <ul className="connector-list connector-list--stacked" aria-label={title}>
          {connections.map((connection) => {
            const mine = connection.botId === view.botId;
            return (
              <li key={connection.id}>
                <div className="connector-line">
                  <strong>{label(connection)}</strong>
                  {mine ? <StatePill state={connection.state} language={language} /> : null}
                  <small>{mine ? t.card.answersHere(botName) : connection.botLabel ? t.card.takenBy(connection.botLabel) : t.nobody}</small>
                  <button type="button" className="settings-button settings-button--small" aria-label={`${mine ? t.card.stopHere : t.card.useHere} · ${label(connection)}`} onClick={() => assign(connection.id, mine ? null : view.botId)}>{mine ? t.card.stopHere : t.card.useHere}</button>
                </div>
                {mine && connection.lastError ? <small className="connector-error">{botPanelMessage(connection.lastError, language)}</small> : null}
                {mine ? extra?.(connection) : null}
              </li>
            );
          })}
        </ul>
      )}
      {setup}
    </BotConnectorChannel>
  );
}

/** A Bot's Slack, Discord and Linear cards, and its linked conversations. */
export function BotChatConnectorsCards({ botId, language, invoke }: { botId: string; language: Language | undefined; invoke: ConnectorInvoke }): React.JSX.Element | null {
  const t = chatConnectorCopy(language);
  const [view, setView] = useState<BotChatConnectorsView>();
  const [error, setError] = useState<string>();
  const load = useCallback(async () => {
    try {
      setView(await invoke<BotChatConnectorsView>(chatConnectorChannels.bot, { botId }));
    } catch (reason) {
      setError(errorText(reason));
    }
  }, [botId, invoke]);
  useEffect(() => {
    setView(undefined);
    void load();
    const timer = setInterval(() => void load(), 15_000);
    return () => clearInterval(timer);
  }, [load]);
  if (!view) return error ? <p className="connector-error" role="alert">{connectorCopy(language).failed}{botPanelMessage(error, language)}</p> : null;
  const botName = view.bots.find((bot) => bot.id === botId)?.name ?? "Bot";
  const done = () => { setError(undefined); void load(); };
  const fail = (reason: string) => setError(reason);
  return (
    <>
      {error ? <p className="connector-error" role="alert">{connectorCopy(language).failed}{botPanelMessage(error, language)}</p> : null}
      <BotChatCard icon={<SlackIcon />} title={t.slack.title} connections={view.slack} view={view} botName={botName} none={t.card.slackNone} howToAsk={t.slack.howToAsk(botName)}
        label={(app) => `${app.botName} · ${app.teamName}`} assignChannel={chatConnectorChannels.slackAssign} invoke={invoke} language={language} onChanged={done} onError={fail}
        extra={(app) => <SlackOwner app={app} invoke={invoke} language={language} onView={done} onError={fail} />}
        setup={<SlackSetupForm botId={botId} botName={botName} invoke={invoke} language={language} onSaved={done} onError={fail} />} />
      <BotChatCard icon={<DiscordIcon />} title={t.discord.title} connections={view.discord} view={view} botName={botName} none={t.card.discordNone} howToAsk={t.discord.howToAsk(botName)}
        label={(bot) => bot.username} assignChannel={chatConnectorChannels.discordAssign} invoke={invoke} language={language} onChanged={done} onError={fail}
        extra={(bot) => (
          <>
            {!bot.messageContent ? <small className="connector-warn">{t.discord.noContent}</small> : null}
            {bot.inviteUrl ? <a className="settings-button settings-button--small" href={bot.inviteUrl} target="_blank" rel="noreferrer">{t.discord.invite}</a> : null}
            <DiscordChannels bot={bot} invoke={invoke} language={language} onView={done} onError={fail} />
          </>
        )}
        setup={<DiscordSetupForm botId={botId} invoke={invoke} language={language} onSaved={done} onError={fail} />} />
      <LinearCard view={view} invoke={invoke} language={language} onSettings={(linearSettings) => { setError(undefined); setView({ ...view, linearSettings }); }} onError={fail} />
      {view.threads.length ? (
        <section className="connector-card" aria-label={t.threads.title}>
          <h3 className="settings-section-title">{t.threads.title}</h3>
          <div className="settings-box">
            <ChatThreadList threads={view.threads} invoke={invoke} language={language} onChanged={done} onError={fail} />
          </div>
        </section>
      ) : null}
    </>
  );
}
