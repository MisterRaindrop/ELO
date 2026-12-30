import type { Root, RootContent } from "mdast";
import { cloneElement, Fragment, isValidElement, type ReactElement, type ReactNode } from "react";

type Render = (text: string, inspect?: (tree: Root) => void) => ReactElement;

export interface MarkdownStream {
  text: string;
  /** Source offset and number of rendered children before the active tail. */
  end: number;
  stable: number;
  children: ReactNode[];
  /** Absolute body offset of a literal, unindented top-level fence still open at EOF. */
  openFence?: number;
}

// Bound repeated GFM work on long paragraphs, lists and reference-dependent documents.
// A rewrite must never display the previous reply while waiting for the next flush.
export function markdownParseDelay(text: string, previous: MarkdownStream | null): number {
  if (!previous || previous.openFence !== undefined || text.length <= previous.text.length) return 0;
  const active = previous.text.length - previous.end;
  if (active < 8192 || !text.startsWith(previous.text)) return 0;
  return Math.min(250, 64 * Math.floor(active / 8192));
}

// ReactMarkdown returns a fragment. Its local keys restart at each parse. Use absolute
// positions for both incremental and final renders so existing DOM and selections survive.
export function markdownChildren(element: ReactElement, offset = 0): ReactNode[] {
  const children = element.type === Fragment ? (element.props as { children?: ReactNode }).children : element;
  const nodes = children == null ? [] : Array.isArray(children) ? children : [children];
  return nodes.map((node, index) => isValidElement(node) ? cloneElement(node, { key: offset + index }) : node);
}

/**
 * Decorate only at display time. appendFencedCode still needs the parser's native
 * pre/code pair. Reuse decorated blocks (including nested quotes and lists) while
 * the stream retains their original elements.
 */
export function createCodeBlockDecorator(wrap: (pre: ReactElement, lang: string) => ReactElement) {
  const decorated = new WeakMap<ReactElement, ReactElement>();
  function decorate(node: ReactNode): ReactNode {
    if (Array.isArray(node)) {
      const children = node.map(decorate);
      return children.some((child, i) => child !== node[i]) ? children : node;
    }
    if (!isValidElement<{ children?: ReactNode }>(node)) return node;
    const cached = decorated.get(node);
    if (cached) return cached;
    const child = node.props.children;
    let result: ReactElement = node;
    if (node.type === "pre") {
      const className = isValidElement<{ className?: string }>(child) ? child.props.className : "";
      const lang = /(?:^|\s)language-(\S+)/u.exec(className ?? "")?.[1] ?? "";
      result = wrap(node, lang);
    } else {
      const children = decorate(child);
      if (children !== child) result = cloneElement(node, {}, children);
    }
    decorated.set(node, result);
    return result;
  }
  return decorate;
}

function hasReferences(node: RootContent): boolean {
  return node.type === "definition" || node.type === "footnoteDefinition" || node.type === "footnoteReference"
    || ("children" in node && node.children.some(hasReferences));
}

/** Use the GFM parser's own top-level boundaries, including indentation and nested containers. */
function stableBlocks(tree: Root, source: string): number {
  const blocks = tree.children;
  const lastLine = tree.position?.end.line ?? 1;
  const fenced = (block: RootContent): boolean => {
    const marker = source[block.position?.start.offset ?? 0];
    return block.type === "code" && (marker === "`" || marker === "~");
  };
  for (let i = blocks.length - 1; i >= 0; i--) {
    const { type, position } = blocks[i];
    if (!position || position.end.line >= lastLine) continue;
    // Unclosed fences extend through EOF. Indented code can resume across blank lines
    // and can affect how the next list marker is parsed, so keep those blocks together.
    if (type === "heading" || type === "thematicBreak" || fenced(blocks[i])) return i + 1;
    if (type === "code") continue;
    const following = blocks[i + 1];
    const next = following?.position;
    // Without a blank line, interrupts (including GFM table delimiters) may still turn
    // back into continuations. A completed opening fence is unambiguous.
    if (next && next.start.line < lastLine && fenced(following)) return i + 1;
    if ((next?.start.line ?? lastLine) <= position.end.line + 1) continue;
    if (type === "paragraph" || type === "table" || type === "blockquote") return i + 1;
    if (following?.type === "code" && !fenced(following)) continue;
    // Loose lists can continue across blank lines, including when only the number of
    // the next ordered item has arrived. Wait for an unambiguous following block.
    if (next && (next.start.line < lastLine || type !== "list"
      || !/^(?:[+*-](?:[ \t]|$)|\d{1,9}[.)]?$)/u.test(source.slice(next.start.offset)))) return i + 1;
  }
  return 0;
}

function codeValue(body: string): string {
  // mdast strips one final line ending and remark-rehype adds LF to non-empty code.
  if (body.endsWith("\r\n")) return body.slice(0, -2);
  if (body.endsWith("\n") || body.endsWith("\r")) return body.slice(0, -1);
  return body;
}

function openFenceBody(tree: Root, source: string): number | undefined {
  const last = tree.children.at(-1);
  if (last?.type !== "code" || last.position?.start.column !== 1) return;
  const start = last.position.start.offset;
  if (start === undefined || (source[start] !== "`" && source[start] !== "~")) return;
  const body = source.indexOf("\n", start) + 1;
  // A closing marker or a parser transformation makes the source differ from the literal value.
  if (body && codeValue(source.slice(body)) === last.value) return body;
}

function appendFencedCode(text: string, prior: MarkdownStream): MarkdownStream | undefined {
  const start = prior.openFence;
  if (start === undefined) return;
  // Include enough of the previous line to catch a split closing marker. Let GFM decide
  // whether a candidate closes the actual fence (including longer or tilde markers).
  const added = text.slice(Math.max(start, prior.text.length - 6));
  if (added.includes("\0") || /^ {0,3}(?:`{3}|~{3})/mu.test(added)) return;
  const pre = prior.children.at(-1);
  if (!isValidElement<{ children: ReactNode }>(pre) || pre.type !== "pre") return;
  const code = pre.props.children;
  if (!isValidElement(code) || code.type !== "code") return;
  const value = codeValue(text.slice(start));
  const children = prior.children.slice();
  children[children.length - 1] = cloneElement(pre, {}, cloneElement(code, {}, value ? value + "\n" : undefined));
  return { ...prior, text, children };
}

/** Retain just the last render of this message. No intermediate replies enter the shared LRU. */
export function incrementalMarkdown(text: string, previous: MarkdownStream | null, render: Render): MarkdownStream {
  const prior = previous && text.startsWith(previous.text) ? previous : null;
  if (prior) {
    if (text.length === prior.text.length) return prior;
    const appended = appendFencedCode(text, prior);
    if (appended) return appended;
  }
  const end = prior?.end ?? 0;
  const stable = prior?.stable ?? 0;
  const tail = text.slice(end);
  let tree: Root | undefined;
  const element = render(tail, (root) => { tree = root; });
  const nodes = markdownChildren(element, stable ? stable + 1 : 0);
  // remark-rehype separates top-level blocks with a single newline. Fall back to the
  // complete document if that mapping changes or a definition can affect earlier links.
  if (!tree || nodes.length !== Math.max(0, tree.children.length * 2 - 1)
    || tree.children.some(hasReferences)) {
    return { text, end: 0, stable: 0, children: end ? markdownChildren(render(text)) : nodes };
  }
  const children = prior ? prior.children.slice(0, stable) : [];
  if (stable && nodes.length) children.push("\n");
  // The Markdown parser strips an initial byte order mark before computing offsets.
  const bom = tail.startsWith("\uFEFF") ? 1 : 0;
  const source = tail.slice(bom);
  const count = stableBlocks(tree, source);
  const openFence = openFenceBody(tree, source);
  const boundary = tree.children[count - 1]?.position?.end.offset;
  return {
    text,
    end: boundary === undefined ? end : end + bom + boundary,
    stable: boundary === undefined ? stable : children.length + count * 2 - 1,
    children: children.concat(nodes),
    openFence: openFence === undefined ? undefined : end + bom + openFence,
  };
}
