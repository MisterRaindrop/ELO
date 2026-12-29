import type {
  IdleSceneColorMode,
  IdleSceneRenderer,
  IdleSceneSky,
  IdleSceneSurfaceSize,
  IdleSceneTheme,
} from "../types";
import { drawIce } from "./snowball-scenery";
import { clamp, createRng, type Ctx, glint, oval } from "./winter-shared";

export interface WinterFrame extends IdleSceneSurfaceSize {
  time: number;
  dark: boolean;
  dpr: number;
  sky?: IdleSceneSky;
}

type Phase = "enter" | "play" | "exit" | "done";

export interface WinterActivity {
  readonly phase?: Phase;
  readonly skyHeadroom?: number;
  /** Seconds until the last character crosses the rim, excluding lingering props. */
  readonly remainingOnstage?: number;
  requestExit?(): void;
  isFinished?(): boolean;
  /** Only residual marks on the ice, in seconds since the last actor left. */
  drawTraces?(ctx: Ctx, frame: WinterFrame, age: number): void;
  resize?(width: number, height: number): void;
  step?(dt: number): void;
  draw(ctx: Ctx, frame: WinterFrame): void;
}

export interface WinterTheme extends IdleSceneTheme {
  createActivity(): WinterActivity;
}

export interface ActFrame extends WinterFrame {
  phase: Phase;
  /** Seconds relative to the start of play. Held at the cue to leave. */
  play: number;
  /** Seconds since the cue to leave, otherwise zero. */
  exit: number;
}

interface Timing {
  enter: number;
  exit: number;
  afterLeave?: number;
  skyHeadroom?: number;
}

/** One local clock per cast. Pinning a theme simply never cues its exit. */
export abstract class WinterAct implements WinterActivity {
  protected elapsed = 0;
  private exitAt = Infinity;

  constructor(private readonly timing: Timing) {}

  protected get exitDuration(): number {
    return this.timing.exit;
  }

  get remainingOnstage(): number {
    return this.exitAt + this.exitDuration - (this.timing.afterLeave ?? 0) - this.elapsed;
  }

  get skyHeadroom(): number {
    return this.timing.skyHeadroom ?? 0;
  }

  get phase(): Phase {
    if (this.elapsed < this.timing.enter) return "enter";
    if (this.elapsed < this.exitAt) return "play";
    return this.elapsed < this.exitAt + this.exitDuration ? "exit" : "done";
  }

  requestExit(): void {
    if (this.phase === "play") this.exitAt = this.elapsed;
  }

  isFinished(): boolean {
    return this.phase === "done";
  }

  step(dt: number): void {
    if (dt > 0 && Number.isFinite(dt)) this.elapsed = Math.min(this.elapsed + dt, this.exitAt + this.exitDuration);
  }

  private frame(frame: WinterFrame, age = 0): ActFrame {
    return {
      ...frame,
      phase: this.phase,
      time: this.elapsed + age,
      play: Math.min(this.elapsed, this.exitAt) - this.timing.enter,
      exit: Math.max(0, this.elapsed + age - this.exitAt),
    };
  }

  draw(ctx: Ctx, frame: WinterFrame): void {
    if (!this.isFinished()) this.paint(ctx, this.frame(frame));
  }

  drawTraces(ctx: Ctx, frame: WinterFrame, age: number): void {
    this.paint(ctx, this.frame(frame, age));
  }

  protected abstract paint(ctx: Ctx, frame: ActFrame): void;
}

export function winterTheme(
  id: string,
  label: IdleSceneTheme["label"],
  description: IdleSceneTheme["description"],
  timing: Timing,
  paint: (ctx: Ctx, frame: ActFrame) => void,
): WinterTheme {
  class Activity extends WinterAct {
    protected paint = paint;
  }
  const createActivity = () => new Activity(timing);
  return {
    id,
    label,
    description,
    surfaceTone: "winter-frost",
    skyHeadroom: timing.skyHeadroom,
    createActivity,
    createRenderer: (size) => new WinterRenderer(size, createActivity()),
  };
}

interface Flake {
  layer: number;
  x: number;
  y: number;
  speed: number;
  phase: number;
}

interface Layer {
  canvas: HTMLCanvasElement;
  context: Ctx;
  mode?: IdleSceneColorMode;
}

// Use the host document so detached canvases, jsdom and environments without
// OffscreenCanvas all have a direct drawing path.
function canvasLayer(ctx: Ctx, width: number, height: number, cached: Layer | null): Layer | null {
  const host = ctx.canvas;
  if (!host?.ownerDocument || !host.width || !host.height || !ctx.drawImage) return null;
  // Reuse a single backing canvas through live resizes and theme changes.
  const canvas = cached?.canvas ?? host.ownerDocument.createElement("canvas");
  if (canvas.width !== host.width) canvas.width = host.width;
  if (canvas.height !== host.height) canvas.height = host.height;
  const layer = cached?.context ?? canvas.getContext("2d");
  if (!layer || layer === ctx) return null;
  layer.setTransform(host.width / width, 0, 0, host.height / height, 0, 0);
  layer.clearRect(0, 0, width, height);
  return cached ?? { canvas, context: layer };
}

/** One continuous ice surface and weather simulation per composer. */
export class WinterRenderer implements IdleSceneRenderer {
  protected width = 0;
  protected height = 0;
  protected time = 0;
  protected readonly opacity = 1;
  private readonly rand: () => number;
  private readonly flakes: Flake[] = [];
  private ice: Layer | null = null;
  private traces: { activity: WinterActivity; since: number } | null = null;
  private skyDirty = true;
  protected arriving: { theme: WinterTheme; activity: WinterActivity } | null = null;

  get phase(): Phase | undefined {
    return this.activity.phase;
  }

  protected changeActivity(next: WinterActivity): void {
    this.traces = this.activity.isFinished?.() ? { activity: this.activity, since: this.time } : null;
    if (this.arriving?.activity !== next) next.resize?.(this.width, this.height);
    this.activity = next;
    this.arriving = null;
  }

  constructor(
    size: IdleSceneSurfaceSize,
    protected activity: WinterActivity,
    seed = Math.random() * 0xffffffff,
  ) {
    this.rand = createRng(seed);
    this.resize(size.width, size.height);
  }

  resize(width: number, height: number): void {
    const w = Math.max(0, width);
    const h = Math.max(0, height);
    if (w === this.width && h === this.height) return;
    // Keep each flake's relative position while the composer is being resized.
    if (this.width && this.height) {
      for (const flake of this.flakes) {
        flake.x *= w / this.width;
        flake.y *= h / this.height;
      }
    }
    this.width = w;
    this.height = h;
    if (this.ice) this.ice.mode = undefined;
    this.traces?.activity.resize?.(w, h);
    this.arriving?.activity.resize?.(w, h);
    this.activity.resize?.(w, h);
    const count = w && h ? clamp(Math.round(w / 18), 14, 70) : 0;
    this.flakes.length = Math.min(this.flakes.length, count);
    for (let i = this.flakes.length; i < count; i++) {
      const layer = i % 5;
      this.flakes.push({
        layer,
        x: this.rand() * w,
        y: this.rand() * h,
        speed: layer === 4 ? 0 : 4 + layer * 4 + this.rand() * 4,
        phase: this.rand() * Math.PI * 2,
      });
    }
  }

  step(dt: number): void {
    if (!this.width || !this.height || !(dt > 0) || !Number.isFinite(dt)) return;
    this.time += dt;
    if (this.traces && this.time - this.traces.since >= 6) this.traces = null;
    this.activity.step?.(dt);
    this.arriving?.activity.step?.(dt);
    for (const flake of this.flakes) {
      flake.phase += dt * 1.8;
      if (!flake.speed) continue;
      flake.y += flake.speed * dt;
      flake.x += (Math.sin(flake.phase) * 4 - 3) * dt;
      if (flake.y > this.height + 2) {
        flake.y = ((flake.y + 2) % (this.height + 4)) - 2;
        flake.x = this.rand() * this.width;
      }
      if (flake.x < -2) flake.x += this.width + 4;
    }
  }

  draw(ctx: Ctx, colorMode: IdleSceneColorMode, sky?: IdleSceneSky): void {
    const { width, height, time } = this;
    if (!width || !height) return;
    const dark = colorMode === "dark";
    const dpr = ctx.canvas?.width / width || 1;
    // Clear once on departure (or when reusing a preview canvas). Leave the
    // transparent layer untouched for the rest of a non-aerial activity.
    const aerial = !!(this.activity.skyHeadroom || this.arriving?.activity.skyHeadroom);
    if (sky && (aerial || this.skyDirty)) sky.ctx.clearRect(0, -sky.headroom, width, height + sky.headroom);
    this.skyDirty = aerial;
    ctx.clearRect(0, 0, width, height);
    ctx.save();
    if (
      this.ice?.mode !== colorMode ||
      this.ice.canvas.width !== ctx.canvas?.width ||
      this.ice.canvas.height !== ctx.canvas?.height
    ) {
      this.ice = canvasLayer(ctx, width, height, this.ice);
      if (this.ice) this.ice.mode = colorMode;
      drawIce(this.ice?.context ?? ctx, width, height, dark);
    }
    if (this.ice) ctx.drawImage(this.ice.canvas, 0, 0, width, height);
    this.drawFlakes(ctx, false);

    const frame = { width, height, dark, dpr, time, sky };
    if (this.traces) this.traces.activity.drawTraces?.(ctx, frame, time - this.traces.since);
    this.activity.draw(ctx, frame);
    this.arriving?.activity.draw(ctx, frame);
    this.drawFlakes(ctx, true);
    ctx.restore();
  }

  dispose(): void {
    this.ice = null;
    this.arriving = null;
    this.traces = null;
    this.flakes.length = 0;
  }

  private drawFlakes(ctx: Ctx, foreground: boolean): void {
    for (const f of this.flakes) {
      if ((f.layer === 3) !== foreground) continue;
      if (f.layer === 4) {
        const shine = Math.max(0, Math.sin(f.phase)) ** 6;
        if (shine > 0.04) {
          ctx.globalAlpha = shine;
          glint(ctx, f.x, f.y, 1 + 1.7 * shine, "#ffffff");
        }
      } else {
        ctx.globalAlpha = 0.36 + f.layer * 0.13 + Math.cos(f.phase) * 0.16;
        const r = 0.38 + f.layer * 0.24;
        oval(ctx, "#ffffff", f.x, f.y, r, r);
      }
    }
    ctx.globalAlpha = 1;
  }
}
