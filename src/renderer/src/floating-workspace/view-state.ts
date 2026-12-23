// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { anchorBounds, defaultBounds, resolveBounds, type AnchoredBounds, type Viewport } from "./geometry";
export const viewStateKey = "moshi-floating-workspace:view:v2";
const legacyViewStateKey = "moshi-floating-workspace:view:v1";
export interface FloatingViewState { open: boolean; maximized: boolean; bounds: AnchoredBounds; boundsSource: "default" | "user"; trigger: { x: number; y: number } | null }
export const viewport = (): Viewport => {
  const status = document.querySelector(".status-bar")?.getBoundingClientRect();
  const headers = [...document.querySelectorAll<HTMLElement>(".workspace__titlebar,.bot-chat__header,[data-floating-workspace-header]")].filter((node) => !node.closest("[hidden],[inert],[aria-hidden=true]"));
  const topGap = Math.max(36, ...headers.map((node) => { const rect = node.getBoundingClientRect(); return rect.width > 0 && rect.height > 0 ? rect.bottom + 8 : 0; }));
  return { width: window.innerWidth, height: window.innerHeight, topGap, bottomGap: status?.height ? Math.max(36, window.innerHeight - status.top + 8) : 36 };
};
export function readViewState(): FloatingViewState {
  const initial: FloatingViewState = { open: false, maximized: false, boundsSource: "default", bounds: anchorBounds(defaultBounds(viewport()), viewport()), trigger: null };
  try {
    const legacy = localStorage.getItem(viewStateKey) === null;
    const raw = JSON.parse(localStorage.getItem(viewStateKey) ?? localStorage.getItem(legacyViewStateKey) ?? "null"); if (!raw || typeof raw !== "object") return initial;
    const bounds = raw.bounds;
    const valid = bounds && ["left", "right"].includes(bounds.anchorX) && ["top", "bottom"].includes(bounds.anchorY) && [bounds.offsetX, bounds.offsetY, bounds.width, bounds.height].every((n) => typeof n === "number" && Number.isFinite(n));
    const result: FloatingViewState = { boundsSource: valid && (legacy || raw.boundsSource !== "default") ? "user" : "default", open: raw.open === true, maximized: raw.maximized === true, bounds: valid ? anchorBounds(resolveBounds(bounds, viewport()), viewport()) : initial.bounds, trigger: raw.trigger && [raw.trigger.x, raw.trigger.y].every((n) => typeof n === "number" && Number.isFinite(n)) ? raw.trigger : null };
    // v1 never recorded placement provenance. Preserve every legacy rectangle as
    // user-owned rather than guessing whether somebody deliberately placed it.
    if (legacy) persistViewState(result);
    return result;
  } catch { return initial; }
}
export function persistViewState(state: FloatingViewState): void { try { localStorage.setItem(viewStateKey, JSON.stringify(state)); } catch { /* A storage failure must not interrupt a live terminal. */ } }
