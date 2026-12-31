import { Text } from "@codemirror/state";
import { expect, it } from "vitest";
import { readingStats } from "./reading-stats";

function measure(doc: Text) {
  const job = readingStats(doc);
  let pauses = 0;
  for (;;) {
    const result = job.next();
    if (result.done) return { ...result.value, pauses };
    pauses++;
  }
}

it("counts Unicode characters and mixed-language words independently of line separators", () => {
  expect(measure(Text.of(["中文 hello", "don't stop 🌙"]))).toMatchObject({ words: 5, characters: 20, lines: 2, minutes: 1 });
});

it("yields inside a long line and reuses unchanged subtrees on later edits", () => {
  const single = Text.of(["word".repeat(50_000)]);
  const measured = measure(single);
  expect(measured.pauses).toBeGreaterThan(10);
  expect(measured.words).toBe(1);
  const doc = Text.of(Array.from({ length: 4000 }, () => "标题 and a few words"));
  const original = measure(doc);
  const edit = measure(doc.replace(1, 1, Text.of(["新"])));
  expect(edit.words).toBe(original.words + 1);
  expect(edit.pauses).toBeLessThan(original.pauses);
});
