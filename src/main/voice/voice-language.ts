import type { Language } from "../../shared/contracts";
import { parseSpokenReply, spokenReplyInstructions, type DiscussionReply } from "../../shared/spoken-reply";

const englishSpokenReplyInstructions = `Reply in the user's language. Start with the answer, then explain the essential reason or next step in two to four conversational sentences. Preserve important caveats, negations, numbers and unverified details. Leave code, logs, and long explanations for the screen unless the user asks you to read them aloud.
Put a short, natural spoken version in <spoken_reply>...</spoken_reply>. Follow it with the complete answer for the screen, using Markdown and sources where useful.`;

export function voiceSpokenReplyInstructions(language: Language): string {
  return language === "en" ? englishSpokenReplyInstructions : spokenReplyInstructions;
}

export function parseVoiceSpokenReply(answer: string, language: Language): DiscussionReply {
  const reply = parseSpokenReply(answer);
  if (language === "en" && reply.speech === "完整结果已显示在屏幕上，但这次语音概要没有生成成功。你可以让我重新讲一下结论。") {
    return { ...reply, speech: "The full answer is on screen. I couldn't generate a spoken summary this time." };
  }
  return reply;
}
