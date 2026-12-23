// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { useCallback, useEffect, useRef, type RefObject } from "react";
/** Keep chrome/close transitions in the panel, but release ownership on a genuine outside press. */
export function useFloatingFocus(root: RefObject<HTMLDivElement | null>, open: boolean, activeId: string | undefined, blocked: boolean): { claim: () => void; focusSurface: () => void } {
  const owned = useRef(false); const state = useRef({ open, blocked }); state.current = { open, blocked };
  const focusSurface = useCallback((): void => {
    if (!state.current.open || state.current.blocked || !root.current) return;
    const pane = root.current.querySelector<HTMLElement>(".floating-workspace__pane.is-focused:not([aria-hidden=true])");
    const input = pane?.querySelector<HTMLElement>("textarea,input,[contenteditable=true],[tabindex='0']");
    (input ?? root.current).focus({ preventScroll: true });
  }, [root]);
  useEffect(() => {
    if (!open) { owned.current = false; return; }
    owned.current = true;
    // Children may already have focused their URL/editor/terminal during mount.
    if (!blocked && !root.current?.contains(document.activeElement)) focusSurface();
  }, [open, root, focusSurface]);
  useEffect(() => {
    const active = document.activeElement;
    const inChrome = active instanceof Element && root.current?.contains(active) && active.closest(".floating-workspace__titlebar");
    if (open && !blocked && owned.current && !inChrome) focusSurface();
  }, [open, activeId, blocked, focusSurface, root]);
  useEffect(() => {
    let reclaim: HTMLElement | null = null;
    const outside = (event: PointerEvent): void => {
      const target = event.target; if (!(target instanceof Element) || root.current?.contains(target) || target.closest("[data-floating-overlay],[data-floating-toggle]")) return;
      owned.current = false; reclaim = null;
      const active = document.activeElement;
      if (active instanceof HTMLElement && root.current?.contains(active)) active.blur();
    };
    const blur = (): void => {
      const active = document.activeElement;
      reclaim = state.current.open && !state.current.blocked && owned.current && active instanceof HTMLElement && root.current?.contains(active) ? active : null;
    };
    const focus = (): void => { if (owned.current && state.current.open && !state.current.blocked && reclaim?.isConnected) reclaim.focus({ preventScroll: true }); reclaim = null; };
    window.addEventListener("pointerdown", outside, true); window.addEventListener("blur", blur); window.addEventListener("focus", focus);
    return () => { window.removeEventListener("pointerdown", outside, true); window.removeEventListener("blur", blur); window.removeEventListener("focus", focus); };
  }, [root]);
  const claim = useCallback(() => { owned.current = true; }, []);
  return { claim, focusSurface };
}
