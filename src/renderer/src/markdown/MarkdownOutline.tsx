import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { Heading } from "./headings";

interface Props {
  headings: Heading[];
  line: number;
  t(zh: string, en: string): string;
  onJump(line: number): void;
  onClose(): void;
}

interface OutlineNode {
  item: Heading;
  children: OutlineNode[];
}

function outlineTree(headings: Heading[]): OutlineNode[] {
  const roots: OutlineNode[] = [];
  const stack: OutlineNode[] = [];
  for (const item of headings) {
    // Skipped heading levels introduce no empty rows or phantom guides.
    while (stack.length && stack[stack.length - 1].item.level >= item.level) stack.pop();
    const node: OutlineNode = { item, children: [] };
    (stack.at(-1)?.children ?? roots).push(node);
    stack.push(node);
  }
  return roots;
}

function currentHeading(nodes: OutlineNode[], line: number, collapsed?: Set<string>): Heading | undefined {
  for (let i = nodes.length - 1; i >= 0; i--) {
    const { item, children } = nodes[i];
    if (item.line > line) continue;
    if (collapsed?.has(item.slug)) return item;
    return currentHeading(children, line, collapsed) ?? item;
  }
}

function navigateTree(event: KeyboardEvent<HTMLUListElement>) {
  if (!(event.target instanceof HTMLButtonElement) || event.altKey || event.metaKey || event.ctrlKey) return;
  const node = event.target.closest(".md-outline-node");
  if (!node) return;
  const label = node.querySelector<HTMLButtonElement>(".md-outline-label");
  if (!label) return;
  const expanded = node.getAttribute("aria-expanded");
  const { key } = event;
  if (key === "ArrowLeft" || key === "ArrowRight") {
    event.preventDefault();
    if ((key === "ArrowLeft" && expanded === "true") || (key === "ArrowRight" && expanded === "false")) {
      node.querySelector<HTMLButtonElement>(".md-fold")?.click();
      label.focus();
    } else {
      const next = key === "ArrowLeft" ? node.parentElement?.closest(".md-outline-node") : node.querySelector(".md-outline-node");
      next?.querySelector<HTMLButtonElement>(".md-outline-label")?.focus();
    }
  } else if (key === "ArrowUp" || key === "ArrowDown" || key === "Home" || key === "End") {
    event.preventDefault();
    const labels = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(".md-outline-label"));
    const index = key === "Home" ? 0 : key === "End" ? labels.length - 1
      : labels.indexOf(label) + (key === "ArrowUp" ? -1 : 1);
    labels[index]?.focus();
  }
}

export function MarkdownOutline({ headings, line, t, onJump, onClose }: Props) {
  const [query, setQuery] = useState("");
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const current = useRef<HTMLButtonElement>(null);
  const filter = query.trim().toLowerCase();
  const tree = useMemo(() => outlineTree(headings), [headings]);
  const matches = useMemo(() => filter ? headings.filter(item => item.text.toLowerCase().includes(filter)) : null, [headings, filter]);
  const active = currentHeading(tree, line, filter ? undefined : collapsed);
  useEffect(() => { current.current?.scrollIntoView?.({ block: "nearest" }); }, [active?.slug, filter, collapsed]);

  function toggle(slug: string) {
    setCollapsed(previous => {
      const next = new Set(previous);
      if (!next.delete(slug)) next.add(slug);
      return next;
    });
  }

  function label(item: Heading) {
    return <button type="button" className="md-outline-label" ref={active === item ? current : undefined}
      aria-current={active === item ? "location" : undefined} title={item.text} onClick={() => onJump(item.line)}>
      {item.text || "#"}
    </button>;
  }

  function renderNode({ item, children }: OutlineNode): React.ReactElement {
    const expanded = children.length ? !collapsed.has(item.slug) : undefined;
    return <li key={item.slug} className="md-outline-node" role="treeitem" aria-label={item.text || "#"} aria-expanded={expanded}>
      <div className="md-outline-item" data-level={item.level}>
        {expanded === undefined ? <span className="md-fold" aria-hidden="true" /> :
          <button type="button" className="md-fold" aria-expanded={expanded}
            aria-label={(expanded ? t("折叠 ", "Collapse ") : t("展开 ", "Expand ")) + item.text}
            onClick={() => toggle(item.slug)}>
            <svg viewBox="0 0 12 12" aria-hidden="true"><path d="m4 2 4 4-4 4"/></svg>
          </button>}
        {label(item)}
      </div>
      {expanded && <ul className="md-outline-children" role="group">{children.map(renderNode)}</ul>}
    </li>;
  }

  const title = t("文档大纲", "Document outline");
  return <nav className="md-outline" aria-label={title} onKeyDown={e => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(); }
  }}>
    <div className="md-outline-search">
      <svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5.7"/><path d="m13 13 4.5 4.5"/></svg>
      <input type="search" placeholder={t("筛选标题", "Filter headings")} aria-label={t("筛选标题", "Filter headings")}
        value={query} onChange={e => setQuery(e.target.value)} />
    </div>
    <div className="md-outline-list">
      {!(matches ?? tree).length ? <span className="md-muted">{filter ? t("没有匹配的标题", "No matching headings") : t("暂无标题", "No headings")}</span>
        : matches ? <ul className="md-outline-results">
          {matches.map(item => <li className="md-outline-item" key={item.slug}>{label(item)}</li>)}
        </ul>
        : <ul className="md-outline-tree" role="tree" aria-label={title} onKeyDown={navigateTree}>{tree.map(renderNode)}</ul>}
    </div>
  </nav>;
}
