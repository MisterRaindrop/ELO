import type { Language } from "../../shared/contracts";
import type { DailyChatAdapterTurn } from "../../shared/daily-chat";

export type LocalizedDailyChatTurn = DailyChatAdapterTurn & { language?: Language };

const replyLanguage: Record<Language, string> = {
  en: "Reply in the user's language. If it is unclear, reply in English.",
  "zh-CN": "请使用用户的语言回复。如果无法确定，请用简体中文回复。",
};

export function dailyChatReplyLanguage(language?: Language): string | undefined {
  return language ? replyLanguage[language] : undefined;
}
