// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// A Bot's items in groups (or a group's members' items merged): Needs you, In progress and Waiting
// open; Planned, Snoozed, Stale and Closed folded. Each shows five rows, then "Show N more". Hovering
// a row shows what it asks or waits on and swaps its age for Done, Snooze and More; checked rows get
// a pill that moves or snoozes them all; Stale's header cancels them all.
import { useEffect, useMemo, useRef, useState } from "react";
import {
  BOT_ITEM_GROUP_IDS,
  BOT_ITEM_GROUP_ROWS,
  BOT_ITEM_GROUPS_FOLDED_BY_DEFAULT,
  botItemActivityAt,
  botItemGroupName,
  botItemWaitReasonName,
  formatBotItemNumber,
  isBotItemLive,
  isBotItemUnseen,
  isOpenBotItemStatus,
  type BotItem,
  type BotItemGroupId,
  type BotItemGroups,
} from "../../../../shared/bot-items";
import type { Language } from "../../../../shared/contracts";
import { BotItemStatusIcon } from "./BotItemStatusIcon";
import { copyFor, formatItemAge, formatItemTime } from "./item-copy";
import { SnoozeMenuItems, type BotItemActions } from "./use-item-actions";

const FOLD_KEY = "moshi-hub.bot-items.folds";

function readFolds(): Record<string, boolean> {
  try {
    const value = JSON.parse(window.localStorage.getItem(FOLD_KEY) ?? "{}") as unknown;
    return value && typeof value === "object" ? value as Record<string, boolean> : {};
  } catch {
    return {};
  }
}

function writeFolds(folds: Record<string, boolean>): void {
  try {
    window.localStorage.setItem(FOLD_KEY, JSON.stringify(folds));
  } catch {
    // Folds are a convenience; without storage they reset next time.
  }
}

export interface BotItemsListProps {
  groups: BotItemGroups;
  /** Per Bot, where the user last looked. */
  seen: Readonly<Record<string, string>>;
  now: number;
  language?: Language;
  actions: BotItemActions;
  /** Shows each row's Bot (a group's merged list). */
  showOwner?: boolean;
  /** Shows each row's conversation when the list spans several. */
  placeOf?(item: BotItem): string | null;
  staleDays: number | null;
  onOpen(item: BotItem): void;
}

type Menu = { uid: string; kind: "snooze" | "more" } | { uid: "selection"; kind: "snooze" | "more" };

export function BotItemsList({ groups, seen, now, language, actions, showOwner = false, placeOf, staleDays, onOpen }: BotItemsListProps): React.JSX.Element {
  const t = copyFor(language);
  const [folds, setFolds] = useState(readFolds);
  const [shown, setShown] = useState<Partial<Record<BotItemGroupId, number>>>({});
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [menu, setMenu] = useState<Menu>();
  const [confirmStale, setConfirmStale] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const all = useMemo(() => BOT_ITEM_GROUP_IDS.flatMap((id) => groups[id]), [groups]);
  const selectedItems = all.filter((item) => selected.has(item.uid));

  // A menu closes on a click anywhere else.
  useEffect(() => {
    if (!menu) return undefined;
    const close = (event: MouseEvent): void => {
      if (!(event.target instanceof Element) || !event.target.closest("[data-item-menu]")) setMenu(undefined);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [menu]);
  // Rows that left the list leave the selection.
  useEffect(() => {
    const present = new Set(all.map((item) => item.uid));
    if ([...selected].some((uid) => !present.has(uid))) setSelected(new Set([...selected].filter((uid) => present.has(uid))));
  }, [all, selected]);

  const isOpen = (id: BotItemGroupId): boolean => {
    const folded = BOT_ITEM_GROUPS_FOLDED_BY_DEFAULT.has(id);
    return folds[id] === undefined ? !folded : folds[id];
  };
  const toggle = (id: BotItemGroupId): void => {
    const next = { ...folds, [id]: !isOpen(id) };
    setFolds(next);
    writeFolds(next);
  };
  const toggleSelected = (item: BotItem): void => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(item.uid)) next.delete(item.uid);
      else next.add(item.uid);
      return next;
    });
  };
  const staleReason = staleDays === null ? "" : language === "en" ? `No activity for ${staleDays} days.` : `${staleDays} 天没有动静。`;

  const row = (item: BotItem, group: BotItemGroupId): React.JSX.Element => {
    const closed = !isOpenBotItemStatus(item.status);
    const quiet = group === "stale" || group === "snoozed";
    const unseen = isBotItemUnseen(item, seen[item.owner.botId] ?? "e0");
    const place = placeOf?.(item) ?? null;
    const question = !quiet && item.status === "needs_you" ? item.question : null;
    const wait = group !== "snoozed" && item.status === "waiting" ? item.wait : null;
    const checked = selected.has(item.uid);
    const menuOpen = menu && menu.uid === item.uid ? menu.kind : undefined;
    return (
      <li key={item.uid} className={`bot-item-row${checked ? " is-selected" : ""}${closed ? " is-closed" : ""}${menuOpen ? " has-menu" : ""}`} data-bot-item={item.number} data-no-tooltip={question || wait ? "true" : undefined}>
        <span className="bot-item-row__glyph">
          <BotItemStatusIcon status={item.status} live={isBotItemLive(item)} quiet={quiet} />
          <input type="checkbox" className={selected.size > 0 ? "is-shown" : undefined} checked={checked} aria-label={`${language === "en" ? "Select" : "选择"} ${item.title}`} onChange={() => toggleSelected(item)} />
        </span>
        <button type="button" className="bot-item-row__open" onClick={() => onOpen(item)} aria-label={`${formatBotItemNumber(item.number)} ${item.title}`}>
          <span className="bot-item-row__number">{formatBotItemNumber(item.number)}</span>
          <span className="bot-item-row__text">
            <span className="bot-item-row__title">{item.title}</span>
            {wait ? <span className="bot-item-row__sub">{botItemWaitReasonName(wait.reason, language)} · {wait.text}</span>
              : question ? <span className="bot-item-row__sub bot-item-row__sub--ask">{question.gist || question.text}</span>
                : place || showOwner ? <span className="bot-item-row__sub">{[showOwner ? item.owner.name : null, place].filter(Boolean).join(" · ")}</span> : null}
          </span>
        </button>
        <span className="bot-item-row__meta">
          {unseen ? <span className="bot-item-row__unseen" role="img" aria-label={t.unseen} /> : null}
          {group === "snoozed" && item.snoozedUntil !== null
            ? <span className="bot-item-row__age">{t.snoozedUntil(formatItemTime(item.snoozedUntil, now, language))}</span>
            : <span className="bot-item-row__age">{formatItemAge(botItemActivityAt(item, now), now, language)}</span>}
        </span>
        {!closed ? (
          <span className="bot-item-row__actions" data-item-menu>
            <button type="button" aria-label={`${t.rowDone}：${item.title}`} title={t.markDone} onClick={() => actions.move([item], "done")}>✓</button>
            <button type="button" aria-label={`${t.rowSnooze}：${item.title}`} title={t.rowSnooze} aria-expanded={menuOpen === "snooze"} onClick={() => setMenu(menuOpen === "snooze" ? undefined : { uid: item.uid, kind: "snooze" })}>◷</button>
            <button type="button" aria-label={`${t.rowMore}：${item.title}`} title={t.rowMore} aria-expanded={menuOpen === "more"} onClick={() => setMenu(menuOpen === "more" ? undefined : { uid: item.uid, kind: "more" })}>⋯</button>
            {menuOpen === "snooze" ? (
              <div className="bot-popover bot-item-menu" role="menu"><SnoozeMenuItems items={[item]} actions={actions} language={language} now={now} onPicked={() => setMenu(undefined)} /></div>
            ) : menuOpen === "more" ? (
              <div className="bot-popover bot-item-menu" role="menu">
                <button type="button" role="menuitem" onClick={() => { setMenu(undefined); actions.move([item], "waiting"); }}>{t.setWaiting}</button>
                <button type="button" role="menuitem" className="danger" onClick={() => { setMenu(undefined); actions.move([item], "canceled"); }}>{t.cancelItem}</button>
              </div>
            ) : null}
          </span>
        ) : null}
        {question || wait ? (
          <span className="bot-item-row__card" role="tooltip">
            <strong>{item.title}</strong>
            {wait ? <span>{t.waitingOn} {botItemWaitReasonName(wait.reason, language)}：{wait.text}</span> : null}
            {question ? <span className="bot-item-row__card-text">{question.text}</span> : null}
            {question?.decisions?.length ? (
              <span className="bot-item-row__card-picks">{question.decisions.map((decision) => decision.replies.map((reply) => reply.label).join(" / ")).join(" ｜ ")}</span>
            ) : null}
          </span>
        ) : null}
      </li>
    );
  };

  return (
    <div className="bot-items-list" ref={listRef} onKeyDown={(event) => { if (event.key === "Escape") { setSelected(new Set()); setMenu(undefined); } }}>
      {BOT_ITEM_GROUP_IDS.map((id) => {
        const items = groups[id];
        if (items.length === 0) return null;
        const open = isOpen(id);
        const limit = shown[id] ?? BOT_ITEM_GROUP_ROWS;
        const fresh = items.filter((item) => isBotItemUnseen(item, seen[item.owner.botId] ?? "e0")).length;
        return (
          <section key={id} className={`bot-items-group bot-items-group--${id}`} aria-label={botItemGroupName(id, language)}>
            <header>
              <button type="button" className="bot-items-group__toggle" aria-expanded={open} onClick={() => toggle(id)}>
                <span className="bot-items-group__chevron" aria-hidden="true">{open ? "▾" : "▸"}</span>
                <span>{botItemGroupName(id, language)}</span>
                <small>{items.length}{!open && fresh ? ` · ${t.newCount(fresh)}` : ""}</small>
              </button>
              {id === "stale" && open ? (
                <button type="button" className="bot-items-group__action" onClick={() => setConfirmStale(true)}>{language === "en" ? "Cancel all" : "全部取消"}</button>
              ) : null}
            </header>
            {id === "stale" && confirmStale ? (
              <div className="bot-items-confirm" role="alertdialog" aria-label={language === "en" ? `Cancel ${items.length} stale items?` : `取消 ${items.length} 个搁置的事项？`}>
                <strong>{language === "en" ? `Cancel ${items.length} stale items?` : `取消 ${items.length} 个搁置的事项？`}</strong>
                <span>{language === "en" ? `Reason sent to the Bot: “${staleReason}” Nothing is deleted.` : `发给 Bot 的原因：「${staleReason}」不会删除任何内容。`}</span>
                <span>
                  <button type="button" onClick={() => setConfirmStale(false)}>{t.keep}</button>
                  <button type="button" className="primary" onClick={() => {
                    setConfirmStale(false);
                    actions.moveNow(items, "canceled", { reason: staleReason });
                  }}>{language === "en" ? `Cancel ${items.length}` : `取消 ${items.length} 个`}</button>
                </span>
              </div>
            ) : null}
            {open ? (
              <>
                <ul role="list">{items.slice(0, id === "needs_you" ? items.length : limit).map((item) => row(item, id))}</ul>
                {id !== "needs_you" && items.length > limit ? (
                  <button type="button" className="bot-items-group__more" onClick={() => setShown({ ...shown, [id]: limit + BOT_ITEM_GROUP_ROWS })}>{t.showMore(Math.min(BOT_ITEM_GROUP_ROWS, items.length - limit))}</button>
                ) : null}
              </>
            ) : null}
          </section>
        );
      })}
      {selectedItems.length > 0 ? (
        <div className="bot-items-pill" role="toolbar" aria-label={language === "en" ? `${selectedItems.length} selected` : `已选 ${selectedItems.length} 个`} data-item-menu>
          <span>{language === "en" ? `${selectedItems.length} selected` : `已选 ${selectedItems.length} 个`}</span>
          <button type="button" onClick={() => { actions.move(selectedItems.filter((item) => isOpenBotItemStatus(item.status)), "done"); setSelected(new Set()); }}>{t.rowDone}</button>
          <button type="button" aria-expanded={menu?.uid === "selection" && menu.kind === "snooze"} onClick={() => setMenu(menu?.uid === "selection" ? undefined : { uid: "selection", kind: "snooze" })}>{t.rowSnooze}</button>
          <button type="button" onClick={() => actions.move(selectedItems.filter((item) => isOpenBotItemStatus(item.status)), "waiting")}>{t.setWaiting}</button>
          <button type="button" className="danger" onClick={() => actions.move(selectedItems.filter((item) => isOpenBotItemStatus(item.status)), "canceled")}>{t.cancelItem}</button>
          <button type="button" aria-label={language === "en" ? "Clear selection" : "取消选择"} onClick={() => setSelected(new Set())}>×</button>
          {menu?.uid === "selection" ? (
            <div className="bot-popover bot-item-menu bot-item-menu--up" role="menu">
              <SnoozeMenuItems items={selectedItems.filter((item) => isOpenBotItemStatus(item.status))} actions={actions} language={language} now={now} onPicked={() => { setMenu(undefined); setSelected(new Set()); }} />
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
