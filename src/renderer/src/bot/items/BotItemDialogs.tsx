// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// The moves that need a line (Orca's BotItemStatusNoteDialog): Cancel asks why (the reason stays on
// the item and goes to the Bot; nothing is deleted), Waiting asks what kind of thing it waits on and
// what exactly. And the snooze picker's own time (Orca's BotItemSnoozeDialog).
import { useState } from "react";
import {
  BOT_ITEM_LIMITS,
  BOT_ITEM_SNOOZE_MAX_MS,
  BOT_ITEM_WAIT_REASONS,
  botItemWaitReasonName,
  type BotItem,
  type BotItemWaitReason,
} from "../../../../shared/bot-items";
import type { Language } from "../../../../shared/contracts";
import { copyFor } from "./item-copy";

export type BotItemNoting = { to: "canceled" | "waiting"; items: readonly BotItem[] };

export function BotItemNoteDialog({ noting, language, onDone, onClose }: {
  noting: BotItemNoting;
  language?: Language;
  onDone(note: { reason?: string; waitReason?: BotItemWaitReason; note?: string }): void;
  onClose(): void;
}): React.JSX.Element {
  const t = copyFor(language);
  const [only] = noting.items;
  const editing = noting.to === "waiting" && noting.items.length === 1 ? only?.wait : null;
  const [text, setText] = useState(editing?.text ?? "");
  const [reason, setReason] = useState<BotItemWaitReason>(editing?.reason ?? "ci");
  const waiting = noting.to === "waiting";
  const title = waiting
    ? (noting.items.length === 1 ? t.waitTitleOne(only?.title ?? "") : t.waitTitleMany(noting.items.length))
    : (noting.items.length === 1 ? t.cancelTitleOne(only?.title ?? "") : t.cancelTitleMany(noting.items.length));
  const submit = (): void => {
    const line = text.trim();
    if (!line) return;
    onDone(waiting ? { waitReason: reason, note: line } : { reason: line });
  };
  return (
    <div className="bot-modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section className="bot-small-dialog bot-item-dialog" role="dialog" aria-modal="true" aria-label={title}
        onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } }}>
        <h2>{title}</h2>
        {waiting ? (
          <div className="bot-item-dialog__reasons" role="radiogroup" aria-label={t.waitReason}>
            {BOT_ITEM_WAIT_REASONS.map((value) => (
              <button key={value} type="button" role="radio" aria-checked={reason === value} className={reason === value ? "is-on" : undefined} onClick={() => setReason(value)}>
                {botItemWaitReasonName(value, language)}
              </button>
            ))}
          </div>
        ) : <p>{t.cancelWhy}</p>}
        <input autoFocus value={text} maxLength={waiting ? BOT_ITEM_LIMITS.wait : BOT_ITEM_LIMITS.text} aria-label={waiting ? t.waitReason : t.cancelPlaceholder}
          placeholder={waiting ? t.waitPlaceholder : t.cancelPlaceholder}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); submit(); } }} />
        <footer>
          <button type="button" onClick={onClose}>{waiting ? t.cancel : t.keep}</button>
          <button type="button" className="primary" disabled={!text.trim()} onClick={submit}>{waiting ? t.waitConfirm : t.cancelConfirm}</button>
        </footer>
      </section>
    </div>
  );
}

const pad = (value: number): string => String(value).padStart(2, "0");
const dateValue = (at: Date): string => `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;

/** A snooze time of the user's own: a day and a quarter hour, within the next year. */
export function BotItemSnoozeDialog({ count, language, now, onDone, onClose }: {
  count: number;
  language?: Language;
  now: number;
  onDone(until: number): void;
  onClose(): void;
}): React.JSX.Element {
  const t = copyFor(language);
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  const [day, setDay] = useState(dateValue(tomorrow));
  const [time, setTime] = useState("09:00");
  const [year, month, date] = day.split("-").map(Number);
  const [hours, minutes] = time.split(":").map(Number);
  const until = new Date(year, (month ?? 1) - 1, date ?? 1, hours ?? 9, minutes ?? 0).getTime();
  const valid = Number.isFinite(until) && until > now && until <= now + BOT_ITEM_SNOOZE_MAX_MS;
  const max = new Date(now + BOT_ITEM_SNOOZE_MAX_MS);
  return (
    <div className="bot-modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section className="bot-small-dialog bot-item-dialog" role="dialog" aria-modal="true" aria-label={t.snoozeTitle}
        onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } }}>
        <h2>{t.snoozeTitle}{count > 1 ? ` (${count})` : ""}</h2>
        <p>{t.snoozeHint}</p>
        <div className="bot-item-dialog__when">
          <label>{t.snoozeDate}<input type="date" value={day} min={dateValue(new Date(now))} max={dateValue(max)} onChange={(event) => setDay(event.target.value)} /></label>
          <label>{t.snoozeTime}<input type="time" step={900} value={time} onChange={(event) => setTime(event.target.value)} /></label>
        </div>
        <footer>
          <button type="button" onClick={onClose}>{t.cancel}</button>
          <button type="button" className="primary" disabled={!valid} onClick={() => valid && onDone(until)}>{t.snoozeConfirm}</button>
        </footer>
      </section>
    </div>
  );
}
