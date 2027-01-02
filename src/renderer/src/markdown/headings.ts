import { Text } from "@codemirror/state";
import type { SyntaxNode, Tree } from "@lezer/common";
import { GFM, parser, type MarkdownConfig } from "@lezer/markdown";

export interface Heading {
  level: number;
  text: string;
  line: number;
  slug: string;
}

// Extend the same grammar used by the editor. Math inside code stays code.
const richBlocks: MarkdownConfig = {
  defineNodes: [{ name: "DisplayMath", block: true }, "InlineMath", { name: "MediaBlock", block: true }],
  parseInline: [{
    name: "InlineMath",
    parse(cx, next, pos) {
      if (next !== 36 || cx.char(pos - 1) === 36 || cx.char(pos + 1) === 36 || /\s/u.test(cx.slice(pos + 1, pos + 2))) return -1;
      for (let end = pos + 1; end < cx.end; end++) {
        const char = cx.char(end);
        if (char === 10) break;
        if (char === 92) { end++; continue; }
        if (char === 36) {
          if (/\s/u.test(cx.slice(end - 1, end)) || /\d/u.test(cx.slice(end + 1, end + 2))) break;
          return cx.addElement(cx.elt("InlineMath", pos, end + 1));
        }
      }
      return -1;
    },
  }],
  parseBlock: [{
    name: "RichBlock",
    before: "HTMLBlock",
    endLeaf: (_, line) => line.text.trimStart().startsWith("$$"),
    parse(cx, line) {
      const value = line.text.trim();
      const media = /^<(details|picture)(?=[\s>])/iu.exec(value);
      if (line.basePos || (!media && !value.startsWith("$$"))) return false;
      const from = cx.lineStart + line.pos;
      const end = media ? "</" + media[1].toLowerCase() + ">" : "$$";
      const closed = () => line.text.trimEnd().toLowerCase().endsWith(end);
      if (value === "$$" || !closed()) {
        while (cx.nextLine()) if (closed()) break;
      }
      cx.nextLine();
      cx.addElement(cx.elt(media ? "MediaBlock" : "DisplayMath", from, cx.prevLineEnd()));
      return true;
    },
  }],
};

export const markdownExtensions = [GFM, richBlocks];
export const documentParser = parser.configure(markdownExtensions);

export function frontmatterEnd(doc: Text): number {
  if (doc.line(1).text.trimEnd() !== "---") return 0;
  for (let i = 2; i <= doc.lines; i++) {
    const line = doc.line(i);
    if (line.text.trimEnd() === "---" || line.text.trimEnd() === "...") return line.to;
    if (line.from > 65_536) break;
  }
  return 0;
}

export function headingLevel(name: string): number {
  return name.startsWith("ATXHeading") || name.startsWith("SetextHeading") ? Number(name.at(-1)) : 0;
}

function label(doc: Text, node: SyntaxNode): string {
  let result = "", pos = node.from;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    result += doc.sliceString(pos, child.from);
    if ((node.name === "Link" || node.name === "Image") && child.name === "LinkMark" && doc.sliceString(child.from, child.to) === "]") return result;
    if (!child.name.endsWith("Mark") && child.name !== "HTMLTag") result += label(doc, child);
    pos = child.to;
  }
  return result + doc.sliceString(pos, node.to);
}

export function headingsFromTree(doc: Text, tree: Tree): Heading[] {
  const headings: Heading[] = [];
  const used = new Set<string>();
  const counts = new Map<string, number>();
  const start = frontmatterEnd(doc);
  tree.iterate({
    enter(ref) {
      if (ref.to <= start || ref.name === "FencedCode" || ref.name === "CodeBlock" || ref.name === "Table") return false;
      const level = headingLevel(ref.name);
      if (!level || ref.from < start) return;
      const text = label(doc, ref.node).trim().replace(/\s+/gu, " ");
      const base = text.toLowerCase().replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, "").trim().replace(/\s+/gu, "-") || "heading";
      let count = counts.get(base) ?? 0;
      let slug = base;
      while (used.has(slug)) slug = base + "-" + ++count;
      counts.set(base, count);
      used.add(slug);
      headings.push({ level, text, slug, line: doc.lineAt(ref.from).number });
      return false;
    },
  });
  return headings;
}

export function headingsForText(source: string): Heading[] {
  const doc = Text.of(source.split(/\r?\n/u));
  return headingsFromTree(doc, documentParser.parse(doc.toString()));
}
