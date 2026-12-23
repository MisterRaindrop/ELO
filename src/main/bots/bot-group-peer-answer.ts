// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// A member's answer to another member's request, shown in the room as Orca shows it: one line
// between the room's messages saying who answered whom, with the answer under it and a way back to
// the request. In Moshi a request is a handoff (a member's reply @mentioning another member); the
// line is posted once the handoff completes.
import type { BotHandoffRecord } from "../../shared/bot-contracts";
import type { BotRepository } from "./BotRepository";
import { replyExcerpt } from "./bot-group-reply";

export function postPeerAnswer(bots: Pick<BotRepository, "getConversation" | "getBot" | "appendMessage" | "findMessage">, handoff: BotHandoffRecord): void {
  const conversation = bots.getConversation(handoff.conversationId);
  if (!conversation || conversation.kind !== "group" || handoff.state !== "completed") return;
  // Only a request one member made of another: the lead's dispatch to the user's request is the lead's own line.
  if (!bots.findMessage(handoff.sourceMessageId)) return;
  const answerer = bots.getBot(handoff.toBotId)?.name ?? handoff.evidence.toBotName;
  const asker = bots.getBot(handoff.fromBotId)?.name ?? handoff.evidence.fromBotName;
  // The whole answer is the answering member's own reply or report, already in the room; the line
  // says whose request it answered and starts it.
  const shown = replyExcerpt(handoff.result ?? "");
  bots.appendMessage({
    conversationId: handoff.conversationId,
    sender: "system",
    clientMessageId: `peer-answer:${handoff.id}`,
    text: shown ? `${answerer} 回复了 ${asker}：${shown}` : `${answerer} 完成了 ${asker} 的请求：${replyExcerpt(handoff.evidence.request) || "（没有说明）"}`,
    meta: { kind: "peer_answer", handoffId: handoff.id, answererBotId: handoff.toBotId, askerBotId: handoff.fromBotId, requestMessageId: handoff.sourceMessageId },
  });
}
