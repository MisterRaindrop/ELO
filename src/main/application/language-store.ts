import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Language } from "../../shared/contracts";

export function detectDefaultLanguage(osLocale?: string): Language {
  return osLocale?.toLowerCase().startsWith("zh") ? "zh-CN" : "en";
}

export class LanguageStore {
  private readonly path: string;

  constructor(private readonly dataDirectory: string) {
    this.path = join(dataDirectory, "language.json");
  }

  load(osLocale?: string): Language {
    try {
      const saved = JSON.parse(readFileSync(this.path, "utf8")) as { language?: unknown } | null;
      if (saved?.language === "en" || saved?.language === "zh-CN") return saved.language;
    } catch {
      // Missing, unreadable, or corrupt preferences use the system locale.
    }
    return detectDefaultLanguage(osLocale);
  }

  save(language: Language): void {
    mkdirSync(this.dataDirectory, { recursive: true });
    const stagingDirectory = mkdtempSync(join(this.dataDirectory, ".language-"));
    const temporaryPath = join(stagingDirectory, "language.json");
    try {
      writeFileSync(temporaryPath, `${JSON.stringify({ language })}\n`, { mode: 0o600 });
      renameSync(temporaryPath, this.path);
    } finally {
      rmSync(stagingDirectory, { recursive: true, force: true });
    }
  }
}
