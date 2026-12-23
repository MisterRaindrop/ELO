export const PDF_ZOOM_MIN = 0.25;
export const PDF_ZOOM_MAX = 4.0;
export const PDF_ZOOM_DEFAULT = 1.0;
export const PDF_ZOOM_STEP = 0.15;

const PDF_ZOOM_STORAGE_KEY = "elo.pdf.zoom";
const PDF_POSITION_LIMIT = 100;

export function clampPdfZoom(zoom: number): number {
  return Number.isNaN(zoom) ? PDF_ZOOM_DEFAULT : Math.min(PDF_ZOOM_MAX, Math.max(PDF_ZOOM_MIN, zoom));
}

export function stepPdfZoom(current: number, direction: "in" | "out" | "reset"): number {
  if (direction === "reset") return PDF_ZOOM_DEFAULT;
  const step = direction === "in" ? PDF_ZOOM_STEP : -PDF_ZOOM_STEP;
  return clampPdfZoom(clampPdfZoom(current) + step);
}

export function computeZoomScrollAnchor(params: {
  oldZoom: number;
  newZoom: number;
  scrollLeft: number;
  scrollTop: number;
  cursorX: number;
  cursorY: number;
}): { scrollLeft: number; scrollTop: number } {
  const { oldZoom, newZoom, scrollLeft, scrollTop, cursorX, cursorY } = params;
  const scale = newZoom / oldZoom;
  if (oldZoom <= 0 || !Number.isFinite(scale) || scale <= 0) return { scrollLeft, scrollTop };

  return {
    scrollLeft: Math.max(0, (scrollLeft + cursorX) * scale - cursorX),
    scrollTop: Math.max(0, (scrollTop + cursorY) * scale - cursorY),
  };
}

export function loadSavedPdfZoom(storage?: Pick<Storage, "getItem">): number {
  try {
    const stored = (storage ?? globalThis.localStorage)?.getItem(PDF_ZOOM_STORAGE_KEY);
    if (stored?.trim()) {
      const zoom = Number(stored);
      if (Number.isFinite(zoom)) return clampPdfZoom(zoom);
    }
  } catch {
    // Storage access can be disabled for the current renderer.
  }
  return PDF_ZOOM_DEFAULT;
}

export function savePdfZoom(zoom: number, storage?: Pick<Storage, "setItem">): void {
  try {
    (storage ?? globalThis.localStorage)?.setItem(PDF_ZOOM_STORAGE_KEY, String(clampPdfZoom(zoom)));
  } catch {
    // The current zoom still works when storage is unavailable.
  }
}

export type PdfScrollPosition = { page: number; offsetRatio: number; scrollTop: number };

export class PdfSessionPositionStore {
  private readonly positions = new Map<string, PdfScrollPosition>();

  get(hostId: string, path: string): PdfScrollPosition | undefined {
    const key = `${hostId}:${path}`;
    const position = this.positions.get(key);
    if (position === undefined) return undefined;

    this.positions.delete(key);
    this.positions.set(key, position);
    return { ...position };
  }

  set(hostId: string, path: string, position: PdfScrollPosition): void {
    const key = `${hostId}:${path}`;
    this.positions.delete(key);
    this.positions.set(key, { ...position });
    if (this.positions.size > PDF_POSITION_LIMIT) {
      const oldest = this.positions.keys().next();
      if (!oldest.done) this.positions.delete(oldest.value);
    }
  }

  clear(): void {
    this.positions.clear();
  }
}
