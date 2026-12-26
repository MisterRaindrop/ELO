// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import type { FloatingWorkspace } from "../../../shared/floating-workspace";
import { floatingWorkspaceChannels as ch } from "../../../shared/settings/floating-workspace-channels";
import type { Bounds } from "./geometry";
import { invokeFloating } from "./client";

const HIGH_CHURN_CONTENT = ".xterm, .monaco-editor, .chat-messages, .bot-messages";

/** Native child views must yield to app dialogs and follow DOM split/resize geometry. */
export function useBrowserSurfaces(root: RefObject<HTMLElement | null>, open: boolean, workspace: FloatingWorkspace | undefined, blocked: boolean, bounds: Bounds, dragging: boolean): void {
  const scheduleSync = useRef<(() => void) | null>(null);
  // Moving the panel changes no observed dimensions. Share the existing RAF
  // with resize/mutation events, including the final committed bounds.
  useLayoutEffect(() => {
    scheduleSync.current?.();
  }, [bounds.left, bounds.top, bounds.width, bounds.height, dragging]);
  useEffect(() => {
    const panel = root.current;
    if (!panel) return;
    if (!open || blocked) {
      void invokeFloating(ch.browserSync, []).catch(() => undefined);
      return;
    }
    const surfaceNodes = panel.querySelectorAll<HTMLElement>("[data-floating-browser-surface]");
    if (surfaceNodes.length === 0) {
      void invokeFloating(ch.browserSync, []).catch(() => undefined);
      return;
    }
    let frame = 0; let last = "";
    const sync = (): void => {
      frame = 0;
      const modal = [...document.querySelectorAll<HTMLElement>("[aria-modal='true']")].some((node) => !node.closest("[hidden], [inert], [aria-hidden='true']"));
      const surfaces = modal ? [] : [...panel.querySelectorAll<HTMLElement>("[data-floating-browser-surface]")].flatMap((node) => {
        if (node.closest("[hidden], [inert], [aria-hidden='true']") || !node.getClientRects().length) return [];
        const rect = node.getBoundingClientRect(); return [{ id: node.dataset.floatingBrowserSurface, bounds: { x: rect.left, y: rect.top, width: rect.width, height: rect.height } }];
      });
      const serialized = JSON.stringify(surfaces); if (last === serialized) return; last = serialized;
      void invokeFloating(ch.browserSync, surfaces).catch(() => undefined);
    };
    const schedule = (): void => { if (!frame) frame = requestAnimationFrame(sync); };
    scheduleSync.current = schedule;
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
    observer?.observe(panel); surfaceNodes.forEach((node) => observer?.observe(node));
    const mutations = new MutationObserver((records) => {
      for (let i = 0; i < records.length; i += 1) {
        const target = records[i].target;
        if (target instanceof Element && target.closest(HIGH_CHURN_CONTENT)) continue;
        schedule();
        return;
      }
    });
    mutations.observe(document.body, { childList: true, attributes: true, subtree: true, attributeFilter: ["class", "hidden", "inert", "aria-hidden", "aria-modal"] });
    window.addEventListener("resize", schedule); sync();
    return () => { scheduleSync.current = null; observer?.disconnect(); mutations.disconnect(); window.removeEventListener("resize", schedule); if (frame) cancelAnimationFrame(frame); void invokeFloating(ch.browserSync, []).catch(() => undefined); };
  }, [root, open, workspace, blocked]);
}
