import { defaultKeymap, history, historyKeymap, indentLess, indentMore } from "@codemirror/commands";
import { deleteMarkupBackward, insertNewlineContinueMarkupCommand, markdown } from "@codemirror/lang-markdown";
import { ensureSyntaxTree, HighlightStyle, indentUnit, syntaxHighlighting } from "@codemirror/language";
import { openSearchPanel, search, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState, Prec, Transaction, type Text } from "@codemirror/state";
import { drawSelection, EditorView, keymap } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { readingStats, type ReadingStats } from "../reading-stats";
import { installLinkClicks } from "./links";
import type { MarkdownMode, MarkdownTransfer } from "../document-controller";
import { headingsFromTree, markdownExtensions, type Heading } from "../headings";
import { highlightLine, livePreview, previewField, setFocus, setMode } from "./decorations";
import type { PreviewContext } from "./media";

const sourceHighlight = new Compartment();
const sourceStyle = syntaxHighlighting(HighlightStyle.define([
  { tag: tags.heading, class: "md-src-heading" },
  { tag: tags.strong, class: "md-src-strong" },
  { tag: tags.emphasis, class: "md-src-emphasis" },
  { tag: tags.strikethrough, class: "md-src-strike" },
  { tag: tags.list, class: "md-src-list" },
  { tag: tags.quote, class: "md-src-quote" },
  { tag: [tags.link, tags.url], class: "md-src-link" },
  { tag: [tags.monospace, tags.string], class: "md-src-code" },
  { tag: [tags.processingInstruction, tags.labelName, tags.contentSeparator], class: "md-src-marker" },
]));

export function toggleMode(view: EditorView): void {
  const { mode, locked } = view.state.field(previewField);
  if (view.composing || locked) return;
  const source = mode === "live";
  view.dispatch({ effects: [
    setMode.of(source ? "source" : "live"), sourceHighlight.reconfigure(source ? sourceStyle : []), view.scrollSnapshot(),
  ] });
}

function surround(view: EditorView, start: string, end = start) {
  const { from, to } = view.state.selection.main;
  const selected = view.state.sliceDoc(from, to);
  const boldOnly = start === "*" && view.state.sliceDoc(Math.max(0, from - 3), from).match(/\*+$/u)?.[0].length === 2;
  const unwrap = !boldOnly && from >= start.length && view.state.sliceDoc(from - start.length, from) === start &&
    view.state.sliceDoc(to, to + end.length) === end;
  const anchor = from + (unwrap ? -start.length : start.length);
  const link = end === "](url)" && !unwrap && selected.length;
  view.dispatch({
    changes: unwrap ? { from: from - start.length, to: to + end.length, insert: selected } :
      { from, to, insert: start + selected + end },
    selection: link ? { anchor: to + 3, head: to + 6 } : { anchor, head: anchor + selected.length },
    userEvent: "input.format", scrollIntoView: true,
  });
}

function heading(view: EditorView, level: number) {
  const line = view.state.doc.lineAt(view.state.selection.main.head);
  const old = /^#{1,6}[ \t]+/u.exec(line.text)?.[0] ?? "";
  const prefix = "#".repeat(level) + " ";
  const insert = old === prefix ? "" : prefix;
  const anchor = Math.max(line.from + old.length, view.state.selection.main.head) + insert.length - old.length;
  view.dispatch({ changes: { from: line.from, to: line.from + old.length, insert }, selection: { anchor }, userEvent: "input.format" });
}

export function find(view: EditorView, replace = false): void {
  openSearchPanel(view);
  const input = view.dom.querySelector<HTMLInputElement>(replace ? 'input[name="replace"]' : 'input[name="search"]');
  input?.focus();
  input?.select();
}

function shortcut(event: KeyboardEvent, view: EditorView, save: () => void): boolean {
  if ((!event.metaKey && !event.ctrlKey) || event.isComposing || event.keyCode === 229 || event.shiftKey ||
      view.composing || view.state.field(previewField).locked) return false;
  const key = event.key.toLowerCase();
  if (key === "f" || event.code === "KeyF") find(view, event.altKey);
  else if (event.altKey) return false;
  else if (key === "s") save();
  else if (key === "/" || event.code === "Slash") toggleMode(view);
  else if (!view.hasFocus) return false;
  else if (key === "b") surround(view, "**");
  else if (key === "i") surround(view, "*");
  else if (key === "e") surround(view, "`");
  else if (key === "k") surround(view, "[", "](url)");
  else if (/^[1-6]$/u.test(key)) heading(view, Number(key));
  else return false;
  event.preventDefault();
  event.stopPropagation();
  return true;
}

const chinese = {
  Find: "查找", Replace: "替换", next: "下一个", previous: "上一个", all: "全部", "match case": "区分大小写",
  regexp: "正则", "by word": "全词", replace: "替换", "replace all": "全部替换", close: "关闭",
};

interface Options {
  parent: HTMLElement;
  doc: string;
  context: PreviewContext;
  initial?: MarkdownTransfer;
  active: boolean;
  save(): void;
  edit(content: Text): void;
  onMode(mode: MarkdownMode): void;
  onComposing(active: boolean): void;
  onOutline(headings: Heading[]): void;
  onScroll(line: number): void;
  onStats?(stats: ReadingStats): void;
  onLink?(href: string): void;
}

export function topLine(view: EditorView): number {
  if (view.scrollDOM.scrollTop <= 0) return 1;
  const top = view.lineBlockAtHeight(view.scrollDOM.scrollTop + 8);
  return view.state.doc.lineAt(top.from).number;
}

export function createMarkdownEditor(options: Options) {
  const { parent, context, doc, initial } = options;
  let outlineTimer: ReturnType<typeof setTimeout>;
  let flashTimer: ReturnType<typeof setTimeout>;
  let statsTimer: ReturnType<typeof setTimeout>;
  function scheduleStats(delay: number) {
    if (!options.onStats) return;
    clearTimeout(statsTimer);
    statsTimer = setTimeout(() => {
      const { doc, selection } = view.state;
      const { from, to } = selection.main;
      const work = readingStats(from === to ? doc : doc.slice(from, to));
      const step = () => {
        const end = performance.now() + 4;
        do {
          const result = work.next();
          if (result.done) {
            options.onStats?.(result.value);
            return;
          }
        } while (performance.now() < end);
        statsTimer = setTimeout(step, 12);
      };
      step();
    }, delay);
  }
  let scrollFrame = 0, navigating = 0;
  const scheduleOutline = (state: EditorState, delay: number) => {
    clearTimeout(outlineTimer);
    outlineTimer = setTimeout(() => {
      // Continue the editor's incremental parser in short slices, even when
      // CM has paused beyond the viewport. Never parse the entire file again.
      const tree = ensureSyntaxTree(state, state.doc.length, 8);
      if (tree) options.onOutline(headingsFromTree(state.doc, tree));
      else scheduleOutline(state, 20);
    }, delay);
  };
  const cursor = initial?.cursor;
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      selection: cursor && { anchor: Math.min(doc.length, Math.max(0, cursor.anchor)), head: Math.min(doc.length, Math.max(0, cursor.head)) },
      extensions: [
        markdown({ extensions: markdownExtensions, addKeymap: false, completeHTMLTags: false }),
        sourceHighlight.of(initial?.mode === "source" ? sourceStyle : []),
        drawSelection({ cursorBlinkRate: 1150, drawRangeCursor: false }),
        EditorView.scrollMargins.of(() => ({ bottom: 42 })),
        EditorView.lineWrapping, history(), indentUnit.of("  "), search({ top: true }),
        EditorState.phrases.of(context.language === "en" ? {} : chinese),
        EditorView.contentAttributes.of({ "aria-label": context.t("Markdown 编辑器", "Markdown editor"), spellcheck: "false" }),
        livePreview(options.active ? context : null, initial?.mode ?? "live", options.onComposing),
        Prec.highest(keymap.of([
          { key: "Enter", run: insertNewlineContinueMarkupCommand({ nonTightLists: false }) },
          { key: "Backspace", run: deleteMarkupBackward },
          { key: "Tab", run: indentMore, shift: indentLess },
        ])),
        keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap]),
        EditorView.updateListener.of(update => {
          const nextMode = update.state.field(previewField).mode;
          if (nextMode !== update.startState.field(previewField).mode) options.onMode(nextMode);
          if (update.docChanged || (update.selectionSet &&
            (!update.state.selection.main.empty || !update.startState.selection.main.empty))) scheduleStats(160);
          if (update.docChanged) {
            if (!update.transactions.some(tr => tr.isUserEvent("input.reload"))) options.edit(update.state.doc);
            scheduleOutline(update.state, 180);
          }
        }),
      ],
    }),
  });
  const removeLinks = installLinkClicks(view.contentDOM, href => {
    if (!view.composing && !view.state.field(previewField).locked) options.onLink?.(href);
  });
  scheduleStats(0);
  // The native search panel is a sibling of contentDOM. Route its shortcuts too.
  const onKey = (event: KeyboardEvent) => shortcut(event, view, options.save);
  view.dom.addEventListener("keydown", onKey, true);
  const scroll = () => {
    if (scrollFrame || !view.state.field(previewField).context) return;
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = 0;
      if (performance.now() > navigating && view.state.field(previewField).context) options.onScroll(topLine(view));
    });
  };
  const interrupt = () => { navigating = 0; };
  view.scrollDOM.addEventListener("scroll", scroll);
  view.scrollDOM.addEventListener("wheel", interrupt);
  view.scrollDOM.addEventListener("scrollend", interrupt);
  view.scrollDOM.addEventListener("pointerdown", interrupt);
  scheduleOutline(view.state, 0);
  if (initial?.scrollTop && initial.viewportWidth && initial.viewportWidth === view.scrollDOM.clientWidth) {
    view.scrollDOM.scrollTop = initial.scrollTop;
  } else if (initial?.scrollLine) restoreLine(view, initial.scrollLine);

  return {
    view,
    jump(line: number, select = false) {
      if (!Number.isFinite(line) || view.composing || view.state.field(previewField).locked) return;
      const number = Math.max(1, Math.min(Math.trunc(line), view.state.doc.lines));
      const anchor = view.state.doc.line(number).from;
      navigating = performance.now() + 650;
      options.onScroll(number);
      if (select) view.focus();
      view.dispatch({
        effects: select ? [setFocus.of(true), highlightLine.of(number)] : highlightLine.of(number),
        selection: select ? { anchor } : undefined,
      });
      clearTimeout(flashTimer);
      flashTimer = setTimeout(() => view.dispatch({ effects: highlightLine.of(0) }), 1500);
      view.requestMeasure({
        read: editor => Math.max(0, editor.lineBlockAt(Math.min(anchor, editor.state.doc.length)).top - 20),
        write(top, editor) {
          const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
          editor.scrollDOM.scrollTo?.({ top, behavior: reduced ? "instant" : "smooth" });
        },
      });
    },
    destroy() {
      clearTimeout(outlineTimer);
      clearTimeout(flashTimer);
      clearTimeout(statsTimer);
      removeLinks();
      cancelAnimationFrame(scrollFrame);
      view.dom.removeEventListener("keydown", onKey, true);
      view.scrollDOM.removeEventListener("scroll", scroll);
      view.scrollDOM.removeEventListener("wheel", interrupt);
      view.scrollDOM.removeEventListener("scrollend", interrupt);
      view.scrollDOM.removeEventListener("pointerdown", interrupt);
      view.destroy();
    },
  };
}

export function restoreLine(view: EditorView, line: number): void {
  const pos = view.state.doc.line(Math.max(1, Math.min(line, view.state.doc.lines))).from;
  view.dispatch({ effects: EditorView.scrollIntoView(pos, { y: "start", yMargin: 0 }) });
}

export function refreshDocument(view: EditorView, content: string): void {
  const { doc, selection } = view.state;
  const next = view.state.toText(content);
  if (doc.eq(next)) return;
  const line = topLine(view);
  function remap(pos: number) {
    const previous = doc.lineAt(pos);
    const current = next.line(Math.min(previous.number, next.lines));
    return Math.min(current.to, current.from + pos - previous.from);
  }
  view.dispatch({
    changes: { from: 0, to: doc.length, insert: next },
    selection: { anchor: remap(selection.main.anchor), head: remap(selection.main.head) },
    annotations: Transaction.addToHistory.of(false), userEvent: "input.reload",
  });
  restoreLine(view, line);
}
