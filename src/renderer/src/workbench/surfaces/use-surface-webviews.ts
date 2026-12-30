import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";
import {
  surfaceWorkbenchChannels as ch,
  type SurfaceWebSyncItem,
} from "../../../../shared/surface-workbench";

export type SurfaceWebReclaimPolicy = NonNullable<SurfaceWebSyncItem["reclaimPolicy"]>;

/**
 * Collects native `WebContentsView` guest bounds from workbench DOM slots.
 *
 * All workbench browser, HTML preview, and design-preview surfaces route through
 * Electron's `WebContentsView`-backed `SurfaceWebHost` via `[data-surface-web-id]`
 * placeholder slots rather than legacy `<webview>` tags or ad-hoc `<iframe>` elements.
 */
export function collectSurfaceWebSyncSpecs(panel: HTMLElement): SurfaceWebSyncItem[] {
  return [...panel.querySelectorAll<HTMLElement>("[data-surface-web-id]")].flatMap((node) => {
    const tag = node.tagName.toLowerCase();
    if (tag === "webview" || tag === "iframe") {
      return [];
    }
    if (node.closest("[hidden], [inert], [aria-hidden='true']") || !node.getClientRects().length) {
      return [];
    }
    const id = node.dataset.surfaceWebId;
    const kind = node.dataset.surfaceWebKind === "code" ? "code" : "browser";
    const url = node.dataset.surfaceWebUrl;
    if (!id || !url) return [];
    const rect = node.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return [];
    const rawPolicy = node.dataset.surfaceWebReclaimPolicy;
    const reclaimPolicy: SurfaceWebReclaimPolicy | undefined =
      rawPolicy === "ephemeral-preview" || rawPolicy === "stateful-interactive"
        ? rawPolicy
        : undefined;
    const profileId = node.dataset.surfaceWebProfileId?.trim() || undefined;
    return [{
      id,
      kind,
      url,
      bounds: {
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height,
      },
      ...(reclaimPolicy ? { reclaimPolicy } : {}),
      ...(profileId ? { profileId } : {}),
    }];
  });
}

export function useSurfaceWebviews(
  root: RefObject<HTMLElement | null>,
  visible: boolean,
  revision: string,
  paused = false,
  ownsWebviews = true,
): void {
  const wasVisible = useRef(false);
  // A revision replaces the observers, but the native host keeps its last bounds.
  const lastPayload = useRef<string | undefined>(undefined);
  const publish = useCallback((specs: SurfaceWebSyncItem[], force = false) => {
    if (typeof window === "undefined" || !window.moshi?.invoke) return;
    const serialized = specs.length ? JSON.stringify(specs) : "[]";
    if (!force && serialized === lastPayload.current) return;
    lastPayload.current = serialized;
    void window.moshi.invoke(ch.webSync, specs).catch(() => {
      if (lastPayload.current === serialized) lastPayload.current = undefined;
    });
  }, []);

  useLayoutEffect(() => {
    if (!ownsWebviews) {
      // Another scope controls the window-wide host until we take it back.
      lastPayload.current = undefined;
      return;
    }
    return () => publish([]);
  }, [ownsWebviews, publish]);

  useLayoutEffect(() => {
    // A view switch needs an explicit clear even if a drag already paused the guest.
    const becameHidden = wasVisible.current && !visible;
    wasVisible.current = ownsWebviews && visible;
    // Cached, inactive panels must never hide the active scope's guests.
    if (!ownsWebviews) return;
    if (typeof window === "undefined" || !window.moshi?.invoke) return;

    const panel = root.current;
    if (!visible || paused || !panel) {
      publish([], becameHidden);
      return;
    }

    const webSlots = panel.querySelectorAll<HTMLElement>("[data-surface-web-id]");
    if (webSlots.length === 0) {
      publish([]);
      return;
    }

    const highChurnContent = ".xterm, .monaco-editor, .chat-messages, .bot-messages";
    let frame: number | undefined;
    const layout = panel.closest<HTMLElement>(".hub-layout");
    const moving = () => layout?.hasAttribute("data-sidebar-motion") || layout?.classList.contains("hub-layout--resizing");

    const covered = (): boolean => {
      const modalOpen = [...document.querySelectorAll<HTMLElement>("[aria-modal='true']")].some(
        (node) => !node.closest("[hidden], [inert], [aria-hidden='true']"),
      );
      const floatingOpen = Boolean(document.querySelector("[data-floating-workspace-panel].is-open"));
      return modalOpen || floatingOpen;
    };
    const sync = (): void => {
      frame = undefined;
      publish(moving() || covered() ? [] : collectSurfaceWebSyncSpecs(panel));
    };

    const schedule = (): void => {
      if (!moving()) frame ??= requestAnimationFrame(sync);
    };

    const resizeObserver = typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
    resizeObserver?.observe(panel);
    webSlots.forEach((node) => resizeObserver?.observe(node));

    const panelObserver = new MutationObserver(schedule);
    panelObserver.observe(panel, {
      childList: true,
      attributes: true,
      subtree: true,
      attributeFilter: [
        "class",
        "style",
        "hidden",
        "inert",
        "aria-hidden",
        "data-surface-web-url",
        "data-surface-web-reclaim-policy",
        "data-surface-web-profile-id",
      ],
    });

    const mutationObserver = new MutationObserver((records) => {
      let relevant = false;
      for (let i = 0; i < records.length; i += 1) {
        const target = records[i].target;
        if (target instanceof Element && (panel.contains(target) || target.closest(highChurnContent))) continue;
        relevant = true;
        break;
      }
      if (!relevant) return;
      // Hide guests before paint. Removing the motion marker on either settlement
      // or cancellation schedules a single read of the final slot geometry.
      if (moving() || covered()) {
        if (frame !== undefined) cancelAnimationFrame(frame);
        frame = undefined;
        publish([]);
      } else schedule();
    });
    mutationObserver.observe(document.body, {
      childList: true,
      attributes: true,
      subtree: true,
      attributeFilter: [
        "class",
        "hidden",
        "inert",
        "aria-hidden",
        "aria-modal",
        "data-sidebar-motion",
      ],
    });

    window.addEventListener("resize", schedule);
    sync();

    return () => {
      resizeObserver?.disconnect();
      panelObserver.disconnect();
      mutationObserver.disconnect();
      window.removeEventListener("resize", schedule);
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [root, visible, paused, revision, ownsWebviews, publish]);
}
