import type { IdleSceneSurfaceSize, IdleSceneTheme } from "../types";
import { buildingSnowmanTheme } from "./building-snowman";
import { iceFishingTheme } from "./ice-fishing";
import { iceHockeyTheme } from "./ice-hockey";
import { iceSkatingTheme } from "./ice-skating";
import { snowballFightTheme } from "./snowball-fight";
import { winterKiteTheme } from "./winter-kite";
import { WinterRenderer, type WinterTheme } from "./winter-renderer";

export const winterActivities: readonly WinterTheme[] = [
  snowballFightTheme,
  iceSkatingTheme,
  iceHockeyTheme,
  iceFishingTheme,
  buildingSnowmanTheme,
  winterKiteTheme,
];

const CROSSING_SECONDS = 0.54;
let previous: WinterTheme | undefined;

function pick(choices: readonly WinterTheme[]): WinterTheme {
  previous = choices[Math.floor(Math.random() * choices.length)];
  return previous;
}

export class WinterMixRenderer extends WinterRenderer {
  private current: WinterTheme;
  private remaining: WinterTheme[];
  private elapsed = 0;
  private playLeft = 13 + Math.random() * 4;
  private exitAt: number | null = null;

  constructor(size: IdleSceneSurfaceSize) {
    const first = pick(winterActivities.filter((theme) => theme !== previous));
    super(size, first.createActivity());
    this.current = first;
    this.remaining = winterActivities.filter((theme) => theme !== first);
  }

  private startEntrance() {
    // Shuffle without replacement, including across the boundary between rounds.
    if (!this.remaining.length) this.remaining = [...winterActivities];
    const theme = pick(this.remaining.filter((theme) => theme !== this.current));
    this.remaining.splice(this.remaining.indexOf(theme), 1);
    this.arriving = { theme, activity: theme.createActivity() };
    this.arriving.activity.resize?.(this.width, this.height);
    return this.arriving;
  }

  private next(): void {
    const next = this.arriving ?? this.startEntrance();
    this.current = next.theme;
    this.changeActivity(next.activity);
    this.elapsed = 0;
    this.playLeft = 13 + Math.random() * 4;
    this.exitAt = null;
  }

  override step(dt: number): void {
    if (!this.width || !this.height || !(dt > 0) || !Number.isFinite(dt)) return;
    // Subdivide delayed ticks so they cannot skip a cue or lose the rest
    // of the frame at a handoff. Bound catch-up after system sleep.
    for (let left = Math.min(dt, 60); left > 0; ) {
      const tick = Math.min(left, 1 / 30);
      left -= tick;
      if (this.activity.phase === "play") this.playLeft -= tick;
      // Let the next crew cross the rounded rim while the old crew is
      // still visible. The same clocks keep running through the handoff.
      if (!this.arriving && (this.activity.remainingOnstage ?? Infinity) <= CROSSING_SECONDS) this.startEntrance();
      super.step(tick);
      this.elapsed += tick;
      if (this.exitAt === null) {
        // All six casts finish setup within eleven seconds. A broken or
        // missing lifecycle must not leave the composer stuck forever.
        if (this.playLeft > 0 && this.elapsed < 30) continue;
        this.exitAt = this.elapsed;
        this.activity.requestExit?.();
      }
      if (this.activity.isFinished?.() || this.elapsed - this.exitAt >= 12) this.next();
    }
  }

  get debugStats() {
    return { activityId: this.current.id, elapsed: this.elapsed, opacity: this.opacity };
  }
}

export const winterMixTheme: IdleSceneTheme = {
  id: "winter-mix",
  label: { "zh-CN": "冬日轮播", en: "Winter Mix" },
  description: {
    "zh-CN": "六组伙伴在同一块冰面上轮流登场。选择单项可固定播放。",
    en: "Six winter activities share one snowy rink. Choose an activity to keep it playing.",
  },
  surfaceTone: "winter-frost",
  skyHeadroom: winterKiteTheme.skyHeadroom,
  createRenderer: (size) => new WinterMixRenderer(size),
};
