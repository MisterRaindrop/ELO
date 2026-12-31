import { syntaxTree } from "@codemirror/language";
import { StateEffect, StateField, type EditorState, type Range, type Extension, type Transaction } from "@codemirror/state";
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view";
import { frontmatterEnd, headingLevel } from "../headings";
import type { MarkdownMode } from "../document-controller";
import { codeTokens } from "./code";
import { linkAttributes } from "./links";
import type { PreviewContext } from "./media";
import { imageParts, RichWidget, setFocus, type WidgetKind } from "./widgets";

export const setMode = StateEffect.define<MarkdownMode>();
export const setContext = StateEffect.define<PreviewContext | null>();
export { setFocus };
export const composing = StateEffect.define<boolean>();
export const highlightLine = StateEffect.define<number>();
const hidden = Decoration.replace({});
const inline = new Set(["StrongEmphasis", "Emphasis", "Strikethrough", "InlineCode", "Link"]);

interface Preview {
  context: PreviewContext | null;
  mode: MarkdownMode;
  focused: boolean;
  locked: boolean;
  decorations: DecorationSet;
}

function paint(state: EditorState, preview: Preview, from = 0, to = state.doc.length): Range<Decoration>[] {
  const { doc } = state;
  const context = preview.context!;
  const ranges: Range<Decoration>[] = [];
  const selection = preview.focused || preview.locked ? state.selection.ranges : state.selection.ranges.filter(range => !range.empty);
  const active = (a: number, b: number) => selection.some(r => r.from <= b && r.to >= a);
  const onLine = (pos: number) => {
    const line = doc.lineAt(pos);
    return active(line.from, line.to);
  };
  const hide = (a: number, b: number) => { if (a < b) ranges.push(hidden.range(a, b)); };
  const mark = (a: number, b: number, name: string, attributes?: Record<string, string>) => {
    if (a < b) ranges.push(Decoration.mark({ class: name, attributes }).range(a, b));
  };
  const syntax = (a: number, b: number, visible: boolean) => {
    if (visible) mark(a, b, "md-syntax");
    else hide(a, b);
  };
  const lines = (a: number, b: number, className: string, edges?: string) => {
    const first = doc.lineAt(a);
    const middle = Decoration.line({ class: className });
    for (let line = first; ; line = doc.line(line.number + 1)) {
      const last = line.to >= b;
      const edge = edges && ((line === first ? " " + edges + "-start" : "") + (last ? " " + edges + "-end" : ""));
      ranges.push((edge ? Decoration.line({ class: className + edge }) : middle).range(line.from));
      if (last) break;
    }
  };
  const rawBlock = (a: number, b: number, kind = "") => lines(a, b, "md-raw md-raw-block" + kind, "md-raw");
  const widget = (a: number, b: number, kind: WidgetKind, block: boolean, source = "", info = "") => {
    const replacement = new RichWidget(kind, source, info, context, block);
    ranges.push(Decoration.replace({ widget: replacement, block, inclusive: block }).range(a, b));
  };
  const yaml = frontmatterEnd(doc);
  if (yaml && !from) {
    if (active(0, yaml)) rawBlock(0, yaml);
    else widget(0, yaml, "frontmatter", true, doc.sliceString(0, yaml));
  }

  syntaxTree(state).iterate({ from, to, enter(ref) {
    const { from: a, to: b, name } = ref;
    if (name === "Document") return;
    if (a < yaml || a < from || b > to || a === b) return false;
    const level = headingLevel(name);
    if (level) {
      ranges.push(Decoration.line({
        class: "md-heading md-h" + level, attributes: { role: "heading", "aria-level": String(level) },
      }).range(doc.lineAt(a).from));
      const visible = active(a, b);
      for (const token of ref.node.getChildren("HeaderMark")) {
        if (token.from === a) syntax(a, token.to + (/^[ \t]$/u.test(doc.sliceString(token.to, token.to + 1)) ? 1 : 0), visible);
        else if (name.startsWith("Setext") && !visible) hide(token.from - 1, token.to);
        else syntax(token.from, token.to, visible);
      }
      return;
    }
    if (name === "FencedCode" || name === "CodeBlock") {
      const info = ref.node.getChild("CodeInfo");
      const language = info ? doc.sliceString(info.from, info.to).split(/\s/u)[0].toLowerCase() : "";
      const parts = ref.node.getChildren("CodeText");
      if (active(a, b)) {
        rawBlock(a, b, " md-raw-code");
        for (const fence of ref.node.getChildren("CodeMark")) {
          const line = doc.lineAt(fence.from);
          lines(line.from, line.to, "md-fence");
          mark(fence.from, line.to, "md-syntax");
        }
        for (const part of parts) {
          for (const token of codeTokens(doc.sliceString(part.from, part.to), language, doc)) {
            mark(part.from + token.from, part.from + token.to, token.classes);
          }
        }
      } else {
        const body = parts.map(n => doc.sliceString(n.from, n.to)).join("");
        widget(a, b, language === "mermaid" ? "mermaid" : "code", true, body, language);
      }
      return false;
    }
    if (name === "Table" || name === "DisplayMath" || name === "HorizontalRule" || name === "MediaBlock" || name === "HTMLBlock") {
      const raw = doc.sliceString(a, b);
      if (active(a, b)) rawBlock(a, b);
      else if (name === "Table") widget(a, b, "table", true, raw);
      else if (name === "HorizontalRule") widget(a, b, "rule", true);
      else if (name === "DisplayMath") {
        if (raw.length > 4 && raw.endsWith("$$")) widget(a, b, "display", true, raw);
      } else if (/^<(?:details|picture|img|p)(?=[\s>])/iu.test(raw)) widget(a, b, "html", true, raw);
      return false;
    }
    if (name === "Blockquote") {
      const first = doc.lineAt(a);
      const callout = /^>[ \t]*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/iu.exec(doc.sliceString(a, first.to));
      lines(a, b, callout ? "md-quote md-callout md-" + callout[1].toLowerCase() : "md-quote", "md-quote");
      if (callout) {
        const start = a + callout[0].indexOf("[");
        const end = a + callout[0].length;
        if (onLine(a)) mark(start, end, "md-syntax");
        else widget(start, end, "callout", false, callout[1].toUpperCase());
      }
    } else if (name === "QuoteMark") {
      syntax(a, b + (doc.sliceString(b, b + 1) === " " ? 1 : 0), onLine(a));
    } else if (name === "ListItem") {
      const node = ref.node;
      const marker = node.getChild("ListMark");
      if (!marker) return;
      const task = node.getChild("Task");
      const box = task?.getChild("TaskMarker");
      let depth = 0;
      for (let parent = node.parent; parent; parent = parent.parent) if (parent.name === "ListItem") depth++;
      const first = doc.lineAt(a);
      const start = /^[ \t]*$/u.test(doc.sliceString(first.from, a)) ? first.from : a;
      const ordered = node.parent?.name === "OrderedList";
      const last = ordered ? node.parent?.lastChild?.getChild("ListMark") : null;
      const digits = Math.max(marker.to - a, last ? last.to - last.from : 0);
      const width = box ? 42 : ordered ? Math.max(30, 9 + digits * 9) : 24;
      const indent = width + Math.min(8, depth) * 22;
      const attributes = { style: `--md-indent:${indent}px;--md-marker:${width}px`, "data-depth": String(depth) };
      const end = box?.to ?? marker.to;
      const body = end + (/^[ \t]+/u.exec(doc.sliceString(end, first.to))?.[0].length ?? 0);
      const checked = box && doc.sliceString(box.from, box.to).toLowerCase() === "[x]";
      const editing = onLine(a);
      const style = "md-list-item" + (editing ? " md-list-edit" : "") + (checked ? " md-complete" : "");
      ranges.push(Decoration.line({ class: style, attributes }).range(first.from));
      if (editing) mark(start, body, "md-syntax md-list-source");
      else if (box) {
        hide(start, box.from);
        widget(box.from, box.to, "task", false, doc.sliceString(box.from, box.to));
        hide(box.to, body);
      } else if (ordered) {
        hide(start, a);
        mark(a, body, "md-ordinal");
      } else widget(start, body, "bullet", false, ["•", "◦", "▪"][depth % 3]);
      if (checked && task) mark(body, task.to, "md-task-done");
      // A hard continuation line has its own CM line. Use the same content
      // edge as a soft wrap, excluding any nested list's independent prefix.
      const content = task ?? node.getChild("Paragraph");
      if (content && content.to > first.to) {
        const lastLine = doc.lineAt(content.to).number;
        for (let i = first.number + 1; i <= lastLine; i++) {
          const line = doc.line(i);
          const spaces = /^[ \t]*/u.exec(line.text)![0].length;
          if (onLine(line.from) && spaces) continue;
          hide(line.from, line.from + spaces);
          ranges.push(Decoration.line({ class: "md-list-continuation", attributes }).range(line.from));
        }
      }
    } else if (name === "InlineMath" || name === "Image") {
      if (active(a, b)) return false;
      const raw = doc.sliceString(a, b);
      if (name === "InlineMath") widget(a, b, "formula", false, raw);
      else {
        const image = imageParts(ref.node, raw);
        if (image) widget(a, b, "image", doc.lineAt(a).from === a && doc.lineAt(b).to === b, image.src, image.alt);
      }
      return false;
    } else if (name === "HTMLTag") {
      const raw = doc.sliceString(a, b);
      if (!active(a, b) && /^<img\s/iu.test(raw)) widget(a, b, "html", false, raw);
      return false;
    } else if (name === "URL" && ref.node.parent?.name === "Paragraph") {
      mark(a, b, "md-Link", linkAttributes(doc.sliceString(a, b), context));
    } else if (inline.has(name) || name === "Autolink") {
      const node = ref.node;
      const visible = active(a, b);
      if (name === "Link" || name === "Autolink") {
        const marks = node.getChildren("LinkMark");
        const url = node.getChild("URL");
        if (!url || marks.length < 2) return;
        syntax(a, marks[0].to, visible);
        const attributes = linkAttributes(doc.sliceString(url.from, url.to), context);
        mark(marks[0].to, marks[1].from, "md-Link", attributes);
        syntax(marks[1].from, b, visible);
      } else if (node.firstChild && node.lastChild) {
        syntax(a, node.firstChild.to, visible);
        mark(node.firstChild.to, node.lastChild.from, "md-" + name);
        syntax(node.lastChild.from, b, visible);
      }
    }
  } });
  return ranges;
}

function patch(state: EditorState, preview: Preview, decorations: DecorationSet, from: number, to: number): DecorationSet {
  return decorations.update({
    filterFrom: from, filterTo: to, filter: pos => pos < from || pos > to,
    add: paint(state, preview, from, to), sort: true,
  });
}

// Only reuse mapped decorations when the enclosing top-level node is still
// bounded by the same two lines. Changes to Markdown structure fall back to
// the new tree (a removed fence can affect every subsequent block).
function repaintEdit(tr: Transaction, preview: Preview): DecorationSet | undefined {
  const before = tr.startState, after = tr.state;
  const oldTree = syntaxTree(before), tree = syntaxTree(after);
  const delta = after.doc.length - before.doc.length;
  if (tree.length !== oldTree.length + delta || before.selection.ranges.length > 1 || after.selection.ranges.length > 1) return;
  let start = before.doc.length, end = 0;
  tr.changes.iterChangedRanges((a, b) => { start = Math.min(start, a); end = Math.max(end, b); });
  const old = oldTree.topNode.childAfter(Math.max(0, start - 1));
  if (!old || old.from >= start || old.to < end || old.from < frontmatterEnd(before.doc)) return;
  const node = tree.topNode.childAfter(old.from);
  if (!node || old.name !== node.name || old.from !== node.from || old.to + delta !== node.to) return;
  const from = after.doc.lineAt(node.from).from, to = after.doc.lineAt(node.to).to;
  if (before.selection.main.from < from || before.selection.main.to > to - delta ||
      after.selection.main.from < from || after.selection.main.to > to) return;
  return patch(after, preview, preview.decorations.map(tr.changes), from, to);
}

// Cursor motion only invalidates the two touched syntax regions. In particular,
// moving a caret near the end of a long RFC never rebuilds all its code cards.
function repaintSelection(state: EditorState, before: EditorState, preview: Preview): DecorationSet {
  const tree = syntaxTree(state);
  let result = preview.decorations;
  if (preview.focused && before.field(previewField).focused &&
      before.selection.ranges.length === 1 && state.selection.ranges.length === 1) {
    const from = Math.min(before.selection.main.from, state.selection.main.from);
    const to = Math.max(before.selection.main.to, state.selection.main.to);
    const block = tree.topNode.childAfter(state.doc.lineAt(from).from);
    if (block && block.from <= from && block.to >= to && (block.name === "FencedCode" || block.name === "CodeBlock")) {
      return result;
    }
  }
  let previousFrom = -1, previousTo = -1;
  for (const r of [...before.selection.ranges, ...state.selection.ranges]) {
    let from = state.doc.lineAt(r.from).from;
    let to = state.doc.lineAt(r.to).to;
    const first = tree.topNode.childAfter(from);
    const last = tree.topNode.childBefore(to);
    if (first && first.from < from) from = state.doc.lineAt(first.from).from;
    if (last && last.to > to) to = state.doc.lineAt(last.to).to;
    const yaml = frontmatterEnd(state.doc);
    if (from <= yaml) { from = 0; to = Math.max(to, yaml); }
    if (from === previousFrom && to === previousTo) continue;
    previousFrom = from;
    previousTo = to;
    result = patch(state, preview, result, from, to);
  }
  return result;
}

export const previewField = StateField.define<Preview>({
  create() { return { context: null, focused: false, mode: "live", locked: false, decorations: Decoration.none }; },
  update(value, tr) {
    const next = { ...value };
    for (const effect of tr.effects) {
      if (effect.is(setMode)) next.mode = effect.value;
      if (effect.is(setContext)) next.context = effect.value;
      if (effect.is(setFocus)) next.focused = effect.value;
      if (effect.is(composing)) next.locked = effect.value;
    }
    if (!next.context || next.mode === "source") {
      next.decorations = Decoration.none;
    } else if (value.locked && next.locked) {
      next.decorations = value.decorations.map(tr.changes);
    } else if (value.context !== next.context || value.mode !== next.mode || value.locked !== next.locked) {
      next.decorations = Decoration.set(paint(tr.state, next), true);
    } else if (tr.docChanged || syntaxTree(tr.startState) !== syntaxTree(tr.state)) {
      const local = tr.docChanged && value.focused === next.focused ? repaintEdit(tr, next) : undefined;
      next.decorations = local ?? Decoration.set(paint(tr.state, next), true);
    } else if (value.focused !== next.focused || tr.selection) {
      next.decorations = repaintSelection(tr.state, tr.startState, next);
    } else return value;
    return next;
  },
  provide: field => EditorView.decorations.from(field, value => value.decorations),
});

const flash = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(highlightLine)) {
      const number = effect.value;
      if (number < 1 || number > tr.state.doc.lines) return Decoration.none;
      return Decoration.set(Decoration.line({ class: "md-target", attributes: { "data-line": String(number) } })
        .range(tr.state.doc.line(number).from));
    }
    return tr.docChanged ? Decoration.none : value;
  },
  provide: field => EditorView.decorations.from(field),
});

export function livePreview(context: PreviewContext | null, mode: MarkdownMode, onComposing: (active: boolean) => void): Extension {
  let endTimer: ReturnType<typeof setTimeout>;
  return [
    previewField.init(state => {
      const initial: Preview = { context, mode, focused: false, locked: false, decorations: Decoration.none };
      if (context && mode === "live") initial.decorations = Decoration.set(paint(state, initial), true);
      return initial;
    }),
    flash,
    EditorView.focusChangeEffect.of((_, focus) => setFocus.of(focus)),
    EditorView.domEventObservers({
      compositionstart(_, view) {
        clearTimeout(endTimer);
        onComposing(true);
        view.dispatch({ effects: composing.of(true) });
      },
      compositionend(_, view) {
        clearTimeout(endTimer);
        endTimer = setTimeout(() => {
          if (view.composing || !view.state.field(previewField).locked || !view.dom.isConnected) return;
          view.dispatch({ effects: composing.of(false) });
          onComposing(false);
        }, 0);
      },
    }),
  ];
}
