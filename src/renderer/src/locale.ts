import type { Language } from "../../shared/contracts";

export function activeLanguage(language?: Language): Language {
  if (language) return language;
  if (typeof document !== "undefined" && document.documentElement?.lang === "en") return "en";
  return "zh-CN";
}

export function localeTag(language?: Language): "en-US" | "zh-CN" {
  return activeLanguage(language) === "en" ? "en-US" : "zh-CN";
}
