import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ipcChannels, type Language } from "../../../../shared/contracts";
import { surfaceWorkbenchChannels as ch } from "../../../../shared/surface-workbench";
import {
  PDF_ZOOM_DEFAULT,
  PdfSessionPositionStore,
  clampPdfZoom,
  computeZoomScrollAnchor,
  loadSavedPdfZoom,
  savePdfZoom,
  stepPdfZoom,
} from "./pdf-state";
import { decodeBase64ToBytes, toDataUrl } from "./viewer-types";
import "./viewers.css";

const defaultPositionStore = new PdfSessionPositionStore();

const BASE_PAGE_WIDTH_PX = 820;
const BASE_PAGE_HEIGHT_PX = 1060;

export interface PdfViewerProps {
  /** Raw PDF bytes; converted to a Blob object URL (revoked on unmount/change). */
  bytes?: Uint8Array | null;
  /** Optional base64-encoded PDF content when raw bytes are not passed directly. */
  base64?: string | null;
  /** Optional pre-built URL (data URL, blob URL, or HTTP URL). */
  src?: string | null;
  fileName?: string;
  filePath?: string;
  hostId?: string;
  language?: Language;
  /** Optional storage override (defaults to localStorage). */
  storage?: Pick<Storage, "getItem" | "setItem">;
  /** Optional scroll position store override (defaults to module singleton). */
  positionStore?: PdfSessionPositionStore;
  onOpenExternal?: () => void;
  onViewRawSource?: () => void;
}

export function PdfViewer({
  bytes,
  base64,
  src,
  fileName = "document.pdf",
  filePath = "",
  hostId = "local",
  language = "en",
  storage,
  positionStore = defaultPositionStore,
  onOpenExternal,
  onViewRawSource,
}: PdfViewerProps): React.JSX.Element {
  const isZh = language === "zh-CN";
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const [zoom, setZoom] = useState<number>(() => loadSavedPdfZoom(storage));
  const zoomRef = useRef<number>(zoom);
  zoomRef.current = zoom;

  const resolvedBytes = useMemo<Uint8Array | null>(() => {
    if (bytes && bytes.byteLength > 0) return bytes;
    if (base64 && base64.length > 0) {
      try {
        return decodeBase64ToBytes(base64);
      } catch {
        return null;
      }
    }
    return null;
  }, [bytes, base64]);

  const [objectUrl, setObjectUrl] = useState<string | null>(null);

  useEffect(() => {
    if (src) {
      setObjectUrl(null);
      return;
    }
    if (!resolvedBytes) {
      setObjectUrl(null);
      return;
    }
    if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
      const blob = new Blob([new Uint8Array(resolvedBytes)], { type: "application/pdf" });
      const created = URL.createObjectURL(blob);
      setObjectUrl(created);
      return () => {
        if (typeof URL.revokeObjectURL === "function") {
          URL.revokeObjectURL(created);
        }
      };
    }
    if (base64) {
      setObjectUrl(toDataUrl(base64, "application/pdf"));
      return;
    }
    setObjectUrl(null);
  }, [resolvedBytes, base64, src]);

  const pdfUrl = src || objectUrl;

  const applyZoom = useCallback(
    (
      nextZoomRaw: number,
      anchor?: { cursorX: number; cursorY: number },
    ) => {
      const oldZoom = zoomRef.current;
      const nextZoom = clampPdfZoom(nextZoomRaw);
      if (nextZoom === oldZoom) return;
      zoomRef.current = nextZoom;
      setZoom(nextZoom);
      savePdfZoom(nextZoom, storage);

      const viewport = viewportRef.current;
      if (viewport && anchor) {
        const nextScroll = computeZoomScrollAnchor({
          oldZoom,
          newZoom: nextZoom,
          scrollLeft: viewport.scrollLeft,
          scrollTop: viewport.scrollTop,
          cursorX: anchor.cursorX,
          cursorY: anchor.cursorY,
        });
        viewport.scrollLeft = nextScroll.scrollLeft;
        viewport.scrollTop = nextScroll.scrollTop;
      }
    },
    [storage],
  );

  const handleStepZoom = useCallback(
    (direction: "in" | "out" | "reset") => {
      applyZoom(stepPdfZoom(zoomRef.current, direction));
    },
    [applyZoom],
  );

  // Restore saved scroll position per `${hostId}:${filePath}`
  useEffect(() => {
    if (!filePath) return;
    const saved = positionStore.get(hostId, filePath);
    const viewport = viewportRef.current;
    if (!saved || !viewport) return;
    viewport.scrollTop = saved.scrollTop;
  }, [hostId, filePath, positionStore, pdfUrl]);

  const handleScroll = useCallback(() => {
    const viewport = viewportRef.current;
    if (!viewport || !filePath) return;
    const maxScroll = Math.max(1, viewport.scrollHeight - viewport.clientHeight);
    const offsetRatio = Math.min(1, Math.max(0, viewport.scrollTop / maxScroll));
    const estimatedPage = Math.max(
      1,
      Math.floor(viewport.scrollTop / Math.max(1, BASE_PAGE_HEIGHT_PX * zoomRef.current)) + 1,
    );
    positionStore.set(hostId, filePath, {
      page: estimatedPage,
      offsetRatio,
      scrollTop: viewport.scrollTop,
    });
  }, [filePath, hostId, positionStore]);

  // Trackpad pinch / Ctrl+wheel zoom-at-cursor
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const rect = viewport.getBoundingClientRect();
      const cursorX = event.clientX - rect.left;
      const cursorY = event.clientY - rect.top;
      const direction = event.deltaY < 0 ? "in" : "out";
      applyZoom(stepPdfZoom(zoomRef.current, direction), { cursorX, cursorY });
    };
    viewport.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      viewport.removeEventListener("wheel", onWheel);
    };
  }, [applyZoom]);

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (!(event.metaKey || event.ctrlKey)) return;
      if (event.key === "=" || event.key === "+") {
        event.preventDefault();
        handleStepZoom("in");
      } else if (event.key === "-" || event.key === "_") {
        event.preventDefault();
        handleStepZoom("out");
      } else if (event.key === "0") {
        event.preventDefault();
        handleStepZoom("reset");
      }
    },
    [handleStepZoom],
  );

  const handleOpenExternal = useCallback(() => {
    if (onOpenExternal) {
      onOpenExternal();
      return;
    }
    if (filePath && hostId) {
      void window.moshi?.invoke(ch.revealInFinder, { hostId, path: filePath }).catch(() => undefined);
      return;
    }
    if (pdfUrl && /^https?:\/\//iu.test(pdfUrl)) {
      void window.moshi?.invoke(ipcChannels.externalOpen, { url: pdfUrl }).catch(() => undefined);
    }
  }, [filePath, hostId, onOpenExternal, pdfUrl]);

  const handleDownload = useCallback(() => {
    if (!pdfUrl) return;
    const anchor = document.createElement("a");
    anchor.href = pdfUrl;
    anchor.download = fileName;
    anchor.rel = "noopener noreferrer";
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
  }, [fileName, pdfUrl]);

  const zoomPercent = Math.round(zoom * 100);
  const frameWidth = Math.round(BASE_PAGE_WIDTH_PX * zoom);
  const frameHeight = Math.round(BASE_PAGE_HEIGHT_PX * zoom);

  return (
    <div
      className="elo-viewer elo-pdf"
      tabIndex={0}
      onKeyDown={handleKeyDown}
      data-testid="pdf-viewer"
    >
      <div className="elo-viewer__toolbar" role="toolbar" aria-label={isZh ? "PDF 工具栏" : "PDF controls"}>
        <div className="elo-viewer__group">
          <button
            type="button"
            className="elo-viewer__btn elo-viewer__btn--icon"
            aria-label={isZh ? "缩小" : "Zoom out"}
            title={isZh ? "缩小 (⌘-)" : "Zoom out (Cmd/Ctrl -)"}
            onClick={() => handleStepZoom("out")}
          >
            −
          </button>
          <span className="elo-viewer__readout" data-testid="pdf-zoom-readout">
            {zoomPercent}%
          </span>
          <button
            type="button"
            className="elo-viewer__btn elo-viewer__btn--icon"
            aria-label={isZh ? "放大" : "Zoom in"}
            title={isZh ? "放大 (⌘=)" : "Zoom in (Cmd/Ctrl =)"}
            onClick={() => handleStepZoom("in")}
          >
            +
          </button>
          <button
            type="button"
            className="elo-viewer__btn"
            aria-label={isZh ? "重置缩放" : "Reset zoom"}
            title={isZh ? "重置缩放 (⌘0)" : "Reset zoom (Cmd/Ctrl 0)"}
            disabled={Math.abs(zoom - PDF_ZOOM_DEFAULT) < 0.001}
            onClick={() => handleStepZoom("reset")}
          >
            {isZh ? "重置" : "Reset"}
          </button>
        </div>

        <span className="elo-viewer__spacer" />

        <div className="elo-viewer__group">
          {pdfUrl ? (
            <button
              type="button"
              className="elo-viewer__btn"
              onClick={handleDownload}
              aria-label={isZh ? "下载 PDF" : "Download PDF"}
            >
              {isZh ? "下载" : "Download"}
            </button>
          ) : null}
          <button
            type="button"
            className="elo-viewer__btn"
            onClick={handleOpenExternal}
            aria-label={isZh ? "外部打开" : "Open External"}
          >
            {isZh ? "外部打开" : "Open External"}
          </button>
          {onViewRawSource ? (
            <button
              type="button"
              className="elo-viewer__btn elo-viewer__btn--ghost"
              onClick={onViewRawSource}
            >
              {isZh ? "查看源码" : "View Raw Source"}
            </button>
          ) : null}
        </div>
      </div>

      <div
        ref={viewportRef}
        className="elo-pdf__viewport"
        onScroll={handleScroll}
        data-testid="pdf-viewport"
      >
        {pdfUrl ? (
          <div className="elo-pdf__stage">
            <div
              className="elo-pdf__frame-wrap"
              style={{ width: `${frameWidth}px`, height: `${frameHeight}px` }}
            >
              <iframe
                className="elo-pdf__frame"
                title={fileName}
                src={pdfUrl}
              />
            </div>
          </div>
        ) : (
          <div className="elo-viewer__empty">
            <h4>{fileName}</h4>
            <p>
              {isZh
                ? "当前二进制 PDF 内容暂未内联加载，可使用系统应用外部打开。"
                : "PDF preview data is not inline-loaded for this file. Use Open External to view it in your system PDF reader."}
            </p>
            <button
              type="button"
              className="elo-viewer__btn elo-viewer__btn--primary"
              onClick={handleOpenExternal}
            >
              {isZh ? "外部打开" : "Open External"}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
