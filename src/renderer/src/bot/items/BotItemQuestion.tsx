// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// A Bot's question on an item, answered one line at a time (Orca's use-bot-item-question-steps and
// BotItemQuestionStep): a quick reply, the picks of a pick-several line, or words typed in the comment
// box answer the line shown, and the step moves to the next open line. Answers are held on this Mac
// until the last line is answered, then post as one comment ("Question → answer" per line), so the
// Bot wakes once; "Send now" posts them sooner.
import { useRef, useState } from "react";
import type { MessageAttachment } from "../../../../shared/bot-contracts";
import {
  BOT_ITEM_LIMITS,
  botItemAnswersText,
  botItemQuestionLine,
  botItemQuestionShape,
  type BotItem,
  type BotItemDecision,
  type BotItemEvent,
  type BotItemQuestionShape,
} from "../../../../shared/bot-items";
import type { Language } from "../../../../shared/contracts";
import { copyFor } from "./item-copy";

export interface QuestionSteps {
  askId: string;
  shape: BotItemQuestionShape;
  held: readonly (string | null)[];
  current: number;
  go(index: number): void;
  /**
   * Holds the line's answer; the last open line posts them all. Answers stay held until Core has the
   * comment: a refused or failed post rejects and leaves every answer where it was.
   */
  answer(index: number, words: string): Promise<void>;
  heldCount: number;
  /** A set of answers is on its way: nothing more is answered or sent until Core has it (or refused it). */
  sending: boolean;
  /** "Send now": the held answers post as one comment. */
  sendHeld(): Promise<void>;
  /** The answers so far with this line's words, posted now with these files (files aren't held here). */
  submit(index: number, words: string, attachments: MessageAttachment[]): Promise<void>;
}

/** Posts one comment answering the ask; resolves once Core has it. */
export type QuestionStepsPost = (text: string, answers: string, attachments: MessageAttachment[]) => Promise<void>;

const heldKey = (uid: string, askId: string): string => `moshi-hub.bot-item-answers:${uid}:${askId}`;

function readHeld(uid: string, askId: string, count: number): (string | null)[] {
  try {
    const value = JSON.parse(window.localStorage.getItem(heldKey(uid, askId)) ?? "[]") as unknown;
    if (Array.isArray(value) && value.length === count) return value.map((entry) => (typeof entry === "string" && entry ? entry : null));
  } catch {
    // Held answers are a convenience; without storage they live until the item closes.
  }
  return Array.from({ length: count }, () => null);
}

function writeHeld(uid: string, askId: string, held: readonly (string | null)[]): void {
  try {
    if (held.some(Boolean)) window.localStorage.setItem(heldKey(uid, askId), JSON.stringify(held));
    else window.localStorage.removeItem(heldKey(uid, askId));
  } catch {
    // See readHeld.
  }
}

/** The waiting question's steps when it asks several lines; null for one question or none. */
export function useQuestionSteps(item: BotItem, post: QuestionStepsPost, language?: Language): QuestionSteps | null {
  const question = item.status === "needs_you" ? item.question : null;
  const decisions = question?.decisions ?? [];
  const askId = question?.eventId ?? "";
  const [state, setState] = useState<{ askId: string; held: (string | null)[]; current: number }>(() => ({ askId, held: readHeld(item.uid, askId, decisions.length), current: 0 }));
  const [sending, setSending] = useState(false);
  // Read by sends that finish later: one in flight at a time, and the held answers' revision it sent.
  const inFlight = useRef(false);
  const revision = useRef(0);
  if (!question || decisions.length < 2) return null;
  const current = state.askId === askId ? state : { askId, held: readHeld(item.uid, askId, decisions.length), current: 0 };
  const shape: BotItemQuestionShape = { body: "", decisions };
  const busy = (): Error => new Error(copyFor(language).sending);
  const hold = (held: (string | null)[], index: number): void => {
    revision.current += 1;
    writeHeld(item.uid, askId, held);
    setState({ askId, held, current: index });
  };
  /**
   * Posts the answers as one comment; they are let go only once Core has it, and only if nothing was
   * held since (the controls wait while it is on its way, so nothing newer can be lost).
   */
  const send = async (held: readonly (string | null)[], attachments: MessageAttachment[] = []): Promise<void> => {
    const text = botItemAnswersText(shape, held);
    // Core refuses a longer comment: say so here, before anything is sent, and keep every answer.
    if (text.length > BOT_ITEM_LIMITS.text) throw new Error(copyFor(language).answersTooLong(text.length, BOT_ITEM_LIMITS.text));
    const sent = revision.current;
    inFlight.current = true;
    setSending(true);
    try {
      await post(text, askId, attachments);
    } finally {
      inFlight.current = false;
      setSending(false);
    }
    if (revision.current !== sent) return;
    writeHeld(item.uid, askId, []);
    setState({ askId, held: decisions.map(() => null), current: 0 });
  };
  const withAnswer = (index: number, words: string): (string | null)[] => current.held.map((entry, at) => (at === index ? words : entry));
  return {
    askId,
    shape,
    held: current.held,
    current: current.current,
    go: (index) => setState({ ...current, current: Math.max(0, Math.min(decisions.length - 1, index)) }),
    answer: async (index, words) => {
      if (inFlight.current) throw busy();
      const next = withAnswer(index, words);
      const open = next.findIndex((entry, at) => !entry && at > index);
      // Held first, so a post that fails still has this answer too.
      hold(next, next.every(Boolean) ? index : open !== -1 ? open : next.findIndex((entry) => !entry));
      if (next.every(Boolean)) await send(next);
    },
    heldCount: current.held.filter(Boolean).length,
    sending,
    sendHeld: async () => {
      if (inFlight.current) throw busy();
      await send(current.held);
    },
    submit: async (index, words, attachments) => {
      if (inFlight.current) throw busy();
      const next = withAnswer(index, words);
      hold(next, index);
      await send(next, attachments);
    },
  };
}

/** One line's quick replies: a click answers; a pick-several line takes its picks with OK. */
function QuickReplies({ decision, held, language, disabled = false, onAnswer }: { decision: BotItemDecision; held: string | null; language?: Language; disabled?: boolean; onAnswer(words: string): void }): React.JSX.Element | null {
  const t = copyFor(language);
  const [picks, setPicks] = useState<readonly string[]>(() => held?.split(", ").filter((label) => decision.replies.some((reply) => reply.label === label)) ?? []);
  if (decision.replies.length === 0) return null;
  return (
    <div className="bot-item-replies" role="group" aria-label={decision.multi ? t.pickSeveral : botItemQuestionLine(decision.question)}>
      {decision.replies.map((reply) => {
        const on = decision.multi ? picks.includes(reply.label) : held === reply.label;
        return (
          <button key={reply.label} type="button" className={`bot-item-reply${on ? " is-on" : ""}${reply.recommended ? " is-recommended" : ""}`} aria-pressed={on} title={reply.detail} disabled={disabled}
            onClick={() => decision.multi ? setPicks(on ? picks.filter((label) => label !== reply.label) : [...picks, reply.label]) : onAnswer(reply.label)}>
            {reply.label}
            {reply.recommended ? <small>{t.recommended}</small> : null}
          </button>
        );
      })}
      {decision.multi ? <button type="button" className="bot-item-reply bot-item-reply--ok" disabled={disabled || picks.length === 0} onClick={() => onAnswer(picks.join(", "))}>{t.sendPicks}</button> : null}
    </div>
  );
}

/** The question comment in Activity: its words, and while it waits, its lines to answer. */
export function BotItemQuestionCard({ event, item, steps, waiting, language, onQuick, onType }: {
  event: BotItemEvent;
  item: BotItem;
  steps: QuestionSteps | null;
  /** This is the question the item waits on. */
  waiting: boolean;
  language?: Language;
  /** A single question's quick reply: posts at once. */
  onQuick(text: string): void;
  /** Type your answer: the comment box takes focus, naming the line. */
  onType(): void;
}): React.JSX.Element {
  const t = copyFor(language);
  const [error, setError] = useState("");
  // A refused or failed post keeps the answers held; the card says why.
  const settle = (work: Promise<void>): void => {
    setError("");
    void work.catch((reason: unknown) => setError(`${t.sendFailed}：${(reason instanceof Error ? reason.message : String(reason)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "")}`));
  };
  const shape = botItemQuestionShape(event.data);
  const single = shape.decisions.length === 1 ? shape.decisions[0] : null;
  return (
    <article className={`bot-item-card bot-item-card--question${waiting ? " is-waiting" : ""}`} aria-label={waiting ? t.question : t.answered} data-event={event.id}>
      <header><strong>{item.owner.name ?? "Bot"}</strong><span>{waiting ? t.question : t.answered}</span></header>
      {shape.body ? <p className="bot-item-card__text">{shape.body}</p> : null}
      {!waiting ? (
        shape.decisions.map((decision) => <p key={decision.question} className="bot-item-card__line">{decision.question}</p>)
      ) : steps ? (
        <div className="bot-item-steps">
          <div className="bot-item-steps__nav">
            <span>{t.answerOf(steps.current + 1, steps.shape.decisions.length)}</span>
            <button type="button" aria-label={t.previousQuestion} disabled={steps.current === 0} onClick={() => steps.go(steps.current - 1)}>‹</button>
            <button type="button" aria-label={t.nextQuestion} disabled={steps.current >= steps.shape.decisions.length - 1} onClick={() => steps.go(steps.current + 1)}>›</button>
          </div>
          <ol className="bot-item-steps__dots" aria-hidden="true">
            {steps.shape.decisions.map((decision, index) => <li key={decision.question} className={`${index === steps.current ? "is-current" : ""}${steps.held[index] ? " is-held" : ""}`} />)}
          </ol>
          <p className="bot-item-card__line">{steps.shape.decisions[steps.current]?.question}</p>
          {steps.held[steps.current] ? <p className="bot-item-steps__held">→ {steps.held[steps.current]}</p> : null}
          <QuickReplies key={`${steps.askId}:${steps.current}`} decision={steps.shape.decisions[steps.current]!} held={steps.held[steps.current] ?? null} language={language} disabled={steps.sending}
            onAnswer={(words) => settle(steps.answer(steps.current, words))} />
          {error ? <p className="bot-item-steps__error" role="alert">{error}</p> : null}
          <div className="bot-item-steps__foot">
            <button type="button" className="bot-item-link-button" onClick={onType}>{t.typeAnswer}</button>
            {steps.heldCount > 0 ? (
              <span>{t.heldAnswers(steps.heldCount)} · <button type="button" className="bot-item-link-button" disabled={steps.sending} onClick={() => settle(steps.sendHeld())}>{steps.sending ? t.sending : t.sendNow}</button></span>
            ) : null}
          </div>
        </div>
      ) : (
        <>
          {single ? <p className="bot-item-card__line">{single.question}</p> : !shape.body ? <p className="bot-item-card__text">{typeof event.data.text === "string" ? event.data.text : ""}</p> : null}
          {single ? <QuickReplies decision={single} held={null} language={language} onAnswer={onQuick} /> : null}
          <div className="bot-item-steps__foot"><button type="button" className="bot-item-link-button" onClick={onType}>{t.typeAnswer}</button></div>
        </>
      )}
    </article>
  );
}
