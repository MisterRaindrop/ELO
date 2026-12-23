// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// The confirm before someone may wake a Bot (Orca's bot-access-confirm): who and where, one warning
// line, then one line per thing they reach through the Bot. Its words are literal (BOT_ACCESS_COPY)
// and its colours fixed, so a skin can't restyle or reword this security prompt. Reject declines the
// request; Escape or a click outside leaves it waiting.
import { useEffect, useRef } from "react";
import { BOT_ACCESS_COPY, botAccessRowText, type BotAccessGrantFacts } from "../../../shared/bot-connectors";
import type { Language } from "../../../shared/contracts";

export function BotAccessConfirmDialog({ facts, language, busy, onAllow, onReject, onClose }: {
  facts: BotAccessGrantFacts;
  language?: Language;
  busy?: boolean;
  onAllow(): void;
  /** When the confirm answers a request: its dismiss button reads Reject and declines it. */
  onReject?(): void;
  onClose(): void;
}): React.JSX.Element {
  const t = BOT_ACCESS_COPY[language === "en" ? "en" : "zh-CN"];
  const cancel = useRef<HTMLButtonElement>(null);
  // The safe button has the focus: a held Enter can't grant.
  useEffect(() => { cancel.current?.focus(); }, []);
  const title = t.title(facts.person, facts.botName);
  return (
    <div className="connector-modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section className={`connector-access-confirm connector-access-confirm--${facts.tone}`} role="alertdialog" aria-modal="true" aria-label={title}
        onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } }}>
        <header>
          <span className="connector-access-confirm__tile" aria-hidden="true">!</span>
          <div>
            <h2>{title}</h2>
            <p className="connector-access-confirm__who" title={`${facts.identity} · ${facts.place}`}>{facts.identity} · {facts.place}</p>
          </div>
        </header>
        <p className="connector-access-confirm__warning">{t.warning}</p>
        <ul className="connector-access-confirm__rows">
          {facts.rows.map((row) => {
            const { text, warn } = botAccessRowText(row, language === "en" ? "en" : "zh-CN");
            return <li key={row.kind} className={warn ? "is-warn" : undefined}>{text}</li>;
          })}
        </ul>
        <p className="connector-access-confirm__trust">{t.trust}</p>
        <footer>
          <button ref={cancel} type="button" disabled={busy} onClick={onReject ?? onClose}>{onReject ? t.reject : t.cancel}</button>
          <button type="button" className="connector-danger" disabled={busy} onClick={onAllow}>{t.confirm}</button>
        </footer>
      </section>
    </div>
  );
}
