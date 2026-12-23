// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { useLayoutEffect, useRef, useState, type DragEvent, type RefObject } from "react";
import type { FloatingTab } from "../../../shared/floating-workspace";
import type { FloatingCopy } from "./copy";
import { FloatingIcon } from "./FloatingIcon";
interface Props {
  tabs: FloatingTab[]; activeId?: string; t: FloatingCopy; width: number; title: (tab: FloatingTab) => string;
  dragged: RefObject<string | null>; activate: (id: string) => void; close: (id: string) => void; rename: (tab: FloatingTab) => void;
  reorder: (id: string, target: string, after: boolean) => void;
  context: (tab: FloatingTab, event: React.MouseEvent<HTMLElement>) => void;
}
export function FloatingTabStrip({ tabs, activeId, t, width, title, dragged, activate, close, rename, reorder, context }: Props): React.JSX.Element {
  const strip = useRef<HTMLDivElement>(null); const [overflow, setOverflow] = useState({ any: false, start: false, end: false });
  const keyboardTarget = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (keyboardTarget.current !== activeId) return;
    const frame = requestAnimationFrame(() => {
      const target = [...strip.current?.querySelectorAll<HTMLButtonElement>("[role=tab]") ?? []].find((node) => node.dataset.tabButton === activeId);
      target?.focus({ preventScroll: true }); keyboardTarget.current = null;
    });
    return () => cancelAnimationFrame(frame);
  }, [activeId]);
  const measure = (): void => { const el = strip.current; if (el) setOverflow({ any: el.scrollWidth > el.clientWidth + 1, start: el.scrollLeft > 1, end: el.scrollLeft + el.clientWidth < el.scrollWidth - 1 }); };
  useLayoutEffect(() => {
    const el = strip.current; if (!el) return;
    const active = [...el.querySelectorAll<HTMLElement>("[data-tab-id]")].find((node) => node.dataset.tabId === activeId);
    if (active) {
      const outer = el.getBoundingClientRect(); const inner = active.getBoundingClientRect();
      if (inner.left < outer.left) el.scrollLeft += inner.left - outer.left;
      else if (inner.right > outer.right) el.scrollLeft += inner.right - outer.right;
    }
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(el); for (const child of el.children) observer?.observe(child);
    const wheel = (event: WheelEvent): void => { if (el.scrollWidth <= el.clientWidth || event.ctrlKey || event.metaKey) return; const before = el.scrollLeft; el.scrollLeft += Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY; if (before !== el.scrollLeft) event.preventDefault(); measure(); };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => { observer?.disconnect(); el.removeEventListener("wheel", wheel); };
  }, [tabs, activeId, width]);
  const scroll = (direction: number): void => { const el = strip.current; if (el) { el.scrollLeft += direction * Math.max(144, el.clientWidth * .7); measure(); } };
  const dragOver = (event: DragEvent): void => {
    if (!dragged.current) return; event.preventDefault(); event.dataTransfer.dropEffect = "move";
    const el = strip.current; if (!el) return; const rect = el.getBoundingClientRect();
    if (event.clientX < rect.left + 24) el.scrollLeft -= 24; else if (event.clientX > rect.right - 24) el.scrollLeft += 24;
    measure();
  };
  return <div className="floating-workspace__tab-navigation" data-floating-no-drag>
    {overflow.any && <button type="button" className="floating-workspace__scroll" aria-label={t.scrollLeft} title={t.scrollLeft} disabled={!overflow.start} onClick={() => scroll(-1)}><FloatingIcon name="left" /></button>}
    <div className="floating-workspace__tabs" ref={strip} role="tablist" aria-label={t.title} onScroll={measure} onDragOver={dragOver} onKeyDown={(event) => {
      if (event.altKey || event.ctrlKey || event.metaKey || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault(); const index = tabs.findIndex((tab) => tab.id === activeId);
      const next = tabs[event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : (index + (event.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
      if (next) { keyboardTarget.current = next.id; activate(next.id); }
    }}>
      {tabs.map((tab) => <div key={tab.id} data-tab-id={tab.id} className={`floating-workspace__tab${activeId === tab.id ? " is-active" : ""}`} draggable
        onDragStart={(event) => { dragged.current = tab.id; event.dataTransfer.setData("text/moshi-floating-tab", tab.id); event.dataTransfer.effectAllowed = "move"; }} onDragEnd={() => { dragged.current = null; }}
        onDrop={(event) => { if (!dragged.current) return; event.preventDefault(); event.stopPropagation(); const rect = event.currentTarget.getBoundingClientRect(); reorder(dragged.current, tab.id, event.clientX > rect.left + rect.width / 2); dragged.current = null; }}
        onContextMenu={(event) => context(tab, event)} onMouseDown={(event) => { if (event.button === 1) event.preventDefault(); }} onAuxClick={(event) => { if (event.button === 1) { event.preventDefault(); close(tab.id); } }}>
        <button type="button" role="tab" data-tab-button={tab.id} tabIndex={activeId === tab.id ? 0 : -1} aria-selected={activeId === tab.id} title={title(tab)} onClick={() => activate(tab.id)} onDoubleClick={() => rename(tab)}><FloatingIcon name={tab.kind} /><span>{title(tab)}</span></button>
        <button className="floating-workspace__tab-close" type="button" aria-label={`${t.close}: ${title(tab)}`} title={t.close} tabIndex={activeId === tab.id ? 0 : -1} onClick={() => close(tab.id)}><FloatingIcon name="close" /></button>
      </div>)}
    </div>
    {overflow.any && <button type="button" className="floating-workspace__scroll" aria-label={t.scrollRight} title={t.scrollRight} disabled={!overflow.end} onClick={() => scroll(1)}><FloatingIcon name="right" /></button>}
  </div>;
}
