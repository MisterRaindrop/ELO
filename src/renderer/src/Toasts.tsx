import { useEffect, useLayoutEffect, useRef, useState } from "react";

/** How long a toast stays when nobody looks at it, and how long it takes to leave. */
export const TOAST_MS = 6_000;
const LEAVE_MS = 320;
/** Toasts kept at once; older ones leave. Only the newest three show in the stack. */
const MAX_TOASTS = 5;

export interface ToastItem {
  id: number;
  title: string;
  detail?: string;
  leaving?: boolean;
}

let items: ToastItem[] = [];
let nextId = 1;
const listeners = new Set<(items: ToastItem[]) => void>();
const timers = new Map<number, number>();
/** Toasts whose time ran out while the pointer was on the stack; they leave once it moves away. */
const expired = new Set<number>();
let paused = false;

function publish(next: ToastItem[]): void {
  items = next;
  for (const listener of listeners) listener(items);
}

function animatesExit(): boolean {
  return typeof window.matchMedia === "function" && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function schedule(id: number, ms: number): void {
  window.clearTimeout(timers.get(id));
  timers.set(id, window.setTimeout(() => {
    timers.delete(id);
    if (paused) expired.add(id);
    else dismissToast(id);
  }, ms));
}

/**
 * A short confirmation that something finished ("「x」已收尾"), stacked at the bottom right. Never
 * for anything the user has to decide: toasts leave on their own.
 */
export function showToast(title: string, detail?: string): number {
  const id = nextId++;
  const item: ToastItem = { id, title, ...(detail ? { detail } : {}) };
  const kept = items.filter((other) => !other.leaving);
  for (const old of kept.slice(MAX_TOASTS - 1)) dismissToast(old.id);
  publish([item, ...items]);
  schedule(id, TOAST_MS);
  return id;
}

export function dismissToast(id: number): void {
  window.clearTimeout(timers.get(id));
  timers.delete(id);
  expired.delete(id);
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
  }, LEAVE_MS));
}

function setPaused(next: boolean): void {
  paused = next;
  if (next) return;
  // Time ran out while the user was reading: give them a moment after they look away.
  for (const id of expired) schedule(id, 1_500);
  expired.clear();
}

/** For tests: forget every toast and timer. */
export function resetToasts(): void {
  for (const timer of timers.values()) window.clearTimeout(timer);
  timers.clear();
  expired.clear();
  paused = false;
  publish([]);
}

/**
 * The stack, Sonner-style: the newest on top with older ones tucked behind it; pointing at the
 * stack fans it out into a list and holds every toast until the pointer leaves.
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
      className="toaster"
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
        let transform: string;
        if (item.leaving) transform = "translateY(12px)";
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
            role="status"
            style={{ transform, zIndex: MAX_TOASTS * 2 - depth, opacity: item.leaving || (!fanned && depth > 2) ? 0 : 1 }}
            inert={item.leaving}
          >
            <div className="toast__card">
              <i className="toast__dot" aria-hidden="true" />
              <span className="toast__text">
                <span className="toast__title">{item.title}</span>
                {item.detail ? <small className="toast__detail">{item.detail}</small> : null}
              </span>
              <button type="button" className="toast__dismiss" onClick={() => dismissToast(item.id)}>{dismissLabel}</button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
