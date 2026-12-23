import type { Language } from "../contracts";
import en, { type MessageKey } from "./en";
import { formatIcu, type IcuParams } from "./icu";
import zhCN from "./zh-CN";

const catalogs = { en, "zh-CN": zhCN } satisfies Record<Language, Record<MessageKey, string>>;

export function t(language: Language, key: MessageKey, params?: IcuParams): string {
  const locale = language === "zh-CN" ? "zh-CN" : "en";
  return formatIcu(catalogs[locale][key], locale, params);
}

export function createTranslator(language: Language) {
  return (key: MessageKey, params?: IcuParams): string => t(language, key, params);
}

export type RelativeCountUnit = "minutes" | "hours" | "days";

export function formatRelativeCount(language: Language, count: number, unit: RelativeCountUnit): string {
  return t(language, `counts.${unit}Ago`, { count });
}
