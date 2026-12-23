import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkCatalogs } from "./check-i18n.mjs";

const script = fileURLToPath(new URL("./check-i18n.mjs", import.meta.url));

describe("i18n parity gate", () => {
  it("allows different plural categories and placeholder order", () => {
    const result = checkCatalogs({
      en: { "counts.tasks": "{owner} has {count, plural, one {# task} other {# tasks}}" },
      "zh-CN": { "counts.tasks": "{count, plural, other {# 个任务}}，所有者：{owner}" },
    });
    expect(result).toEqual({ keyCount: 1, localeCount: 2, errors: [] });
  });

  it("reports missing, orphaned, and invalid keys with their locales", () => {
    const { errors } = checkCatalogs({
      en: { "app.save": "Save", "app.close": "Close", "app.reset": "Reset" },
      "zh-CN": { "app.close": "{name", "app.reset": false, "app.other": "其他" },
    });
    expect(errors).toEqual([
      "zh-CN:app.save: missing key",
      "zh-CN:app.other: orphan key (absent from en)",
      expect.stringMatching(/^zh-CN:app\.close: invalid ICU pattern \(.*offset \d+\)$/u),
      "zh-CN:app.reset: expected a message string",
    ]);
  });

  it("validates English syntax and detects CJK text in English messages", () => {
    const { errors } = checkCatalogs({
      en: { "app.language.label": "Language 言語", "app.loading": "Loading }" },
      "zh-CN": { "app.language.label": "语言", "app.loading": "正在加载" },
    });
    expect(errors).toEqual([
      "en:app.language.label: English message contains CJK characters",
      expect.stringMatching(/^en:app\.loading: invalid ICU pattern/u),
    ]);
  });

  it("requires both supported locales to be present", () => {
    expect(checkCatalogs({ en: { "app.name": "ELO" } }).errors)
      .toContain("zh-CN: required locale catalog is missing");
    expect(checkCatalogs({ "zh-CN": { "app.name": "ELO" } }).errors)
      .toContain("en: required locale catalog is missing");
  });

  it("passes for the real catalogs and prints a summary", () => {
    const result = spawnSync(process.execPath, [script], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toMatch(/^\[check-i18n\] Checked [1-9]\d* keys across 2 locales$/u);
  });

  it("discovers additional locales and exits 1 for a nested placeholder typo", () => {
    const root = mkdtempSync(join(tmpdir(), "elo-check-i18n-"));
    try {
      const directory = join(root, "src", "shared", "i18n");
      mkdirSync(directory, { recursive: true });
      mkdirSync(join(root, "scripts"));
      const fixtureScript = join(root, "scripts", "check-i18n.mjs");
      copyFileSync(script, fixtureScript);
      copyFileSync(new URL("../src/shared/i18n/icu.ts", import.meta.url), join(directory, "icu.ts"));
      for (const locale of ["en", "zh-CN", "fr"]) {
        const name = locale === "fr" ? "coutn" : "count";
        writeFileSync(join(directory, `${locale}.ts`), `export default { "counts.tasks": "{mode, select, other {{${name}}}}" };\n`);
      }

      const result = spawnSync(process.execPath, [fixtureScript], { encoding: "utf8" });
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("[check-i18n] fr:counts.tasks: placeholder mismatch (expected {count}, {mode}, found {coutn}, {mode})");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
