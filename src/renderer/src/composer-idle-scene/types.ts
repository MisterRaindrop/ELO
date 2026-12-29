import type { Language } from "../../../shared/contracts";

export type IdleSceneColorMode = "light" | "dark";

export interface IdleSceneSurfaceSize {
  width: number;
  height: number;
}

/** Transparent overlay in the same CSS coordinates as the ice. Its top is at -headroom. */
export interface IdleSceneSky {
  ctx: CanvasRenderingContext2D;
  headroom: number;
}

export interface IdleSceneRenderer {
  /** Update the scene bounds when the composer resizes. */
  resize(width: number, height: number): void;
  /** Advance simulation by dt seconds (clamped by caller). */
  step(dt: number): void;
  /** Draw the current frame onto the 2D canvas context in CSS pixel coordinates. */
  draw(ctx: CanvasRenderingContext2D, colorMode: IdleSceneColorMode, sky?: IdleSceneSky): void;
  /** Release any internal references if needed. */
  dispose?(): void;
}

export interface IdleSceneTheme {
  readonly id: string;
  readonly label: Record<Language, string>;
  readonly description: Record<Language, string>;
  /** CSS modifier name applied via `data-idle-theme` for the translucent overlay surface. */
  readonly surfaceTone: string;
  /** Extra space above the composer for airborne props only, in CSS pixels. */
  readonly skyHeadroom?: number;
  createRenderer(initialSize: IdleSceneSurfaceSize): IdleSceneRenderer;
}

export interface IdleScenePreferences {
  enabled: boolean;
  themeId: string;
  /** Idle delay in milliseconds before the scene fades in. */
  idleDelayMs: number;
}
