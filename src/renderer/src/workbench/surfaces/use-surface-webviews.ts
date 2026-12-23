import { useLayoutEffect, type RefObject } from "react";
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
  const effectiveVisible = visible && !paused;

  useLayoutEffect(() => {
    if (!ownsWebviews) return;
    return () => {
      if (typeof window !== "undefined" && window.moshi?.invoke) {
        void window.moshi.invoke(ch.webSync, []).catch(() => undefined);
      }
    };
  }, [ownsWebviews]);

  useLayoutEffect(() => {
    // Cached, inactive panels must never hide the active scope's guests.
    if (!ownsWebviews) return;
    if (typeof window === "undefined" || !window.moshi?.invoke) return;

    const panel = root.current;
    if (!effectiveVisible || !panel) {
      void window.moshi.invoke(ch.webSync, []).catch(() => undefined);
      return;
    }

    const webSlots = panel.querySelectorAll<HTMLElement>("[data-surface-web-id]");
    if (webSlots.length === 0) {
      void window.moshi.invoke(ch.webSync, []).catch(() => undefined);
      return;
    }

    const highChurnContent = ".xterm, .monaco-editor, .chat-messages, .bot-messages";
    let frame = 0;
    let lastPayload = "";

    const covered = (): boolean => {
      const modalOpen = [...document.querySelectorAll<HTMLElement>("[aria-modal='true']")].some(
        (node) => !node.closest("[hidden], [inert], [aria-hidden='true']"),
      );
      const floatingOpen = Boolean(document.querySelector("[data-floating-workspace-panel].is-open"));
      return modalOpen || floatingOpen;
    };
    const sync = (): void => {
      frame = 0;
      const specs: SurfaceWebSyncItem[] = covered() ? [] : collectSurfaceWebSyncSpecs(panel);

      const serialized = JSON.stringify(specs);
      if (serialized === lastPayload) return;
      lastPayload = serialized;
      void window.moshi.invoke(ch.webSync, specs).catch(() => undefined);
    };

    const schedule = (): void => {
      if (!frame) frame = requestAnimationFrame(sync);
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
      // A modal/floating panel must hide native guests before the next paint.
      if (covered()) {
        if (frame) cancelAnimationFrame(frame);
        sync();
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
      ],
    });

    window.addEventListener("resize", schedule);
    sync();

    return () => {
      resizeObserver?.disconnect();
      panelObserver.disconnect();
      mutationObserver.disconnect();
      window.removeEventListener("resize", schedule);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [root, effectiveVisible, revision, ownsWebviews]);
}
