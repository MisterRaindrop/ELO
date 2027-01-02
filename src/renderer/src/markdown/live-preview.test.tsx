// @vitest-environment jsdom
import "../testing/codemirror-dom";
import { fireEvent, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { undo } from "@codemirror/commands";
import { MarkdownAssetCache } from "./asset-cache";
import { previewField, setFocus } from "./live-preview/decorations";
import { createMarkdownEditor, toggleMode } from "./live-preview/editor";
import { mediaBlock } from "./live-preview/media";

const sessions: ReturnType<typeof createMarkdownEditor>[] = [];
function mount(doc: string) {
  const parent = document.createElement("div");
  document.body.append(parent);
  const asset = vi.fn().mockRejectedValue(new Error("Missing"));
  const context = {
    assets: new MarkdownAssetCache({ asset }, { hostId: "a", filePath: "/test.md" }),
    theme: "light" as const, language: "en" as const, t: (_zh: string, en: string) => en, expand: vi.fn(),
  };
  const options = { parent, doc, active: true, context, onOutline: vi.fn(), onScroll: vi.fn(),
    onComposing: vi.fn(), onMode: vi.fn(), edit: vi.fn(), save: vi.fn() };
  const session = createMarkdownEditor(options);
  sessions.push(session);
  const { view } = session;
  const select = (anchor: number, head = anchor) => view.dispatch({ selection: { anchor, head }, effects: setFocus.of(true) });
  return { view, select, parent, context, options, asset };
}

afterEach(() => {
  for (const session of sessions.splice(0)) session.destroy();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

it("folds inline syntax, reveals the touched span and leaves adjacent spans rendered", () => {
  const doc = "# Title\n\n**bold** *text* ~~gone~~ `const` [link](https://example.org)\n\nlast";
  const { view, select } = mount(doc);
  const body = view.contentDOM;
  expect(body.querySelector(".md-heading")?.textContent).toBe("Title");
  expect(body.textContent).toContain("bold text gone const link");
  expect(body.textContent).not.toContain("https");
  select(2);
  expect(body.textContent).toContain("# Title");
  select(doc.indexOf("bold"));
  expect(body.textContent).toContain("**bold** text gone");
  select(doc.indexOf("text"), doc.indexOf("link") + 1);
  expect(body.textContent).toContain("*text* ~~gone~~ `const` [link](https://example.org)");
  select(doc.length);
  expect(body.textContent).not.toContain("**");
  expect(view.state.doc.toString()).toBe(doc);
});

it("locks active markup during composition, including a changed selection, and restores it on end", async () => {
  const { view, select, options } = mount("**中文**\n\n下一行");
  select(3);
  fireEvent.compositionStart(view.contentDOM);
  view.dispatch({ changes: { from: 3, insert: "華" } });
  select(view.state.doc.length);
  toggleMode(view);
  expect(view.contentDOM.textContent).toContain("**中華文**");
  expect(view.state.field(previewField).locked).toBe(true);
  fireEvent.compositionEnd(view.contentDOM);
  await waitFor(() => expect(view.state.field(previewField).locked).toBe(false));
  expect(view.contentDOM.textContent).not.toContain("**");
  expect(options.onComposing.mock.calls).toEqual([[true], [false]]);
  expect(view.state.doc.toString()).toBe("**中華文**\n\n下一行");
});

it("uses a single editor, preserving cursor, history and scroll across command-slash", () => {
  const { view, select, options } = mount("# Heading\n\nbody");
  const dom = view.contentDOM;
  view.dispatch({ changes: { from: view.state.doc.length, insert: "!" } });
  select(12);
  view.scrollDOM.scrollTop = 37;
  fireEvent.keyDown(dom, { key: "/", metaKey: true });
  expect(options.onMode).toHaveBeenLastCalledWith("source");
  expect(view.contentDOM).toBe(dom);
  expect(dom.textContent).toContain("# Heading");
  expect(view.scrollDOM.scrollTop).toBe(37);
  fireEvent.keyDown(dom, { key: "/", metaKey: true });
  expect(options.onMode).toHaveBeenLastCalledWith("live");
  expect(view.state.selection.main.head).toBe(12);
  expect(undo(view)).toBe(true);
  expect(view.state.doc.toString()).toBe("# Heading\n\nbody");
});

it("edits exactly one task character even after earlier content shifts", () => {
  const { parent, view } = mount("- [ ] one\n- [x] two\n- [ ] three");
  view.dispatch({ changes: { from: 0, insert: "intro\n\n" } });
  fireEvent.click(parent.querySelectorAll(".md-task")[1]);
  expect(view.state.doc.toString()).toBe("intro\n\n- [ ] one\n- [ ] two\n- [ ] three");
  fireEvent.click(parent.querySelectorAll(".md-task")[2]);
  expect(view.state.doc.toString()).toBe("intro\n\n- [ ] one\n- [ ] two\n- [x] three");
});

it("renders frontmatter, callouts, syntax highlighting, tables, rules and both math forms", () => {
  const doc = "---\ntitle: docs\n---\n\n> [!NOTE]\n> Tip\n\n```ts\nconst n = 1\n```\n\nx|y\n:--|--:\n1|`2`\n\n---\n\n$x^2$\n\n$$\ny^2\n$$\n\nend";
  const { parent, view, select } = mount(doc);
  expect(parent.querySelector(".md-frontmatter")?.hasAttribute("open")).toBe(false);
  expect(parent.querySelector(".md-note .md-callout-label")?.textContent).toBe("NOTE");
  expect(parent.querySelector(".md-code-card .hljs-keyword")?.textContent).toBe("const");
  expect(parent.querySelector(".md-table td:last-child")?.getAttribute("style")).toContain("right");
  expect(parent.querySelector(".md-table .md-InlineCode")?.textContent).toBe("2");
  expect(parent.querySelector(".md-rule")).toBeTruthy();
  expect(parent.querySelectorAll(".katex")).toHaveLength(2);
  select(doc.indexOf("n = "));
  expect(parent.querySelector(".md-code-card")).toBeNull();
  expect(view.contentDOM.textContent).toContain("```ts");
  select(doc.indexOf("1|"));
  expect(parent.querySelector("table")).toBeNull();
  select(doc.length);
  expect(parent.querySelector("table")).toBeTruthy();
  expect(parent.querySelector(".md-code-card")).toBeTruthy();
});

it("expands a code card on click and preserves malformed LaTeX as source", async () => {
  const { parent, view } = mount("before\n\n```js\nlet i\n```\n\n$\\invalid{$");
  expect(parent.querySelector(".md-fallback")?.textContent).toBe("$\\invalid{$");
  fireEvent.click(parent.querySelector(".md-code-card pre")!);
  await waitFor(() => expect(parent.querySelector(".md-code-card")).toBeNull());
  expect(view.state.doc.lineAt(view.state.selection.main.head).number).toBe(4);
});

it("allows inert details and picture, using only the matching scheme through the asset client", async () => {
  const { view, context, asset } = mount("");
  const source = '<details open><summary onclick="bad()">Photos</summary><script>run()</script><picture>' +
    '<source media="(prefers-color-scheme: dark)" srcset="dark.jpg"><source media="(prefers-color-scheme: light)" srcset="light.jpg">' +
    '<img src="other.jpg" onerror="bad()"></picture><img src="https://example.com/p.png"></details>';
  const node = mediaBlock(source, { ...context, edit: vi.fn(), signal: new AbortController().signal, view });
  expect(node.querySelector("summary")?.textContent).toBe("Photos");
  expect(node.querySelector("script, [onclick], [onerror], [src], [srcset]")).toBeNull();
  expect(asset).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ src: "light.jpg", allowRemote: false }));
  expect(node.textContent).toContain("Allow domain");
  await waitFor(() => expect(node.textContent).toContain("Retry"));
});

it.each([["- abc", "- "], ["* abc", "* "], ["1. abc", "2. "], ["- [x] abc", "- [ ] "]])("continues %s and exits an empty item", (input, prefix) => {
  const { view, select } = mount(input);
  select(input.length);
  fireEvent.keyDown(view.contentDOM, { key: "Enter", keyCode: 13 });
  expect(view.state.doc.toString()).toBe(input + "\n" + prefix);
  fireEvent.keyDown(view.contentDOM, { key: "Enter", keyCode: 13 });
  expect(view.state.doc.toString().trimEnd()).toBe(input);
});

it("formats selections, changes heading levels and handles nested indentation", () => {
  const { view, select } = mount("word");
  view.focus();
  select(0, 4);
  const press = (key: string) => fireEvent.keyDown(view.contentDOM, { key, metaKey: true });
  press("b");
  expect(view.state.doc.toString()).toBe("**word**");
  press("i");
  expect(view.state.doc.toString()).toBe("***word***");
  press("e");
  press("k");
  expect(view.state.doc.toString()).toContain("[word](url)");
  press("5");
  expect(view.state.doc.toString()).toMatch(/^##### /u);
  fireEvent.keyDown(view.contentDOM, { key: "Tab", keyCode: 9 });
  expect(view.state.doc.toString()).toMatch(/^  ##### /u);
  fireEvent.keyDown(view.contentDOM, { key: "Tab", keyCode: 9, shiftKey: true });
  expect(view.state.doc.toString()).toMatch(/^##### /u);
});

it("mounts whitelisted HTML through the editor grammar, including multiline details", async () => {
  const source = '<img src="a.png" onclick="alert(1)">\n\n<details>\n<summary>more</summary>\n\nbody\n\n</details>\n\n' +
    '<picture>\n<source media="(prefers-color-scheme:light)" srcset="day.webp"><img src="night.webp">\n</picture>\n\n# After';
  const { parent, asset } = mount(source);
  expect(parent.querySelector("details summary")?.textContent).toBe("more");
  expect(parent.querySelector(".md-heading")?.textContent).toBe("After");
  expect(parent.querySelector("img[onclick]")).toBeNull();
  await waitFor(() => expect(asset.mock.calls.map(([req]) => req.src)).toEqual(["a.png", "day.webp"]));
});

it("leaves the remaining blocks rendered after editing and recomputes structural changes", () => {
  const content = "# Start\n\n**first**\n\n```py\n# not a heading\n```\n\n# Last";
  const { view, parent, select } = mount(content);
  const card = parent.querySelector(".md-code-card");
  select(content.indexOf("first") + 1);
  view.dispatch(view.state.replaceSelection("x"));
  expect(parent.querySelector(".md-code-card")).toBe(card);
  expect(parent.querySelectorAll(".md-heading")).toHaveLength(2);
  const end = view.state.doc.toString().lastIndexOf("```");
  view.dispatch({ changes: { from: end, to: end + 3, insert: "" } });
  expect(parent.querySelectorAll(".md-heading")).toHaveLength(1);
});

it("preserves valid markup when typing ordinary text and blank lines in the RFC", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync("docs/rfcs/0004-bot-runtime-architecture-redesign.md", "utf8");
  const { view, options, select } = mount(source);
  await waitFor(() => expect(options.onOutline.mock.calls.at(-1)?.[0]).toHaveLength(53), { timeout: 4000 });
  select(view.state.doc.line(42).to);
  view.dispatch(view.state.replaceSelection("  \n"));
  expect(view.state.doc.lines).toBe(source.split("\n").length + 1);
  await waitFor(() => expect(options.onOutline.mock.calls.at(-1)?.[0].at(-1)?.line).toBe(1405), { timeout: 4000 });
});

it("keeps unrelated image domains separate and strips all active content in a centered paragraph", () => {
  const { view, context, asset } = mount("");
  const html = '<p align="center" style="background:red" onclick="bad()"><img src="https://a.example/a.png">' +
    '<img src="https://b.example/b.png"><img src="javascript:bad()" onerror="bad()"><script>bad()</script></p>';
  const block = mediaBlock(html, { ...context, edit: vi.fn(), signal: new AbortController().signal, view });
  expect(block.querySelector(".md-centered")).not.toBeNull();
  expect([...block.querySelectorAll(".md-domain")].map(node => node.textContent)).toEqual(["a.example", "b.example"]);
  expect(block.querySelector("[align], [style], [onclick], [onerror], [src], script")).toBeNull();
  expect(asset).not.toHaveBeenCalled();
});

it("keeps all inline styles on their content and reveals only subdued delimiters", () => {
  const doc = "# Heading\n\n**bold** *italic* ~~old~~ `code` [label](https://example.com)\n\n> Quote\n\nend";
  const { view, select } = mount(doc);
  const dom = view.contentDOM;
  const cases = [
    ["StrongEmphasis", "bold", "**bold**"], ["Emphasis", "italic", "*italic*"],
    ["Strikethrough", "old", "~~old~~"], ["InlineCode", "code", "`code`"],
    ["Link", "label", "[label](https://example.com)"],
  ];
  for (const [name, body, raw] of cases) {
    select(doc.indexOf(raw) + raw.indexOf(body) + 1);
    const node = dom.querySelector(".md-" + name)!;
    expect(node.textContent).toBe(body);
    expect(node.closest(".md-syntax")).toBeNull();
    expect(node.parentElement?.textContent).toContain(raw);
    expect([...dom.querySelectorAll(".md-syntax")].map(n => n.textContent).join("")).toBe(raw.replace(body, ""));
  }
  select(doc.indexOf("bold"), doc.indexOf("example"));
  for (const [name, body] of cases) expect(dom.querySelector(".md-" + name)?.textContent).toBe(body);
  select(2);
  expect(dom.querySelector(".md-h1 .md-syntax")?.textContent).toBe("# ");
  select(doc.indexOf("Quote"));
  expect(dom.querySelector(".md-quote .md-syntax")?.textContent).toBe("> ");
  select(doc.length);
  expect(dom.querySelector(".md-syntax")).toBeNull();
});

it("keeps a highlighted, continuous code card during typing and maps a click to its body", () => {
  const doc = "top\n\n```ts\nconst n = 17;\nlet value = 'ready';\n```\n\nend";
  const { parent, view, select } = mount(doc);
  const token = parent.querySelectorAll(".md-code-card .hljs-keyword")[1];
  Object.defineProperty(document, "caretPositionFromPoint", { configurable: true, value: () => ({
    offsetNode: token.firstChild, offset: 1,
  }) });
  try { fireEvent.click(token); } finally { Reflect.deleteProperty(document, "caretPositionFromPoint"); }
  expect(view.state.selection.main.head).toBe(doc.indexOf("let value") + 1);
  expect(parent.querySelectorAll(".md-raw-block")).toHaveLength(4);
  expect(parent.querySelector(".md-raw-start .md-syntax")?.textContent).toBe("```ts");
  expect(parent.querySelector(".md-raw-end .md-syntax")?.textContent).toBe("```");
  expect(parent.querySelector(".md-raw .hljs-keyword")?.textContent).toBe("const");
  expect(parent.querySelector(".md-raw .hljs-string")?.textContent).toBe("'ready'");
  const decor = view.state.field(previewField).decorations;
  select(doc.indexOf("17"), doc.indexOf("17") + 2);
  expect(view.state.field(previewField).decorations).toBe(decor);
  view.dispatch(view.state.replaceSelection("123"));
  expect(parent.querySelector(".md-raw .hljs-number")?.textContent).toBe("123");
  select(view.state.doc.length);
  expect(parent.querySelector(".md-code-card .hljs-number")?.textContent).toBe("123");
  expect(parent.querySelector(".md-raw")).toBeNull();
});

it("uses a Markdown highlighter only in source mode on the existing editor", () => {
  const { view } = mount("# One\n\n- **bold** `code`\n\n> [site](https://example.com)");
  const dom = view.contentDOM;
  toggleMode(view);
  for (const name of ["heading", "list", "strong", "quote", "code", "link", "marker"]) {
    expect(dom.querySelector(".md-src-" + name), name).toBeTruthy();
  }
  toggleMode(view);
  expect(view.contentDOM).toBe(dom);
  expect(dom.querySelector('[class*="md-src-"]')).toBeNull();
  expect(dom.querySelector(".md-StrongEmphasis")?.textContent).toBe("bold");
});

it("reserves hanging indents by depth and styles only the completed task's own text", () => {
  const doc = "- top\n  - nested\n    - deep\n- [x] done\n  second line\n  - child\n- [ ] open\n\n12. order";
  const { parent, view, select } = mount(doc);
  const items = [...parent.querySelectorAll<HTMLElement>(".md-list-item")];
  expect(items.slice(0, 3).map(n => n.dataset.depth)).toEqual(["0", "1", "2"]);
  expect(items.slice(0, 3).map(n => n.querySelector(".md-bullet")?.textContent)).toEqual(["•", "◦", "▪"]);
  const widths = items.map(n => parseInt(n.style.getPropertyValue("--md-indent"), 10));
  expect(widths[1]).toBeGreaterThan(widths[0]);
  expect(widths[2]).toBeGreaterThan(widths[1]);
  expect(parent.querySelector(".md-ordinal")?.textContent?.trim()).toBe("12.");
  expect(items[3].classList.contains("md-complete")).toBe(true);
  expect(parent.querySelector(".md-list-continuation .md-task-done")?.textContent).toBe("second line");
  expect(items[4].querySelector(".md-task-done")).toBeNull();
  fireEvent.click(items[3].querySelector(".md-task")!);
  expect(view.state.doc.toString()).toBe(doc.replace("[x]", "[ ]"));
  expect(parent.querySelector(".md-task-done")).toBeNull();
  select(doc.indexOf("nested"));
  expect(parent.querySelector(".md-list-source")?.textContent).toBe("  - ");
});

it.each(["NOTE", "TIP", "IMPORTANT", "WARNING", "CAUTION"])("joins the edges of a %s callout with an editable SVG label", kind => {
  const doc = "> [!" + kind + "]\n> one\n> two\n\n> single";
  const { parent, view } = mount(doc);
  const rows = parent.querySelectorAll(".md-callout");
  expect(rows).toHaveLength(3);
  expect(rows[0].classList.contains("md-quote-start")).toBe(true);
  expect(rows[1].matches(".md-quote-start,.md-quote-end")).toBe(false);
  expect(rows[2].classList.contains("md-quote-end")).toBe(true);
  expect(parent.querySelector(".md-quote-start.md-quote-end")?.textContent).toBe("single");
  fireEvent.click(rows[0].querySelector(".md-callout-label svg")!);
  expect(parent.querySelector(".md-callout")?.textContent).toBe("> [!" + kind + "]");
  expect(view.state.doc.toString()).toBe(doc);
});
