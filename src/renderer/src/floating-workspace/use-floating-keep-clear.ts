// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { useLayoutEffect } from "react";
import type { Bounds } from "./geometry";
const HIGH_CHURN_OR_SELF = ".xterm, .monaco-editor, .chat-messages, .bot-messages, [data-floating-workspace-panel]";

/** Observe Moshi's composers and opt-in protected surfaces without reserving space in their pages. */
export function useFloatingKeepClear(onLayout: (rects: Bounds[]) => void): void {
  useLayoutEffect(() => {
    let frame = 0;
    let watched = new Set<HTMLElement>();
    const resized = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => schedule());
    const measure = (): void => {
      frame = 0;
      const next: Bounds[] = [];
      const targets = new Set<HTMLElement>();
      for (const element of document.querySelectorAll<HTMLElement>(".chat-composer,.bot-composer,[data-floating-workspace-keep-clear]")) {
        if (element.closest("[hidden],[inert],[aria-hidden=true],[data-floating-workspace-panel]")) continue;
        targets.add(element); if (element.parentElement) targets.add(element.parentElement);
        const { left, top, width, height } = element.getBoundingClientRect();
        if (width > 0 && height > 0) next.push({ left, top, width, height });
      }
      for (const element of document.querySelectorAll<HTMLElement>(".workspace__titlebar,.bot-chat__header,.status-bar,[data-floating-workspace-header]")) targets.add(element);
      // Re-observing every measurement would itself queue another ResizeObserver delivery.
      if (targets.size !== watched.size || [...targets].some((node) => !watched.has(node))) {
        resized?.disconnect(); for (const node of targets) resized?.observe(node); watched = targets;
      }
      onLayout(next);
    };
    const schedule = (): void => { if (!frame) frame = requestAnimationFrame(measure); };
    const mutations = new MutationObserver((records) => {
      for (let i = 0; i < records.length; i += 1) {
        const target = records[i].target;
        if (target instanceof Element && target.closest(HIGH_CHURN_OR_SELF)) continue;
        schedule();
        return;
      }
    });
    const onScroll = (event: Event): void => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      for (const node of watched) {
        if (target.contains(node)) { schedule(); return; }
      }
    };
    mutations.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "hidden", "inert", "aria-hidden"] });
    window.addEventListener("resize", schedule); window.addEventListener("scroll", onScroll, { capture: true, passive: true }); measure();
    return () => { resized?.disconnect(); mutations.disconnect(); window.removeEventListener("resize", schedule); window.removeEventListener("scroll", onScroll, true); if (frame) cancelAnimationFrame(frame); };
  }, [onLayout]);
}
