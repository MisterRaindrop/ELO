import type { Root, RootContent } from "mdast";
import { cloneElement, Fragment, isValidElement, type ReactElement, type ReactNode } from "react";

type Render = (text: string, inspect?: (tree: Root) => void) => ReactElement;

export interface MarkdownStream {
  text: string;
  /** Source offset and number of rendered children before the active tail. */
  end: number;
  stable: number;
  children: ReactNode[];
}

// ReactMarkdown returns a fragment. Its local keys restart at each parse. Use absolute
// positions for both incremental and final renders so existing DOM and selections survive.
export function markdownChildren(element: ReactElement, offset = 0): ReactNode[] {
  const children = element.type === Fragment ? (element.props as { children?: ReactNode }).children : element;
  const nodes = children == null ? [] : Array.isArray(children) ? children : [children];
  return nodes.map((node, index) => isValidElement(node) ? cloneElement(node, { key: offset + index }) : node);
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

/** Retain just the last render of this message. No intermediate replies enter the shared LRU. */
export function incrementalMarkdown(text: string, previous: MarkdownStream | null, render: Render): MarkdownStream {
  const prior = previous && text.startsWith(previous.text) ? previous : null;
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
  const count = stableBlocks(tree, tail.slice(bom));
  const boundary = tree.children[count - 1]?.position?.end.offset;
  return {
    text,
    end: boundary === undefined ? end : end + bom + boundary,
    stable: boundary === undefined ? stable : children.length + count * 2 - 1,
    children: children.concat(nodes),
  };
}
