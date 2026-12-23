import { useEffect, useRef } from "react";
import { animationBytes, validateAnimation } from "../../../shared/skin-media";
import type { AnimatedSkinSource } from "../../../shared/skins";
import { AnimationPlayer, openAnimation } from "./animation-player";

export function AnimatedWallpaper({ source, playing, onError }: { source: AnimatedSkinSource; playing: boolean; onError?(message: string): void }): React.JSX.Element {
  const canvas = useRef<HTMLCanvasElement>(null);
  const reconcileRef = useRef<(() => void) | null>(null);
  const playingRef = useRef(playing), errorRef = useRef(onError);
  playingRef.current = playing; errorRef.current = onError;
  useEffect(() => {
    const element = canvas.current!;
    const ctx = element.getContext("2d");
    if (!ctx) { errorRef.current?.("无法创建动画画布 / Animation canvas unavailable"); return; }
    let visible = true, instance: AnimationPlayer;
    // A paused canvas keeps its last frame; no resize clears it. CSS object-fit
    // applies the same cover/position rules as static scene backgrounds.
    element.style.visibility = "hidden";
    element.dataset.frame = "poster";
    try {
      const bytes = animationBytes(source.dataUrl), info = validateAnimation(bytes);
      element.width = info.width; element.height = info.height;
      instance = new AnimationPlayer(() => openAnimation(bytes), info.frames, (frame, index) => {
        if (frame.displayWidth !== info.width || frame.displayHeight !== info.height) throw new Error("动画尺寸不一致 / Invalid animation dimensions");
        ctx.clearRect(0, 0, element.width, element.height);
        // Composite transparent frames onto the same neutral base as posters,
        // so the static first frame never bleeds through moving subjects.
        ctx.fillStyle = "#16151c"; ctx.fillRect(0, 0, element.width, element.height);
        ctx.drawImage(frame, 0, 0);
        element.style.visibility = "visible";
        element.dataset.frame = String(index);
      }, (error) => {
        // Failed codecs never leave a half-decoded animated layer behind.
        element.style.visibility = "hidden";
        element.dataset.frame = "error";
        errorRef.current?.(error instanceof Error ? error.message : "动图播放失败，已显示封面 / Showing poster after playback failed");
      });
    } catch (error) {
      errorRef.current?.(error instanceof Error ? error.message : String(error)); return;
    }
    const reconcile = (): void => instance.setPlaying(playingRef.current && visible && !document.hidden);
    // Store the complete visibility gate rather than starting the player
    // directly when a React preference changes.
    reconcileRef.current = reconcile;
    const observer = typeof IntersectionObserver === "function" ? new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; reconcile(); }) : null;
    observer?.observe(element);
    document.addEventListener("visibilitychange", reconcile);
    reconcile();
    return () => {
      observer?.disconnect(); document.removeEventListener("visibilitychange", reconcile);
      instance.dispose(); reconcileRef.current = null;
    };
  }, [source.dataUrl]);
  useEffect(() => { reconcileRef.current?.(); }, [playing]);
  return <canvas ref={canvas} className="skin-wallpaper__animation" aria-hidden="true" />;
}
