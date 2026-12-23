// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// One item in the list's place (Orca's BotItemView, BotItemHeader and BotItemActivityList): its
// number and title, its status menu (with snooze), its link chips, the description, chat and done
// means, then its activity — comments with their pictures and files, status moves, what a Waiting item
// waits on, and the Bot's question with its lines to answer — and the comment box at the bottom.
import { useEffect, useRef, useState } from "react";
import { botChannels, type MessageAttachment } from "../../../../shared/bot-contracts";
import {
  BOT_ITEM_STATUSES,
  botItemChannels,
  botItemCommentAttachments,
  botItemQuestionLine,
  botItemStatusName,
  botItemWaitReasonName,
  formatBotItemNumber,
  isBotItemLive,
  isBotItemSnoozed,
  isBotItemStatus,
  isOpenBotItemStatus,
  type BotItem,
  type BotItemEvent,
} from "../../../../shared/bot-items";
import type { Language, TaskRecord } from "../../../../shared/contracts";
import { BotItemCommentBox, type CommentBoxHandle } from "./BotItemCommentBox";
import { BotItemLinkChips } from "./BotItemLinkChips";
import { BotItemQuestionCard, useQuestionSteps } from "./BotItemQuestion";
import { BotItemStatusIcon } from "./BotItemStatusIcon";
import { copyFor, formatItemTime, type ItemCopy } from "./item-copy";
import { errorText, useBotItem, type ItemsClient } from "./use-bot-items";
import { SnoozeMenuItems, useBotItemActions } from "./use-item-actions";

export interface BotItemViewProps {
  client: ItemsClient;
  uid: string;
  /** The row's copy, shown while the item is read. */
  listed?: BotItem;
  language?: Language;
  now: number;
  tasks?: readonly TaskRecord[];
  onBack(): void;
  onOpenConversation?(conversationId: string): void;
  onOpenTask?(taskId: string): void;
  onOpenExecution?(executionId: string): void;
  onOpenFile?(filePath: string): void;
  onOpenDiff?(filePath: string): void;
  /** The open item's place in the list, and the previous / next item. */
  nav?: { index: number; total: number; previous?(): void; next?(): void };
  onError(message: string): void;
}

function ItemImage({ client, id, label }: { client: ItemsClient; id: string; label: string }): React.JSX.Element {
  const [src, setSrc] = useState<string | null>();
  useEffect(() => {
    let active = true;
    void client.invoke<string | null>(botChannels.image, { id }).then((url) => { if (active) setSrc(typeof url === "string" ? url : null); }, () => { if (active) setSrc(null); });
    return () => { active = false; };
  }, [client, id]);
  if (src === null) return <span className="bot-item-image bot-item-image--gone">{label}</span>;
  return <span className="bot-item-image">{src ? <img src={src} alt={label} /> : null}</span>;
}

function actorName(event: BotItemEvent, item: BotItem, t: ItemCopy): string {
  const { actor } = event;
  if (actor.kind === "owner") return t.you;
  if (actor.kind === "moshi") return t.moshi;
  if (actor.botId === item.owner.botId) return item.owner.name ?? "Bot";
  return item.madeBy?.botId === actor.botId ? item.madeBy.name ?? "Bot" : "Bot";
}

export function BotItemView({ client, uid, listed, language, now, tasks, onBack, onOpenConversation, onOpenTask, onOpenExecution, onOpenFile, onOpenDiff, nav, onError }: BotItemViewProps): React.JSX.Element {
  const t = copyFor(language);
  const view = useBotItem(client, uid);
  const item = view.read?.item ?? listed;
  const events = view.read?.events ?? [];
  const actions = useBotItemActions(client, language, onError);
  const [statusMenu, setStatusMenu] = useState(false);
  const box = useRef<CommentBoxHandle>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const requestRef = useRef(0);
  // A status menu closes on a click anywhere else.
  useEffect(() => {
    if (!statusMenu) return undefined;
    const close = (event: MouseEvent): void => {
      if (!(event.target instanceof Element) || !event.target.closest("[data-item-menu]")) setStatusMenu(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [statusMenu]);
  // Newest activity in view as the item opens and as comments arrive.
  const lastEvent = events.at(-1)?.id;
  useEffect(() => {
    const node = scroller.current;
    if (node && typeof node.scrollTo === "function") node.scrollTo({ top: node.scrollHeight });
  }, [lastEvent]);

  const post = async (text: string, attachments: MessageAttachment[], extra: { answers?: string; plain?: boolean } = {}): Promise<void> => {
    requestRef.current += 1;
    await client.invoke(botItemChannels.comment, {
      uid, text, ...(attachments.length ? { attachments } : {}), ...extra, requestId: `${uid}:${Date.now()}:${requestRef.current}`,
    });
  };
  const steps = useQuestionSteps(item ?? placeholder(uid), (text, answers, attachments) => post(text, attachments, { answers }), language);

  if (!item) {
    return (
      <div className="bot-item-view">
        <div className="bot-item-view__back"><button type="button" onClick={onBack}>‹ {t.items}</button></div>
        {view.error ? <p className="bot-items-note" role="alert">{t.readFailed}：{view.error} <button type="button" onClick={view.retry}>{t.retry}</button></p> : <p className="bot-items-note">{t.loading}</p>}
      </div>
    );
  }

  const open = isOpenBotItemStatus(item.status);
  const snoozed = isBotItemSnoozed(item, now);
  const question = item.status === "needs_you" ? item.question : null;
  const waitEvent = item.status === "waiting" ? [...events].reverse().find((event) => event.kind === "status" && event.data.to === "waiting")?.id : undefined;
  const chatTitle = item.chat.gone ? t.chatGone : item.chat.title ?? t.chat;
  const replyingTo = steps ? botItemQuestionLine(steps.shape.decisions[steps.current]?.question ?? "") : question ? question.gist || botItemQuestionLine(question.text) : null;

  const activity = (event: BotItemEvent): React.ReactNode => {
    const who = actorName(event, item, t);
    const when = formatItemTime(event.at, now, language);
    const data = event.data;
    switch (event.kind) {
      case "made": return <li key={event.id} className="bot-item-line"><span>{who} {t.made}</span><time>{when}</time></li>;
      case "edited": return <li key={event.id} className="bot-item-line"><span>{who} {t.edited}</span><time>{when}</time></li>;
      case "linked": return <li key={event.id} className="bot-item-line"><span>{who} {t.linked}{Array.isArray(data.links) ? `：${data.links.map(String).join("，")}` : ""}</span><time>{when}</time></li>;
      case "snoozed": return <li key={event.id} className="bot-item-line"><span>{who} {t.snoozed(typeof data.until === "number" ? formatItemTime(data.until, now, language) : "")}</span><time>{when}</time></li>;
      case "unsnoozed": return <li key={event.id} className="bot-item-line"><span>{data.early ? t.unsnoozedEarly : `${who} ${t.unsnoozed}`}</span><time>{when}</time></li>;
      case "status": {
        const to = isBotItemStatus(data.to) ? data.to : null;
        if (to === "waiting" && event.id === waitEvent && item.wait) {
          return (
            <li key={event.id} className="bot-item-card bot-item-card--wait" aria-label={t.waitingOn}>
              <header><BotItemStatusIcon status="waiting" /><strong>{t.waitingOn} {botItemWaitReasonName(item.wait.reason, language)}</strong><time>{when}</time></header>
              <p className="bot-item-card__text">{item.wait.text}</p>
            </li>
          );
        }
        const from = isBotItemStatus(data.from) ? botItemStatusName(data.from, language) : "";
        const note = typeof data.note === "string" ? data.note : "";
        const reason = to === "waiting" && (data.reason === "ci" || data.reason === "review" || data.reason === "deploy" || data.reason === "other") ? `${botItemWaitReasonName(data.reason, language)}：` : "";
        return <li key={event.id} className="bot-item-line"><span>{who} {t.moved(from, to ? botItemStatusName(to, language) : "?")}{note ? `（${reason}${note}）` : ""}</span><time>{when}</time></li>;
      }
      case "commented": {
        if (event.actor.kind === "bot" && (data.ask || event.id === question?.eventId)) {
          return (
            <li key={event.id}>
              <BotItemQuestionCard event={event} item={item} steps={event.id === question?.eventId ? steps : null} waiting={event.id === question?.eventId} language={language}
                onQuick={(text) => void post(text, [], { answers: event.id }).catch((reason: unknown) => onError(errorText(reason)))}
                onType={() => box.current?.answer()} />
            </li>
          );
        }
        const attachments = botItemCommentAttachments(data);
        return (
          <li key={event.id} className={`bot-item-card bot-item-card--comment${event.actor.kind === "owner" ? " is-mine" : ""}`} data-event={event.id}>
            <header><strong>{who}</strong>{typeof data.answers === "string" ? <span className="bot-item-tag">{t.answered}</span> : null}<time>{when}</time></header>
            {typeof data.text === "string" && data.text ? <p className="bot-item-card__text">{data.text}</p> : null}
            {attachments.length ? (
              <div className="bot-item-card__files">
                {attachments.map((attachment) => attachment.kind === "image"
                  ? <ItemImage key={attachment.id} client={client} id={attachment.id} label={attachment.label} />
                  : <span key={`${attachment.kind}:${attachment.id}`} className="bot-item-chip"><span className="bot-item-chip__glyph" aria-hidden="true">{attachment.kind === "task" ? "☐" : "▤"}</span><span className="bot-item-chip__label">{attachment.label}</span></span>)}
              </div>
            ) : null}
          </li>
        );
      }
    }
  };

  return (
    <div className="bot-item-view">
      <div className="bot-item-view__back">
        <button type="button" onClick={onBack} aria-label={t.back}>‹ {t.items}</button>
        {nav ? (
          <span className="bot-item-view__nav">
            <span>{nav.index + 1} / {nav.total}</span>
            <button type="button" aria-label={language === "en" ? "Previous item" : "上一个事项"} disabled={!nav.previous} onClick={nav.previous}>↑</button>
            <button type="button" aria-label={language === "en" ? "Next item" : "下一个事项"} disabled={!nav.next} onClick={nav.next}>↓</button>
          </span>
        ) : null}
      </div>
      <div className="bot-item-view__scroll" ref={scroller}>
        <header className="bot-item-view__header">
          <h2><span className="bot-item-view__number">{formatBotItemNumber(item.number)}</span> {item.title}</h2>
          <div className="bot-item-view__status">
            <span className="bot-item-status-menu" data-item-menu>
              <button type="button" aria-label={`${t.statusMenu}：${botItemStatusName(item.status, language)}`} aria-expanded={statusMenu} disabled={item.chat.gone} onClick={() => setStatusMenu(!statusMenu)}>
                <BotItemStatusIcon status={item.status} live={isBotItemLive(item)} />
                {botItemStatusName(item.status, language)} ▾
              </button>
              {statusMenu ? (
                <div className="bot-popover bot-item-menu" role="menu">
                  {BOT_ITEM_STATUSES.map((status) => (
                    <button key={status} type="button" role="menuitem" aria-checked={status === item.status} disabled={status === item.status && status !== "waiting"}
                      onClick={() => { setStatusMenu(false); actions.move([item], status); }}>
                      <BotItemStatusIcon status={status} /><span>{botItemStatusName(status, language)}</span>{status === item.status ? <small>✓</small> : null}
                    </button>
                  ))}
                  {open ? (
                    <>
                      <div className="bot-menu-separator" role="separator" />
                      <SnoozeMenuItems items={[item]} actions={actions} language={language} now={now} onPicked={() => setStatusMenu(false)} />
                    </>
                  ) : null}
                </div>
              ) : null}
            </span>
            <small>{t.madeIn(formatBotItemNumber(item.number), chatTitle)} · {formatItemTime(item.createdAt, now, language)}</small>
          </div>
          {snoozed && item.snoozedUntil !== null ? (
            <div className="bot-item-view__snoozed">
              <span>◷ {t.snoozedLine(formatItemTime(item.snoozedUntil, now, language))}</span>
              <button type="button" onClick={() => actions.snooze([item], null)}>{t.unsnooze}</button>
            </div>
          ) : null}
          <BotItemLinkChips client={client} links={item.links} language={language} onOpenTask={onOpenTask}
            onOpenExecution={onOpenExecution} onOpenFile={onOpenFile} onOpenDiff={onOpenDiff} />
        </header>
        <div className="bot-item-view__body">
          {item.description ? <Clamped text={item.description} language={language} /> : null}
          {!open && item.closeNote ? <p className="bot-item-view__close-note">{item.status === "canceled" ? t.canceledNote : t.doneNote} <span>{item.closeNote}</span></p> : null}
          <dl className="bot-item-view__facts">
            <dt>{t.chat}</dt>
            <dd>{item.chat.gone || !onOpenConversation ? chatTitle : <button type="button" className="bot-item-link-button" onClick={() => onOpenConversation(item.chat.id)}>{chatTitle} ↗</button>}</dd>
            {item.doneMeans ? <><dt>{t.doneMeans}</dt><dd>{item.doneMeans}</dd></> : null}
            {item.madeBy ? <><dt>{t.madeBy}</dt><dd>{item.madeBy.name ?? "Bot"}</dd></> : null}
          </dl>
          <section className="bot-item-view__activity" aria-label={t.activity}>
            <h3>{t.activity}</h3>
            {view.loadEarlier ? <button type="button" className="bot-item-link-button" onClick={view.loadEarlier}>{t.showEarlier}</button> : null}
            {view.error ? <p className="bot-items-note" role="alert">{t.readFailed}：{view.error} <button type="button" onClick={view.retry}>{t.retry}</button></p> : null}
            <ul>{events.map(activity)}</ul>
          </section>
        </div>
      </div>
      {item.chat.gone ? null : (
        <BotItemCommentBox ref={box} client={client} language={language} {...(tasks ? { tasks } : {})} replyingTo={replyingTo}
          onSend={async (text, attachments, replying) => {
            // An answer to one of several lines: held, or with the last line (or files) posted with the rest.
            // A failure rejects here, so the box keeps its words and the held answers stay.
            if (steps && replying) {
              await (attachments.length ? steps.submit(steps.current, text, attachments) : steps.answer(steps.current, text));
              return;
            }
            await post(text, attachments, question ? (replying ? { answers: question.eventId } : { plain: true }) : {});
          }} />
      )}
      {actions.dialog}
    </div>
  );
}

/** A long description, clamped until the user asks for the rest. */
function Clamped({ text, language }: { text: string; language?: Language }): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const long = text.length > 280 || text.split("\n").length > 4;
  return (
    <div className={`bot-item-view__description${long && !open ? " is-clamped" : ""}`}>
      <p>{text}</p>
      {long ? <button type="button" className="bot-item-link-button" onClick={() => setOpen(!open)}>{open ? (language === "en" ? "Show less" : "收起") : (language === "en" ? "Show more" : "展开")}</button> : null}
    </div>
  );
}

/** Hooks need an item before it is read; this one asks nothing. */
function placeholder(uid: string): BotItem {
  return {
    uid, number: 0, owner: { botId: "", name: null }, title: "", description: null, doneMeans: null, status: "planned", chat: { id: "", kind: "direct", title: null },
    madeBy: null, question: null, closeNote: null, wait: null, links: [], version: 0, lastEventId: "e0", othersLastEventId: "e0", snoozedUntil: null,
    lastActivityAt: 0, createdAt: 0, updatedAt: 0, closedAt: null,
  };
}
