import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { detectDefaultLanguage, LanguageStore } from "./language-store";

describe("detectDefaultLanguage", () => {
  it.each(["zh", "zh-CN", "zh-Hans", "zh_CN", "ZH-tw"])("maps %s to Chinese", (locale) => {
    expect(detectDefaultLanguage(locale)).toBe("zh-CN");
  });

  it.each([undefined, "", "en-US", "ja-JP", "fr-FR"])("defaults %s to English", (locale) => {
    expect(detectDefaultLanguage(locale)).toBe("en");
  });
});

describe("LanguageStore", () => {
  let directory: string;

  beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "elo-language-")); });
  afterEach(() => { rmSync(directory, { recursive: true, force: true }); });

  it("uses the OS locale before a preference has been written", () => {
    const store = new LanguageStore(directory);
    expect(store.load("zh-Hans")).toBe("zh-CN");
    expect(store.load("en-GB")).toBe("en");
    expect(readdirSync(directory)).toEqual([]);
  });

  it("creates the profile directory and keeps the latest selection across restarts", () => {
    const profile = join(directory, "new-profile");
    const store = new LanguageStore(profile);
    store.save("en");
    expect(new LanguageStore(profile).load("zh-CN")).toBe("en");
    store.save("zh-CN");
    expect(new LanguageStore(profile).load("en-US")).toBe("zh-CN");
    expect(JSON.parse(readFileSync(join(profile, "language.json"), "utf8"))).toEqual({ language: "zh-CN" });
    expect(readdirSync(profile)).toEqual(["language.json"]);
  });

  it.each(["{", "null", "[]", '{"language":"fr"}', '{"language":42}', "{}"])(
    "uses the OS locale for invalid data %s",
    (data) => {
      writeFileSync(join(directory, "language.json"), data);
      const store = new LanguageStore(directory);
      expect(store.load("zh-CN")).toBe("zh-CN");
      expect(store.load()).toBe("en");
    },
  );

  it("cleans the temporary file if the preference cannot be replaced and can save on retry", () => {
    const path = join(directory, "language.json");
    mkdirSync(path);
    const store = new LanguageStore(directory);
    expect(() => store.save("zh-CN")).toThrow();
    expect(readdirSync(directory)).toEqual(["language.json"]);
    rmSync(path, { recursive: true });
    store.save("zh-CN");
    expect(store.load("en")).toBe("zh-CN");
  });
});
