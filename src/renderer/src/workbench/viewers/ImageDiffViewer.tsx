import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Language } from "../../../../shared/contracts";
import {
  clampImageZoom,
  clampOpacity,
  clampSwipeRatio,
  computeRgbaPixelDiff,
  type ImageDiffMetrics,
  type ImageDiffMode,
} from "./image-diff-engine";
import "./viewers.css";

export type RgbaImagePayload = {
  width: number;
  height: number;
  data: Uint8ClampedArray;
};

export interface ImageDiffViewerProps {
  /** Single-image preview source (or modified image when originalSrc is also provided). */
  src?: string | null;
  /** Original ("before") image source for diff mode. */
  originalSrc?: string | null;
  /** Modified ("after") image source for diff mode. */
  modifiedSrc?: string | null;
  fileName?: string;
  language?: Language;
  initialMode?: ImageDiffMode;
  isNew?: boolean;
  isDeleted?: boolean;
  /** Optional custom RGBA loader (primarily for testing in non-canvas environments). */
  loadImageData?: (src: string) => Promise<RgbaImagePayload>;
  onOpenExternal?: () => void;
  onViewRawSource?: () => void;
}

async function defaultLoadImageData(src: string): Promise<RgbaImagePayload> {
  return new Promise<RgbaImagePayload>((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      const width = img.naturalWidth || img.width;
      const height = img.naturalHeight || img.height;
      if (width <= 0 || height <= 0) {
        reject(new Error("Image has empty dimensions"));
        return;
      }
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        reject(new Error("Canvas 2D context unavailable"));
        return;
      }
      ctx.drawImage(img, 0, 0, width, height);
      const imageData = ctx.getImageData(0, 0, width, height);
      resolve({ width, height, data: imageData.data });
    };
    img.onerror = () => reject(new Error("Failed to decode image for pixel diff"));
    img.src = src;
  });
}

const IMAGE_ZOOM_STEP = 0.25;

export function ImageDiffViewer({
  src,
  originalSrc,
  modifiedSrc,
  fileName = "image",
  language = "en",
  initialMode = "side-by-side",
  isNew = false,
  isDeleted = false,
  loadImageData,
  onOpenExternal,
  onViewRawSource,
}: ImageDiffViewerProps): React.JSX.Element {
  const isZh = language === "zh-CN";
  const resolvedModified = modifiedSrc ?? src ?? null;
  const resolvedOriginal = originalSrc ?? null;
  const hasTwoVersions = Boolean(resolvedOriginal && resolvedModified);

  const [mode, setMode] = useState<ImageDiffMode>(initialMode);
  const [zoom, setZoom] = useState<number>(1);
  const [fitMode, setFitMode] = useState<boolean>(true);
  const [checkerboard, setCheckerboard] = useState<boolean>(true);
  const [swipeRatio, setSwipeRatio] = useState<number>(0.5);
  const [onionOpacity, setOnionOpacity] = useState<number>(0.5);
  const [diffThreshold, setDiffThreshold] = useState<number>(0);

  const [origDims, setOrigDims] = useState<{ width: number; height: number } | null>(null);
  const [modDims, setModDims] = useState<{ width: number; height: number } | null>(null);

  const [pixelDiffState, setPixelDiffState] = useState<{
    loading: boolean;
    metrics: ImageDiffMetrics | null;
    diffRgba: Uint8ClampedArray | null;
    error: string | null;
  }>({ loading: false, metrics: null, diffRgba: null, error: null });

  const swipeStageRef = useRef<HTMLDivElement | null>(null);
  const draggingSwipeRef = useRef<boolean>(false);
  const diffCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const handleZoomStep = useCallback((delta: number) => {
    setFitMode(false);
    setZoom((prev) => clampImageZoom(prev + delta));
  }, []);

  const handleZoomReset = useCallback(() => {
    setFitMode(false);
    setZoom(1);
  }, []);

  const handleFit = useCallback(() => {
    setFitMode(true);
    setZoom(1);
  }, []);

  // Drag handler for Swipe divider
  const updateSwipeFromClientX = useCallback((clientX: number) => {
    const stage = swipeStageRef.current;
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    if (rect.width <= 0) return;
    setSwipeRatio(clampSwipeRatio((clientX - rect.left) / rect.width));
  }, []);

  useEffect(() => {
    const onPointerMove = (event: PointerEvent) => {
      if (!draggingSwipeRef.current) return;
      updateSwipeFromClientX(event.clientX);
    };
    const onPointerUp = () => {
      draggingSwipeRef.current = false;
    };
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
    };
  }, [updateSwipeFromClientX]);

  // Compute RGBA pixel diff when in pixel-diff mode
  useEffect(() => {
    if (!hasTwoVersions || mode !== "pixel-diff" || !resolvedOriginal || !resolvedModified) {
      return;
    }
    let cancelled = false;
    const loader = loadImageData ?? defaultLoadImageData;
    setPixelDiffState((prev) => ({ ...prev, loading: true, error: null }));

    void (async () => {
      try {
        const [before, after] = await Promise.all([
          loader(resolvedOriginal),
          loader(resolvedModified),
        ]);
        if (cancelled) return;
        const { metrics, diffRgba } = computeRgbaPixelDiff(before, after, diffThreshold);
        setPixelDiffState({ loading: false, metrics, diffRgba, error: null });
      } catch (err) {
        if (cancelled) return;
        setPixelDiffState({
          loading: false,
          metrics: null,
          diffRgba: null,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [hasTwoVersions, mode, resolvedOriginal, resolvedModified, diffThreshold, loadImageData]);

  // Paint computed diffRgba onto visible diff canvas
  useEffect(() => {
    const canvas = diffCanvasRef.current;
    const { metrics, diffRgba } = pixelDiffState;
    if (!canvas || !metrics || !diffRgba || metrics.width === 0 || metrics.height === 0) return;
    canvas.width = metrics.width;
    canvas.height = metrics.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    if (typeof ImageData !== "undefined") {
      const copy = new Uint8ClampedArray(diffRgba);
      ctx.putImageData(new ImageData(copy, metrics.width, metrics.height), 0, 0);
    } else {
      const imgData = ctx.createImageData(metrics.width, metrics.height);
      imgData.data.set(diffRgba);
      ctx.putImageData(imgData, 0, 0);
    }
  }, [pixelDiffState]);

  const imgStyle = useMemo<React.CSSProperties>(() => {
    if (fitMode) {
      return { maxWidth: "100%", maxHeight: "70vh", width: "auto", height: "auto" };
    }
    if (modDims) {
      return {
        width: `${Math.round(modDims.width * zoom)}px`,
        height: `${Math.round(modDims.height * zoom)}px`,
      };
    }
    return { transform: `scale(${zoom})`, transformOrigin: "top left" };
  }, [fitMode, modDims, zoom]);

  const singleSrc = resolvedModified ?? resolvedOriginal;
  const activeDims = modDims ?? origDims;
  const changedPct = pixelDiffState.metrics
    ? `${(pixelDiffState.metrics.changedRatio * 100).toFixed(2)}%`
    : null;

  const modes: ReadonlyArray<{ id: ImageDiffMode; label: string }> = [
    { id: "side-by-side", label: isZh ? "并排" : "Side-by-side" },
    { id: "swipe", label: isZh ? "滑动对比" : "Swipe" },
    { id: "onion", label: isZh ? "洋葱皮" : "Onion skin" },
    { id: "pixel-diff", label: isZh ? "像素差异" : "Pixel diff" },
  ];

  return (
    <div className="elo-viewer elo-img" data-testid="image-diff-viewer">
      <div className="elo-viewer__toolbar" role="toolbar" aria-label={isZh ? "图像工具栏" : "Image viewer controls"}>
        {hasTwoVersions ? (
          <div className="elo-viewer__segmented" role="tablist" aria-label={isZh ? "图像对比模式" : "Image diff mode"}>
            {modes.map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={mode === item.id}
                className={`elo-viewer__btn${mode === item.id ? " elo-viewer__btn--active" : ""}`}
                onClick={() => setMode(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>
        ) : (
          <span className="elo-viewer__badge">
            {isNew
              ? isZh ? "新增图像" : "Added image"
              : isDeleted
                ? isZh ? "已删除图像" : "Deleted image"
                : isZh ? "图像预览" : "Image Preview"}
          </span>
        )}

        <span className="elo-viewer__sep" aria-hidden="true" />

        <div className="elo-viewer__group">
          <button
            type="button"
            className="elo-viewer__btn elo-viewer__btn--icon"
            aria-label={isZh ? "缩小图像" : "Zoom out"}
            onClick={() => handleZoomStep(-IMAGE_ZOOM_STEP)}
          >
            −
          </button>
          <span className="elo-viewer__readout" data-testid="image-zoom-readout">
            {fitMode ? (isZh ? "适应" : "Fit") : `${Math.round(zoom * 100)}%`}
          </span>
          <button
            type="button"
            className="elo-viewer__btn elo-viewer__btn--icon"
            aria-label={isZh ? "放大图像" : "Zoom in"}
            onClick={() => handleZoomStep(IMAGE_ZOOM_STEP)}
          >
            +
          </button>
          <button
            type="button"
            className={`elo-viewer__btn${fitMode ? " elo-viewer__btn--active" : ""}`}
            onClick={handleFit}
          >
            {isZh ? "适应" : "Fit"}
          </button>
          <button
            type="button"
            className="elo-viewer__btn"
            onClick={handleZoomReset}
          >
            100%
          </button>
        </div>

        <button
          type="button"
          className={`elo-viewer__btn${checkerboard ? " elo-viewer__btn--active" : ""}`}
          aria-pressed={checkerboard}
          onClick={() => setCheckerboard((prev) => !prev)}
        >
          {isZh ? "透明网格" : "Checkerboard"}
        </button>

        {hasTwoVersions && mode === "swipe" ? (
          <label className="elo-img__slider-group">
            <span>{isZh ? "分割" : "Split"}</span>
            <input
              type="range"
              aria-label={isZh ? "滑动分割比例" : "Swipe split ratio"}
              min={0}
              max={100}
              value={Math.round(swipeRatio * 100)}
              onChange={(event) => setSwipeRatio(clampSwipeRatio(Number(event.target.value) / 100))}
            />
            <span className="elo-viewer__readout">{Math.round(swipeRatio * 100)}%</span>
          </label>
        ) : null}

        {hasTwoVersions && mode === "onion" ? (
          <label className="elo-img__slider-group">
            <span>{isZh ? "透明度" : "Opacity"}</span>
            <input
              type="range"
              aria-label={isZh ? "洋葱皮透明度" : "Onion skin opacity"}
              min={0}
              max={100}
              value={Math.round(onionOpacity * 100)}
              onChange={(event) => setOnionOpacity(clampOpacity(Number(event.target.value) / 100))}
            />
            <span className="elo-viewer__readout">{Math.round(onionOpacity * 100)}%</span>
          </label>
        ) : null}

        {hasTwoVersions && mode === "pixel-diff" ? (
          <>
            <label className="elo-img__slider-group">
              <span>{isZh ? "阈值" : "Threshold"}</span>
              <input
                type="range"
                aria-label={isZh ? "像素容差阈值" : "Pixel diff threshold"}
                min={0}
                max={64}
                value={diffThreshold}
                onChange={(event) => setDiffThreshold(Number(event.target.value))}
              />
              <span className="elo-viewer__readout">{diffThreshold}</span>
            </label>
            {pixelDiffState.metrics ? (
              <span
                className={`elo-viewer__badge ${
                  pixelDiffState.metrics.changedPixels > 0
                    ? "elo-viewer__badge--diff"
                    : "elo-viewer__badge--ok"
                }`}
                data-testid="pixel-diff-badge"
              >
                {pixelDiffState.metrics.changedPixels} {isZh ? "变动像素" : "changed px"} ({changedPct})
              </span>
            ) : null}
            {pixelDiffState.metrics?.dimensionMismatch ? (
              <span className="elo-viewer__badge elo-viewer__badge--warn">
                {isZh ? "尺寸不一致" : "Size mismatch"}
              </span>
            ) : null}
          </>
        ) : null}

        {activeDims ? (
          <span className="elo-viewer__badge" data-testid="image-dimensions">
            {activeDims.width} × {activeDims.height} px
          </span>
        ) : null}

        <span className="elo-viewer__spacer" />

        <div className="elo-viewer__group">
          {onOpenExternal ? (
            <button type="button" className="elo-viewer__btn" onClick={onOpenExternal}>
              {isZh ? "外部打开" : "Open External"}
            </button>
          ) : null}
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

      <div className="elo-img__viewport">
        {!singleSrc ? (
          <div className="elo-viewer__empty">
            <h4>{fileName}</h4>
            <p>
              {isZh
                ? "当前二进制图像数据暂未内联加载，可外部打开查看。"
                : "Image binary data is not inline-loaded for this file."}
            </p>
            {onOpenExternal ? (
              <button
                type="button"
                className="elo-viewer__btn elo-viewer__btn--primary"
                onClick={onOpenExternal}
              >
                {isZh ? "外部打开" : "Open External"}
              </button>
            ) : null}
          </div>
        ) : !hasTwoVersions ? (
          <div
            className={`elo-img__single-frame${checkerboard ? " elo-img__checker" : ""}`}
            data-testid="image-single-preview"
          >
            <img
              className="elo-img__media"
              src={singleSrc}
              alt={fileName}
              style={imgStyle}
              onLoad={(event) => {
                const img = event.currentTarget;
                if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                  setModDims({ width: img.naturalWidth, height: img.naturalHeight });
                }
              }}
            />
          </div>
        ) : mode === "side-by-side" ? (
          <div className="elo-img__side-by-side" data-testid="image-diff-side-by-side">
            <div className="elo-img__pane">
              <div className="elo-img__pane-header">
                <span>{isZh ? "修改前 (Before)" : "Before"}</span>
                {origDims ? <span>{origDims.width} × {origDims.height}</span> : null}
              </div>
              <div className={`elo-img__pane-body${checkerboard ? " elo-img__checker" : ""}`}>
                <img
                  className="elo-img__media"
                  src={resolvedOriginal!}
                  alt={`${fileName} (before)`}
                  style={imgStyle}
                  onLoad={(event) => {
                    const img = event.currentTarget;
                    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                      setOrigDims({ width: img.naturalWidth, height: img.naturalHeight });
                    }
                  }}
                />
              </div>
            </div>
            <div className="elo-img__pane">
              <div className="elo-img__pane-header">
                <span>{isZh ? "修改后 (After)" : "After"}</span>
                {modDims ? <span>{modDims.width} × {modDims.height}</span> : null}
              </div>
              <div className={`elo-img__pane-body${checkerboard ? " elo-img__checker" : ""}`}>
                <img
                  className="elo-img__media"
                  src={resolvedModified!}
                  alt={`${fileName} (after)`}
                  style={imgStyle}
                  onLoad={(event) => {
                    const img = event.currentTarget;
                    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                      setModDims({ width: img.naturalWidth, height: img.naturalHeight });
                    }
                  }}
                />
              </div>
            </div>
          </div>
        ) : mode === "swipe" ? (
          <div
            ref={swipeStageRef}
            className={`elo-img__overlay-stage${checkerboard ? " elo-img__checker" : ""}`}
            data-testid="image-diff-swipe"
            onPointerDown={(event) => {
              draggingSwipeRef.current = true;
              updateSwipeFromClientX(event.clientX);
            }}
          >
            <img
              className="elo-img__media"
              src={resolvedOriginal!}
              alt={`${fileName} (before)`}
              style={imgStyle}
            />
            <div
              className="elo-img__overlay-layer"
              style={{ clipPath: `inset(0 0 0 ${(swipeRatio * 100).toFixed(2)}%)` }}
            >
              <img
                className="elo-img__media"
                src={resolvedModified!}
                alt={`${fileName} (after)`}
                style={imgStyle}
              />
            </div>
            <div
              className="elo-img__swipe-handle"
              style={{ left: `${(swipeRatio * 100).toFixed(2)}%` }}
              role="separator"
              aria-orientation="vertical"
              aria-label={isZh ? "拖动对比分割线" : "Drag comparison divider"}
            >
              <span className="elo-img__swipe-knob" aria-hidden="true">
                ↔
              </span>
            </div>
          </div>
        ) : mode === "onion" ? (
          <div
            className={`elo-img__overlay-stage${checkerboard ? " elo-img__checker" : ""}`}
            data-testid="image-diff-onion"
          >
            <img
              className="elo-img__media"
              src={resolvedOriginal!}
              alt={`${fileName} (before)`}
              style={imgStyle}
            />
            <div className="elo-img__overlay-layer" style={{ opacity: onionOpacity }}>
              <img
                className="elo-img__media"
                src={resolvedModified!}
                alt={`${fileName} (after)`}
                style={imgStyle}
              />
            </div>
          </div>
        ) : (
          <div
            className={`elo-img__overlay-stage${checkerboard ? " elo-img__checker" : ""}`}
            data-testid="image-diff-pixel"
          >
            {pixelDiffState.error ? (
              <div className="elo-viewer__empty">
                <p>{pixelDiffState.error}</p>
              </div>
            ) : (
              <>
                <img
                  className="elo-img__media"
                  src={resolvedOriginal!}
                  alt={`${fileName} (reference)`}
                  style={{ ...imgStyle, opacity: 0.28 }}
                />
                <canvas
                  ref={diffCanvasRef}
                  className="elo-img__overlay-layer elo-img__pixel-canvas"
                  data-testid="pixel-diff-canvas"
                  style={{ width: "100%", height: "100%" }}
                />
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
