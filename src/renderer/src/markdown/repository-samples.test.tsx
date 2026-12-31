// @vitest-environment jsdom
import "../testing/codemirror-dom";
import "@testing-library/jest-dom/vitest";
import { readFileSync } from "node:fs";
import { forceParsing } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MarkdownDocumentView } from "./MarkdownDocumentView";
import { previewField } from "./live-preview/decorations";
import { RichWidget, type WidgetKind } from "./live-preview/widgets";
import { cachedDiagram, renderDiagram } from "./mermaid-renderer";
import { mockClient } from "./test-client";

const materialized = new Map<HTMLElement, RichWidget>();
// CM virtualizes long documents. Mount off-screen widgets from the real editor
// field explicitly, without pretending jsdom has a scrollable viewport.
function widgets(view: EditorView, kind: WidgetKind) {
  const result: RichWidget[] = [];
  view.state.field(previewField).decorations.between(0, view.state.doc.length, (_from, _to, deco) => {
    const widget = deco.spec.widget;
    if (widget instanceof RichWidget && widget.kind === kind) result.push(widget);
  });
  return result;
}
function mount(widget: RichWidget, view: EditorView) {
  const node = widget.toDOM(view);
  materialized.set(node, widget);
  return node;
}
async function sample(filePath: string) {
  const content = readFileSync(filePath, "utf8");
  const { client } = mockClient(content);
  const props = { client, hostId: "repo", filePath: "/" + filePath, workspaceRoot: "/", language: "zh-CN" as const };
  const app = render(<MarkdownDocumentView {...props} colorScheme="dark" />);
  const view = EditorView.findFromDOM(await screen.findByRole("textbox", { name: "Markdown 编辑器" }))!;
  act(() => { forceParsing(view, view.state.doc.length, 1000); });
  const theme = (colorScheme: "dark" | "light") => app.rerender(<MarkdownDocumentView {...props} colorScheme={colorScheme} />);
  return { content, view, client, theme };
}

afterEach(() => {
  for (const [node, widget] of materialized) widget.destroy(node);
  materialized.clear();
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("renders the Chinese README's centered local media, theme sources, details, NOTE and GFM tables", async () => {
  let index = 0;
  vi.stubGlobal("URL", Object.assign(class extends URL {}, {
    createObjectURL: () => "blob:image-" + ++index, revokeObjectURL: vi.fn(),
  }));
  const { view, client, theme } = await sample("README.zh-CN.md");
  const html = () => widgets(view, "html").map(widget => mount(widget, view));
  const dark = html();
  expect(dark).toHaveLength(7);
  const media = (name: string) => dark.find(node => node.querySelector('img[alt*="' + name + '"]'));
  await waitFor(() => expect(media("面向编程 Agent")).toBeDefined());
  expect(media("面向编程 Agent")!.querySelector("p")).toHaveClass("md-centered");
  expect(media("多主机 Agent")).toBeDefined();
  expect(media("分层系统架构图")).toBeDefined();
  expect(dark.every(node => !node.querySelector("[srcset], [src]:not([src^='blob:']), [onerror], script"))).toBe(true);
  const requested = () => client.asset.mock.calls.map(([request]) => request.src);
  expect(requested()).toContain("docs/assets/preview-dark.png");
  expect(requested()).not.toContain("docs/assets/preview-light.png");
  expect(requested().every(path => path.startsWith("docs/assets/"))).toBe(true);
  const details = dark.find(block => block.querySelector("details"))!.querySelector("details")!;
  expect(details.open).toBe(false);
  fireEvent.click(details.querySelector("summary")!);
  expect(details.open).toBe(true);
  expect(view.contentDOM.querySelector(".md-callout-label")).toHaveTextContent("NOTE");
  const tables = widgets(view, "table").map(widget => mount(widget, view));
  expect(tables).toHaveLength(2);
  expect(tables[0].querySelectorAll("th")).toHaveLength(3);
  expect(tables[0].querySelectorAll("tbody tr")).toHaveLength(6);
  expect(tables[0].querySelector("tbody .md-StrongEmphasis")).toHaveTextContent("多 Agent 工作台");
  expect(tables[1].querySelector("tbody")).toHaveTextContent("src/main/");
  theme("light");
  const light = html();
  await waitFor(() => expect(light.some(block => block.querySelector('img[alt*="多主机 Agent"]'))).toBe(true));
  expect(requested()).toContain("docs/assets/preview-light.png");
  expect(requested().filter(src => src === "docs/assets/elo-hero.svg")).toHaveLength(1);
  const badges = light.find(block => block.querySelector(".md-domain"))!;
  expect(badges.querySelectorAll(".md-domain")).toHaveLength(1);
  expect(badges.querySelector(".md-domain")).toHaveTextContent("img.shields.io");
  const load = badges.querySelector("p button")!;
  expect(load).toHaveTextContent("加载 7 张图片");
  expect(requested().every(path => path.startsWith("docs/assets/"))).toBe(true);
  fireEvent.click(load);
  const allowed = client.asset.mock.calls.filter(([request]) => request.allowRemote);
  expect(allowed).toHaveLength(7);
  expect(allowed.every(([request]) => new URL(request.src).hostname === "img.shields.io")).toBe(true);
});

it("keeps the six shell comments out of crates' outline and copies both highlighted source blocks exactly", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText } }));
  const { view, content } = await sample("crates/README.md");
  fireEvent.click(screen.getByRole("button", { name: "大纲" }));
  await waitFor(() => expect(document.querySelectorAll(".md-outline-item")).toHaveLength(10));
  expect(document.querySelector(".md-outline")).not.toHaveTextContent(/Build the entire|Run unit|Cross-compile/u);
  const blocks = widgets(view, "code");
  expect(blocks).toHaveLength(2);
  const lines = content.split("\n");
  for (const [index, block] of blocks.entries()) {
    const expected = index ? lines.slice(81, 89).join("\n") : lines.slice(67, 76).join("\n");
    const card = mount(block, view);
    expect(card.querySelectorAll(".hljs-comment")).toHaveLength(3);
    expect(card.querySelector("code")?.textContent).toBe(expected);
    fireEvent.click(card.querySelector("button")!);
    expect(writeText).toHaveBeenLastCalledWith(expected);
  }
});

it("parses all 53 headings and renders only intersecting RFC diagrams, caching each theme separately", async () => {
  const visible = new Map<Element, () => void>();
  vi.stubGlobal("IntersectionObserver", class {
    constructor(readonly callback: IntersectionObserverCallback) {}
    target?: Element;
    observe(node: Element) {
      this.target = node;
      visible.set(node, () => this.callback([{ target: node, isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver));
    }
    disconnect() { if (this.target) visible.delete(this.target); }
  });
  // Supply only layout measurements missing in jsdom. Use Mermaid's actual parser,
  // diagram renderers, SVG serialization and the same queue as Voice.
  const measure = () => new DOMRect(0, 0, 80, 20);
  const methods = { getBBox: measure, getComputedTextLength: () => 80, getTotalLength: () => 80 };
  const originals = Object.getOwnPropertyDescriptors(SVGElement.prototype);
  Object.assign(SVGElement.prototype, methods);
  try {
    const { view, theme } = await sample("docs/rfcs/0004-bot-runtime-architecture-redesign.md");
    fireEvent.click(screen.getByRole("button", { name: "大纲" }));
    await waitFor(() => expect(document.querySelectorAll(".md-outline-item")).toHaveLength(53));
    const blocks = widgets(view, "mermaid");
    expect(blocks).toHaveLength(9);
    const source = blocks[0].source;
    const first = mount(blocks[0], view);
    expect(cachedDiagram(source)).toBeUndefined();
    expect(first.querySelector("img")).toBeNull();
    visible.get(first)!();
    const dark = await renderDiagram(source, "dark");
    await waitFor(() => expect(first.querySelector("img")?.src).toBe(dark.url));
    expect(cachedDiagram(blocks[1].source)).toBeUndefined();
    for (const block of blocks.slice(1)) {
      const node = mount(block, view);
      visible.get(node)!();
      await renderDiagram(block.source, "dark");
      expect(node.querySelector("img")).toBeTruthy();
    }
    theme("light");
    for (const block of widgets(view, "mermaid")) {
      const node = mount(block, view);
      expect(cachedDiagram(block.source, "light")).toBeUndefined();
      visible.get(node)!();
      const light = await renderDiagram(block.source, "light");
      expect(node.querySelector("img")?.src).toBe(light.url);
      expect(cachedDiagram(block.source, "dark")).toBeDefined();
      expect(cachedDiagram(block.source, "light")).toBe(light);
    }
    expect(await renderDiagram(source, "dark")).toBe(dark);
  } finally {
    for (const name of Object.keys(methods)) {
      if (originals[name]) Object.defineProperty(SVGElement.prototype, name, originals[name]);
      else Reflect.deleteProperty(SVGElement.prototype, name);
    }
  }
}, 30_000);
