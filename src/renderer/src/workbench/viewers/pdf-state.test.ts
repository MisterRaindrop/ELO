import { describe, expect, it, vi } from "vitest";
import {
  clampPdfZoom,
  computeZoomScrollAnchor,
  loadSavedPdfZoom,
  PDF_ZOOM_DEFAULT,
  PDF_ZOOM_MAX,
  PDF_ZOOM_MIN,
  PDF_ZOOM_STEP,
  PdfSessionPositionStore,
  savePdfZoom,
  stepPdfZoom,
} from "./index";

describe("PDF zoom", () => {
  it("steps in both directions, resets and clamps to the supported range", () => {
    expect(clampPdfZoom(0)).toBe(PDF_ZOOM_MIN);
    expect(clampPdfZoom(8)).toBe(PDF_ZOOM_MAX);
    expect(clampPdfZoom(Number.NaN)).toBe(PDF_ZOOM_DEFAULT);
    expect(stepPdfZoom(1, "in")).toBeCloseTo(1 + PDF_ZOOM_STEP);
    expect(stepPdfZoom(1, "out")).toBeCloseTo(1 - PDF_ZOOM_STEP);
    expect(stepPdfZoom(PDF_ZOOM_MAX, "in")).toBe(PDF_ZOOM_MAX);
    expect(stepPdfZoom(PDF_ZOOM_MIN, "out")).toBe(PDF_ZOOM_MIN);
    expect(stepPdfZoom(3, "reset")).toBe(PDF_ZOOM_DEFAULT);
  });

  it("keeps the document point under the cursor stable on both axes", () => {
    const params = { oldZoom: 1.5, newZoom: 2.5, scrollLeft: 150, scrollTop: 300, cursorX: 60, cursorY: 30 };
    const result = computeZoomScrollAnchor(params);
    expect((result.scrollLeft + params.cursorX) / params.newZoom).toBeCloseTo(
      (params.scrollLeft + params.cursorX) / params.oldZoom,
    );
    expect((result.scrollTop + params.cursorY) / params.newZoom).toBeCloseTo(
      (params.scrollTop + params.cursorY) / params.oldZoom,
    );
  });

  it("keeps scroll offsets within the origin boundary and tolerates a missing old scale", () => {
    const params = { oldZoom: 2, newZoom: 1, scrollLeft: 10, scrollTop: 100, cursorX: 40, cursorY: 20 };
    expect(computeZoomScrollAnchor(params)).toEqual({ scrollLeft: 0, scrollTop: 40 });
    expect(computeZoomScrollAnchor({ ...params, oldZoom: 0 })).toEqual({ scrollLeft: 10, scrollTop: 100 });
  });
});

describe("PDF zoom storage", () => {
  it("round-trips the zoom through an injected store and clamps both reads and writes", () => {
    const entries = new Map<string, string>();
    const storage = {
      getItem: (key: string) => entries.get(key) ?? null,
      setItem: vi.fn((key: string, value: string) => {
        entries.set(key, value);
      }),
    };
    savePdfZoom(1.75, storage);
    expect(loadSavedPdfZoom(storage)).toBe(1.75);
    savePdfZoom(8, storage);
    expect(storage.setItem).toHaveBeenLastCalledWith(expect.any(String), String(PDF_ZOOM_MAX));
    expect(loadSavedPdfZoom({ getItem: () => "0.01" })).toBe(PDF_ZOOM_MIN);
  });

  it.each([null, "", "  ", "invalid", "2x", "Infinity"])("defaults for a stored value of %j", (value) => {
    expect(loadSavedPdfZoom({ getItem: () => value })).toBe(PDF_ZOOM_DEFAULT);
  });

  it("continues when storage reads or writes throw", () => {
    const unavailable = () => {
      throw new Error("storage unavailable");
    };
    expect(loadSavedPdfZoom({ getItem: unavailable })).toBe(PDF_ZOOM_DEFAULT);
    expect(() => savePdfZoom(1.5, { setItem: unavailable })).not.toThrow();
  });
});

describe("PdfSessionPositionStore", () => {
  const position = { page: 3, offsetRatio: 0.5, scrollTop: 450 };

  it("isolates positions by host, path and store instance, and supports clearing", () => {
    const store = new PdfSessionPositionStore();
    store.set("local", "/book.pdf", position);
    store.set("remote", "/book.pdf", { ...position, page: 5 });
    store.set("local", "/other.pdf", { ...position, page: 8 });
    expect(store.get("local", "/book.pdf")).toEqual(position);
    expect(store.get("remote", "/book.pdf")?.page).toBe(5);
    expect(store.get("local", "/other.pdf")?.page).toBe(8);
    expect(new PdfSessionPositionStore().get("local", "/book.pdf")).toBeUndefined();
    store.clear();
    expect(store.get("local", "/book.pdf")).toBeUndefined();
    expect(store.get("remote", "/book.pdf")).toBeUndefined();
  });

  it("evicts the least recently used entry and refreshes recency on read and replacement", () => {
    const store = new PdfSessionPositionStore();
    for (let i = 0; i < 100; i++) store.set("local", `/doc-${i}.pdf`, position);
    expect(store.get("local", "/doc-0.pdf")).toEqual(position);
    store.set("local", "/doc-1.pdf", { ...position, page: 6 });
    expect(store.get("local", "/doc-2.pdf")).toEqual(position);
    store.set("local", "/doc-100.pdf", position);
    expect(store.get("local", "/doc-3.pdf")).toBeUndefined();
    expect(store.get("local", "/doc-0.pdf")).toEqual(position);
    expect(store.get("local", "/doc-1.pdf")?.page).toBe(6);
    expect(store.get("local", "/doc-100.pdf")).toEqual(position);
  });

  it("stores and returns independent snapshots", () => {
    const store = new PdfSessionPositionStore();
    const input = { ...position };
    store.set("local", "/book.pdf", input);
    input.page = 10;
    const saved = store.get("local", "/book.pdf");
    expect(saved).toEqual(position);
    if (saved) saved.page = 20;
    expect(store.get("local", "/book.pdf")).toEqual(position);
  });
});
