// A Bot's memory in its settings, by topic: the notebook every reply carries, topics after it, the
// archive last. The user adds, rewrites, moves and deletes lines; every change lands in the history,
// which can take one back. A tidy-up is the Bot's draft of moves and merges, applied only as ticked.
import { botPanelMessage } from "./bot-panel-message";
import { useEffect, useId, useMemo, useState } from "react";
import { BOT_MEMORY_ENTRY_MAX, type BotMemoryEntry } from "../../../shared/bot-contracts";
import {
  BOT_MEMORY_ARCHIVE_TOPIC,
  BOT_MEMORY_MAIN_TOPIC,
  BOT_MEMORY_TOPIC_MAX,
  botCoreChannels,
  type BotMemoryHistoryChange,
  type BotMemoryHistoryRow,
  type BotMemoryTopicsView,
  type BotTidyUpDraft,
  type BotTidyUpOp,
} from "../../../shared/bot-core-contracts";
import { botChannels } from "../../../shared/bot-contracts";
import type { Language } from "../../../shared/contracts";
import type { BotClient } from "./bot-client";
import { botCoreCopy, type BotCoreCopy } from "./bot-core-copy";
import { errorMessage, useBotRead } from "./use-bot-core";
import { SettingsIcon } from "../forms/settings-icons";

const NEW_TOPIC = "\u0000new";

export function BotMemoryTopics({ client, botId, language }: { client: BotClient; botId: string; language?: Language }): React.JSX.Element {
  const copy = botCoreCopy(language);
  const { value: view, error, setError, reload } = useBotRead<BotMemoryTopicsView>(client, botCoreChannels.memoryTopics, botId);
  const [editingState, setEditing] = useState<{ botId: string; id?: string; text: string; topic: string }>();
  const editing = editingState?.botId === botId ? editingState : undefined;
  const [naming, setNaming] = useState<{ botId: string; id?: string; name: string }>();
  const [confirmClear, setConfirmClear] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const historyId = useId();
  const separator = language === "en" ? ": " : "：";
  const topicName = (name: string): string => name === BOT_MEMORY_MAIN_TOPIC ? copy.memory.notebook : name === BOT_MEMORY_ARCHIVE_TOPIC ? copy.memory.archive : name;

  useEffect(() => {
    if (!editing?.id || !view || view.entries.some((entry) => entry.id === editing.id)) return;
    setEditing({ botId, text: editing.text, topic: editing.topic });
    setError(copy.memory.editingGone);
  }, [botId, copy.memory.editingGone, editing, setError, view]);

  const act = (work: () => Promise<unknown>): void => {
    setError("");
    void work().then(() => reload(), (reason: unknown) => setError(errorMessage(reason)));
  };
  const save = (): void => {
    if (!editing || !editing.text.trim()) return;
    act(async () => {
      await client.invoke(botCoreChannels.memorySave, { botId, ...(editing.id ? { id: editing.id } : { topic: editing.topic }), text: editing.text });
      setEditing((current) => current?.botId === botId ? undefined : current);
    });
  };
  const move = (entry: BotMemoryEntry, topic: string): void => {
    if (topic === NEW_TOPIC) { setNaming({ botId, id: entry.id, name: "" }); return; }
    act(() => client.invoke(botCoreChannels.memoryMove, { botId, id: entry.id, topic }));
  };

  const entries = view?.entries ?? [];
  const omitted = new Set(view?.omittedIds ?? []);
  const topics = view?.topics ?? [{ name: BOT_MEMORY_MAIN_TOPIC, count: 0 }];
  const named = topics.map((topic) => topic.name).filter((name) => name !== BOT_MEMORY_MAIN_TOPIC && name !== BOT_MEMORY_ARCHIVE_TOPIC);
  const destinations = [BOT_MEMORY_MAIN_TOPIC, ...named, BOT_MEMORY_ARCHIVE_TOPIC];
  const live = entries.filter((entry) => entry.topic !== BOT_MEMORY_ARCHIVE_TOPIC).length;

  const editor = (
    <div className="bot-memory__editor bot-panel-editor">
      <textarea autoFocus aria-label={copy.memory.entry} value={editing?.text ?? ""} maxLength={BOT_MEMORY_ENTRY_MAX} placeholder={language === "en" ? "e.g. Keep replies concise, conclusions first" : "例如：回答尽量简短，先给结论"}
        onChange={(event) => setEditing((current) => ({ botId, topic: BOT_MEMORY_MAIN_TOPIC, ...current, text: event.target.value }))}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); save(); }
          if (event.key === "Escape") { event.stopPropagation(); setEditing(undefined); setError(""); }
        }} />
      <div className="bot-panel-editor__foot">
        {editing && !editing.id ? (
          <select aria-label={copy.memory.topic} value={editing.topic} onChange={(event) => setEditing({ ...editing, topic: event.target.value })}>
            {[BOT_MEMORY_MAIN_TOPIC, ...named].map((name) => <option key={name} value={name}>{topicName(name)}</option>)}
          </select>
        ) : <span />}
        <div className="bot-core__actions">
          <button type="button" className="settings-button settings-button--small settings-button--ghost" onClick={() => { setEditing(undefined); setError(""); }}>{copy.memory.cancel}</button>
          <button type="button" className="settings-button settings-button--small settings-button--primary primary" disabled={!editing?.text.trim()} onClick={save}>{copy.memory.save}</button>
        </div>
      </div>
    </div>
  );

  const nameInput = (entry?: BotMemoryEntry) => (
    <span className="bot-core__inline">
      <input autoFocus aria-label={copy.memory.topicName} value={naming?.name ?? ""} maxLength={BOT_MEMORY_TOPIC_MAX}
        onChange={(event) => setNaming((current) => ({ botId, ...current, name: event.target.value }))}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing && naming?.name.trim()) {
            if (entry) move(entry, naming.name.trim());
            setNaming(undefined);
          }
          if (event.key === "Escape") { event.stopPropagation(); setNaming(undefined); }
        }} />
      <button type="button" className="settings-button settings-button--small" disabled={!naming?.name.trim()} onClick={() => { if (entry && naming?.name.trim()) move(entry, naming.name.trim()); setNaming(undefined); }}>{copy.memory.save}</button>
    </span>
  );

  const row = (entry: BotMemoryEntry) => editing?.id === entry.id ? <li key={entry.id} className="bot-panel-list__edit">{editor}</li> : (
    <li key={entry.id} className="bot-panel-list__row" data-omitted={omitted.has(entry.id) || undefined}>
      <div className="bot-panel-list__copy">
        <p>{entry.text}</p>
        <small>{entry.source === "bot" ? copy.memory.byBot : copy.memory.byUser} · {shortDate(entry.updatedAt, language)}{omitted.has(entry.id) ? copy.memory.omitted : ""}</small>
      </div>
      <span className="bot-panel-list__actions">
        {naming?.botId === botId && naming.id === entry.id ? nameInput(entry) : (
          <select aria-label={copy.memory.move(entry.text)} value={entry.topic ?? BOT_MEMORY_MAIN_TOPIC} onChange={(event) => move(entry, event.target.value)}>
            {destinations.map((name) => <option key={name} value={name}>{topicName(name)}</option>)}
            <option value={NEW_TOPIC}>{copy.memory.newTopic}</option>
          </select>
        )}
        <button type="button" className="settings-button settings-button--small settings-button--ghost" aria-label={`${copy.memory.edit}${separator}${entry.text}`} onClick={() => setEditing({ botId, id: entry.id, text: entry.text, topic: entry.topic ?? BOT_MEMORY_MAIN_TOPIC })}>{copy.memory.edit}</button>
        <button type="button" className="settings-button settings-button--small settings-button--ghost" aria-label={`${copy.memory.delete}${separator}${entry.text}`} onClick={() => act(() => client.invoke(botChannels.memoryDelete, { botId, id: entry.id }))}>{copy.memory.delete}</button>
      </span>
    </li>
  );

  return (
    <div className="bot-memory bot-core-memory bot-panel-stack">
      <div className="bot-panel-toolbar">
        <div className="bot-memory__views">
          <h4>{copy.memory.heading} {view && <span className="bot-memory__count">{entries.length}</span>}</h4>
          <button type="button" className="settings-button settings-button--small settings-button--ghost"
            aria-expanded={showHistory} aria-controls={historyId} onClick={() => setShowHistory(!showHistory)}>
            {showHistory ? copy.history.hide : copy.history.show}
          </button>
        </div>
        <div className="bot-panel-toolbar__actions">
          {live ? (confirmClear ? (
            <span className="bot-memory__confirm">
              <small>{copy.memory.clearConfirm(entries.length)}</small>
              <button type="button" className="settings-button settings-button--small settings-button--danger danger" onClick={() => { setConfirmClear(false); act(() => client.invoke(botChannels.memoryClear, { botId })); }}>{copy.memory.clearAll}</button>
              <button type="button" className="settings-button settings-button--small settings-button--ghost" onClick={() => setConfirmClear(false)}>{copy.memory.cancel}</button>
            </span>
          ) : (
            <button type="button" className="settings-button settings-button--small settings-button--ghost" onClick={() => setConfirmClear(true)}>{copy.memory.clear}</button>
          )) : null}
          <button type="button" className="settings-button settings-button--small" aria-label={copy.memory.add}
            disabled={Boolean(editing)} onClick={() => setEditing({ botId, text: "", topic: BOT_MEMORY_MAIN_TOPIC })}>
            <SettingsIcon name="plus" size={13} />{copy.memory.addShort}
          </button>
        </div>
      </div>

      <div id={historyId} hidden={!showHistory}>
        {showHistory && <BotMemoryHistory client={client} botId={botId} copy={copy} topicName={topicName} language={language} onUndone={reload} />}
      </div>
      {editing && !editing.id ? editor : null}

      {view && entries.length === 0 && !editing ? (
        <p className="bot-memory__quiet">{copy.memory.empty}</p>
      ) : null}

      {topics.filter((topic) => topic.count > 0).map((topic) => {
        const list = (
          <ul className="bot-panel-list" aria-label={topicName(topic.name)}>
            {entries.filter((entry) => (entry.topic ?? BOT_MEMORY_MAIN_TOPIC) === topic.name).map(row)}
          </ul>
        );
        return topic.name === BOT_MEMORY_ARCHIVE_TOPIC ? (
          <details key={topic.name} className="bot-core-memory__topic">
            <summary>{topicName(topic.name)} · {topic.count}</summary>
            {list}
          </details>
        ) : (
          <section key={topic.name} className="bot-core-memory__topic">
            <h4>{topicName(topic.name)} · {topic.count}</h4>
            {list}
          </section>
        );
      })}

      {error ? <p className="bot-memory__error connector-error" role="alert">{botPanelMessage(error, language)}</p> : null}
      <BotTidyUp compact client={client} botId={botId} language={language} lineCount={live} onApplied={reload} />
    </div>
  );
}

function BotMemoryHistory({ client, botId, copy, topicName, language, onUndone }: { client: BotClient; botId: string; copy: BotCoreCopy; topicName(name: string): string; language?: Language; onUndone(): void }): React.JSX.Element {
  const { value: rows, error, setError, reload } = useBotRead<BotMemoryHistoryRow[]>(client, botCoreChannels.memoryHistory, botId, { limit: 50 });
  const [kept, setKept] = useState<{ id: string; count: number }>();
  const undo = (row: BotMemoryHistoryRow): void => {
    setError("");
    void client.invoke<{ kept: number }>(botCoreChannels.memoryHistoryUndo, { botId, id: row.id })
      .then((result) => { setKept({ id: row.id, count: result.kept }); reload(); onUndone(); }, (reason: unknown) => setError(errorMessage(reason)));
  };
  const separator = language === "en" ? ": " : "：";
  const describe = (change: BotMemoryHistoryChange): string => change.op === "move"
    ? `${copy.history.moved(topicName(change.fromTopic), topicName(change.entry.topic ?? BOT_MEMORY_MAIN_TOPIC))}${separator}${change.entry.text}`
    : `${copy.history[change.op]}${separator}${change.entry.text}`;
  return (
    <section className="bot-core-history bot-panel-subcard" aria-label={copy.history.title}>
      <h4>{copy.history.title}</h4>
      {rows && rows.length === 0 ? <p className="bot-memory__empty">{copy.history.empty}</p> : null}
      <ol>
        {(rows ?? []).map((row) => (
          <li key={row.id} data-undone={row.undoneAt ? true : undefined}>
            <header>
              <small>{copy.history.authors[row.author]} · {dateTime(row.at, language)}</small>
              {row.undoneAt ? <small>{copy.history.undone}</small> : (
                <button type="button" className="settings-button settings-button--small settings-button--ghost" aria-label={`${copy.history.undo}${separator}${describe(row.changes[0])}`} onClick={() => undo(row)}>{copy.history.undo}</button>
              )}
            </header>
            <ul>
              {row.changes.slice(0, 4).map((change, index) => <li key={index}>{describe(change)}</li>)}
              {row.changes.length > 4 ? <li>{language === "en" ? `… (${row.changes.length} total)` : `…（共 ${row.changes.length} 条）`}</li> : null}
            </ul>
            {kept?.id === row.id && kept.count > 0 ? <small role="status">{copy.history.kept(kept.count)}</small> : null}
          </li>
        ))}
      </ol>
      {error ? <p className="bot-memory__error connector-error" role="alert">{botPanelMessage(error, language)}</p> : null}
    </section>
  );
}

export function BotTidyUp({ client, botId, language, lineCount, compact = false, onApplied }: { compact?: boolean; client: BotClient; botId: string; language?: Language; lineCount: number; onApplied(): void }): React.JSX.Element | null {
  const copy = botCoreCopy(language);
  const { value: current, error: readError, reload } = useBotRead<BotTidyUpDraft | null>(client, botCoreChannels.tidyUpGet, botId);
  const [drafting, setDrafting] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [unticked, setUnticked] = useState<{ id: string; indexes: ReadonlySet<number> }>();
  const draft = current ?? undefined;
  const off = unticked && draft && unticked.id === draft.id ? unticked.indexes : new Set<number>();
  const texts = useMemo(() => new Map((draft?.lines ?? []).map((line) => [line.id, line.text])), [draft]);

  const start = (): void => {
    setDrafting(true);
    setError("");
    setNotice("");
    void client.invoke<BotTidyUpDraft>(botCoreChannels.tidyUpDraft, { botId }).then(() => reload(), (reason: unknown) => setError(errorMessage(reason)))
      .finally(() => setDrafting(false));
  };
  const apply = (): void => {
    if (!draft) return;
    const keep = draft.ops.map((_op, index) => index).filter((index) => !off.has(index));
    setError("");
    void client.invoke<{ moved: number }>(botCoreChannels.tidyUpApply, { botId, id: draft.id, ops: keep })
      .then((result) => { setNotice(copy.tidy.applied(result.moved)); reload(); onApplied(); }, (reason: unknown) => setError(errorMessage(reason)));
  };
  const discard = (): void => {
    if (!draft) return;
    void client.invoke(botCoreChannels.tidyUpDiscard, { botId, id: draft.id }).then(() => reload(), (reason: unknown) => setError(errorMessage(reason)));
  };
  const label = (op: BotTidyUpOp): string => op.op === "merge"
    ? copy.tidy.merge(texts.get(op.keepId) ?? "", op.entryIds.length - 1)
    : op.op === "retire" ? copy.tidy.retire(texts.get(op.entryId) ?? "", copy.tidy.reasons[op.reason])
      : copy.tidy.demote(op.entryIds.length, op.topic);

  if (!draft) {
    if (compact && lineCount < 2 && !notice && !error && !readError) return null;
    return (
      <div className={compact ? "bot-tidy-inline" : "bot-core-tidy bot-panel-tidy-bar"}>
        {(!compact || lineCount >= 2) && (
          <div className="bot-panel-tidy-bar__row">
            {compact ? null : <small className="bot-core__hint">{copy.tidy.hint}</small>}
            <button type="button" className={`settings-button settings-button--small${compact ? " settings-button--ghost" : ""}`}
              disabled={drafting || lineCount < 2} onClick={start}>{drafting ? copy.tidy.drafting : copy.tidy.start}</button>
          </div>
        )}
        {notice ? <small role="status">{notice}</small> : null}
        {(error || readError) && <p className="bot-memory__error connector-error" role="alert">{botPanelMessage(error || readError, language)}</p>}
      </div>
    );
  }
  return (
    <section className="bot-core-tidy bot-core-tidy--review bot-panel-subcard" aria-label={copy.tidy.title}>
      <h4>{copy.tidy.title}</h4>
      {draft.ops.length === 0 ? <p className="bot-memory__empty">{copy.tidy.nothing}</p> : (
        <ul>
          {draft.ops.map((op, index) => (
            <li key={index}>
              <label>
                <input type="checkbox" checked={!off.has(index)} onChange={() => {
                  const next = new Set(off);
                  if (next.has(index)) next.delete(index); else next.add(index);
                  setUnticked({ id: draft.id, indexes: next });
                }} />
                <span>{label(op)}</span>
              </label>
              {op.op === "merge" || op.op === "demote" ? (
                <ul className="bot-core-tidy__lines">
                  {op.entryIds.filter((id) => op.op !== "merge" || id !== op.keepId).map((id) => <li key={id}>{texts.get(id)}</li>)}
                </ul>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {draft.skipped.length ? (
        <details>
          <summary>{copy.tidy.skipped} · {draft.skipped.length}</summary>
          <ul>{draft.skipped.map((line) => <li key={line}>{botPanelMessage(line, language, "Invalid suggestion")}</li>)}</ul>
        </details>
      ) : null}
      <span className="bot-core__actions">
        <button type="button" className="settings-button settings-button--small settings-button--ghost" onClick={discard}>{copy.tidy.discard}</button>
        {draft.ops.length ? <button type="button" className="settings-button settings-button--small settings-button--primary primary" disabled={off.size === draft.ops.length} onClick={apply}>{copy.tidy.apply}</button> : null}
      </span>
      {error ? <p className="bot-memory__error connector-error" role="alert">{botPanelMessage(error, language)}</p> : null}
    </section>
  );
}

function shortDate(at: string, language?: Language): string {
  return new Intl.DateTimeFormat(language === "en" ? "en-US" : "zh-CN", { month: "numeric", day: "numeric" }).format(new Date(at));
}

function dateTime(at: string, language?: Language): string {
  return new Intl.DateTimeFormat(language === "en" ? "en-US" : "zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(new Date(at));
}
