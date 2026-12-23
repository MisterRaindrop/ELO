import React, { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

export interface CodeMenuItem {
  label: string;
  disabled?: boolean;
  checked?: boolean;
  action?(): void;
  children?: Array<CodeMenuItem | null>;
}

export function positionCodeMenu(anchor: { left: number; right: number; top: number; bottom: number }, size: { width: number; height: number }, viewport: { width: number; height: number }, child = false): { left: number; top: number } {
  let left = child ? anchor.right - 2 : anchor.right - size.width;
  if (left + size.width > viewport.width - 6) left = anchor.left - size.width + 2;
  return { left: Math.max(6, left), top: Math.max(6, Math.min(child ? anchor.top - 5 : anchor.bottom + 4, viewport.height - size.height - 6)) };
}

export function CodeCascadingMenu({ anchor, items, onClose }: { anchor: HTMLElement; items: Array<CodeMenuItem | null>; onClose(): void }): React.JSX.Element {
  const root = useRef<HTMLDivElement>(null);
  const sub = useRef<HTMLDivElement>(null);
  const [child, setChild] = useState<{ index: number; anchor: HTMLElement } | null>(null);
  const [rootPosition, setRootPosition] = useState({ left: -10000, top: 0 });
  const [subPosition, setSubPosition] = useState({ left: -10000, top: 0 });
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  const rows = items.filter(Boolean).length;
  const rowHeight = Math.min(25, Math.max(18, (viewport.height - 24 - (items.length - rows) * 8) / rows));
  useLayoutEffect(() => {
    const position = () => {
      if (root.current) setRootPosition(positionCodeMenu(anchor.getBoundingClientRect(), root.current.getBoundingClientRect(), { width: window.innerWidth, height: window.innerHeight }));
    };
    position();
    root.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
    window.addEventListener("resize", onClose);
    return () => window.removeEventListener("resize", onClose);
  }, [anchor, onClose]);
  useLayoutEffect(() => {
    if (child && sub.current) setSubPosition(positionCodeMenu(child.anchor.getBoundingClientRect(), sub.current.getBoundingClientRect(), viewport, true));
  }, [child, viewport.width, viewport.height]);
  const renderItems = (entries: Array<CodeMenuItem | null>, submenu = false) => entries.map((item, index) => item ? (
    <button key={item.label} type="button" role={item.checked !== undefined ? "menuitemcheckbox" : "menuitem"} aria-checked={item.checked} disabled={item.disabled}
      aria-haspopup={item.children ? "menu" : undefined} aria-expanded={item.children ? child?.index === index : undefined}
      className={`monaco-code__cascade-item${!submenu && child?.index === index ? " active" : ""}`}
      onMouseEnter={(event) => { if (!submenu) setChild(item.children ? { index, anchor: event.currentTarget } : null); }}
      onClick={(event) => {
        if (item.children) { setChild({ index, anchor: event.currentTarget }); return; }
        onClose(); item.action?.();
      }}
      onKeyDown={(event) => {
        if (event.key === "ArrowRight" && item.children) { event.preventDefault(); setChild({ index, anchor: event.currentTarget }); requestAnimationFrame(() => sub.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus()); }
        if (event.key === "ArrowLeft" && submenu) { event.preventDefault(); child?.anchor.focus(); setChild(null); }
      }}>
      <span>{item.label}</span><span aria-hidden="true">{item.children ? "›" : item.checked ? "✓" : ""}</span>
    </button>
  ) : <div key={`sep-${index}`} role="separator" className="monaco-code__cascade-sep" />);
  return createPortal(<div data-code-cascade onKeyDown={(event) => {
    if (event.key === "Escape") { event.stopPropagation(); onClose(); anchor.focus(); }
    if (event.key === "Tab") { onClose(); return; }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const menu = (event.target as HTMLElement).closest('[role="menu"]');
      const buttons = Array.from(menu?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
      buttons[(index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length]?.focus();
    }
  }}>
    <div ref={root} role="menu" className="monaco-code__cascade-menu" style={{ ...rootPosition, "--code-menu-row-height": `${rowHeight}px` } as React.CSSProperties}>{renderItems(items)}</div>
    {child && items[child.index]?.children ? <div ref={sub} role="menu" className="monaco-code__cascade-menu" style={subPosition}>{renderItems(items[child.index]!.children!, true)}</div> : null}
  </div>, document.body);
}
