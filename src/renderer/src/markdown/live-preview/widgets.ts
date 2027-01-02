import { StateEffect } from "@codemirror/state";
import { WidgetType, type EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import katex from "katex";
import "katex/dist/katex.min.css";
import { documentParser } from "../headings";
import { codeElement } from "./code";
import { linkAttributes } from "./links";
import {
  assetImage, button, copyButton, diagramCard, element, mediaBlock, type PreviewContext, type WidgetContext,
} from "./media";

export const setFocus = StateEffect.define<boolean>();

export type WidgetKind = "code" | "mermaid" | "display" | "formula" | "table" | "image" | "html" | "task" | "frontmatter" | "rule" | "bullet" | "callout";

function formula(source: string, displayMode: boolean): HTMLElement {
  const node = element(displayMode ? "div" : "span", "md-math");
  const size = displayMode ? 2 : 1;
  try {
    katex.render(source.slice(size, -size).trim(), node, { displayMode, trust: false, throwOnError: true, maxSize: 20, maxExpand: 500 });
  } catch {
    node.classList.add("md-fallback");
    node.textContent = source;
  }
  return node;
}

function cellContents(parent: HTMLElement, node: SyntaxNode, source: string, ctx: WidgetContext) {
  let pos = node.from;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    parent.append(source.slice(pos, child.from));
    pos = child.to;
    const raw = source.slice(child.from, child.to);
    if (child.name === "InlineMath") parent.append(formula(raw, false));
    else if (child.name === "Image") {
      const image = imageParts(child, raw);
      if (image) parent.append(assetImage(image.src, image.alt, ctx));
    } else if (child.name === "Escape") parent.append(raw.slice(1));
    else if (child.name === "LinkMark" && raw === "]") return;
    else if (!child.name.endsWith("Mark")) {
      const span = element("span", "md-" + child.name);
      const url = child.name === "Link" && child.getChild("URL");
      if (url) {
        const attributes = linkAttributes(source.slice(url.from, url.to), ctx);
        for (const [key, value] of Object.entries(attributes)) span.setAttribute(key, value);
      }
      cellContents(span, child, source, ctx);
      parent.append(span);
    }
  }
  parent.append(source.slice(pos, node.to));
}

function table(source: string, ctx: WidgetContext): HTMLElement {
  const wrap = element("div", "md-table");
  const node = documentParser.parse(source).topNode.getChild("Table");
  if (!node) return element("pre", "md-fallback", source);
  const delimiter = node.getChild("TableDelimiter")!;
  const align = source.slice(delimiter.from, delimiter.to).trim().replace(/^\||\|$/gu, "").split("|").map(column => {
    const spec = column.trim();
    return spec.endsWith(":") ? spec.startsWith(":") ? "center" : "right" : "left";
  });
  const grid = element("table");
  const thead = grid.createTHead(), tbody = grid.createTBody();
  for (let row = node.firstChild; row; row = row.nextSibling) {
    if (row.name === "TableDelimiter") continue;
    const header = row.name === "TableHeader";
    const tr = (header ? thead : tbody).insertRow();
    let col = 0;
    const cells = Array.from(align, (alignment) => {
      const cell = element(header ? "th" : "td");
      cell.style.textAlign = alignment;
      tr.append(cell);
      return cell;
    });
    for (let cell = row.firstChild; cell; cell = cell.nextSibling) {
      if (cell.name === "TableDelimiter") {
        if (cell.from !== row.from) col++;
      } else if (cells[col]) cellContents(cells[col], cell, source, ctx);
    }
  }
  wrap.append(grid);
  return wrap;
}

export function imageParts(node: SyntaxNode, source: string) {
  const url = node.getChild("URL");
  const marks = node.getChildren("LinkMark");
  if (!url || marks.length < 2) return;
  const slice = (from: number, to: number) => source.slice(from - node.from, to - node.from);
  return { src: slice(url.from, url.to).replace(/^<|>$/gu, "").replace(/\\([()])/gu, "$1"), alt: slice(marks[0].to, marks[1].from) };
}

const callouts = {
  NOTE: ["说明", "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M12 11v5m0-9v.5"],
  TIP: ["提示", "M9 17c0-4-4-4-4-9a7 7 0 0 1 14 0c0 5-4 5-4 9H9Zm1 4h4"],
  IMPORTANT: ["重要", "M5 3h14a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2h-8l-6 4v-4H3V5a2 2 0 0 1 2-2Zm7 4v4m0 3v.3"],
  WARNING: ["警告", "M10.3 4a2 2 0 0 1 3.4 0l8 14a2 2 0 0 1-1.7 3H4a2 2 0 0 1-1.7-3ZM12 9v5m0 3v.3"],
  CAUTION: ["当心", "M8 2h8l6 6v8l-6 6H8l-6-6V8ZM12 7v6m0 4v.3"],
};

function calloutLabel(kind: string, ctx: WidgetContext) {
  const [zh, path] = callouts[kind as keyof typeof callouts];
  const label = element("span", "md-callout-label");
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const icon = document.createElementNS(svg.namespaceURI, "path");
  icon.setAttribute("d", path);
  svg.append(icon);
  label.append(svg);
  if (ctx.language === "zh-CN") label.append(zh, element("small", "", kind));
  else label.append(kind);
  label.onmousedown = event => event.preventDefault();
  label.onclick = ctx.edit;
  return label;
}

function render(kind: WidgetKind, source: string, info: string, ctx: WidgetContext): HTMLElement {
  const { t, edit } = ctx;
  switch (kind) {
    case "bullet": {
      const bullet = element("span", "md-bullet", source);
      bullet.onmousedown = event => event.preventDefault();
      bullet.onclick = edit;
      return bullet;
    }
    case "callout": return calloutLabel(source, ctx);
    case "task": {
      const box = element("input", "md-task");
      box.type = "checkbox";
      box.checked = source.toLowerCase() === "[x]";
      box.setAttribute("aria-label", t("切换任务", "Toggle task"));
      box.onmousedown = e => e.preventDefault();
      box.onclick = e => {
        e.stopPropagation();
        const view = ctx.view;
        const from = view.posAtDOM(box);
        if (view.state.sliceDoc(from, from + 3) !== source) return;
        view.dispatch({ changes: { from: from + 1, to: from + 2, insert: box.checked ? "x" : " " }, userEvent: "input.task" });
      };
      return box;
    }
    case "display": return formula(source, true);
    case "formula": return formula(source, false);
    case "rule": return element("hr", "md-rule");
    case "image": return assetImage(source, info, ctx);
    case "html": return mediaBlock(source, ctx);
    case "table": return table(source, ctx);
    case "mermaid": return diagramCard(source, ctx);
    case "frontmatter": {
      const card = element("details", "md-frontmatter");
      const summary = element("summary", "", "YAML · Frontmatter");
      summary.append(button(t("编辑", "Edit"), edit));
      card.append(summary, element("pre", "", source.split("\n").slice(1, -1).join("\n")));
      card.ontoggle = () => { if (!ctx.signal.aborted) ctx.view.requestMeasure(); };
      return card;
    }
    case "code": {
      const card = element("div", "md-code-card");
      const header = element("div", "md-code-header");
      const pre = element("pre");
      const tools = element("div", "md-code-tools");
      tools.append(copyButton(source, ctx), button(t("编辑", "Edit"), edit));
      header.append(element("span", "md-language", info || "text"), tools);
      pre.append(codeElement(source, info, ctx.view.state.doc));
      card.append(header, pre);
      return card;
    }
  }
}

const lifetimes = new WeakMap<HTMLElement, AbortController>();

export class RichWidget extends WidgetType {
  constructor(readonly kind: WidgetKind, readonly source: string, readonly info: string, readonly context: PreviewContext, readonly block: boolean) {
    super();
  }
  eq(other: RichWidget): boolean {
    return this.kind === other.kind && this.block === other.block && this.source === other.source && this.info === other.info && this.context === other.context;
  }
  get estimatedHeight(): number {
    if (this.kind === "mermaid") return 210;
    if (this.kind === "image") return 120;
    if (this.kind === "code" || this.kind === "table") {
      const lines = this.source.split("\n").length;
      return this.kind === "code" ? 63 + lines * 22.275 : 43 * (lines - 1) + 16;
    }
    return -1;
  }
  toDOM(view: EditorView): HTMLElement {
    const lifetime = new AbortController();
    const edit = (offset = 0) => {
      if (lifetime.signal.aborted) return;
      const from = view.posAtDOM(root);
      const line = view.state.doc.lineAt(from);
      const fenced = (this.kind === "code" || this.kind === "mermaid") && /^(?:`{3,}|~{3,})/u.test(line.text.trimStart());
      const start = fenced && line.number < view.state.doc.lines ? line.to + 1 : from;
      const anchor = Math.min(start + offset, view.state.doc.length);
      view.focus();
      view.dispatch({ effects: setFocus.of(true), selection: { anchor }, scrollIntoView: true, userEvent: "select.pointer" });
    };
    const body = render(this.kind, this.source, this.info, { ...this.context, edit: () => edit(), view, signal: lifetime.signal });
    // Vertical whitespace belongs inside the measured widget. Collapsing
    // margins outside a CM block make the scroll height drift on long files.
    const root = this.block && this.kind !== "mermaid" ? element("div", "md-block") : body;
    if (root !== body) root.append(body);
    if (this.kind === "image" && this.block) {
      root.classList.add("md-figure");
      if (this.info) root.append(element("span", "md-caption", this.info));
    }
    lifetimes.set(root, lifetime);
    if (["table", "code", "formula", "display", "rule"].includes(this.kind)) {
      root.onclick = e => {
        const selection = window.getSelection();
        if ((e.target as Element).closest("button, img") ||
            (selection && !selection.isCollapsed && root.contains(selection.anchorNode))) return;
        const code = (e.target as Element).closest("code");
        const point = code && this.kind === "code" && document.caretPositionFromPoint?.(e.clientX, e.clientY);
        if (code && point && code.contains(point.offsetNode)) {
          const range = document.createRange();
          range.selectNodeContents(code);
          range.setEnd(point.offsetNode, point.offset);
          edit(range.toString().length);
        } else edit();
      };
    }
    return root;
  }
  destroy(dom: HTMLElement): void {
    lifetimes.get(dom)?.abort();
    lifetimes.delete(dom);
  }
}
