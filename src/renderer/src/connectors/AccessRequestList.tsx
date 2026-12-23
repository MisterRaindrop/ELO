// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// Access requests share the same grant confirm and decision API in Settings and Activity.
import { useState } from "react";
import { ACCESS_SOURCE_NAMES, connectorChannels, type BotAccessGrantFacts, type BotAccessRequest } from "../../../shared/bot-connectors";
import { isChatSource } from "../../../shared/chat-connectors";
import type { Language } from "../../../shared/contracts";
import { BotAccessConfirmDialog } from "./BotAccessConfirmDialog";
import { connectorCopy, errorText, timeText, type ConnectorInvoke } from "./connector-copy";

const activityCopy = {
  "zh-CN": { approve: "允许…", decline: "拒绝", open: "打开" },
  en: { approve: "Approve…", decline: "Decline", open: "Open" },
} as const;

export function AccessRequestList({ requests, invoke, language, showBot, onChanged, onOpen }: {
  requests: readonly BotAccessRequest[];
  invoke: ConnectorInvoke;
  language?: Language;
  /** Name each request's Bot (the global page lists every Bot's). */
  showBot?: boolean;
  onChanged(): void;
  /** Activity opens the settings page; approval still uses the same facts and confirm as Settings. */
  onOpen?(request: BotAccessRequest): void;
}): React.JSX.Element {
  const t = connectorCopy(language);
  const a = activityCopy[language === "en" ? "en" : "zh-CN"];
  const [reviewing, setReviewing] = useState<{ request: BotAccessRequest; facts: BotAccessGrantFacts } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const decide = async (request: BotAccessRequest, grant: boolean): Promise<void> => {
    setBusy(true);
    setError(undefined);
    try {
      await invoke(connectorChannels.accessDecide, { requestId: request.id, grant });
      setReviewing(null);
      onChanged();
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(false);
    }
  };
  const review = async (request: BotAccessRequest): Promise<void> => {
    setError(undefined);
    try {
      setReviewing({ request, facts: await invoke<BotAccessGrantFacts>(connectorChannels.accessFacts, { requestId: request.id }) });
    } catch (reason) {
      setError(errorText(reason));
    }
  };
  if (requests.length === 0) return <p className="settings-hint">{t.requests.empty}</p>;
  return (
    <div className="connector-requests">
      {error ? <p className="connector-error" role="alert">{t.failed}{error}</p> : null}
      <ul>
        {requests.map((request) => (
          <li key={request.id} className="connector-request">
            <div className="connector-request__text">
              <strong>{isChatSource(request.source) ? request.name ?? request.login : request.name ? `${request.name} (@${request.login})` : `@${request.login}`}{showBot ? ` → ${request.botName}` : ""}</strong>
              <small>{ACCESS_SOURCE_NAMES[request.source]} · {request.place} · {timeText(request.createdAt, language)}{request.held ? ` · ${t.requests.held(request.held)}` : ""}</small>
              {onOpen ? <small>{request.host}</small> : null}
              {request.excerpt ? <q className="connector-request__excerpt">{request.excerpt}</q> : null}
            </div>
            {request.state === "waiting" ? (
              <div className="connector-row-actions">
                <button type="button" className="settings-button settings-button--small" disabled={busy} onClick={() => void decide(request, false)}>{onOpen ? a.decline : t.requests.decline}</button>
                <button type="button" className="settings-button settings-button--small" disabled={busy} onClick={() => void review(request)}>{onOpen ? a.approve : t.requests.review}</button>
                {onOpen ? <button type="button" className="settings-button settings-button--small" onClick={() => onOpen(request)}>{a.open}</button> : null}
              </div>
            ) : (
              <div className="connector-row-actions">
                <span className={`connector-pill connector-pill--${request.state}`}>{t.requests.states[request.state]}</span>
                {request.state === "granted" && request.held > 0 ? (
                  <button type="button" className="settings-button settings-button--small" disabled={busy} onClick={() => void decide(request, true)}>{t.requests.redeliver}</button>
                ) : null}
              </div>
            )}
          </li>
        ))}
      </ul>
      {reviewing ? (
        <BotAccessConfirmDialog facts={reviewing.facts} language={language} busy={busy}
          onAllow={() => void decide(reviewing.request, true)}
          onReject={() => void decide(reviewing.request, false)}
          onClose={() => setReviewing(null)} />
      ) : null}
    </div>
  );
}
