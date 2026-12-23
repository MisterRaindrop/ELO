// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// 设置 › 连接器 (Orca's connectors settings and GitHub account settings): the webhook listener (off by
// default, 127.0.0.1 unless the LAN is chosen, and how outside services can reach it), PR/MR events,
// GitHub accounts and orgs from this Mac's gh, a GitLab token per host (kept in the Keychain, never
// shown again), and access requests waiting for the user.
import { useCallback, useEffect, useState } from "react";
import { connectorChannels, type ConnectorsOverview, type GitHubConnectorView, type GitLabConnectorView, type GitLabHostView } from "../../../shared/bot-connectors";
import type { Language } from "../../../shared/contracts";
import { AccessRequestList } from "./AccessRequestList";
import { ChatConnectorsSettings } from "./ChatConnectorCards";
import { bridgeInvoke, connectorCopy, errorText, timeText, type ConnectorInvoke } from "./connector-copy";
import { ExtendedConnectorsCard } from "./ExtendedConnectorsCard";
import "./connectors.css";

export type ConnectorsSettingsSection = "all" | "webhooks" | "github" | "gitlab" | "slack" | "discord" | "linear" | "lark" | "telegram" | "jira";

export function ConnectorsSettingsPage({
  language,
  invoke = bridgeInvoke,
  section = "all",
}: {
  language: Language;
  invoke?: ConnectorInvoke;
  section?: ConnectorsSettingsSection;
}): React.JSX.Element {
  const t = connectorCopy(language);
  const [overview, setOverview] = useState<ConnectorsOverview>();
  const [error, setError] = useState<string>();
  const [refreshing, setRefreshing] = useState(false);
  const [refreshingGitLab, setRefreshingGitLab] = useState(false);
  const [org, setOrg] = useState({ host: "", login: "" });
  const [gitlab, setGitlab] = useState({ baseUrl: "", token: "" });
  const [checking, setChecking] = useState(false);
  const [port, setPort] = useState("");
  const chatOnly = section === "slack" || section === "discord" || section === "linear";
  const extendedOnly = section === "lark" || section === "telegram" || section === "jira";

  const load = useCallback(async (): Promise<void> => {
    if (chatOnly || extendedOnly) return;
    try {
      const next = await invoke<ConnectorsOverview>(connectorChannels.overview);
      setOverview(next);
      setPort(String(next.settings.webhooks.port));
    } catch (reason) {
      setError(errorText(reason));
    }
  }, [invoke, chatOnly, extendedOnly]);

  useEffect(() => {
    if (chatOnly || extendedOnly) return;
    void load();
    // Requests and the listener can change while the page is open.
    const timer = setInterval(() => void load(), 15_000);
    return () => clearInterval(timer);
  }, [load, chatOnly, extendedOnly]);

  if (chatOnly) {
    return (
      <div className="connectors-settings">
        <ChatConnectorsSettings language={language} invoke={invoke} section={section} />
      </div>
    );
  }

  if (extendedOnly) {
    return (
      <div className="connectors-settings">
        <ExtendedConnectorsCard language={language} invoke={invoke} initialProvider={section} />
      </div>
    );
  }

  const act = async <T,>(work: () => Promise<T>): Promise<T | undefined> => {
    setError(undefined);
    try {
      return await work();
    } catch (reason) {
      setError(errorText(reason));
      return undefined;
    }
  };
  const saveSettings = (change: Record<string, unknown>): void => {
    void act(async () => setOverview(await invoke<ConnectorsOverview>(connectorChannels.settingsSet, change)));
  };
  const setGithub = (github: GitHubConnectorView): void => setOverview((current) => current ? { ...current, github } : current);

  if (!overview) return <p className="settings-hint">{error ? `${t.failed}${error}` : t.loading}</p>;
  const { settings, server, github } = overview;
  const webhooks = settings.webhooks;
  const showWebhooks = section === "all" || section === "webhooks";
  const showEvents = section === "all" || section === "github" || section === "gitlab";
  const showRequests = section === "all" || section === "webhooks";
  const showGitHub = section === "all" || section === "github";
  const showGitLab = section === "all" || section === "gitlab";

  return (
    <div className="connectors-settings">
      {error ? <p className="connector-error" role="alert">{t.failed}{error}</p> : null}

      {showWebhooks ? (
        <>
          <h3 className="settings-section-title">{t.server.title}<small> · {t.server.hint}</small></h3>
          <div className="settings-box">
            <label className="display-settings__skin-switch">
              <span><strong>{t.server.enable}</strong><small>{server.listening ? t.server.listening : t.server.off}</small></span>
              <input type="checkbox" role="switch" aria-label={t.server.enable} checked={webhooks.enabled} onChange={(event) => saveSettings({ webhooks: { enabled: event.target.checked } })} />
            </label>
            <label className="display-settings__skin-switch">
              <span><strong>{t.server.lan}</strong><small>{t.server.lanHint}</small></span>
              <input type="checkbox" role="switch" aria-label={t.server.lan} checked={webhooks.lan} onChange={(event) => saveSettings({ webhooks: { lan: event.target.checked } })} />
            </label>
            <div className="settings-row connector-row">
              <span><strong>{t.server.port}</strong></span>
              <input className="connector-port" aria-label={t.server.port} inputMode="numeric" value={port} onChange={(event) => setPort(event.target.value.replace(/\D/gu, ""))}
                onBlur={() => { const value = Number(port); if (value !== webhooks.port && value >= 1024 && value <= 65535) saveSettings({ webhooks: { port: value } }); else setPort(String(webhooks.port)); }} />
            </div>
            {server.error ? <p className="connector-error" role="alert">{server.error}</p> : null}
            {server.addresses.length ? (
              <div className="settings-row connector-row">
                <span><strong>{t.server.addresses}</strong></span>
                <span className="connector-codes">{server.addresses.map((address) => <code key={address}>{address}</code>)}</span>
              </div>
            ) : null}
            <p className="settings-hint connector-note">{t.server.reach}</p>
          </div>
        </>
      ) : null}

      {showGitHub ? (
        <>
          <h3 className="settings-section-title connector-title-row">
            <span>{t.github.title}<small> · {t.github.hint}</small></span>
            <button type="button" className="settings-button settings-button--small" aria-label={`${t.refresh} ${t.github.title}`} disabled={refreshing}
              onClick={() => { setRefreshing(true); void act(async () => setGithub(await invoke<GitHubConnectorView>(connectorChannels.githubRefresh))).finally(() => setRefreshing(false)); }}>
              {refreshing ? t.refreshing : t.refresh}
            </button>
          </h3>
          <div className="settings-box">
            {github.error ? <p className="connector-error" role="alert">{github.error}</p> : null}
            {!github.checkedAt ? <p className="settings-hint">{t.github.notChecked}</p> : !github.ghAvailable ? <p className="settings-hint">{t.github.noGh}</p> : null}
            {github.accounts.length ? (
              <ul className="connector-list" aria-label={t.github.accounts}>
                {github.accounts.map((account) => (
                  <li key={`${account.host}/${account.user}`}>
                    <strong>{account.user}</strong><small>{account.host}</small>
                    {account.active ? <span className="connector-pill">{t.github.active}</span> : null}
                    {account.source === "env" ? <small className="connector-muted">{t.github.env}</small> : null}
                  </li>
                ))}
              </ul>
            ) : null}
            <h4 className="connector-subtitle">{t.github.orgs}<small> · {t.github.orgsHint}</small></h4>
            {github.orgs.length ? (
              <ul className="connector-list" aria-label={t.github.orgs}>
                {github.orgs.map((entry) => (
                  <li key={`${entry.host}/${entry.login}`}>
                    <strong>{entry.login}</strong><small>{entry.host}{entry.account ? ` · ${entry.account}` : ""} · {entry.source === "found" ? t.github.found : t.github.added}</small>
                    <button type="button" className="settings-button settings-button--small settings-button--ghost" aria-label={`${t.remove} ${entry.login}`}
                      onClick={() => void act(async () => setGithub(await invoke<GitHubConnectorView>(connectorChannels.githubOrgRemove, { host: entry.host, login: entry.login })))}>{t.remove}</button>
                  </li>
                ))}
              </ul>
            ) : <p className="settings-hint">{t.github.noOrgs}</p>}
            <form className="connector-inline-form" onSubmit={(event) => {
              event.preventDefault();
              void act(async () => { setGithub(await invoke<GitHubConnectorView>(connectorChannels.githubOrgAdd, org)); setOrg({ host: "", login: "" }); });
            }}>
              <input aria-label={t.github.orgPlaceholder} placeholder={t.github.orgPlaceholder} value={org.login} onChange={(event) => setOrg({ ...org, login: event.target.value })} />
              <input aria-label={t.github.hostPlaceholder} placeholder={t.github.hostPlaceholder} value={org.host} onChange={(event) => setOrg({ ...org, host: event.target.value })} />
              <button type="submit" className="settings-button settings-button--small" disabled={!org.login.trim()}>{t.github.addOrg}</button>
            </form>
          </div>
        </>
      ) : null}

      {showGitLab ? (
        <>
          <h3 className="settings-section-title connector-title-row">
            <span>{t.gitlab.title}<small> · {t.gitlab.hint}</small></span>
            <button type="button" className="settings-button settings-button--small" aria-label={`${t.refresh} ${t.gitlab.title}`} disabled={refreshingGitLab}
              onClick={() => {
                setRefreshingGitLab(true);
                void act(async () => {
                  const gitlabCli = await invoke<GitLabConnectorView>(connectorChannels.gitlabRefresh);
                  setOverview((current) => current ? { ...current, gitlabCli } : current);
                  await load();
                }).finally(() => setRefreshingGitLab(false));
              }}>
              {refreshingGitLab ? t.refreshing : t.refresh}
            </button>
          </h3>
          <div className="settings-box">
            {overview.gitlabCli?.error ? (
              overview.gitlab.some((host) => host.source !== "glab") ? (
                <p className="settings-hint">{overview.gitlabCli.error}</p>
              ) : (
                <p className="connector-error" role="alert">{overview.gitlabCli.error}</p>
              )
            ) : null}
            {overview.gitlabCli && !overview.gitlabCli.glabAvailable && overview.gitlabCli.checkedAt && !overview.gitlabCli.error ? (
              <p className="settings-hint">{t.gitlab.noGlab}</p>
            ) : null}
            {overview.gitlab.length ? (
              <ul className="connector-list" aria-label={t.gitlab.title}>
                {overview.gitlab.map((host) => (
                  <li key={host.baseUrl}>
                    <strong>{host.host}</strong>
                    <small>{host.username ? t.gitlab.user(host.username) : host.baseUrl}</small>
                    {host.source === "glab" ? (
                      <span className="connector-pill connector-pill--connected">{t.gitlab.glabAuto}</span>
                    ) : (
                      <span className="connector-pill">{t.saved}</span>
                    )}
                    {host.lastError ? <small className="connector-error">{host.lastError}</small> : null}
                    {host.source === "glab" ? null : (
                      <button type="button" className="settings-button settings-button--small settings-button--ghost" aria-label={`${t.remove} ${host.host}`}
                        onClick={() => void act(async () => { await invoke(connectorChannels.gitlabHostRemove, { baseUrl: host.baseUrl }); await load(); })}>{t.remove}</button>
                    )}
                  </li>
                ))}
              </ul>
            ) : <p className="settings-hint">{t.gitlab.none}</p>}
            <form className="connector-inline-form" onSubmit={(event) => {
              event.preventDefault();
              setChecking(true);
              void act(async () => {
                const saved = await invoke<GitLabHostView>(connectorChannels.gitlabHostSave, gitlab);
                // The token leaves the page as soon as it is saved.
                setGitlab({ baseUrl: "", token: "" });
                setOverview((current) => current ? { ...current, gitlab: [...current.gitlab.filter((entry) => entry.baseUrl !== saved.baseUrl), saved] } : current);
              }).finally(() => setChecking(false));
            }}>
              <input aria-label={t.gitlab.baseUrl} placeholder={t.gitlab.baseUrlPlaceholder} value={gitlab.baseUrl} spellCheck={false} onChange={(event) => setGitlab({ ...gitlab, baseUrl: event.target.value })} />
              <input aria-label={t.gitlab.token} placeholder={t.gitlab.tokenPlaceholder} type="password" autoComplete="off" value={gitlab.token} onChange={(event) => setGitlab({ ...gitlab, token: event.target.value })} />
              <button type="submit" className="settings-button settings-button--small" disabled={checking || !gitlab.baseUrl.trim() || !gitlab.token.trim()}>{checking ? t.gitlab.checking : t.gitlab.add}</button>
            </form>
          </div>
        </>
      ) : null}

      {showEvents ? (
        <>
          <h3 className="settings-section-title">{t.events.title}<small> · {t.events.hint}</small></h3>
          <div className="settings-box">
            <label className="display-settings__skin-switch">
              <span><strong>{t.events.enable}</strong>{overview.lastPoll ? <small>{t.events.lastPoll(timeText(overview.lastPoll.at, language))}{overview.lastPoll.error ? ` · ${overview.lastPoll.error}` : ""}</small> : null}</span>
              <input type="checkbox" role="switch" aria-label={t.events.enable} checked={settings.forgeEvents} onChange={(event) => saveSettings({ forgeEvents: event.target.checked })} />
            </label>
            <div className="settings-row connector-row">
              <span><strong>{t.events.every}</strong></span>
              <select aria-label={t.events.every} value={settings.pollMinutes} onChange={(event) => saveSettings({ pollMinutes: Number(event.target.value) })}>
                {[1, 3, 5, 10, 15, 30, 60].map((minutes) => <option key={minutes} value={minutes}>{minutes}</option>)}
              </select>
            </div>
            <p className="settings-hint connector-note">{t.events.ownHint}</p>
          </div>
        </>
      ) : null}

      {showRequests ? (
        <>
          <h3 className="settings-section-title">{t.requests.title}<small> · {t.requests.hint}</small></h3>
          <div className="settings-box">
            <AccessRequestList requests={overview.requests} invoke={invoke} language={language} showBot onChanged={() => void load()} />
          </div>
        </>
      ) : null}

      {section === "all" ? <ChatConnectorsSettings language={language} invoke={invoke} section="all" /> : null}
      {section === "all" ? (
        <ExtendedConnectorsCard
          language={language}
          invoke={invoke}
          {...(server.addresses[0] ? { webhookBaseUrl: server.addresses[0] } : {})}
        />
      ) : null}
    </div>
  );
}
