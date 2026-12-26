import { useEffect, useRef, useState, type CSSProperties } from "react";
import type { SkinArt, SkinResource, SkinTuning } from "../../../shared/skins";
import { drawSkinArtwork, type ArtworkRequest } from "./skin-art";
import { AtmosphereEffect, useReducedMotion } from "./AtmosphereEffect";
import { AnimatedWallpaper } from "./AnimatedWallpaper";

// One shared worker and one outstanding encode, even when the applied skin and
// the live preview request the same scene. Only keep the most recent full image.
type ArtworkJob = ArtworkRequest & { listeners: Set<(image: Blob) => void> };
const thumbnails = new Map<SkinArt, Blob>();
let wallpaperImage: { kind: SkinArt; blob: Blob } | undefined;
const pending = new Map<string, ArtworkJob>();
let worker: Worker | undefined;
let active: ArtworkJob | undefined;
let cancelScheduled: (() => void) | undefined;

function scheduleArtwork(): void {
  if (!pending.size) {
    cancelScheduled?.();
    cancelScheduled = undefined;
    worker?.terminate();
    worker = undefined;
    return;
  }
  if (active || cancelScheduled) return;
  const next = (): void => {
    cancelScheduled = undefined;
    const jobs = [...pending.values()];
    const job = jobs.find(({ width }) => width === 1440) ?? jobs[0];
    if (!job) return;
    active = job;
    const { kind, width } = job;
    const finish = (blob: Blob | null): void => {
      if (job !== active) return;
      active = undefined;
      pending.delete(`${kind}:${width}`);
      if (blob) {
        if (width === 288) thumbnails.set(kind, blob);
        else wallpaperImage = { kind, blob };
        for (const notify of job.listeners) notify(blob);
      }
      scheduleArtwork();
    };
    // Also works in WebViews without OffscreenCanvas or with module workers disabled.
    const fallback = (): void => {
      if (job !== active) return;
      worker?.terminate();
      worker = undefined;
      try {
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = width * 5 / 8;
        const ctx = canvas.getContext("2d");
        if (!ctx) return finish(null);
        drawSkinArtwork(ctx, kind);
        canvas.toBlob(finish, "image/jpeg", .9);
      } catch { finish(null); }
    };
    if (typeof Worker === "undefined" || typeof OffscreenCanvas === "undefined") return fallback();
    try {
      worker ??= new Worker(new URL("./skin-art.worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = ({ data }: MessageEvent<Blob | null>) => data ? finish(data) : fallback();
      worker.onerror = fallback;
      worker.postMessage({ kind, width } satisfies ArtworkRequest);
    } catch { fallback(); }
  };
  if (typeof window.requestIdleCallback === "function") {
    const id = window.requestIdleCallback(next, { timeout: 100 });
    cancelScheduled = () => window.cancelIdleCallback(id);
  } else {
    const id = window.requestAnimationFrame(next);
    cancelScheduled = () => window.cancelAnimationFrame(id);
  }
}

export function useSkinBackground(skin: SkinResource, thumbnail = false): CSSProperties {
  const kind = skin.source.kind === "builtin" ? skin.source.art : undefined;
  const width = thumbnail ? 288 : 1440;
  const key = `${kind}:${width}`;
  const [loaded, setLoaded] = useState<{ key: string; url: string }>();
  useEffect(() => {
    if (!kind) return;
    let url: string | undefined;
    const display = (blob: Blob): void => {
      url = URL.createObjectURL(blob);
      setLoaded({ key, url });
    };
    const cached = thumbnail ? thumbnails.get(kind) : wallpaperImage?.kind === kind ? wallpaperImage.blob : undefined;
    if (cached) display(cached);
    else {
      const job: ArtworkJob = pending.get(key) ?? { kind, width, listeners: new Set() };
      job.listeners.add(display);
      pending.set(key, job);
      scheduleArtwork();
    }
    return () => {
      if (url) URL.revokeObjectURL(url);
      const job = pending.get(key);
      if (!job?.listeners.delete(display) || job.listeners.size) return;
      pending.delete(key);
      if (job === active) {
        active = undefined;
        worker?.terminate();
        worker = undefined;
      }
      scheduleArtwork();
    };
  }, [key, kind, width, thumbnail]);
  const image = skin.source.kind === "animation" ? skin.source.posterUrl
    : skin.source.kind === "image" ? skin.source.dataUrl : loaded?.key === key ? loaded.url : undefined;
  return { backgroundImage: image ? `url("${image}")` : `linear-gradient(145deg, ${skin.base}, ${skin.palette[0]})` };
}

export function SkinLayer({ skin, tuning, suspended = false, terminalEffects = false, onAnimationError }: { skin: SkinResource; tuning: SkinTuning; suspended?: boolean; terminalEffects?: boolean; onAnimationError?(message: string): void }): React.JSX.Element {
  const background = useSkinBackground(skin);
  const wallpaper = useRef<HTMLDivElement>(null);
  const reduced = useReducedMotion();
  const [failure, setFailure] = useState<{ id: string; message: string } | null>(null);
  const animationFailed = (message: string): void => { setFailure({ id: skin.id, message }); onAnimationError?.(message); };
  useEffect(() => {
    const element = wallpaper.current;
    if (!element || skin.source.kind === "animation" || reduced || suspended || !tuning.pointerMotion) return;
    const parent = element.parentElement!;
    let frame = 0, x = 0, y = 0;
    const move = (event: PointerEvent): void => {
      if (event.pointerType === "touch") return;
      const rect = parent.getBoundingClientRect();
      x = (event.clientX - rect.left) / rect.width - .5;
      y = (event.clientY - rect.top) / rect.height - .5;
      if (!frame) frame = requestAnimationFrame(() => { element.style.transform = `translate(${x * 10}px, ${y * 8}px) scale(1.035)`; frame = 0; });
    };
    const leave = (): void => { cancelAnimationFrame(frame); frame = 0; element.style.transform = ""; };
    parent.addEventListener("pointermove", move, { passive: true }); parent.addEventListener("pointerleave", leave);
    return () => { leave(); parent.removeEventListener("pointermove", move); parent.removeEventListener("pointerleave", leave); };
  }, [reduced, suspended, tuning.pointerMotion, skin.source.kind]);
  return <>
    <div ref={wallpaper} className="skin-wallpaper" style={background} aria-hidden="true">
      {skin.source.kind === "animation" && <AnimatedWallpaper source={skin.source} playing={tuning.backgroundPlaying && !reduced && !suspended} onError={animationFailed} />}
    </div>
    <div className="skin-veil" aria-hidden="true" />
    <AtmosphereEffect tuning={tuning} suspended={suspended} terminalEffects={terminalEffects} />
    {!onAnimationError && !suspended && skin.source.kind === "animation" && failure?.id === skin.id && <span role="status" className="skin-background-fallback">背景动图已退回静态封面 / Showing animation poster. {failure.message}</span>}
  </>;
}
