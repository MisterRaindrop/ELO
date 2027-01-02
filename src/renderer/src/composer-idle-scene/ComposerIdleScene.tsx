import { useEffect, useRef, useState } from "react";
import { useIdleScenePreferences } from "./preferences";
import { resolveIdleSceneTheme } from "./registry";
import type { IdleSceneColorMode, IdleSceneRenderer, IdleSceneSky, IdleSceneTheme } from "./types";
import "./composer-idle-scene.css";

const TARGET_FRAME_MS = 1000 / 60;
const FADEOUT_UNMOUNT_MS = 220;

function readColorMode(): IdleSceneColorMode {
  if (typeof document === "undefined") return "dark";
  const attr = (document.documentElement.getAttribute("data-theme") ?? document.body?.getAttribute("data-theme") ?? "")
    .trim()
    .toLowerCase();
  if (attr === "light") return "light";
  if (attr === "dark") return "dark";
  return globalThis.window?.matchMedia?.("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(
    () => globalThis.window?.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false,
  );
  useEffect(() => {
    const media = globalThis.window?.matchMedia?.("(prefers-reduced-motion: reduce)");
    if (!media) return;
    const update = (): void => setReduced(media.matches);
    media.addEventListener?.("change", update);
    return () => media.removeEventListener?.("change", update);
  }, []);
  return reduced;
}

function readEffectsSuppressed(): boolean {
  if (typeof document === "undefined") return false;
  const { reduceEffects, performanceMode } = document.documentElement.dataset;
  return reduceEffects === "true" || performanceMode === "true";
}

function useEffectsSuppressed(): boolean {
  const [suppressed, setSuppressed] = useState(readEffectsSuppressed);
  useEffect(() => {
    if (typeof document === "undefined") return;
    const sync = (): void => setSuppressed(readEffectsSuppressed());
    sync();
    if (typeof MutationObserver !== "function") return;
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-reduce-effects", "data-performance-mode"],
    });
    return () => observer.disconnect();
  }, []);
  return suppressed;
}

function getContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D | null {
  try {
    return canvas.getContext("2d");
  } catch {
    return null;
  }
}

function sizeLayer(ctx: CanvasRenderingContext2D, width: number, height: number, dpr: number, headroom = 0): void {
  const canvas = ctx.canvas;
  const pixelW = Math.round(width * dpr);
  const pixelH = Math.round((height + headroom) * dpr);
  if (canvas.width !== pixelW) canvas.width = pixelW;
  if (canvas.height !== pixelH) canvas.height = pixelH;
  const scaleY = pixelH / (height + headroom);
  ctx.setTransform(pixelW / width, 0, 0, scaleY, 0, headroom * scaleY);
}

export function IdleSceneCanvas({ theme, playing }: { theme: IdleSceneTheme; playing: boolean }): React.JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const skyRef = useRef<HTMLCanvasElement>(null);
  const headroom = theme.skyHeadroom ?? 0;
  const reducedMotion = useReducedMotion();
  const effectsSuppressed = useEffectsSuppressed();

  useEffect(() => {
    const canvas = canvasRef.current;
    const host = canvas?.parentElement;
    // Retain the last painted frame through the CSS fade-out. Recreating
    // the renderer here would also consume the next random activity.
    if (!playing || effectsSuppressed || !canvas || !host) return;

    let ctx: CanvasRenderingContext2D | null = null;
    let sky: IdleSceneSky | undefined;
    let width = 0;
    let height = 0;
    let frame = 0;
    let lastTimestamp: number | null = null;
    let nextFrame = 0;
    let visible = true;
    let stopped = false;
    let colorMode: IdleSceneColorMode = readColorMode();
    host.dataset.mode = colorMode;
    let renderer: IdleSceneRenderer | null = null;

    const canAnimate = (): boolean =>
      !stopped && !reducedMotion && !effectsSuppressed && visible && !document.hidden && width > 0 && height > 0 && ctx !== null;

    const ensureSize = (): void => {
      if (stopped) return;
      const rect = host.getBoundingClientRect();
      const nextW = Math.round(rect.width);
      const nextH = Math.round(rect.height);
      if (nextW <= 0 || nextH <= 0) {
        width = 0;
        height = 0;
        return;
      }
      if (!ctx) {
        ctx = getContext(canvas);
        if (!ctx) return;
        const skyCtx = skyRef.current && getContext(skyRef.current);
        if (skyCtx) sky = { ctx: skyCtx, headroom };
      }
      const dpr = Math.min(globalThis.window?.devicePixelRatio || 1, 2);
      sizeLayer(ctx, nextW, nextH, dpr);
      if (sky) sizeLayer(sky.ctx, nextW, nextH, dpr, headroom);
      width = nextW;
      height = nextH;
      if (!renderer) {
        renderer = theme.createRenderer({ width, height });
      } else {
        renderer.resize(width, height);
      }
      renderer.draw(ctx, colorMode, sky);
    };

    const tick = (now: number): void => {
      frame = 0;
      if (!canAnimate() || !ctx) {
        lastTimestamp = null;
        return;
      }
      // Carry the deadline forward so alternating 16/17 ms timestamps don't
      // drop every other frame. Skip missed deadlines after a long pause.
      if (lastTimestamp === null || now + 0.75 >= nextFrame) {
        const dt = lastTimestamp === null ? 0 : (now - lastTimestamp) / 1000;
        if (lastTimestamp === null || now - nextFrame >= TARGET_FRAME_MS) nextFrame = now;
        nextFrame += TARGET_FRAME_MS;
        lastTimestamp = now;
        renderer?.step(dt);
        renderer?.draw(ctx, colorMode, sky);
      }
      frame = requestAnimationFrame(tick);
    };

    const reconcile = (): void => {
      if (!canAnimate()) {
        if (frame) {
          cancelAnimationFrame(frame);
          frame = 0;
        }
        lastTimestamp = null;
      } else if (!frame) {
        frame = requestAnimationFrame(tick);
      }
    };

    const onVisibilityChange = (): void => reconcile();
    document.addEventListener("visibilitychange", onVisibilityChange);

    const onResize = (): void => {
      ensureSize();
      reconcile();
    };
    const resizeObserver = typeof ResizeObserver === "function" ? new ResizeObserver(onResize) : null;
    resizeObserver?.observe(host);
    window.addEventListener("resize", onResize);
    // Moving between displays need not resize the window. Re-arm at each new DPR.
    let resolution: MediaQueryList | undefined;
    const watchResolution = (): void => {
      resolution?.removeEventListener?.("change", onResolutionChange);
      resolution = window.matchMedia?.(`(resolution: ${window.devicePixelRatio}dppx)`);
      resolution?.addEventListener?.("change", onResolutionChange);
    };
    function onResolutionChange(): void {
      if (stopped) return;
      watchResolution();
      onResize();
    }
    watchResolution();

    const intersectionObserver =
      typeof IntersectionObserver === "function"
        ? new IntersectionObserver(([entry]) => {
            visible = entry ? entry.isIntersecting : true;
            if (visible) ensureSize();
            reconcile();
          })
        : null;
    intersectionObserver?.observe(host);

    const onThemeChange = (): void => {
      const nextMode = readColorMode();
      if (nextMode === colorMode || stopped) return;
      colorMode = nextMode;
      host.dataset.mode = colorMode;
      if (ctx) renderer?.draw(ctx, colorMode, sky);
    };
    const scheme = window.matchMedia?.("(prefers-color-scheme: light)");
    scheme?.addEventListener?.("change", onThemeChange);
    const themeObserver = typeof MutationObserver === "function" ? new MutationObserver(onThemeChange) : null;
    const options = { attributes: true, attributeFilter: ["data-theme"] };
    themeObserver?.observe(document.documentElement, options);
    if (document.body) themeObserver?.observe(document.body, options);

    ensureSize();
    reconcile();

    return () => {
      stopped = true;
      if (frame) cancelAnimationFrame(frame);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("resize", onResize);
      resolution?.removeEventListener?.("change", onResolutionChange);
      scheme?.removeEventListener?.("change", onThemeChange);
      resizeObserver?.disconnect();
      intersectionObserver?.disconnect();
      themeObserver?.disconnect();
      renderer?.dispose?.();
      renderer = null;
    };
  }, [theme, playing, reducedMotion, effectsSuppressed, headroom]);

  return (
    <>
      <div className="composer-idle-scene__surface">
        <canvas ref={canvasRef} className="composer-idle-scene__canvas" aria-hidden="true" />
      </div>
      {headroom > 0 && (
        <canvas
          ref={skyRef}
          className="composer-idle-scene__canvas composer-idle-scene__sky"
          style={{ height: `calc(100% + ${headroom}px)` }}
          aria-hidden="true"
        />
      )}
    </>
  );
}

export interface ComposerIdleSceneProps {
  /** Whether the host composer is eligible (visible, enabled, empty draft, no popovers). */
  eligible: boolean;
  /** Optional delay override in ms (primarily for tests or previews). */
  idleDelayMs?: number;
}

/**
 * Self-contained idle animation overlay for chat composer boxes.
 * Mounts inside any `position: relative` composer container as a single line without coupling
 * to host composer state or event handlers.
 */
export function ComposerIdleScene({ eligible, idleDelayMs }: ComposerIdleSceneProps): React.JSX.Element | null {
  const preferences = useIdleScenePreferences();
  const reducedMotion = useReducedMotion();
  const effectsSuppressed = useEffectsSuppressed();
  const rootRef = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(false);
  const [canvasMounted, setCanvasMounted] = useState(false);

  const enabled = preferences.enabled && !reducedMotion && !effectsSuppressed;
  const delayMs = idleDelayMs ?? preferences.idleDelayMs;
  const theme = resolveIdleSceneTheme(preferences.themeId);

  useEffect(() => {
    if (!enabled || !eligible) {
      setActive(false);
      return;
    }

    const host = rootRef.current?.parentElement;
    if (!host) return;

    let timer: ReturnType<typeof setTimeout> | null = null;

    const clearTimer = (): void => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const scheduleIdle = (): void => {
      clearTimer();
      if (document.hidden) return;
      timer = setTimeout(() => {
        timer = null;
        if (!document.hidden) {
          setActive(true);
        }
      }, delayMs);
    };

    const dismissAndReschedule = (): void => {
      setActive(false);
      scheduleIdle();
    };

    const onVisibilityChange = (): void => {
      if (document.hidden) {
        clearTimer();
        setActive(false);
      } else {
        scheduleIdle();
      }
    };

    host.addEventListener("focusin", dismissAndReschedule);
    host.addEventListener("pointerdown", dismissAndReschedule, true);
    host.addEventListener("keydown", dismissAndReschedule, true);
    host.addEventListener("input", dismissAndReschedule, true);
    host.addEventListener("compositionstart", dismissAndReschedule, true);
    document.addEventListener("visibilitychange", onVisibilityChange);

    scheduleIdle();

    return () => {
      clearTimer();
      host.removeEventListener("focusin", dismissAndReschedule);
      host.removeEventListener("pointerdown", dismissAndReschedule, true);
      host.removeEventListener("keydown", dismissAndReschedule, true);
      host.removeEventListener("input", dismissAndReschedule, true);
      host.removeEventListener("compositionstart", dismissAndReschedule, true);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [enabled, eligible, delayMs, theme.id]);

  useEffect(() => {
    if (active) {
      setCanvasMounted(true);
      return;
    }
    if (!canvasMounted) return;
    const unmountTimer = setTimeout(() => setCanvasMounted(false), FADEOUT_UNMOUNT_MS);
    return () => clearTimeout(unmountTimer);
  }, [active, canvasMounted]);

  if (!enabled) return null;

  return (
    <div
      ref={rootRef}
      className="composer-idle-scene"
      data-testid="composer-idle-scene"
      data-active={active ? "true" : "false"}
      data-idle-theme={theme.surfaceTone}
      data-theme-id={theme.id}
      aria-hidden="true"
    >
      {canvasMounted ? <IdleSceneCanvas theme={theme} playing={active} /> : null}
    </div>
  );
}
