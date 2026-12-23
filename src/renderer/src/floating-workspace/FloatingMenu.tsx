// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { useLayoutEffect, useRef, useState } from "react";
import type { Point } from "./geometry";
export interface FloatingMenuState { id: string; point: Point; opener: HTMLElement | null }
export function FloatingMenu({ state, dismiss, children }: { state: FloatingMenuState; dismiss: (restore: boolean) => void; children: React.ReactNode }): React.JSX.Element {
  const root = useRef<HTMLDivElement>(null); const [point, setPoint] = useState(state.point);
  useLayoutEffect(() => {
    const node = root.current; if (!node) return;
    const rect = node.getBoundingClientRect();
    setPoint({ x: Math.max(8, Math.min(state.point.x, window.innerWidth - (rect.width || 288) - 8)), y: Math.max(36, Math.min(state.point.y, window.innerHeight - rect.height - 36)) });
    node.querySelector<HTMLElement>("[role=menuitem]:not(:disabled)")?.focus({ preventScroll: true });
    const outside = (event: PointerEvent): void => { if (event.target instanceof Node && !node.contains(event.target)) dismiss(false); };
    window.addEventListener("pointerdown", outside, true);
    return () => window.removeEventListener("pointerdown", outside, true);
  }, [state, dismiss]);
  return <div ref={root} className="floating-workspace__menu" data-floating-overlay role="menu" style={{ left: point.x, top: point.y }} onKeyDown={(event) => {
    if (event.key === "Escape" || event.key === "Tab") { if (event.key === "Escape") event.preventDefault(); event.stopPropagation(); dismiss(true); return; }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=menuitem]:not(:disabled)")];
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : (index + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length;
    items[next]?.focus();
  }}>{children}</div>;
}
