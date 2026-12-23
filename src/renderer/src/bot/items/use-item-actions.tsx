// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// The user's moves on items, shared by rows, the selection and the open item: a status (Canceled and
// Waiting ask for their line first), a snooze preset or a time of their own, and bringing one back.
import { useState } from "react";
import {
  botItemChannels,
  botItemSnoozePresets,
  isBotItemSnoozed,
  type BotItem,
  type BotItemSnoozePreset,
  type BotItemStatus,
  type BotItemWaitReason,
} from "../../../../shared/bot-items";
import type { Language } from "../../../../shared/contracts";
import { BotItemNoteDialog, BotItemSnoozeDialog, type BotItemNoting } from "./BotItemDialogs";
import { copyFor, formatItemTime, type ItemCopy } from "./item-copy";
import { errorText, type ItemsClient } from "./use-bot-items";

export interface BotItemActions {
  /** Canceled and Waiting open their dialog; any other status moves at once. */
  move(items: readonly BotItem[], to: BotItemStatus): void;
  /** A move whose line is already known (Stale's Cancel all). */
  moveNow(items: readonly BotItem[], to: BotItemStatus, extra?: { reason?: string; waitReason?: BotItemWaitReason; note?: string }): void;
  /** Null brings the items back. */
  snooze(items: readonly BotItem[], until: number | null): void;
  pickSnooze(items: readonly BotItem[]): void;
  dialog: React.JSX.Element | null;
}

export function useBotItemActions(client: ItemsClient, language: Language | undefined, onError: (message: string) => void, onMoved?: () => void): BotItemActions {
  const [noting, setNoting] = useState<BotItemNoting>();
  const [picking, setPicking] = useState<readonly BotItem[]>();
  const send = (items: readonly BotItem[], to: BotItemStatus, extra: { reason?: string; waitReason?: BotItemWaitReason; note?: string } = {}): void => {
    void client.invoke(botItemChannels.status, { uids: items.map((item) => item.uid), to, ...extra })
      .then(() => onMoved?.(), (reason: unknown) => onError(errorText(reason)));
  };
  const snooze = (items: readonly BotItem[], until: number | null): void => {
    void client.invoke(botItemChannels.snooze, { items: items.map((item) => ({ uid: item.uid, othersLastEventId: item.othersLastEventId })), until })
      .then(() => onMoved?.(), (reason: unknown) => onError(errorText(reason)));
  };
  const dialog = noting ? (
    <BotItemNoteDialog noting={noting} language={language} onClose={() => setNoting(undefined)} onDone={(note) => {
      const { items, to } = noting;
      setNoting(undefined);
      send(items, to, note);
    }} />
  ) : picking ? (
    <BotItemSnoozeDialog count={picking.length} language={language} now={Date.now()} onClose={() => setPicking(undefined)} onDone={(until) => {
      const items = picking;
      setPicking(undefined);
      snooze(items, until);
    }} />
  ) : null;
  return {
    move: (items, to) => {
      if (items.length === 0) return;
      if (to === "canceled" || to === "waiting") setNoting({ to, items });
      else send(items, to);
    },
    moveNow: (items, to, extra) => { if (items.length) send(items, to, extra); },
    snooze,
    pickSnooze: (items) => setPicking(items),
    dialog,
  };
}

export function snoozePresetName(preset: BotItemSnoozePreset, t: ItemCopy): string {
  switch (preset.id) {
    case "later": return preset.inHours ? t.snoozeInHours(preset.inHours) : t.snoozeLater;
    case "tomorrow": return t.snoozeTomorrow;
    case "monday": return t.snoozeMonday;
    case "week": return t.snoozeWeek;
  }
}

/** The snooze choices as menu items: the presets with their times, a time of one's own, and Unsnooze for a snoozed item. */
export function SnoozeMenuItems({ items, actions, language, now, onPicked }: {
  items: readonly BotItem[];
  actions: BotItemActions;
  language?: Language;
  now: number;
  onPicked(): void;
}): React.JSX.Element {
  const t = copyFor(language);
  const snoozed = items.some((item) => isBotItemSnoozed(item, now));
  return (
    <>
      {botItemSnoozePresets(now).map((preset) => (
        <button key={preset.id} type="button" role="menuitem" onClick={() => { onPicked(); actions.snooze(items, preset.at); }}>
          <span>{snoozePresetName(preset, t)}</span>
          <small>{formatItemTime(preset.at, now, language)}</small>
        </button>
      ))}
      <button type="button" role="menuitem" onClick={() => { onPicked(); actions.pickSnooze(items); }}><span>{t.snoozePick}</span></button>
      {snoozed ? (
        <>
          <div className="bot-menu-separator" role="separator" />
          <button type="button" role="menuitem" onClick={() => { onPicked(); actions.snooze(items, null); }}><span>{t.unsnooze}</span></button>
        </>
      ) : null}
    </>
  );
}
