import type { Text } from "@codemirror/state";

export interface ReadingStats {
  words: number;
  characters: number;
  lines: number;
  minutes: number;
}

interface Counts { cjk: number; other: number; characters: number }
const counts = new WeakMap<Text, Counts>();

// CM shares entire branches of its line tree between revisions. A keystroke
// only invalidates the edited leaves and their ancestors.
function* count(text: Text, budget: { left: number }): Generator<void, Counts> {
  const cached = counts.get(text);
  if (cached) return cached;
  let cjk = 0, other = 0, characters = 0;
  if (text.children) {
    for (const child of text.children) {
      const part = yield* count(child, budget);
      cjk += part.cjk;
      other += part.other;
      characters += part.characters;
    }
  } else {
    for (const line of text.iterLines()) {
      let inWord = false;
      for (const char of line) {
        if (--budget.left === 0) {
          budget.left = 8192;
          yield;
        }
        characters++;
        if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(char)) {
          cjk++;
          inWord = false;
        } else if (/[\p{L}\p{N}]/u.test(char)) {
          if (!inWord) other++;
          inWord = true;
        } else if (!/['’\p{M}]/u.test(char)) inWord = false;
      }
    }
  }
  const result = { cjk, other, characters };
  counts.set(text, result);
  return result;
}

// Yield even inside a single enormous line. A superseding edit can discard
// the iterator, and already counted subtrees remain available to its successor.
export function* readingStats(text: Text): Generator<void, ReadingStats> {
  const { cjk, other, characters } = yield* count(text, { left: 8192 });
  return { words: cjk + other, characters, lines: text.lines, minutes: Math.ceil(cjk / 300 + other / 220) };
}
