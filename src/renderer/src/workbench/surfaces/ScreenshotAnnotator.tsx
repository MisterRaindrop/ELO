import { useCallback, useEffect, useRef, useState } from "react";
import { formatAnnotatedScreenshotPrompt, type BrowserAnnotationItem } from "../../../../shared/browser-agent-loop";
import type { Language } from "../../../../shared/contracts";

export interface ScreenshotAnnotatorProps {
  screenshotDataUrl: string;
  pageUrl?: string;
  language: Language;
  onCancel(): void;
  onSendToAgent(payload: {
    prompt: string;
    imageDataUrl: string;
    annotations: BrowserAnnotationItem[];
  }): Promise<void> | void;
}

const COLORS = ["#ff3b30", "#ff9500", "#0a84ff", "#30d158"] as const;
const DEFAULT_CANVAS_WIDTH = 960;
const DEFAULT_CANVAS_HEIGHT = 600;

const copy = {
  "zh-CN": {
    title: "截图标注",
    boxTool: "框选区域",
    pinTool: "数字图钉",
    undo: "撤销",
    clear: "清空",
    cancel: "取消",
    send: "发送到 Agent",
    sending: "发送中…",
    emptyHint: "在截图上拖拽画框，或切换到图钉模式点击放置编号标记。",
    notePlaceholder: "为该标注添加说明…",
    overallLabel: "整体修改说明",
    overallPlaceholder: "补充整体修改或排查要求（可选）…",
    remove: "删除标注",
    box: "框选",
    pin: "图钉",
  },
  en: {
    title: "Annotate Screenshot",
    boxTool: "Box",
    pinTool: "Pin",
    undo: "Undo",
    clear: "Clear",
    cancel: "Cancel",
    send: "Send to Agent",
    sending: "Sending…",
    emptyHint: "Drag on the screenshot to draw a box, or switch to Pin mode to place numbered markers.",
    notePlaceholder: "Add a note for this annotation…",
    overallLabel: "Overall instructions",
    overallPlaceholder: "Optional overall instructions for the agent…",
    remove: "Remove annotation",
    box: "Box",
    pin: "Pin",
  },
} as const;

export function drawAnnotationsOnContext(
  ctx: CanvasRenderingContext2D,
  annotations: readonly BrowserAnnotationItem[],
  scaleX = 1,
  scaleY = 1,
): void {
  const scale = (scaleX + scaleY) / 2;
  const lineWidth = Math.max(2, Math.round(2.5 * scale));
  const badgeRadius = Math.max(10, Math.round(12 * scale));
  const fontSize = Math.max(11, Math.round(12 * scale));

  for (const item of annotations) {
    ctx.save();
    if (item.kind === "box") {
      const x = item.x * scaleX;
      const y = item.y * scaleY;
      const w = (item.width ?? 0) * scaleX;
      const h = (item.height ?? 0) * scaleY;

      ctx.fillStyle = `${item.color}24`;
      ctx.fillRect(x, y, w, h);
      ctx.strokeStyle = item.color;
      ctx.lineWidth = lineWidth;
      ctx.strokeRect(x, y, w, h);

      // Numbered badge at top-left of box
      const bx = x + badgeRadius * 0.7;
      const by = y + badgeRadius * 0.7;
      ctx.beginPath();
      ctx.arc(bx, by, badgeRadius, 0, Math.PI * 2);
      ctx.fillStyle = item.color;
      ctx.fill();
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = Math.max(1.5, 1.8 * scale);
      ctx.stroke();

      ctx.fillStyle = "#ffffff";
      ctx.font = `700 ${fontSize}px -apple-system, BlinkMacSystemFont, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(String(item.index), bx, by);
    } else {
      const px = item.x * scaleX;
      const py = item.y * scaleY;
      ctx.beginPath();
      ctx.arc(px, py, badgeRadius, 0, Math.PI * 2);
      ctx.fillStyle = item.color;
      ctx.fill();
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = Math.max(2, 2.2 * scale);
      ctx.stroke();

      ctx.fillStyle = "#ffffff";
      ctx.font = `700 ${fontSize}px -apple-system, BlinkMacSystemFont, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(String(item.index), px, py);
    }
    ctx.restore();
  }
}

export async function flattenAnnotatedImage(
  screenshotDataUrl: string,
  annotations: readonly BrowserAnnotationItem[],
  canvasSize?: { width: number; height: number },
): Promise<string> {
  if (typeof document === "undefined") return screenshotDataUrl;
  const baseWidth = canvasSize?.width || DEFAULT_CANVAS_WIDTH;
  const baseHeight = canvasSize?.height || DEFAULT_CANVAS_HEIGHT;

  const img = await new Promise<HTMLImageElement | null>((resolve) => {
    if (typeof Image === "undefined") {
      resolve(null);
      return;
    }
    const el = new Image();
    let settled = false;
    const finish = (result: HTMLImageElement | null): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const timer = setTimeout(() => finish(null), 500);
    el.onload = () => {
      clearTimeout(timer);
      finish(el);
    };
    el.onerror = () => {
      clearTimeout(timer);
      finish(null);
    };
    el.src = screenshotDataUrl;
  });

  const outWidth = img?.naturalWidth || baseWidth;
  const outHeight = img?.naturalHeight || baseHeight;
  const offscreen = document.createElement("canvas");
  offscreen.width = outWidth;
  offscreen.height = outHeight;

  const ctx = offscreen.getContext("2d");
  if (!ctx) return screenshotDataUrl;

  if (img && img.naturalWidth > 0 && img.naturalHeight > 0) {
    ctx.drawImage(img, 0, 0, outWidth, outHeight);
  }
  const scaleX = baseWidth > 0 ? outWidth / baseWidth : 1;
  const scaleY = baseHeight > 0 ? outHeight / baseHeight : 1;
  drawAnnotationsOnContext(ctx, annotations, scaleX, scaleY);

  try {
    const out = offscreen.toDataURL("image/png");
    return out && out.startsWith("data:image/") ? out : screenshotDataUrl;
  } catch {
    return screenshotDataUrl;
  }
}

export function ScreenshotAnnotator({
  screenshotDataUrl,
  pageUrl,
  language,
  onCancel,
  onSendToAgent,
}: ScreenshotAnnotatorProps): React.JSX.Element {
  const t = copy[language];
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const imageRef = useRef<HTMLImageElement | null>(null);

  const [tool, setTool] = useState<"box" | "pin">("box");
  const [color, setColor] = useState<string>(COLORS[0]);
  const [annotations, setAnnotations] = useState<BrowserAnnotationItem[]>([]);
  const [overallNote, setOverallNote] = useState("");
  const [canvasDims, setCanvasDims] = useState({ width: DEFAULT_CANVAS_WIDTH, height: DEFAULT_CANVAS_HEIGHT });
  const [draftBox, setDraftBox] = useState<{ x: number; y: number; width: number; height: number } | null>(null);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const dragStartRef = useRef<{ x: number; y: number } | null>(null);

  const redraw = useCallback(
    (
      items: readonly BrowserAnnotationItem[],
      previewBox: { x: number; y: number; width: number; height: number } | null,
    ) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      const img = imageRef.current;
      if (img && img.naturalWidth > 0 && img.naturalHeight > 0) {
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      }
      drawAnnotationsOnContext(ctx, items, 1, 1);
      if (previewBox) {
        ctx.save();
        ctx.strokeStyle = color;
        ctx.fillStyle = `${color}20`;
        ctx.lineWidth = 2;
        ctx.setLineDash([6, 4]);
        ctx.fillRect(previewBox.x, previewBox.y, previewBox.width, previewBox.height);
        ctx.strokeRect(previewBox.x, previewBox.y, previewBox.width, previewBox.height);
        ctx.restore();
      }
    },
    [color],
  );

  useEffect(() => {
    if (typeof Image === "undefined") return;
    const img = new Image();
    img.onload = () => {
      imageRef.current = img;
      const width = img.naturalWidth || DEFAULT_CANVAS_WIDTH;
      const height = img.naturalHeight || DEFAULT_CANVAS_HEIGHT;
      setCanvasDims({ width, height });
    };
    img.src = screenshotDataUrl;
    return () => {
      imageRef.current = null;
    };
  }, [screenshotDataUrl]);

  useEffect(() => {
    redraw(annotations, draftBox);
  }, [annotations, draftBox, canvasDims, redraw]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        onCancel();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onCancel]);

  const pointFromEvent = (event: React.PointerEvent<HTMLCanvasElement>): { x: number; y: number } => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    const scaleX = rect.width > 0 ? canvas.width / rect.width : 1;
    const scaleY = rect.height > 0 ? canvas.height / rect.height : 1;
    return {
      x: Math.max(0, Math.min(canvas.width, Math.round((event.clientX - rect.left) * scaleX))),
      y: Math.max(0, Math.min(canvas.height, Math.round((event.clientY - rect.top) * scaleY))),
    };
  };

  const reindex = (items: BrowserAnnotationItem[]): BrowserAnnotationItem[] =>
    items.map((item, idx) => ({ ...item, index: idx + 1 }));

  const handlePointerDown = (event: React.PointerEvent<HTMLCanvasElement>): void => {
    const pt = pointFromEvent(event);
    if (tool === "pin") {
      setAnnotations((prev) =>
        reindex([
          ...prev,
          {
            id: `ann-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            index: prev.length + 1,
            kind: "pin",
            x: pt.x,
            y: pt.y,
            color,
            note: "",
          },
        ]),
      );
      return;
    }
    dragStartRef.current = pt;
    setDraftBox({ x: pt.x, y: pt.y, width: 0, height: 0 });
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLCanvasElement>): void => {
    const start = dragStartRef.current;
    if (!start || tool !== "box") return;
    const pt = pointFromEvent(event);
    const x = Math.min(start.x, pt.x);
    const y = Math.min(start.y, pt.y);
    const width = Math.abs(pt.x - start.x);
    const height = Math.abs(pt.y - start.y);
    setDraftBox({ x, y, width, height });
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLCanvasElement>): void => {
    const start = dragStartRef.current;
    if (!start || tool !== "box") return;
    dragStartRef.current = null;
    const pt = pointFromEvent(event);
    const x = Math.min(start.x, pt.x);
    const y = Math.min(start.y, pt.y);
    const width = Math.abs(pt.x - start.x);
    const height = Math.abs(pt.y - start.y);
    setDraftBox(null);
    if (width < 6 || height < 6) return;
    setAnnotations((prev) =>
      reindex([
        ...prev,
        {
          id: `ann-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          index: prev.length + 1,
          kind: "box",
          x,
          y,
          width,
          height,
          color,
          note: "",
        },
      ]),
    );
  };

  const handleSend = async (): Promise<void> => {
    setSending(true);
    setSendError(null);
    try {
      const flattened = await flattenAnnotatedImage(screenshotDataUrl, annotations, canvasDims);
      const prompt = formatAnnotatedScreenshotPrompt({
        url: pageUrl,
        annotations,
        note: overallNote,
      });
      await onSendToAgent({
        prompt,
        imageDataUrl: flattened,
        annotations,
      });
    } catch (error) {
      setSendError(error instanceof Error ? error.message : String(error));
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="browser-annotator-backdrop" role="dialog" aria-modal="true" aria-label={t.title}>
      <div className="browser-annotator-modal">
        <header className="browser-annotator-header">
          <strong className="browser-annotator-title">{t.title}</strong>
          <div className="browser-annotator-tools">
            <div className="right-surface-seg" role="group" aria-label={t.title}>
              <button
                type="button"
                aria-pressed={tool === "box"}
                className={tool === "box" ? "active" : ""}
                onClick={() => setTool("box")}
              >
                {t.boxTool}
              </button>
              <button
                type="button"
                aria-pressed={tool === "pin"}
                className={tool === "pin" ? "active" : ""}
                onClick={() => setTool("pin")}
              >
                {t.pinTool}
              </button>
            </div>
            <div className="browser-annotator-colors">
              {COLORS.map((swatch) => (
                <button
                  key={swatch}
                  type="button"
                  aria-label={swatch}
                  aria-pressed={color === swatch}
                  className={`browser-annotator-swatch${color === swatch ? " is-active" : ""}`}
                  style={{ backgroundColor: swatch }}
                  onClick={() => setColor(swatch)}
                />
              ))}
            </div>
            <button
              type="button"
              className="right-surface-btn"
              disabled={annotations.length === 0}
              onClick={() => setAnnotations((prev) => reindex(prev.slice(0, -1)))}
            >
              {t.undo}
            </button>
            <button
              type="button"
              className="right-surface-btn"
              disabled={annotations.length === 0}
              onClick={() => setAnnotations([])}
            >
              {t.clear}
            </button>
          </div>
          <button type="button" className="right-surface-btn" onClick={onCancel}>
            {t.cancel}
          </button>
        </header>

        <div className="browser-annotator-body">
          <div className="browser-annotator-canvas-wrap">
            <canvas
              ref={canvasRef}
              width={canvasDims.width}
              height={canvasDims.height}
              className="browser-annotator-canvas"
              data-testid="screenshot-annotator-canvas"
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
            />
          </div>

          <aside className="browser-annotator-sidebar">
            <div className="browser-annotator-list">
              {annotations.length === 0 ? (
                <p className="browser-annotator-empty">{t.emptyHint}</p>
              ) : (
                annotations.map((item) => (
                  <div key={item.id} className="browser-annotator-item">
                    <div className="browser-annotator-item__head">
                      <span className="browser-annotator-badge" style={{ backgroundColor: item.color }}>
                        {item.index}
                      </span>
                      <span className="browser-annotator-kind">{item.kind === "box" ? t.box : t.pin}</span>
                      <button
                        type="button"
                        className="right-surface-tab__close"
                        aria-label={t.remove}
                        title={t.remove}
                        onClick={() =>
                          setAnnotations((prev) => reindex(prev.filter((candidate) => candidate.id !== item.id)))
                        }
                      >
                        ×
                      </button>
                    </div>
                    <input
                      type="text"
                      className="browser-annotator-note-input"
                      aria-label={`#${item.index} ${t.notePlaceholder}`}
                      placeholder={t.notePlaceholder}
                      value={item.note}
                      onChange={(event) => {
                        const nextNote = event.target.value;
                        setAnnotations((prev) =>
                          prev.map((candidate) =>
                            candidate.id === item.id ? { ...candidate, note: nextNote } : candidate,
                          ),
                        );
                      }}
                    />
                  </div>
                ))
              )}
            </div>

            <div className="browser-annotator-footer">
              <label className="browser-annotator-label" htmlFor="browser-annotator-overall">
                {t.overallLabel}
              </label>
              <textarea
                id="browser-annotator-overall"
                className="browser-annotator-textarea"
                rows={3}
                placeholder={t.overallPlaceholder}
                value={overallNote}
                onChange={(event) => setOverallNote(event.target.value)}
              />
              {sendError ? (
                <div className="browser-annotator-error" role="alert">
                  {sendError}
                </div>
              ) : null}
              <div className="browser-annotator-actions">
                <button type="button" className="right-surface-btn" onClick={onCancel}>
                  {t.cancel}
                </button>
                <button
                  type="button"
                  className="right-surface-btn right-surface-btn--primary"
                  disabled={sending}
                  onClick={() => void handleSend()}
                >
                  {sending ? t.sending : t.send}
                </button>
              </div>
            </div>
          </aside>
        </div>
      </div>
    </div>
  );
}
