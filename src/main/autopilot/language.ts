import type { Language } from "../../shared/contracts";

export interface AutopilotLanguageOptions {
  language?: Language;
  getLanguage?: () => Language | undefined;
}

/** Existing Chinese copy defaults to Chinese for callers that have no language preference. */
export function localized(language: Language | undefined, english: string, chinese: string): string {
  return language === "en" ? english : chinese;
}
