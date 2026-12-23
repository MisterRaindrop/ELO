import { existsSync, realpathSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { extractPlaceholders, validateIcuPattern } from "../src/shared/i18n/icu.ts";

const CATALOG_DIRECTORY = fileURLToPath(new URL("../src/shared/i18n/", import.meta.url));
const LOCALE_FILE = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*\.ts$/u;
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}\u3000-\u303f]/u;

function checkMessages(locale, catalog, errors) {
  const placeholders = new Map();
  for (const [key, pattern] of Object.entries(catalog)) {
    const location = `${locale}:${key}`;
    if (typeof pattern !== "string") {
      errors.push(`${location}: expected a message string`);
      continue;
    }
    if (locale === "en" && CJK.test(pattern)) {
      errors.push(`${location}: English message contains CJK characters`);
    }
    const syntaxError = validateIcuPattern(pattern);
    if (syntaxError) {
      errors.push(`${location}: invalid ICU pattern (${syntaxError})`);
    } else {
      placeholders.set(key, extractPlaceholders(pattern));
    }
  }
  return placeholders;
}

function showPlaceholders(placeholders) {
  return [...placeholders].sort().map((name) => `{${name}}`).join(", ") || "none";
}

export function checkCatalogs(catalogs) {
  const errors = [];
  for (const locale of ["en", "zh-CN"]) {
    if (!Object.hasOwn(catalogs, locale)) errors.push(`${locale}: required locale catalog is missing`);
  }

  const english = catalogs.en ?? {};
  const keys = Object.keys(english);
  const englishPlaceholders = checkMessages("en", english, errors);
  for (const [locale, catalog] of Object.entries(catalogs)) {
    if (locale === "en") continue;
    for (const key of keys) {
      if (!Object.hasOwn(catalog, key)) errors.push(`${locale}:${key}: missing key`);
    }
    for (const key of Object.keys(catalog)) {
      if (!Object.hasOwn(english, key)) errors.push(`${locale}:${key}: orphan key (absent from en)`);
    }

    for (const [key, actual] of checkMessages(locale, catalog, errors)) {
      const expected = englishPlaceholders.get(key);
      if (expected && (expected.size !== actual.size || [...expected].some((name) => !actual.has(name)))) {
        errors.push(`${locale}:${key}: placeholder mismatch (expected ${showPlaceholders(expected)}, found ${showPlaceholders(actual)})`);
      }
    }
  }
  return { keyCount: keys.length, localeCount: Object.keys(catalogs).length, errors };
}

export async function checkI18n(directory = CATALOG_DIRECTORY) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile() && entry.name !== "icu.ts" && LOCALE_FILE.test(entry.name));
  const locales = await Promise.all(files.map(async ({ name }) => {
    const locale = name.slice(0, -3);
    // Node 24+, the repo's baseline, loads these erasable TypeScript modules directly.
    const { default: catalog } = await import(pathToFileURL(resolve(directory, name)).href);
    if (!catalog || typeof catalog !== "object" || Array.isArray(catalog)) {
      throw new Error(`${locale}: expected a default export containing the message catalog`);
    }
    return [locale, catalog];
  }));
  return checkCatalogs(Object.fromEntries(locales));
}

const entry = process.argv[1];
if (entry && existsSync(entry) && realpathSync(entry) === fileURLToPath(import.meta.url)) {
  try {
    const { keyCount, localeCount, errors } = await checkI18n();
    if (errors.length) {
      for (const error of errors) console.error(`[check-i18n] ${error}`);
      process.exitCode = 1;
    } else {
      console.log(`[check-i18n] Checked ${keyCount} keys across ${localeCount} locales`);
    }
  } catch (error) {
    console.error(`[check-i18n] ${error.message}`);
    process.exitCode = 1;
  }
}
