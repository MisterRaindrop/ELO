// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// A member's answer to another member's request, as one line between the room's messages: who
// answered whom, the start of the answer, and a way back to the request (Orca's peer request line).
import type { BotMessageRecord, BotRecord } from "../../../../shared/bot-contracts";
import type { Language } from "../../../../shared/contracts";
import { activeLanguage } from "../../locale";

export function GroupPeerAnswerLine({ message, bots, language, onJump }: {
  message: BotMessageRecord;
  bots: readonly BotRecord[];
  language?: Language;
  onJump(messageId: string): void;
}): React.JSX.Element | null {
  const en = activeLanguage(language) === "en";
  const meta = message.meta;
  if (meta?.kind !== "peer_answer") return null;
  const fallback = en ? "Member" : "成员";
  const answerer = bots.find((bot) => bot.id === meta.answererBotId)?.name ?? fallback;
  const asker = bots.find((bot) => bot.id === meta.askerBotId)?.name ?? fallback;
  const zhHead = `${answerer} 回复了 ${asker}`;
  const head = en ? `${answerer} replied to ${asker}` : zhHead;
  const answer = message.text.startsWith(`${zhHead}：`) ? message.text.slice(zhHead.length + 1)
    : message.text.startsWith(`${answerer} replied to ${asker}: `) ? message.text.slice(`${answerer} replied to ${asker}: `.length)
      : message.text;
  return (
    <div className="bot-group-peer" data-group-peer-answer="">
      <span className="bot-group-peer__head">{head}</span>
      {answer ? <span className="bot-group-peer__answer" title={answer}>{answer}</span> : null}
      <button type="button" className="bot-system-message__action" onClick={() => onJump(meta.requestMessageId)}>{en ? "View request" : "查看请求"}</button>
    </div>
  );
}
