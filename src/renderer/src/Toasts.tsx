import { useEffect, useLayoutEffect, useRef, useState } from "react";
import "./ui-kit/tokens.css";
import "./forms/dialogs.css";

/** F24 defaults: 3s for normal toasts, 6s for undoable toasts, persistent for errors. */
export const TOAST_MS = 3_000;
export const TOAST_UNDO_MS = 6_000;
/** Matches ui-kit --uk-close (100ms). */
export const TOAST_LEAVE_MS = 100;
/** Toasts kept at once; older ones leave. Only the newest three show in the stack. */
const MAX_TOASTS = 5;

export type ToastTone = "done" | "info" | "warning" | "error";

export interface ToastAction {
  label: string;
  onClick(): void;
}

export interface ToastOptions {
  /** Status dot tone; "error" persists until manually dismissed unless durationMs is set. */
  tone?: ToastTone;
  /** Optional action button (e.g. Undo / Retry). */
  action?: ToastAction;
  /** Marks a toast as undoable (defaults auto-dismiss to TOAST_UNDO_MS = 6000ms). */
  undoable?: boolean;
  /** Override auto-dismiss duration in ms; null or 0 keeps the toast until dismissed. */
  durationMs?: number | null;
}

export interface ToastItem {
  id: number;
  title: string;
  detail?: string;
  tone?: ToastTone;
  action?: ToastAction;
  persistent?: boolean;
  leaving?: boolean;
}

let items: ToastItem[] = [];
let nextId = 1;
const listeners = new Set<(items: ToastItem[]) => void>();
const timers = new Map<number, number>();
/** Epoch ms when an active auto-dismiss timer will fire (absent for exit animations). */
const deadlines = new Map<number, number>();
/** Remaining ms saved for toasts paused while the pointer hovers over the stack. */
const remaining = new Map<number, number>();
let paused = false;

function publish(next: ToastItem[]): void {
  items = next;
  for (const listener of listeners) listener(items);
}

function animatesExit(): boolean {
  return typeof window.matchMedia === "function" && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function resolveDuration(options?: ToastOptions): number | undefined {
  if (options?.durationMs === null || options?.durationMs === 0) return undefined;
  if (options?.durationMs !== undefined) return Math.max(1, options.durationMs);
  if (options?.tone === "error") return undefined;
  if (options?.undoable || options?.action) return TOAST_UNDO_MS;
  return TOAST_MS;
}

function schedule(id: number, ms: number): void {
  window.clearTimeout(timers.get(id));
  remaining.delete(id);
  deadlines.set(id, Date.now() + ms);
  timers.set(id, window.setTimeout(() => {
    timers.delete(id);
    deadlines.delete(id);
    if (paused) remaining.set(id, 1_500);
    else dismissToast(id);
  }, ms));
}

/**
 * A short confirmation that something finished ("「x」已收尾"), stacked cleanly. Normal toasts
 * leave after 3s, undoable toasts after 6s, and error toasts stay until dismissed.
 */
export function showToast(title: string, detail?: string, options?: ToastOptions): number {
  const id = nextId++;
  const tone: ToastTone = options?.tone ?? "done";
  const duration = resolveDuration(options);
  const item: ToastItem = {
    id,
    title,
    ...(detail ? { detail } : {}),
    tone,
    ...(options?.action ? { action: options.action } : {}),
    ...(duration === undefined ? { persistent: true } : {}),
  };
  const kept = items.filter((other) => !other.leaving);
  for (const old of kept.slice(MAX_TOASTS - 1)) dismissToast(old.id);
  publish([item, ...items]);
  if (duration !== undefined) {
    if (paused) remaining.set(id, duration);
    else schedule(id, duration);
  }
  return id;
}

export function dismissToast(id: number): void {
  window.clearTimeout(timers.get(id));
  timers.delete(id);
  deadlines.delete(id);
  remaining.delete(id);
  const item = items.find((candidate) => candidate.id === id);
  if (!item || item.leaving) return;
  if (!animatesExit()) {
    publish(items.filter((candidate) => candidate.id !== id));
    return;
  }
  publish(items.map((candidate) => candidate.id === id ? { ...candidate, leaving: true } : candidate));
  // Kept with the others so resetToasts stops it too.
  timers.set(id, window.setTimeout(() => {
    timers.delete(id);
    publish(items.filter((candidate) => candidate.id !== id));
  }, TOAST_LEAVE_MS));
}

function setPaused(next: boolean): void {
  if (next === paused) return;
  paused = next;
  if (next) {
    const now = Date.now();
    for (const [id, deadline] of deadlines) {
      window.clearTimeout(timers.get(id));
      timers.delete(id);
      remaining.set(id, Math.max(0, deadline - now));
    }
    deadlines.clear();
    return;
  }
  for (const [id, left] of remaining) {
    const item = items.find((candidate) => candidate.id === id);
    if (item && !item.leaving && !item.persistent) {
      schedule(id, left > 0 ? left : 1_500);
    }
  }
  remaining.clear();
}

/** For tests: forget every toast and timer. */
export function resetToasts(): void {
  for (const timer of timers.values()) window.clearTimeout(timer);
  timers.clear();
  deadlines.clear();
  remaining.clear();
  paused = false;
  publish([]);
}

/**
 * The stack, Sonner-style: the newest on top with older ones tucked behind it; pointing at the
 * stack fans it out into a list and pauses every auto-dismiss timer until the pointer leaves.
 */
export function Toaster({ dismissLabel, label }: { dismissLabel: string; label: string }): React.JSX.Element {
  const [shown, setShown] = useState(items);
  const [fanned, setFanned] = useState(false);
  const refs = useRef(new Map<number, HTMLDivElement>());
  const [heights, setHeights] = useState<Readonly<Record<number, number>>>({});

  useEffect(() => {
    listeners.add(setShown);
    setShown(items);
    return () => {
      listeners.delete(setShown);
      setPaused(false);
    };
  }, []);

  useLayoutEffect(() => {
    const next: Record<number, number> = {};
    for (const item of shown) next[item.id] = refs.current.get(item.id)?.offsetHeight ?? 0;
    setHeights((current) => shown.every((item) => current[item.id] === next[item.id]) ? current : next);
  }, [shown]);

  const present = shown.filter((item) => !item.leaving);
  let offset = 0;
  return (
    <div
      className="toaster toaster--uk"
      role="region"
      aria-label={label}
      aria-live="polite"
      data-fanned={fanned ? "true" : undefined}
      onMouseEnter={() => {
        setFanned(true);
        setPaused(true);
      }}
      onMouseLeave={() => {
        setFanned(false);
        setPaused(false);
      }}
    >
      {shown.map((item) => {
        const depth = item.leaving ? 0 : present.indexOf(item);
        const tone = item.tone ?? "done";
        let transform: string;
        if (item.leaving) transform = "translateY(8px)";
        else if (fanned) {
          transform = `translateY(${-offset}px)`;
          offset += (heights[item.id] ?? 0) + 8;
        } else transform = `translateY(${-depth * 10}px) scale(${1 - depth * 0.05})`;
        return (
          <div
            key={item.id}
            ref={(element) => {
              if (element) refs.current.set(item.id, element);
              else refs.current.delete(item.id);
            }}
            className={`toast${item.leaving ? " toast--leaving" : ""}`}
            data-tone={tone}
            role="status"
            style={{ transform, zIndex: MAX_TOASTS * 2 - depth, opacity: item.leaving || (!fanned && depth > 2) ? 0 : 1 }}
            inert={item.leaving}
          >
            <div className="toast__card">
              <i className={`toast__dot toast__dot--${tone}`} aria-hidden="true" />
              <span className="toast__text">
                <span className="toast__title">{item.title}</span>
                {item.detail ? <small className="toast__detail">{item.detail}</small> : null}
              </span>
              {item.action ? (
                <span className="toast__actions">
                  <button
                    type="button"
                    className="toast__action"
                    onClick={() => {
                      item.action?.onClick();
                      dismissToast(item.id);
                    }}
                  >
                    {item.action.label}
                  </button>
                  <button type="button" className="toast__dismiss" onClick={() => dismissToast(item.id)}>{dismissLabel}</button>
                </span>
              ) : (
                <button type="button" className="toast__dismiss" onClick={() => dismissToast(item.id)}>{dismissLabel}</button>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
