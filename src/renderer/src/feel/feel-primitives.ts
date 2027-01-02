import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";

interface CompositionEventLike {
  isComposing?: boolean;
  nativeEvent?: { isComposing?: boolean; keyCode?: number };
  keyCode?: number;
}

export function isImeComposing(event: CompositionEventLike): boolean {
  return !!(
    event.isComposing ||
    event.nativeEvent?.isComposing ||
    event.keyCode === 229 ||
    event.nativeEvent?.keyCode === 229
  );
}

interface SubmitEvent extends CompositionEventLike {
  key: string;
  shiftKey?: boolean;
  defaultPrevented?: boolean;
  preventDefault(): void;
  stopPropagation?(): void;
}

export function createEnterSubmitHandler<E extends SubmitEvent = SubmitEvent>(options: {
  multiline?: boolean;
  onSubmit(event: E): void;
  onCancel?(event: E): void;
}) {
  return (event: E): void => {
    if (event.defaultPrevented || isImeComposing(event)) return;
    if (event.key === "Escape" && options.onCancel) {
      event.preventDefault();
      event.stopPropagation?.();
      options.onCancel(event);
    } else if (event.key === "Enter" && !(options.multiline && event.shiftKey)) {
      event.preventDefault();
      options.onSubmit(event);
    }
  };
}

export type BusyPhase = "idle" | "grace" | "busy" | "slow" | "stalled";
export interface BusyOptions {
  delay?: number;
  hold?: number;
  slowAfter?: number;
  stalledAfter?: number;
}
type Timer = ReturnType<typeof setTimeout>;

const isVisible = (phase: BusyPhase) => phase !== "idle" && phase !== "grace";

/** F7 tiers are relative to start. The F8 hold starts when the indicator actually appears. */
export class BusyController {
  private readonly timers: Timer[] = [];
  private pending = false;
  private since = 0;
  private current: BusyPhase = "idle";
  private readonly onChange: (phase: BusyPhase) => void;
  private readonly options: BusyOptions;

  constructor(onChange: (phase: BusyPhase) => void = () => {}, options: BusyOptions = {}) {
    this.onChange = onChange;
    this.options = options;
  }

  get phase() {
    return this.current;
  }
  get visible() {
    return isVisible(this.current);
  }

  private set(phase: BusyPhase) {
    if (phase === this.current) return;
    if (!this.visible && isVisible(phase)) this.since = performance.now();
    this.current = phase;
    this.onChange(phase);
  }

  private clear() {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.length = 0;
  }

  start() {
    if (this.pending) return;
    this.clear();
    this.pending = true;
    const { delay = 200, slowAfter = 5000, stalledAfter = 30000 } = this.options;
    const alreadyVisible = this.visible;
    if (!alreadyVisible) this.timers.push(setTimeout(() => this.set("busy"), delay));
    this.timers.push(setTimeout(() => this.set("slow"), Math.max(delay, slowAfter)));
    this.timers.push(setTimeout(() => this.set("stalled"), Math.max(delay, slowAfter, stalledAfter)));
    this.set(alreadyVisible ? "busy" : "grace");
  }

  /** Result content may replace a spinner immediately, even during the hold. */
  stop(resultReady = false) {
    if (!this.pending && !resultReady) return;
    this.pending = false;
    this.clear();
    const remaining = (this.options.hold ?? 400) - (performance.now() - this.since);
    if (this.visible && !resultReady && remaining > 0) {
      this.timers.push(setTimeout(() => this.set("idle"), remaining));
    } else {
      this.set("idle");
    }
  }

  dispose() {
    this.clear();
    this.pending = false;
    this.current = "idle";
  }
}

export function useBusyDelay(pending: boolean, options: BusyOptions & { resultReady?: boolean } = {}) {
  const { delay, hold, slowAfter, stalledAfter, resultReady } = options;
  const [phase, setPhase] = useState<BusyPhase>("idle");
  const controller = useMemo(
    () => new BusyController(setPhase, { delay, hold, slowAfter, stalledAfter }),
    [delay, hold, slowAfter, stalledAfter],
  );
  useLayoutEffect(() => () => controller.dispose(), [controller]);
  useLayoutEffect(() => {
    if (pending) controller.start();
    else controller.stop(resultReady);
    setPhase(controller.phase);
  }, [controller, pending, resultReady]);
  return { phase, visible: isVisible(phase) };
}

interface Request<T> {
  commit(): Promise<T>;
  failed?(error: unknown, retry: () => Promise<T | undefined>): void;
}

export interface ReversibleAction<T> extends Request<T> {
  apply(): void;
  revert(): void;
}

export interface IrreversibleAction<T> extends Request<T> {
  apply?(result: T): void;
  revert?: never;
}

/** One runner per owner. Tokens stay unique even after a newer request finishes. */
export function createOptimisticRunner() {
  const latest = new Map<string, symbol>();

  async function execute<T>(key: string, action: ReversibleAction<T> | IrreversibleAction<T>): Promise<T | undefined> {
    const token = Symbol();
    latest.set(key, token);
    const current = () => latest.get(key) === token;
    try {
      if (action.revert) action.apply();
      let result: T;
      try {
        result = await action.commit();
      } catch (error) {
        if (!current()) return;
        action.revert?.();
        if (!action.failed) throw error;
        action.failed(error, () => execute(key, action));
        return;
      }
      if (!current()) return;
      if (!action.revert) action.apply?.(result);
      return result;
    } finally {
      if (current()) latest.delete(key);
    }
  }

  return {
    run<T>(key: string, action: ReversibleAction<T>) {
      return execute(key, action);
    },
    /** Deletion, external sends, payment, grants, merge and push wait for confirmation. */
    runIrreversible<T>(key: string, action: IrreversibleAction<T>) {
      return execute(key, action);
    },
    reset() {
      latest.clear();
    },
  };
}

export function useOptimisticAction() {
  const runner = useMemo(createOptimisticRunner, []);
  useLayoutEffect(() => () => runner.reset(), [runner]);
  return runner;
}

const hoverTimings = {
  card: { show: 300, hide: 150 },
  tooltip: { show: 300, hide: 0 },
  dot: { show: 75, hide: 200 },
};

export interface HoverIntentOptions<T> {
  kind: keyof typeof hoverTimings;
  show(target: T): void;
  hide(target: T): void;
  /** Defaults to the document. Pass null to drive dismissal manually. */
  eventTarget?: EventTarget | null;
}

/** Reuse a controller across a group of neighbouring targets for warm tooltip switches. */
export function createHoverIntentController<T = HTMLElement>(options: HoverIntentOptions<T>) {
  const timing = hoverTimings[options.kind];
  const events = options.eventTarget === undefined ? globalThis.document : options.eventTarget;
  let timer: Timer | undefined;
  let owner: T | undefined;
  let visible = false;
  let closedAt = -Infinity;

  function close() {
    clearTimeout(timer);
    if (visible && owner !== undefined) {
      closedAt = performance.now();
      options.hide(owner);
    }
    owner = undefined;
    visible = false;
  }
  function dismiss() {
    close();
    closedAt = -Infinity;
  }
  function enter(target: T, pointerType = "mouse") {
    if (pointerType === "touch") return;
    if (owner === target) {
      if (visible) clearTimeout(timer);
      return;
    }
    close();
    owner = target;
    const show = () => {
      visible = true;
      options.show(target);
    };
    if (options.kind === "tooltip" && performance.now() - closedAt < 200) show();
    else timer = setTimeout(show, timing.show);
  }
  function leave() {
    if (!visible || !timing.hide) return close();
    clearTimeout(timer);
    timer = setTimeout(close, timing.hide);
  }
  const dismissEvents = ["pointerdown", "click", "keydown", "wheel", "scroll"];
  for (const type of dismissEvents) events?.addEventListener(type, dismiss, { capture: true, passive: true });
  function dispose() {
    dismiss();
    for (const type of dismissEvents) events?.removeEventListener(type, dismiss, true);
  }
  return { enter, leave, dismiss, dispose };
}

export interface HoverPrefetchOptions<K> {
  /** Only supply a read operation. Pass the signal through to the transport. */
  read(key: K, signal: AbortSignal): Promise<unknown>;
  onError?(error: unknown, key: K): void;
}

type PointerSample = Pick<PointerEvent, "clientX" | "clientY" | "timeStamp"> & { pointerType?: string };

export function createHoverPrefetcher<K = string>(options: HoverPrefetchOptions<K>) {
  const queued = new Set<K>();
  const running = new Map<K, AbortController>();
  let previous: { key: K; x: number; y: number; time: number; requested: boolean } | undefined;
  let stationary: Timer | undefined;
  let active = 0;
  let disposed = false;

  async function read(key: K, controller: AbortController) {
    try {
      await options.read(key, controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) {
        if (previous && previous.key === key) previous.requested = false;
        options.onError?.(error, key);
      }
    } finally {
      if (running.get(key) === controller) running.delete(key);
      active--;
      pump();
    }
  }

  function pump() {
    while (active < 2 && queued.size > 0 && !disposed) {
      const key = queued.values().next().value as K;
      queued.delete(key);
      const controller = new AbortController();
      running.set(key, controller);
      active++;
      void read(key, controller);
    }
  }

  function enqueue(key: K) {
    if (previous && previous.key === key) previous.requested = true;
    if (disposed || running.has(key)) return;
    queued.add(key);
    pump();
  }

  function pointerMove(key: K, sample: PointerSample) {
    if (disposed || sample.pointerType === "touch") return;
    const last = previous?.key === key ? previous : undefined;
    if (last?.requested) return;
    clearTimeout(stationary);
    const { clientX: x, clientY: y, timeStamp: time } = sample;
    previous = { key, x, y, time, requested: false };
    if (last && time > last.time && Math.hypot(x - last.x, y - last.y) < 0.3 * (time - last.time)) return enqueue(key);
    // A pointer that comes to rest stops producing move events. Sample that
    // zero velocity after one frame. Call cancel(key) on pointer leave or blur.
    stationary = setTimeout(() => {
      if (previous && previous.key === key && !previous.requested) enqueue(key);
    }, 1000 / 60);
  }
  function cancel(key: K) {
    if (previous?.key === key) {
      clearTimeout(stationary);
      previous = undefined;
    }
    queued.delete(key);
    // An aborted transport still occupies its slot until its promise settles.
    const controller = running.get(key);
    running.delete(key);
    controller?.abort();
  }
  function dispose() {
    disposed = true;
    clearTimeout(stationary);
    previous = undefined;
    queued.clear();
    for (const key of running.keys()) cancel(key);
  }
  return { pointerMove, focus: enqueue, cancel, dispose };
}

function scrollParent(row: HTMLElement): Element {
  for (let box = row.parentElement; box; box = box.parentElement) {
    if (box.scrollHeight > box.clientHeight && /auto|scroll/.test(getComputedStyle(box).overflowY)) return box;
  }
  return row.ownerDocument.scrollingElement ?? row.ownerDocument.documentElement;
}

/** Capture before a React update, compensate at commit and throughout the 250ms fold. */
export function useKeepPlaceAnchor() {
  const anchor = useRef<{ fix(): void; frame: number } | null>(null);
  useLayoutEffect(() => {
    anchor.current?.fix();
  });
  useLayoutEffect(
    () => () => {
      if (anchor.current) cancelAnimationFrame(anchor.current.frame);
      anchor.current = null;
    },
    [],
  );

  return useCallback((row: HTMLElement, change: () => void, box = scrollParent(row)) => {
    if (anchor.current) cancelAnimationFrame(anchor.current.frame);
    const top = row.getBoundingClientRect().top;
    const until = performance.now() + 250;
    let scrollTop = box.scrollTop;
    function fix() {
      if (!row.isConnected || box.scrollTop !== scrollTop) {
        anchor.current = null; // Never fight a user's scroll.
        return;
      }
      const delta = row.getBoundingClientRect().top - top;
      if (Math.abs(delta) > 0.5) {
        box.scrollTop += delta;
        scrollTop = box.scrollTop;
      }
    }
    function tick() {
      if (anchor.current?.fix !== fix) return;
      fix();
      if (anchor.current && performance.now() < until) anchor.current.frame = requestAnimationFrame(tick);
      else anchor.current = null;
    }
    anchor.current = { fix, frame: 0 };
    change();
    tick();
  }, []);
}

/** Coalesce background reorders, then flush just the latest one when both guards clear. */
export function usePointerPauseSort(menuOpen = false) {
  const state = useRef<{ over: boolean; menu: boolean; pending?: () => void }>({ over: false, menu: menuOpen });
  const handlers = useMemo(() => {
    function flush() {
      const current = state.current;
      if (current.over || current.menu) return;
      const run = current.pending;
      current.pending = undefined;
      run?.();
    }
    return {
      onPointerEnter(event?: { pointerType: string }) {
        if (event?.pointerType !== "touch") state.current.over = true;
      },
      onPointerLeave() {
        state.current.over = false;
        flush();
      },
      requestSort(sort: () => void) {
        state.current.pending = sort;
        flush();
      },
      flush,
    };
  }, []);
  useLayoutEffect(() => {
    state.current.menu = menuOpen;
    handlers.flush();
  }, [menuOpen, handlers]);
  useLayoutEffect(
    () => () => {
      state.current.pending = undefined;
    },
    [],
  );
  return handlers;
}
