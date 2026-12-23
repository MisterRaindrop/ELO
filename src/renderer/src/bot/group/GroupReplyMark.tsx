// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// The composer's reply mark: "回复 <who>：<quote>", which jumps to the quoted message, and its ×;
// under it the quick replies of the question it answers, bound to that question (they leave with it).
// And the quote a sent reply carries above its bubble, which jumps back the same way.
import type { BotMessageReplyTo, BotRecord } from "../../../../shared/bot-contracts";
import type { Language } from "../../../../shared/contracts";
import { activeLanguage } from "../../locale";
import type { QuickReply } from "./group-room";

function whoOf(replyTo: BotMessageReplyTo, bots: readonly BotRecord[], en: boolean): string {
  if (replyTo.sender === "me") return en ? "yourself" : "你自己";
  if (replyTo.sender === "system") return "ELO";
  return bots.find((bot) => bot.id === replyTo.botId)?.name ?? "Bot";
}

export function GroupReplyMark({ quote, label, bots, quickReplies, busy, language, onJump, onHide, onQuickReply }: {
  quote: BotMessageReplyTo;
  /** Whom the reply goes to when it is not the quoted message's author: the task a card belongs to. */
  label?: string;
  bots: readonly BotRecord[];
  quickReplies: readonly QuickReply[];
  busy: boolean;
  language?: Language;
  onJump(messageId: string): void;
  onHide(): void;
  onQuickReply(reply: QuickReply): void;
}): React.JSX.Element {
  const en = activeLanguage(language) === "en";
  const who = label ?? whoOf(quote, bots, en);
  return (
    <div className="bot-group-reply">
      <div className="bot-group-reply__mark">
        <button
          type="button"
          className="bot-group-reply__quote"
          aria-label={en ? `Reply to ${who}: ${quote.excerpt}. View original message` : `回复 ${who}：${quote.excerpt}。查看原消息`}
          title={en ? "View original message" : "查看原消息"}
          // The caret stays where it was in the box.
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onJump(quote.messageId)}
        >
          <span aria-hidden="true" className="bot-group-reply__dot" />
          <span className="bot-group-reply__who">{en ? `Reply to ${who}: ` : `回复 ${who}：`}</span>
          <span className="bot-group-reply__excerpt">{quote.excerpt}</span>
        </button>
        <button type="button" className="bot-group-reply__hide" aria-label={en ? "Cancel reply" : "不回复这条"} onClick={onHide}>×</button>
      </div>
      {quickReplies.length > 0 ? (
        <div className="bot-group-reply__quick" role="group" aria-label={en ? "Quick replies" : "快速回复"}>
          {quickReplies.map((reply) => (
            <button type="button" key={`${reply.kind}:${reply.label}`} disabled={busy} onClick={() => onQuickReply(reply)}>{reply.label}</button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** The quote above a sent reply's bubble. */
export function MessageReplyQuote({ replyTo, bots, language, onJump }: { replyTo: BotMessageReplyTo; bots: readonly BotRecord[]; language?: Language; onJump(messageId: string): void }): React.JSX.Element {
  const en = activeLanguage(language) === "en";
  const who = whoOf(replyTo, bots, en);
  return (
    <button type="button" className="bot-message__reply-quote" title={en ? "View original message" : "查看原消息"} aria-label={en ? `Reply to ${who}: ${replyTo.excerpt}. View original message` : `回复 ${who}：${replyTo.excerpt}。查看原消息`} onClick={() => onJump(replyTo.messageId)}>
      <span>{en ? `Reply to ${who}` : `回复 ${who}`}</span>
      <span className="bot-message__reply-excerpt">{replyTo.excerpt}</span>
    </button>
  );
}
