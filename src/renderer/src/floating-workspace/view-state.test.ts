// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { anchorBounds, resolveBounds } from "./geometry";
import { persistViewState, readViewState, viewStateKey, viewport } from "./view-state";
beforeEach(() => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value) });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); document.body.replaceChildren(); });
it("continues reading and writing the current view record including placement provenance", () => {
  const bounds = { left: 50, top: 100, width: 500, height: 300 };
  const saved = { boundsSource: "user" as const, open: true, maximized: true, bounds: anchorBounds(bounds, viewport()), trigger: { x: 123, y: 456 } };
  localStorage.setItem(viewStateKey, JSON.stringify(saved));
  expect(readViewState()).toEqual(saved);
  expect(resolveBounds(readViewState().bounds, viewport())).toEqual(bounds);
  persistViewState(saved);
  expect(JSON.parse(localStorage.getItem(viewStateKey)!)).toEqual(saved);
});
it("measures a taller status bar without changing the persisted restore target", () => {
  const status = document.createElement("div"); status.className = "status-bar"; document.body.append(status);
  vi.spyOn(status, "getBoundingClientRect").mockReturnValue(new DOMRect(0, window.innerHeight - 50, window.innerWidth, 50));
  expect(viewport().bottomGap).toBe(58);
});
it("falls back safely for corrupt saved geometry", () => {
  localStorage.setItem(viewStateKey, JSON.stringify({ open: true, bounds: { width: "broken" }, trigger: { x: null, y: 20 } }));
  const result = readViewState();
  expect(result.open).toBe(true);
  expect(result.bounds.width).toBeGreaterThan(0);
  expect(result.trigger).toBeNull();
});

it("migrates legacy bounds as user placements and persists new default provenance", () => {
  const legacy = { open: true, maximized: true, bounds: anchorBounds({ left: 70, top: 90, width: 500, height: 300 }, viewport()), trigger: { x: 123, y: 456 } };
  localStorage.setItem("moshi-floating-workspace:view:v1", JSON.stringify(legacy));
  expect(readViewState()).toMatchObject({ ...legacy, boundsSource: "user" });
  expect(JSON.parse(localStorage.getItem("moshi-floating-workspace:view:v2")!)).toMatchObject({ ...legacy, boundsSource: "user" });
});
it("measures the visible content header below the native titlebar", () => {
  const header = document.createElement("header"); header.className = "bot-chat__header"; document.body.append(header);
  vi.spyOn(header, "getBoundingClientRect").mockReturnValue(new DOMRect(290, 0, 800, 52));
  expect(viewport()).toMatchObject({ topGap: 60 });
});

it("preserves default provenance across reopen while retaining user bounds in v2", () => {
  const fresh = readViewState(); expect(fresh.boundsSource).toBe("default");
  persistViewState(fresh); expect(readViewState()).toEqual(fresh);
  const placed = { ...fresh, boundsSource: "user" as const, bounds: anchorBounds({ left: 50, top: 100, width: 500, height: 300 }, viewport()) };
  persistViewState(placed); expect(readViewState()).toEqual(placed);
});
