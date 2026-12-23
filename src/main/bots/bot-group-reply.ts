// A user's reply to one message of a room: what it keeps of the quoted message, who it goes to when
// it names no one, and how the Bot reads the quote. As in Orca, replying to a member addresses it.
import { MAX_REPLY_EXCERPT, type BotMessageRecord, type BotMessageReplyTo, type BotRecord } from "../../shared/bot-contracts";
import type { Language } from "../../shared/contracts";
import type { BotRepository } from "./BotRepository";

/** The quoted message's first words on one line, bounded. */
export function replyExcerpt(text: string): string {
  const line = text.replace(/\s+/gu, " ").trim();
  return line.length > MAX_REPLY_EXCERPT ? `${line.slice(0, MAX_REPLY_EXCERPT - 1)}…` : line;
}

/**
 * What a reply keeps of `messageId`, which must be a message of the same room: the conversation
 * itself, the conversation a thread belongs to, or one of its threads.
 */
export function resolveReplyTo(repository: Pick<BotRepository, "findMessage" | "getConversation">, conversationId: string, messageId: string, language?: Language): BotMessageReplyTo {
  const quoted = repository.findMessage(messageId);
  const here = repository.getConversation(conversationId);
  if (!quoted || !here) throw new Error("要回复的消息已不在这个对话里");
  const room = here.parentId ?? here.id;
  const there = repository.getConversation(quoted.conversationId);
  if (!there || (there.parentId ?? there.id) !== room) throw new Error("只能回复同一个对话里的消息");
  return {
    messageId: quoted.id,
    sender: quoted.sender,
    ...(quoted.senderBotId ? { botId: quoted.senderBotId } : {}),
    excerpt: replyExcerpt(quoted.text) || (language === "en" ? "(no text)" : "（无文字）"),
  };
}

/** Who a group message goes to: the members it @mentions, else the member whose message it replies to. */
export function addressedByReply(mentioned: readonly BotRecord[], message: Pick<BotMessageRecord, "replyTo">, members: readonly BotRecord[]): BotRecord[] {
  if (mentioned.length > 0) return [...mentioned];
  const botId = message.replyTo?.sender === "bot" ? message.replyTo.botId : undefined;
  const member = botId ? members.find((bot) => bot.id === botId) : undefined;
  return member ? [member] : [];
}

/** The quote as the Bot reads it in the chat history, before the user's own words. */
export function replyQuoteLine(replyTo: BotMessageReplyTo | undefined, nameOf: (botId: string) => string | undefined, language?: Language): string {
  if (!replyTo) return "";
  const english = language === "en";
  const who = replyTo.sender === "me" ? english ? "the user" : "用户自己"
    : replyTo.sender === "system" ? english ? "ELO" : "Moshi" : nameOf(replyTo.botId ?? "") ?? "Bot";
  if (english) {
    const excerpt = replyTo.excerpt === "（无文字）" ? "(no text)" : replyTo.excerpt;
    return `(Replying to ${who}: "${excerpt}")\n`;
  }
  return `（回复 ${who} 的消息：「${replyTo.excerpt}」）\n`;
}
