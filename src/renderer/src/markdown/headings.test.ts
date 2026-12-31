import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { headingsForText } from "./headings";

it("reads the ten Rust workspace headings, excluding all six shell comments", () => {
  const heads = headingsForText(readFileSync("crates/README.md", "utf8"));
  expect(heads.map(h => h.line)).toEqual([1, 12, 16, 18, 25, 35, 47, 56, 63, 79]);
  expect(heads[0]).toMatchObject({ text: "ELO Rust Workspace (crates/)", level: 1 });
});

it("includes every RFC heading down to H4, at the original source line", () => {
  const heads = headingsForText(readFileSync("docs/rfcs/0004-bot-runtime-architecture-redesign.md", "utf8"));
  expect([1, 2, 3, 4].map(level => heads.filter(h => h.level === level).length)).toEqual([1, 15, 21, 16]);
  expect(heads.map(h => h.line)).toEqual([
    1, 24, 37, 39, 60, 103, 107, 122, 130, 137, 145, 160, 162, 171, 248, 343, 376, 378, 390, 392,
    407, 470, 567, 614, 803, 805, 807, 814, 826, 833, 884, 902, 904, 935, 945, 955, 979, 1028, 1111,
    1113, 1127, 1136, 1148, 1165, 1182, 1202, 1204, 1280, 1307, 1335, 1387, 1396, 1404,
  ]);
});

it("handles metadata, Setext, H5 and H6, formatting, Unicode and slug collisions", () => {
  const text = "---\n# ignored\ntitle: Hi\n---\n\n**Hello** [你好](https://ignored.test)\n===\n\n##### Hello 你好\n###### Hello 你好-1\n\n~~~\n# comment\n~~~\n\n$$\n# nope\n$$";
  expect(headingsForText(text)).toEqual([
    { level: 1, text: "Hello 你好", line: 6, slug: "hello-你好" },
    { level: 5, text: "Hello 你好", line: 9, slug: "hello-你好-1" },
    { level: 6, text: "Hello 你好-1", line: 10, slug: "hello-你好-1-1" },
  ]);
});
