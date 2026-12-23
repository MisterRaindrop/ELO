import { useCallback, useEffect, useRef, useState } from "react";
import type {
  AutopilotBrowserCommand,
  DesignModeCapture,
} from "../../../shared/autopilot-contracts";
import type { Language } from "../../../shared/contracts";
import {
  surfaceWorkbenchChannels as surfaceCh,
  type SurfaceWebActionRequest,
  type SurfaceWorkbenchEvent,
} from "../../../shared/surface-workbench";
import { activeLanguage } from "../locale";
import { useSurfaceWebviews } from "../workbench/surfaces/use-surface-webviews";

export type BrowserViewportPreset = "desktop" | "tablet" | "mobile";

export interface BrowserPixelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserCommandOutcome {
  requestId: string;
  action: AutopilotBrowserCommand["action"];
  ok: boolean;
  result?: unknown;
  url?: string;
  capture?: DesignModeCapture;
  error?: string;
}

export interface EmbeddedBrowserPaneProps {
  active?: boolean;
  runId: string;
  initialUrl?: string;
  language?: Language;
  pendingCommand?: AutopilotBrowserCommand | null;
  onCommandResult?: (outcome: BrowserCommandOutcome) => void;
  /** @deprecated Prefer `onCommandResult`. */
  onCommandHandled?: (outcome: BrowserCommandOutcome) => void;
  onCapturePixels?: (rect: BrowserPixelRect) => Promise<{ dataUrl: string }>;
  onNavigate?: (url: string) => void | Promise<void>;
  onSendCapture: (capture: DesignModeCapture, note: string) => void | Promise<void>;
}

export const SCREENSHOT_UNAVAILABLE_ERROR =
  "当前环境无法捕获真实页面像素截图（请确认内嵌浏览器已打开并可见）";

export const FALLBACK_IFRAME_SANDBOX = "allow-scripts allow-forms";

export function hasNativeSurfaceWebHost(): boolean {
  return typeof window !== "undefined" && typeof window.moshi?.invoke === "function";
}

export function autopilotSurfaceWebId(runId: string): string {
  return `autopilot-browser:${runId}`;
}

export function screenshotUnavailableError(language?: Language): string {
  return activeLanguage(language) === "en"
    ? "Unable to capture real page pixels in this environment (make sure the embedded browser is open and visible)."
    : SCREENSHOT_UNAVAILABLE_ERROR;
}

const VIEWPORT_WIDTHS: Record<BrowserViewportPreset, string> = {
  desktop: "100%",
  tablet: "768px",
  mobile: "390px",
};

const CAPTURED_STYLE_KEYS = [
  "display",
  "position",
  "width",
  "height",
  "color",
  "backgroundColor",
  "fontSize",
  "fontWeight",
  "fontFamily",
  "padding",
  "margin",
  "borderRadius",
  "border",
] as const;

const UNSAFE_PROTOCOL_RE = /^(?:javascript|data|vbscript|file):/iu;
const HTTP_PROTOCOL_RE = /^https?:\/\//iu;

export function normalizeBrowserUrl(raw: string, language?: Language): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (UNSAFE_PROTOCOL_RE.test(trimmed)) {
    throw new Error(
      activeLanguage(language) === "en"
        ? "Unsupported URL protocol. Only http:// and https:// are allowed."
        : "不支持不安全的 URL 协议，仅支持 http:// 或 https://",
    );
  }
  if (HTTP_PROTOCOL_RE.test(trimmed)) {
    return trimmed;
  }
  return `http://${trimmed}`;
}

export function toCaptureRect(
  rect: { left: number; top: number; width: number; height: number } | DOMRect,
): BrowserPixelRect | null {
  const width = Math.round(rect.width);
  const height = Math.round(rect.height);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }
  const x = Math.max(0, Math.floor(rect.left));
  const y = Math.max(0, Math.floor(rect.top));
  return { x, y, width, height };
}

export function computeElementViewportRect(
  iframeRect: { left: number; top: number; width: number; height: number },
  elementRect: { left: number; top: number; width: number; height: number },
): BrowserPixelRect | null {
  const baseRect = toCaptureRect(iframeRect);
  if (!baseRect) return null;
  if (elementRect.width <= 0 || elementRect.height <= 0) {
    return baseRect;
  }
  const iframeRight = iframeRect.left + iframeRect.width;
  const iframeBottom = iframeRect.top + iframeRect.height;
  const left = Math.max(iframeRect.left, iframeRect.left + elementRect.left);
  const top = Math.max(iframeRect.top, iframeRect.top + elementRect.top);
  const right = Math.min(iframeRight, iframeRect.left + elementRect.left + elementRect.width);
  const bottom = Math.min(iframeBottom, iframeRect.top + elementRect.top + elementRect.height);
  const clamped = toCaptureRect({
    left,
    top,
    width: right - left,
    height: bottom - top,
  });
  return clamped ?? baseRect;
}

export function buildCssSelector(el: Element): string {
  if (el.id) {
    return `#${el.id}`;
  }
  const parts: string[] = [];
  let current: Element | null = el;
  let depth = 0;

  while (current && depth < 4) {
    const tag = current.tagName.toLowerCase();
    if (current.id) {
      parts.unshift(`#${current.id}`);
      break;
    }
    const classList = Array.from(current.classList)
      .filter((cls) => cls && !cls.startsWith("ap-"))
      .slice(0, 2);
    let segment = tag;
    if (classList.length > 0) {
      segment += `.${classList.join(".")}`;
    } else if (current.parentElement) {
      const siblings = Array.from(current.parentElement.children).filter(
        (child) => child.tagName === current?.tagName,
      );
      if (siblings.length > 1) {
        const index = siblings.indexOf(current) + 1;
        segment += `:nth-of-type(${index})`;
      }
    }
    parts.unshift(segment);
    if (tag === "body" || tag === "html") break;
    current = current.parentElement;
    depth += 1;
  }

  return parts.join(" > ");
}

export function captureElementFromDocument(
  el: Element,
  url: string,
  screenshotDataUrl?: string,
): DesignModeCapture {
  const selector = buildCssSelector(el);
  const tagName = el.tagName.toLowerCase();
  const textSnippet = (el.textContent ?? "").replace(/\s+/gu, " ").trim().slice(0, 240);
  const outerHtml = (el.outerHTML ?? "").slice(0, 2000);
  const rect = el.getBoundingClientRect();
  const boundingBox = {
    x: Math.round(rect.left),
    y: Math.round(rect.top),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  };

  const computedStyles: Record<string, string> = {};
  const view = el.ownerDocument?.defaultView ?? (typeof window !== "undefined" ? window : null);
  if (view?.getComputedStyle) {
    const style = view.getComputedStyle(el);
    for (const key of CAPTURED_STYLE_KEYS) {
      const value = style[key];
      if (value) {
        computedStyles[key] = value;
      }
    }
  }

  return {
    url,
    selector,
    tagName,
    textSnippet,
    outerHtml,
    computedStyles,
    boundingBox,
    ...(screenshotDataUrl ? { screenshotDataUrl } : {}),
    capturedAt: new Date().toISOString(),
  };
}

function isDomElement(value: EventTarget | null): value is Element {
  return (
    value !== null &&
    typeof value === "object" &&
    "nodeType" in value &&
    (value as { nodeType: unknown }).nodeType === 1 &&
    "tagName" in value &&
    typeof (value as { tagName: unknown }).tagName === "string"
  );
}

interface HighlightBox {
  left: number;
  top: number;
  width: number;
  height: number;
  label: string;
}

export function EmbeddedBrowserPane({
  active = true,
  runId,
  initialUrl = "http://127.0.0.1:5173",
  language,
  pendingCommand = null,
  onCommandResult,
  onCommandHandled,
  onCapturePixels,
  onNavigate,
  onSendCapture,
}: EmbeddedBrowserPaneProps) {
  const lang = activeLanguage(language);
  const en = lang === "en";
  const nativeWebHost = hasNativeSurfaceWebHost();
  const surfaceWebId = autopilotSurfaceWebId(runId);
  const [urlInput, setUrlInput] = useState(initialUrl);
  const [activeUrl, setActiveUrl] = useState(initialUrl);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [viewport, setViewport] = useState<BrowserViewportPreset>("desktop");
  const [designMode, setDesignMode] = useState(false);
  const [crossOriginBlocked, setCrossOriginBlocked] = useState(false);
  const [urlError, setUrlError] = useState<string | null>(null);
  const [highlight, setHighlight] = useState<HighlightBox | null>(null);
  const [capture, setCaptureRaw] = useState<DesignModeCapture | null>(null);
  const [webState, setWebState] = useState<{
    url: string;
    title: string;
    back: boolean;
    forward: boolean;
    loading: boolean;
    failed?: boolean;
  } | null>(null);
  const captureRunIdRef = useRef<string | null>(null);
  const captureGenerationRef = useRef(0);
  const previousRunIdRef = useRef<string>(runId);
  const [syncedRunId, setSyncedRunId] = useState<string>(runId);
  const setCapture = useCallback(
    (next: DesignModeCapture | null | ((prev: DesignModeCapture | null) => DesignModeCapture | null)) => {
      setCaptureRaw((prev) => {
        const resolved = typeof next === "function" ? next(prev) : next;
        captureRunIdRef.current = resolved ? runId : null;
        return resolved;
      });
    },
    [runId],
  );
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);
  const [showManualCapture, setShowManualCapture] = useState(false);
  const [manualSelector, setManualSelector] = useState("");
  const [manualText, setManualText] = useState("");
  const [manualStyles, setManualStyles] = useState("");

  const paneRef = useRef<HTMLDivElement | null>(null);
  const webSlotRef = useRef<HTMLDivElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const handledCommandIdRef = useRef<string | null>(null);
  const mountedRef = useRef(true);

  const ownsNativeWebview = active && nativeWebHost;

  useSurfaceWebviews(
    paneRef,
    ownsNativeWebview,
    `${surfaceWebId}:${activeUrl}:${viewport}:${reloadNonce}`,
    !active,
    ownsNativeWebview,
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!nativeWebHost) {
      setWebState(null);
      return;
    }
    const unsubscribe = window.moshi?.onSurfaceWorkbench?.((event: SurfaceWorkbenchEvent) => {
      if (event.type === "web-element-picked" && event.id === surfaceWebId) {
        setCapture(event.capture);
        setDesignMode(false);
        return;
      }
      if (event.type !== "web-state" || event.id !== surfaceWebId) return;
      setWebState({
        url: event.url,
        title: event.title,
        back: event.back,
        forward: event.forward,
        loading: event.loading,
        failed: event.failed,
      });
    });
    return () => {
      unsubscribe?.();
    };
  }, [nativeWebHost, setCapture, surfaceWebId]);

  useEffect(() => {
    if (!nativeWebHost || !active) return;
    void window.moshi
      ?.invoke(surfaceCh.webInspectMode, { id: surfaceWebId, enabled: designMode })
      .catch(() => undefined);
    return () => {
      if (designMode) {
        void window.moshi
          ?.invoke(surfaceCh.webInspectMode, { id: surfaceWebId, enabled: false })
          .catch(() => undefined);
      }
    };
  }, [active, designMode, nativeWebHost, surfaceWebId]);

  useEffect(() => {
    if (!nativeWebHost) return;
    return () => {
      void window.moshi?.invoke(surfaceCh.webClose, { id: surfaceWebId }).catch(() => undefined);
    };
  }, [nativeWebHost, surfaceWebId]);

  const invokeNativeWebAction = useCallback(
    (action: SurfaceWebActionRequest["action"], url?: string): void => {
      if (!nativeWebHost) return;
      const payload: SurfaceWebActionRequest = {
        id: surfaceWebId,
        action,
        ...(url ? { url } : {}),
      };
      void window.moshi.invoke(surfaceCh.webAction, payload).catch(() => undefined);
    },
    [nativeWebHost, surfaceWebId],
  );

  const emitCommandOutcome = useCallback(
    (outcome: BrowserCommandOutcome): void => {
      onCommandResult?.(outcome);
      onCommandHandled?.(outcome);
    },
    [onCommandHandled, onCommandResult],
  );

  const capturePixelsForRect = useCallback(
    async (rect: BrowserPixelRect | null): Promise<string | undefined> => {
      if (!onCapturePixels || !rect) return undefined;
      try {
        const res = await onCapturePixels(rect);
        const dataUrl = typeof res?.dataUrl === "string" ? res.dataUrl.trim() : "";
        return dataUrl || undefined;
      } catch {
        return undefined;
      }
    },
    [onCapturePixels],
  );

  const captureIframePixels = useCallback(async (): Promise<{
    dataUrl: string;
    rect: BrowserPixelRect;
  } | null> => {
    const surfaceEl = nativeWebHost ? webSlotRef.current : iframeRef.current;
    const rect = surfaceEl ? toCaptureRect(surfaceEl.getBoundingClientRect()) : null;
    if (nativeWebHost) {
      try {
        const direct = await window.moshi?.invoke<{ dataUrl?: string; width?: number; height?: number }>(
          surfaceCh.webCaptureScreenshot,
          { id: surfaceWebId },
        );
        const directUrl = typeof direct?.dataUrl === "string" ? direct.dataUrl.trim() : "";
        if (directUrl) {
          return {
            dataUrl: directUrl,
            rect: rect ?? {
              x: 0,
              y: 0,
              width: direct?.width && direct.width > 0 ? direct.width : 1280,
              height: direct?.height && direct.height > 0 ? direct.height : 720,
            },
          };
        }
      } catch {
        // Fall through to onCapturePixels when direct guest capture is unavailable
      }
    }
    if (!surfaceEl || !onCapturePixels || !rect) return null;
    const dataUrl = await capturePixelsForRect(rect);
    if (!dataUrl) return null;
    return { dataUrl, rect };
  }, [capturePixelsForRect, nativeWebHost, onCapturePixels, surfaceWebId]);

  useEffect(() => {
    if (previousRunIdRef.current !== runId) {
      previousRunIdRef.current = runId;
      captureGenerationRef.current += 1;
      setDesignMode(false);
      setCapture(null);
      setNote("");
      setHighlight(null);
      setCrossOriginBlocked(false);
      const nextUrl = initialUrl || "http://127.0.0.1:5173";
      setUrlInput(nextUrl);
      setActiveUrl(nextUrl);
      setSyncedRunId(runId);
      return;
    }
    if (initialUrl && initialUrl !== activeUrl && !pendingCommand) {
      captureGenerationRef.current += 1;
      setUrlInput(initialUrl);
      setActiveUrl(initialUrl);
      setCapture(null);
      setHighlight(null);
      setCrossOriginBlocked(false);
    }
    // Only reset when run changes or initialUrl changes externally.
  }, [runId, initialUrl]);

  const navigateTo = useCallback(
    (
      rawUrl: string,
      options?: { notifyHost?: boolean },
    ): { ok: boolean; url?: string; error?: string } => {
      try {
        const normalized = normalizeBrowserUrl(rawUrl, lang);
        if (!normalized) {
          const msg = en ? "Please enter a valid preview URL" : "请输入有效的预览地址";
          setUrlError(msg);
          return { ok: false, error: msg };
        }
        captureGenerationRef.current += 1;
        setUrlError(null);
        setUrlInput(normalized);
        setActiveUrl(normalized);
        setCrossOriginBlocked(false);
        setHighlight(null);
        setCapture(null);
        captureRunIdRef.current = null;
        if (nativeWebHost) {
          invokeNativeWebAction("navigate", normalized);
        }
        if (options?.notifyHost !== false) {
          void onNavigate?.(normalized);
        }
        return { ok: true, url: normalized };
      } catch (err) {
        const message = err instanceof Error ? err.message : en ? "Invalid URL" : "地址无效";
        setUrlError(message);
        return { ok: false, error: message };
      }
    },
    [en, invokeNativeWebAction, lang, nativeWebHost, onNavigate, setCapture],
  );

  const attachDesignModeListeners = useCallback((): (() => void) | undefined => {
    if (!designMode || nativeWebHost) {
      setHighlight(null);
      return undefined;
    }

    const iframe = iframeRef.current;
    if (!iframe) return undefined;

    let doc: Document | null = null;
    try {
      doc = iframe.contentDocument;
      // Access a property on location/body to trigger cross-origin SecurityError early if blocked.
      if (!doc || !doc.body) {
        setCrossOriginBlocked(true);
        return undefined;
      }
      void doc.location?.href;
      setCrossOriginBlocked(false);
    } catch {
      setCrossOriginBlocked(true);
      return undefined;
    }

    const handleMove = (event: MouseEvent): void => {
      const target = event.target;
      if (!isDomElement(target)) return;
      const rect = target.getBoundingClientRect();
      setHighlight({
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
        label: `<${target.tagName.toLowerCase()}> ${buildCssSelector(target)}`,
      });
    };

    const handleLeave = (): void => {
      setHighlight(null);
    };

    const handleClick = (event: MouseEvent): void => {
      const target = event.target;
      if (!isDomElement(target)) return;
      event.preventDefault();
      event.stopPropagation();
      const captured = captureElementFromDocument(target, activeUrl);
      setCapture(captured);
      setHighlight(null);

      if (onCapturePixels) {
        const viewportRect = computeElementViewportRect(
          iframe.getBoundingClientRect(),
          target.getBoundingClientRect(),
        );
        if (viewportRect) {
          const gen = captureGenerationRef.current;
          void capturePixelsForRect(viewportRect).then((dataUrl) => {
            if (!mountedRef.current || captureGenerationRef.current !== gen || !dataUrl) return;
            setCapture((prev) =>
              prev === captured ? { ...prev, screenshotDataUrl: dataUrl } : prev,
            );
          });
        }
      }
    };

    doc.addEventListener("mousemove", handleMove, true);
    doc.addEventListener("mouseleave", handleLeave, true);
    doc.addEventListener("click", handleClick, true);

    return () => {
      try {
        doc?.removeEventListener("mousemove", handleMove, true);
        doc?.removeEventListener("mouseleave", handleLeave, true);
        doc?.removeEventListener("click", handleClick, true);
      } catch {
        // Ignore cross-origin teardown errors.
      }
    };
  }, [activeUrl, capturePixelsForRect, designMode, nativeWebHost, onCapturePixels, setCapture]);

  useEffect(() => {
    return attachDesignModeListeners();
  }, [attachDesignModeListeners, reloadNonce]);

  const buildCurrentPageCapture = useCallback(
    (
      screenshotDataUrl?: string,
      pixelRect?: BrowserPixelRect,
    ): { capture: DesignModeCapture; crossOrigin: boolean } => {
      let crossOrigin = false;
      if (!nativeWebHost) {
        const iframe = iframeRef.current;
        try {
          const doc = iframe?.contentDocument;
          if (doc?.body) {
            return {
              capture: captureElementFromDocument(doc.body, activeUrl, screenshotDataUrl),
              crossOrigin: false,
            };
          }
        } catch {
          crossOrigin = true;
        }
      }
      const fallbackBox = pixelRect ?? {
        x: 0,
        y: 0,
        width: viewport === "mobile" ? 390 : viewport === "tablet" ? 768 : 1280,
        height: 720,
      };
      return {
        capture: {
          url: activeUrl,
          selector: "body",
          tagName: "body",
          textSnippet: `Viewport (${viewport}) snapshot of ${activeUrl}`,
          outerHtml: nativeWebHost
            ? `<!-- Native WebContentsView snapshot: ${activeUrl} -->`
            : `<!-- Cross-origin page snapshot: ${activeUrl} -->`,
          computedStyles: { viewport },
          boundingBox: fallbackBox,
          ...(screenshotDataUrl ? { screenshotDataUrl } : {}),
          capturedAt: new Date().toISOString(),
        },
        crossOrigin,
      };
    },
    [activeUrl, nativeWebHost, viewport],
  );

  useEffect(() => {
    if (!pendingCommand || pendingCommand.runId !== runId || syncedRunId !== runId) return;
    if (handledCommandIdRef.current === pendingCommand.requestId) return;
    handledCommandIdRef.current = pendingCommand.requestId;

    if (pendingCommand.action === "open") {
      const targetUrl = pendingCommand.url || activeUrl;
      const result = navigateTo(targetUrl, { notifyHost: false });
      emitCommandOutcome({
        requestId: pendingCommand.requestId,
        action: "open",
        ok: result.ok,
        url: result.url,
        ...(result.ok
          ? { result: { ok: true, url: result.url } }
          : { error: result.error ?? (en ? "Navigation failed" : "导航失败") }),
      });
      return;
    }

    if (pendingCommand.action === "inspect") {
      setDesignMode(true);
      const gen = captureGenerationRef.current;
      const cmdRequestId = pendingCommand.requestId;
      const cmdRunId = runId;
      const cmdUrl = activeUrl;
      void (async () => {
        const matchingCapture =
          capture && captureRunIdRef.current === cmdRunId && capture.url === cmdUrl
            ? capture
            : null;
        let snapshot: DesignModeCapture;
        let crossOrigin = false;
        if (matchingCapture) {
          snapshot = matchingCapture;
        } else {
          const pixelResult = await captureIframePixels();
          if (!mountedRef.current || captureGenerationRef.current !== gen) {
            emitCommandOutcome({
              requestId: cmdRequestId,
              action: "inspect",
              ok: false,
              url: cmdUrl,
              error: "Browser capture cancelled because the active task or preview URL changed.",
            });
            return;
          }
          const built = buildCurrentPageCapture(pixelResult?.dataUrl, pixelResult?.rect);
          snapshot = built.capture;
          crossOrigin = built.crossOrigin;
        }
        if (!mountedRef.current || captureGenerationRef.current !== gen) {
          emitCommandOutcome({
            requestId: cmdRequestId,
            action: "inspect",
            ok: false,
            url: cmdUrl,
            error: "Browser capture cancelled because the active task or preview URL changed.",
          });
          return;
        }
        if (crossOrigin) {
          setCrossOriginBlocked(true);
        }
        setCapture(snapshot);
        captureRunIdRef.current = cmdRunId;
        emitCommandOutcome({
          requestId: cmdRequestId,
          action: "inspect",
          ok: true,
          url: cmdUrl,
          capture: snapshot,
          result: {
            url: cmdUrl,
            capture: snapshot,
          },
        });
      })();
      return;
    }

    if (pendingCommand.action === "screenshot") {
      const gen = captureGenerationRef.current;
      const cmdRequestId = pendingCommand.requestId;
      const cmdRunId = runId;
      const cmdUrl = activeUrl;
      void (async () => {
        const pixelResult = await captureIframePixels();
        if (!mountedRef.current || captureGenerationRef.current !== gen) {
          emitCommandOutcome({
            requestId: cmdRequestId,
            action: "screenshot",
            ok: false,
            url: cmdUrl,
            error: "Browser capture cancelled because the active task or preview URL changed.",
          });
          return;
        }
        if (!pixelResult) {
          emitCommandOutcome({
            requestId: cmdRequestId,
            action: "screenshot",
            ok: false,
            url: cmdUrl,
            error: screenshotUnavailableError(lang),
          });
          return;
        }
        const matchingCapture =
          capture && captureRunIdRef.current === cmdRunId && capture.url === cmdUrl
            ? capture
            : null;
        let snapshot: DesignModeCapture;
        let crossOrigin = false;
        if (matchingCapture) {
          snapshot = { ...matchingCapture, screenshotDataUrl: pixelResult.dataUrl };
        } else {
          const built = buildCurrentPageCapture(pixelResult.dataUrl, pixelResult.rect);
          snapshot = built.capture;
          crossOrigin = built.crossOrigin;
        }
        if (crossOrigin) {
          setCrossOriginBlocked(true);
        }
        setCapture(snapshot);
        captureRunIdRef.current = cmdRunId;
        emitCommandOutcome({
          requestId: cmdRequestId,
          action: "screenshot",
          ok: true,
          url: cmdUrl,
          capture: snapshot,
          result: {
            url: cmdUrl,
            dataUrl: pixelResult.dataUrl,
            screenshotDataUrl: pixelResult.dataUrl,
            rect: pixelResult.rect,
            capture: snapshot,
          },
        });
      })();
    }
  }, [
    activeUrl,
    buildCurrentPageCapture,
    capture,
    captureIframePixels,
    emitCommandOutcome,
    en,
    lang,
    navigateTo,
    pendingCommand,
    runId,
    setCapture,
    syncedRunId,
  ]);

  const handleManualCaptureCreate = (): void => {
    const selector = manualSelector.trim() || "body";
    const parsedStyles: Record<string, string> = {};
    for (const line of manualStyles.split("\n")) {
      const idx = line.indexOf(":");
      if (idx > 0) {
        const key = line.slice(0, idx).trim();
        const val = line.slice(idx + 1).trim();
        if (key && val) parsedStyles[key] = val;
      }
    }
    const boundingBox = { x: 0, y: 0, width: 320, height: 120 };
    const created: DesignModeCapture = {
      url: activeUrl,
      selector,
      tagName: selector.split(/[.#\s>]/u)[0] || "div",
      textSnippet: manualText.trim() || `Manual element capture for ${selector}`,
      outerHtml: `<!-- Manual capture (${selector}) -->`,
      computedStyles: parsedStyles,
      boundingBox,
      capturedAt: new Date().toISOString(),
    };
    setCapture(created);
    setShowManualCapture(false);
    setManualSelector("");
    setManualText("");
    setManualStyles("");

    if (onCapturePixels) {
      const gen = captureGenerationRef.current;
      void captureIframePixels().then((pixelResult) => {
        if (!mountedRef.current || captureGenerationRef.current !== gen || !pixelResult) return;
        setCapture((prev) =>
          prev === created ? { ...prev, screenshotDataUrl: pixelResult.dataUrl } : prev,
        );
      });
    }
  };

  const handleSendToAgent = async (): Promise<void> => {
    if (!capture) return;
    setSending(true);
    try {
      await onSendCapture(capture, note.trim());
      setNote("");
    } finally {
      setSending(false);
    }
  };

  return (
    <div
      ref={paneRef}
      className="ap-browser-pane"
      data-testid="embedded-browser-pane"
      data-browser-host={nativeWebHost ? "webcontentsview" : "iframe-fallback"}
    >
      <div className="ap-browser-toolbar">
        <form
          className="ap-browser-url-form"
          onSubmit={(e) => {
            e.preventDefault();
            navigateTo(urlInput);
          }}
        >
          {nativeWebHost && (
            <>
              <button
                type="button"
                className="ap-btn ap-btn--ghost"
                aria-label={en ? "Back" : "后退"}
                title={en ? "Back" : "后退"}
                disabled={webState !== null && !webState.back}
                onClick={() => invokeNativeWebAction("back")}
              >
                ←
              </button>
              <button
                type="button"
                className="ap-btn ap-btn--ghost"
                aria-label={en ? "Forward" : "前进"}
                title={en ? "Forward" : "前进"}
                disabled={webState !== null && !webState.forward}
                onClick={() => invokeNativeWebAction("forward")}
              >
                →
              </button>
            </>
          )}
          <input
            type="text"
            className="ap-input ap-browser-url-input"
            aria-label={en ? "Preview URL" : "预览地址"}
            placeholder="http://127.0.0.1:5173"
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
          />
          <button type="submit" className="ap-btn ap-btn--ghost">
            {en ? "Open" : "打开"}
          </button>
          <button
            type="button"
            className="ap-btn ap-btn--ghost"
            onClick={() => {
              if (nativeWebHost) {
                invokeNativeWebAction("reload");
              }
              setReloadNonce((n) => n + 1);
            }}
          >
            {en ? "Reload" : "刷新"}
          </button>
        </form>

        <div className="ap-browser-presets" role="group" aria-label={en ? "Viewport presets" : "视口预设"}>
          {(["desktop", "tablet", "mobile"] as const).map((preset) => (
            <button
              key={preset}
              type="button"
              className={`ap-btn ap-btn--chip ${viewport === preset ? "is-active" : ""}`}
              onClick={() => setViewport(preset)}
            >
              {preset === "desktop" ? "Desktop" : preset === "tablet" ? "Tablet" : "Mobile"}
            </button>
          ))}
        </div>

        <div className="ap-browser-mode-actions">
          <button
            type="button"
            className={`ap-btn ${designMode ? "ap-btn--primary" : "ap-btn--ghost"}`}
            aria-pressed={designMode}
            onClick={() => setDesignMode((prev) => !prev)}
          >
            Design Mode {designMode ? (en ? "On" : "已开启") : ""}
          </button>
          <button
            type="button"
            className="ap-btn ap-btn--ghost"
            onClick={() => setShowManualCapture((prev) => !prev)}
          >
            {en ? "Capture Element Manually" : "手动捕获节点"}
          </button>
        </div>
      </div>

      {urlError && (
        <div className="ap-banner ap-banner--danger" role="alert">
          {urlError}
        </div>
      )}

      {designMode && nativeWebHost && (
        <div className="ap-banner" role="status">
          <span>
            {en
              ? "Click any element in the preview to inspect and capture it (press Esc to cancel)."
              : "在预览页面中点击任意元素即可拾取并截图（按 Esc 取消）。"}
          </span>
          <button
            type="button"
            className="ap-btn ap-btn--ghost ap-btn--sm"
            onClick={() => {
              const gen = captureGenerationRef.current;
              void captureIframePixels().then((pixelResult) => {
                if (!mountedRef.current || captureGenerationRef.current !== gen) return;
                const built = buildCurrentPageCapture(pixelResult?.dataUrl, pixelResult?.rect);
                setCapture(built.capture);
              });
            }}
          >
            {en ? "Capture Page Snapshot" : "生成页面快照"}
          </button>
        </div>
      )}

      {designMode && !nativeWebHost && crossOriginBlocked && (
        <div className="ap-banner ap-banner--warn" role="status">
          <span>
            {en
              ? "This page is restricted by browser cross-origin security policies, so iframe DOM inspection is unavailable. Use Manual Capture or Page Snapshot to send context to the Agent."
              : "当前页面受浏览器跨域安全策略限制，无法直接读取 iframe 内 DOM。你可以使用“手动捕获节点”或截取页面快照发送给 Agent。"}
          </span>
          <button
            type="button"
            className="ap-btn ap-btn--ghost ap-btn--sm"
            onClick={() => setShowManualCapture(true)}
          >
            {en ? "Enter Element Manually" : "手动填写节点"}
          </button>
          <button
            type="button"
            className="ap-btn ap-btn--ghost ap-btn--sm"
            onClick={() => {
              const gen = captureGenerationRef.current;
              void captureIframePixels().then((pixelResult) => {
                if (!mountedRef.current || captureGenerationRef.current !== gen) return;
                const built = buildCurrentPageCapture(pixelResult?.dataUrl, pixelResult?.rect);
                if (built.crossOrigin) {
                  setCrossOriginBlocked(true);
                }
                setCapture(built.capture);
              });
            }}
          >
            {en ? "Capture Page Snapshot" : "生成页面快照"}
          </button>
        </div>
      )}

      {showManualCapture && (
        <div className="ap-browser-manual-form">
          <div className="ap-browser-manual-form__row">
            <input
              type="text"
              className="ap-input"
              aria-label={en ? "Target CSS selector or area" : "目标 CSS 选择器或区域"}
              placeholder={
                en
                  ? "CSS selector or component area, e.g. .hero-title / top navbar"
                  : "CSS 选择器或组件位置，例如 .hero-title / 顶部导航栏"
              }
              value={manualSelector}
              onChange={(e) => setManualSelector(e.target.value)}
            />
            <input
              type="text"
              className="ap-input"
              aria-label={en ? "Element text summary" : "元素文本摘要"}
              placeholder={
                en ? "Element text or current appearance summary" : "元素文案或当前表现摘要"
              }
              value={manualText}
              onChange={(e) => setManualText(e.target.value)}
            />
          </div>
          <textarea
            className="ap-textarea"
            rows={2}
            aria-label={en ? "Style notes" : "样式说明"}
            placeholder={
              en
                ? "Optional CSS key: value pairs (one per line, e.g. color: #ff0000)"
                : "可选 CSS 键值对（每行一条，例如 color: #ff0000）"
            }
            value={manualStyles}
            onChange={(e) => setManualStyles(e.target.value)}
          />
          <div className="ap-browser-manual-form__actions">
            <button
              type="button"
              className="ap-btn ap-btn--ghost"
              onClick={() => setShowManualCapture(false)}
            >
              {en ? "Cancel" : "取消"}
            </button>
            <button
              type="button"
              className="ap-btn ap-btn--primary"
              onClick={handleManualCaptureCreate}
            >
              {en ? "Add to Context Tray" : "捕获到上下文托盘"}
            </button>
          </div>
        </div>
      )}

      <div className="ap-browser-stage">
        <div
          className={`ap-browser-viewport ap-browser-viewport--${viewport}`}
          style={{ width: VIEWPORT_WIDTHS[viewport] }}
        >
          {nativeWebHost ? (
            <div
              ref={webSlotRef}
              className="right-surface-web-slot ap-browser-web-slot"
              style={{ width: "100%", height: "100%" }}
              data-testid="embedded-browser-web-slot"
              data-surface-web-id={surfaceWebId}
              data-surface-web-kind="browser"
              data-surface-web-url={activeUrl}
              data-surface-web-reclaim-policy="stateful-interactive"
              role="region"
              aria-label={en ? "Native WebContentsView preview" : "原生 WebContentsView 预览"}
            >
              {webState?.loading
                ? (en ? "Loading preview…" : "正在加载预览…")
                : webState?.failed
                  ? (en ? "Preview failed to load. Check the URL or click Reload." : "预览加载失败，请检查地址或点击刷新。")
                  : ""}
            </div>
          ) : (
            <iframe
              key={`${activeUrl}-${reloadNonce}`}
              ref={iframeRef}
              title="Embedded Preview"
              src={activeUrl}
              className="ap-browser-iframe"
              sandbox={FALLBACK_IFRAME_SANDBOX}
              onLoad={() => {
                if (designMode) {
                  attachDesignModeListeners();
                }
              }}
            />
          )}

          {designMode && highlight && (
            <div
              className="ap-browser-highlight"
              style={{
                left: `${highlight.left}px`,
                top: `${highlight.top}px`,
                width: `${highlight.width}px`,
                height: `${highlight.height}px`,
              }}
              aria-hidden="true"
            >
              <span className="ap-browser-highlight__tag">{highlight.label}</span>
            </div>
          )}
        </div>
      </div>

      {capture && (
        <section className="ap-capture-tray" aria-label="Captured Context">
          <div className="ap-capture-tray__header">
            <div className="ap-capture-tray__title">
              <strong>Captured Context</strong>
              <code className="ap-pill ap-pill--mono">{capture.selector}</code>
              <span className="ap-pill">{capture.tagName}</span>
              <span className="ap-muted">
                {capture.boundingBox.width}×{capture.boundingBox.height}
              </span>
            </div>
            <button
              type="button"
              className="ap-btn ap-btn--text"
              onClick={() => setCapture(null)}
            >
              {en ? "Clear" : "清空"}
            </button>
          </div>

          <div className="ap-capture-tray__body">
            {capture.screenshotDataUrl && (
              <img
                src={capture.screenshotDataUrl}
                alt={`Captured ${capture.selector}`}
                className="ap-capture-tray__thumb"
              />
            )}
            <div className="ap-capture-tray__details">
              {capture.textSnippet && (
                <div className="ap-capture-tray__snippet">{capture.textSnippet}</div>
              )}
              {Object.keys(capture.computedStyles).length > 0 && (
                <div className="ap-capture-tray__styles">
                  {Object.entries(capture.computedStyles)
                    .slice(0, 6)
                    .map(([k, v]) => (
                      <span key={k} className="ap-pill ap-pill--mono">
                        {k}: {v}
                      </span>
                    ))}
                </div>
              )}
              <div className="ap-capture-tray__send-row">
                <textarea
                  className="ap-textarea"
                  rows={2}
                  aria-label={en ? "Edit instructions" : "修改指令"}
                  placeholder={
                    en
                      ? "Optional instructions (e.g. increase button spacing by 8px and use primary color)"
                      : "补充修改说明（可选，例如：把这个按钮间距加大 8px 并改用主色）"
                  }
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                />
                <button
                  type="button"
                  className="ap-btn ap-btn--primary"
                  disabled={sending}
                  onClick={() => void handleSendToAgent()}
                >
                  {sending
                    ? en
                      ? "Sending..."
                      : "发送中..."
                    : en
                      ? "Send to Agent"
                      : "发送给 Agent 修改"}
                </button>
              </div>
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
