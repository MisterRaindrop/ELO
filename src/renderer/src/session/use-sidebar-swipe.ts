import { useCallback, useEffect, useRef, useState, type WheelEvent } from "react";

export interface SidebarSwipe {
  openKey: string | undefined;
  close(): void;
  onWheel(key: string, event: WheelEvent<HTMLElement>): void;
}

/** One gesture owner for all sidebar rows, including nested worktrees. */
export function useSidebarSwipe(): SidebarSwipe {
  const [openKey, setOpenKey] = useState<string>();
  const gesture = useRef({ key: "", distance: 0, at: 0 });
  const close = useCallback(() => { setOpenKey(undefined); gesture.current = { key: "", distance: 0, at: 0 }; }, []);
  useEffect(() => {
    const outside = (event: Event): void => {
      if (!(event.target instanceof Element) || event.target.closest("[data-swipe-open='true']") === null) close();
    };
    const keydown = (event: KeyboardEvent): void => { if (event.key === "Escape") close(); };
    const wheel = (event: globalThis.WheelEvent): void => { if (Math.abs(event.deltaY) >= Math.abs(event.deltaX) && event.deltaY !== 0) close(); };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("mousedown", outside, true);
    document.addEventListener("keydown", keydown, true);
    document.addEventListener("dragstart", close, true);
    document.addEventListener("wheel", wheel, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("mousedown", outside, true);
      document.removeEventListener("keydown", keydown, true);
      document.removeEventListener("dragstart", close, true);
      document.removeEventListener("wheel", wheel, true);
    };
  }, [close]);
  return { openKey, close, onWheel(key, event) {
    if (Math.abs(event.deltaX) <= Math.abs(event.deltaY)) return;
    event.stopPropagation();
    if (event.deltaX < 0) { close(); return; }
    const now = Date.now();
    if (gesture.current.key !== key || now - gesture.current.at > 300) gesture.current = { key, distance: 0, at: now };
    gesture.current.at = now;
    gesture.current.distance += event.deltaX;
    if (gesture.current.distance >= 36) setOpenKey(key);
  } };
}
