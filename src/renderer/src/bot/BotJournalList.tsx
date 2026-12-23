// A Bot's journal in its settings: one line each time it finished a piece of work, newest first, with
// the pull and merge requests the work linked to.
import { useState } from "react";
import { botCoreChannels, type BotJournalEntry } from "../../../shared/bot-core-contracts";
import type { Language } from "../../../shared/contracts";
import { localeTag } from "../locale";
import type { BotClient } from "./bot-client";
import { botCoreCopy } from "./bot-core-copy";
import { errorMessage, useBotRead } from "./use-bot-core";

const PAGE = 30;

export function BotJournalList({ client, botId, language }: { client: BotClient; botId: string; language?: Language }): React.JSX.Element {
  const copy = botCoreCopy(language);
  const { value: first, error, setError } = useBotRead<BotJournalEntry[]>(client, botCoreChannels.journal, botId, { limit: PAGE });
  const [older, setOlder] = useState<{ botId: string; entries: BotJournalEntry[]; done: boolean }>();
  const more = older?.botId === botId ? older : undefined;
  const entries = [...(first ?? []), ...(more?.entries ?? []).filter((entry) => !(first ?? []).some((shown) => shown.id === entry.id))];
  const loadMore = (): void => {
    const last = entries.at(-1);
    if (!last) return;
    void client.invoke<BotJournalEntry[]>(botCoreChannels.journal, { botId, limit: PAGE, before: last.id }).then(
      (page) => setOlder({ botId, entries: [...(more?.entries ?? []), ...page], done: page.length < PAGE }),
      (reason: unknown) => setError(errorMessage(reason)),
    );
  };
  const format = new Intl.DateTimeFormat(localeTag(language), { month: "numeric", day: "numeric" });
  return (
    <div className="bot-core-journal">
      <small className="bot-core__hint">{copy.journal.hint}</small>
      {first && entries.length === 0 ? <div className="bot-panel-empty"><p className="bot-memory__empty">{copy.journal.empty}</p></div> : null}
      {entries.length ? (
        <ol className="bot-panel-list bot-panel-list--journal" aria-label={copy.tabs.journal}>
          {entries.map((entry) => (
            <li key={entry.id}>
              <time dateTime={entry.finishedAt}>{format.format(new Date(entry.finishedAt))}</time>
              <span>
                <strong>{entry.title}</strong>
                {entry.outcome ? <small>{entry.outcome}</small> : null}
                {entry.links.length ? (
                  <span className="bot-core-journal__links">
                    {entry.links.map((link) => <a key={link.url} href={link.url} target="_blank" rel="noreferrer">{link.ref}</a>)}
                  </span>
                ) : null}
              </span>
            </li>
          ))}
        </ol>
      ) : null}
      {first && first.length >= PAGE && !more?.done ? <button type="button" className="settings-button settings-button--small" onClick={loadMore}>{copy.journal.more}</button> : null}
      {error ? <p className="bot-memory__error" role="alert">{error}</p> : null}
    </div>
  );
}
