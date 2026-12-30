// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { readFileSync } from "node:fs";
import { URL as FileURL } from "node:url";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IdleSceneCanvas } from "./ComposerIdleScene";
import {
  COMPOSER_IDLE_SCENE_STORAGE_KEY,
  ComposerIdleScene,
  ComposerIdleSceneSettingsSection,
  DEFAULT_COMPOSER_IDLE_DELAY_MS,
  DEFAULT_IDLE_SCENE_THEME_ID,
  defaultIdleScenePreferences,
  listIdleSceneThemes,
  readIdleScenePreferences,
  resolveIdleSceneTheme,
  setIdleScenePreferences,
} from "./index";
import { SnowballFightRenderer } from "./themes/snowball-fight";
import { winterActivities, WinterMixRenderer } from "./themes/winter-mix";
import { WinterRenderer } from "./themes/winter-renderer";
import { createRng, type Point } from "./themes/winter-shared";

const activities = ["snowball-fight", "ice-skating", "ice-hockey", "ice-fishing", "building-snowman", "winter-kite"];
const sceneStyles = readFileSync(new FileURL("./composer-idle-scene.css", import.meta.url), "utf8");

function createMemoryStorage(): Storage {
  const items = new Map<string, string>();
  return {
    get length() {
      return items.size;
    },
    clear: () => items.clear(),
    getItem: (key: string) => items.get(key) ?? null,
    key: (index: number) => [...items.keys()][index] ?? null,
    removeItem: (key: string) => {
      items.delete(key);
    },
    setItem: (key: string, value: string) => {
      items.set(key, value);
    },
  };
}

function createMockCanvasContext(): CanvasRenderingContext2D {
  const gradient = { addColorStop: vi.fn() } as unknown as CanvasGradient;
  return {
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    quadraticCurveTo: vi.fn(),
    ellipse: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    translate: vi.fn(),
    scale: vi.fn(),
    rotate: vi.fn(),
    drawImage: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    setTransform: vi.fn(),
    createLinearGradient: vi.fn(() => gradient),
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    globalAlpha: 1,
    imageSmoothingEnabled: true,
  } as unknown as CanvasRenderingContext2D;
}

function mockCanvasLayers() {
  return vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) {
    return Object.assign(createMockCanvasContext(), { canvas: this });
  });
}

describe("composer-idle-scene preferences & registry", () => {
  let storage: Storage;

  beforeEach(() => {
    storage = createMemoryStorage();
    Object.defineProperty(window, "localStorage", { value: storage, configurable: true });
    setIdleScenePreferences(defaultIdleScenePreferences);
  });

  it("defaults to enabled, 5s idle delay, and Winter Mix", () => {
    const fresh = createMemoryStorage();
    const prefs = readIdleScenePreferences(fresh);
    expect(prefs).toEqual(defaultIdleScenePreferences);
    expect(prefs.enabled).toBe(true);
    expect(prefs.idleDelayMs).toBe(DEFAULT_COMPOSER_IDLE_DELAY_MS);
    expect(prefs.idleDelayMs).toBe(5_000);
    expect(prefs.themeId).toBe("winter-mix");
    expect(DEFAULT_IDLE_SCENE_THEME_ID).toBe("winter-mix");
  });

  it.each([undefined, 1, 2])("upgrades the old snowball default from v%s, preserving custom choices", (v) => {
    storage.setItem(
      COMPOSER_IDLE_SCENE_STORAGE_KEY,
      JSON.stringify({
        v,
        enabled: false,
        themeId: "snowball-fight",
        idleDelayMs: 25_000,
      }),
    );
    expect(readIdleScenePreferences()).toEqual({
      enabled: false,
      themeId: "winter-mix",
      idleDelayMs: v === 2 ? 25_000 : 5_000,
    });
    setIdleScenePreferences({ enabled: true });
    expect(JSON.parse(storage.getItem(COMPOSER_IDLE_SCENE_STORAGE_KEY)!)).toMatchObject({
      v: 3,
      enabled: true,
      themeId: "winter-mix",
    });
  });

  it("keeps an explicit v3 snowball choice through subsequent updates", () => {
    setIdleScenePreferences({ themeId: "snowball-fight" });
    setIdleScenePreferences({ idleDelayMs: 15_000 });
    expect(readIdleScenePreferences()).toEqual({ enabled: true, themeId: "snowball-fight", idleDelayMs: 15_000 });
    expect(JSON.parse(storage.getItem(COMPOSER_IDLE_SCENE_STORAGE_KEY)!).v).toBe(3);
  });

  it("persists toggles, clamps idle delay, and falls back to default theme for unknown ids", () => {
    const updated = setIdleScenePreferences({
      enabled: false,
      themeId: "non-existent-theme",
      idleDelayMs: 500,
    });
    expect(updated.enabled).toBe(false);
    expect(updated.themeId).toBe(DEFAULT_IDLE_SCENE_THEME_ID);
    expect(updated.idleDelayMs).toBe(2_000);
    expect(readIdleScenePreferences()).toEqual(updated);
  });

  it("handles malformed storage payloads safely", () => {
    storage.setItem(COMPOSER_IDLE_SCENE_STORAGE_KEY, "{invalid json");
    expect(readIdleScenePreferences(storage)).toEqual(defaultIdleScenePreferences);
  });

  it("exposes registered themes via the pluggable registry", () => {
    const themes = listIdleSceneThemes();
    expect(themes.map((theme) => theme.id)).toEqual(["winter-mix", ...activities]);
    expect(themes[0].label).toEqual({ "zh-CN": "冬日轮播", en: "Winter Mix" });
    expect(themes.every((theme) => theme.surfaceTone === "winter-frost")).toBe(true);
    expect(resolveIdleSceneTheme("snowball-fight").id).toBe("snowball-fight");
    expect(resolveIdleSceneTheme("unknown").id).toBe(DEFAULT_IDLE_SCENE_THEME_ID);
  });
});

const viewports = [
  [240, 84],
  [240, 88],
  [420, 88],
  [800, 160],
];

// Measure the activity in CSS pixels, including all nested transforms.
function createStageProbe(tracePaths = false) {
  let a = 1,
    b = 0,
    c = 0,
    d = 1,
    tx = 0,
    ty = 0;
  const stack: number[][] = [];
  const actors: number[] = [];
  const rotations: Point[] = [];
  const crossings: Point[][] = [];
  let path: Point[] = [];
  let left = Infinity,
    right = -Infinity,
    top = Infinity,
    bottom = -Infinity;
  function point(x: number, y: number) {
    const px = a * x + c * y + tx;
    const py = b * x + d * y + ty;
    left = Math.min(left, px);
    right = Math.max(right, px);
    top = Math.min(top, py);
    bottom = Math.max(bottom, py);
  }
  const ctx = {
    globalAlpha: 1,
    clearRect() {},
    createLinearGradient: () => ({ addColorStop() {} }),
    save() {
      stack.push([a, b, c, d, tx, ty, this.globalAlpha]);
    },
    restore() {
      [a, b, c, d, tx, ty, this.globalAlpha] = stack.pop()!;
    },
    translate(x: number, y: number) {
      tx += a * x + c * y;
      ty += b * x + d * y;
    },
    scale(x: number, y: number) {
      a *= x;
      b *= x;
      c *= y;
      d *= y;
    },
    rotate(angle: number) {
      if (rotations.at(-1)?.x !== tx || rotations.at(-1)?.y !== ty) rotations.push({ x: tx, y: ty });
      const u = Math.cos(angle),
        v = Math.sin(angle);
      [a, b, c, d] = [a * u + c * v, b * u + d * v, c * u - a * v, d * u - b * v];
    },
    fillRect(x: number, y: number, w: number, h: number) {
      point(x, y);
      point(x + w, y + h);
      if (b || c) {
        point(x + w, y);
        point(x, y + h);
      }
    },
    ellipse(x: number, y: number, rx: number, ry: number, angle: number, start: number, end: number) {
      if (!(rx >= 0 && ry >= 0)) throw new Error("Invalid radius");
      // Each figure's contact shadow is centred between its boots.
      if (x === 0 && y === 0 && ry === 1.8) actors.push(tx);
      for (let i = 0; i < 8; i++) {
        const t = start + (i * (end - start)) / 8;
        const dx = rx * Math.cos(t),
          dy = ry * Math.sin(t);
        point(x + dx * Math.cos(angle) - dy * Math.sin(angle), y + dy * Math.cos(angle) + dx * Math.sin(angle));
      }
    },
    moveTo(x: number, y: number) {
      if (tracePaths) path = [{ x: a * x + c * y + tx, y: b * x + d * y + ty }];
      point(x, y);
    },
    lineTo(x: number, y: number) {
      if (tracePaths) path.push({ x: a * x + c * y + tx, y: b * x + d * y + ty });
      point(x, y);
    },
    quadraticCurveTo(cx: number, cy: number, x: number, y: number) {
      point(cx, cy);
      point(x, y);
    },
    beginPath() {},
    stroke() {
      if (tracePaths && path.length && path[0].y > 0 && path.at(-1)!.y < 0 && crossings.at(-1) !== path) {
        crossings.push(path);
      }
    },
    fill() {},
  };
  return {
    ctx: ctx as unknown as CanvasRenderingContext2D,
    actors,
    rotations,
    crossings,
    bounds: () => ({ left, right, top, bottom, depth: stack.length, alpha: ctx.globalAlpha }),
  };
}

describe("winter activities", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(winterActivities)("$id enters from the rim, plays until cued and takes everyone offstage", (theme) => {
    vi.spyOn(Math, "random").mockImplementation(createRng(78));
    for (const [width, height] of viewports) {
      for (const dark of [false, true]) {
        const activity = theme.createActivity();
        activity.resize?.(width, height);
        let time = 0;
        const step = () => {
          activity.step?.(1 / 60);
          time += 1 / 60;
        };
        const sample = (fullyOnstage = false) => {
          const probe = createStageProbe();
          activity.draw(probe.ctx, { width, height, dark, dpr: dark ? 2 : 1, time });
          const bounds = probe.bounds();
          const where = `${theme.id} ${width}×${height} at ${time}s`;
          expect(bounds.depth, where).toBe(0);
          expect(bounds.alpha, where).toBe(1);
          expect(bounds.top, where).toBeGreaterThanOrEqual(0);
          expect(bounds.bottom, where).toBeLessThanOrEqual(height);
          if (fullyOnstage) {
            expect(bounds.left, where).toBeGreaterThanOrEqual(0);
            expect(bounds.right, where).toBeLessThanOrEqual(width);
          }
          return probe.actors;
        };
        expect(activity.phase).toBe("enter");
        expect(activity.isFinished?.()).toBe(false);
        const cast = sample();
        const outside = (x: number) => x < 0 || x > width;
        expect(cast.some((x) => x < 0)).toBe(true);
        expect(cast.some((x) => x > width)).toBe(true);
        expect(cast.every(outside)).toBe(true);
        for (let frame = 1; frame <= 60 * 12 && activity.phase === "enter"; frame++) {
          step();
          if (frame === 28) expect(sample().some((x) => !outside(x))).toBe(true);
          if (frame % 12 === 0) sample();
        }
        expect(activity.phase).toBe("play");
        // An individual selection stays alive well past the longest mix cue.
        for (let frame = 0; frame < 60 * 24; frame++) {
          if (frame % 15 === 0) {
            const actors = sample(true);
            expect(actors).toHaveLength(cast.length);
            expect(actors.every((x) => !outside(x))).toBe(true);
          }
          step();
        }
        expect(activity.phase).toBe("play");
        const before = sample(true);
        activity.requestExit?.();
        expect(activity.phase).toBe("exit");
        expect(sample(true)).toEqual(before);
        let cleared = false;
        for (let frame = 1; frame <= 60 * 10 && !activity.isFinished?.(); frame++) {
          if (frame % 5 === 0) cleared = sample().every(outside);
          if (frame === 30) activity.requestExit?.();
          step();
        }
        expect(cleared).toBe(true);
        expect(activity.isFinished?.()).toBe(true);
        expect(activity.phase).toBe("done");
        step();
        expect(sample()).toEqual([]);
      }
    }
  });

  it.each([false, true])(
    "flies above the rim, then reels every kite into a mitten before leaving (dark=%s)",
    (dark) => {
      const theme = winterActivities.find((t) => t.id === "winter-kite")!;
      const headroom = theme.skyHeadroom!;
      expect(headroom).toBeGreaterThanOrEqual(76);
      expect(headroom).toBeLessThanOrEqual(92);
      expect(resolveIdleSceneTheme("winter-mix").skyHeadroom).toBe(headroom);
      for (const [width, height] of [
        [240, 84],
        [480, 90],
        [960, 160],
        [2048, 84],
      ]) {
        const activity = theme.createActivity();
        activity.resize?.(width, height);
        const count = width < 460 ? 2 : 3;
        let time = 0;
        const paint = (seconds: number) => {
          activity.step?.(seconds);
          time += seconds;
          const ice = createStageProbe();
          const air = createStageProbe(true);
          activity.draw(ice.ctx, { width, height, time, dpr: dark ? 2 : 1, dark, sky: { ctx: air.ctx, headroom } });
          expect(air.actors).toEqual([]);
          expect(ice.actors).toHaveLength(count);
          expect(ice.bounds().top).toBeGreaterThanOrEqual(0);
          expect(ice.bounds().bottom).toBeLessThanOrEqual(height);
          expect(air.bounds().top).toBeGreaterThanOrEqual(-headroom);
          expect(air.bounds().bottom).toBeLessThanOrEqual(height);
          expect(air.bounds().left).toBeGreaterThanOrEqual(0);
          expect(air.bounds().right).toBeLessThanOrEqual(width);
          expect(air.bounds()).toMatchObject({ depth: 0, alpha: 1 });
          return { ice, air };
        };
        expect(paint(1.2).air.rotations).toHaveLength(0);
        expect(paint(1).air.rotations.every((p) => p.y > 0)).toBe(true);
        let highest = 0;
        for (let i = 0; i < 70; i++) {
          const { ice, air } = paint(i === 0 ? 2 : 0.25);
          expect(activity.phase).toBe("play");
          expect(air.rotations).toHaveLength(count);
          expect(air.crossings).toHaveLength(count);
          highest = Math.min(highest, air.bounds().top);
          for (const [index, sail] of air.rotations.entries()) {
            const thread = air.crossings[index];
            const hand = thread[0];
            expect(sail.y).toBeLessThan(-20);
            expect(thread.at(-1)).toEqual(sail);
            expect(hand).toEqual(ice.rotations[index]);
            expect(Math.abs(hand.x - ice.actors[index])).toBeLessThanOrEqual(10);
            expect(Math.abs(hand.x - sail.x)).toBeGreaterThan(10);
            expect(thread.every((p) => p.y <= hand.y)).toBe(true);
            // A tensioned curve sags below the straight chord between its endpoints.
            const mid = thread[Math.floor(thread.length / 2)];
            expect(mid.y).toBeGreaterThan((hand.y + sail.y) / 2);
          }
        }
        expect(highest).toBeLessThan(-70);
        activity.requestExit?.();
        let last = paint(0).air.rotations;
        for (let i = 0; i < 130; i++) {
          const { air } = paint(1 / 60);
          expect(air.rotations).toHaveLength(count);
          air.rotations.forEach((p, j) => expect(Math.hypot(p.x - last[j].x, p.y - last[j].y)).toBeLessThan(5));
          last = air.rotations;
        }
        expect(last.every((p) => p.y > 0)).toBe(true);
        const { air, ice } = paint(0.12);
        expect(activity.phase).toBe("exit");
        expect(air.rotations).toHaveLength(0);
        expect(ice.rotations).toHaveLength(2 * count);
        for (let i = 0; i < count; i++) {
          const sail = ice.rotations[i * 2];
          const spool = ice.rotations[i * 2 + 1];
          expect(Math.hypot(sail.x - spool.x, sail.y - spool.y)).toBeLessThan(9);
          expect(ice.actors[i]).toBeGreaterThan(0);
          expect(ice.actors[i]).toBeLessThan(width);
        }
      }
    },
  );

  it("keeps all three fishing spots dry until drilling, and the first catch follows the cast", () => {
    const fishing = winterActivities.find((theme) => theme.id === "ice-fishing")!.createActivity();
    const ctx = createMockCanvasContext();
    const frame = { width: 420, height: 88, time: 0, dark: false, dpr: 2 };
    fishing.resize?.(frame.width, frame.height);
    function advance(seconds: number) {
      frame.time += seconds;
      fishing.step?.(seconds);
      fishing.draw(ctx, frame);
    }
    // Inspect actors and props directly so frost and snow cannot mask a missing sprite.
    let holes = 0;
    vi.mocked(ctx.ellipse).mockImplementation((x, y, rx, ry) => {
      if (x === 34 && y === 0 && rx === 10.5 && ry === 3.5) holes++;
    });
    advance(3.4);
    expect(holes).toBe(0);
    advance(3.6);
    expect(holes).toBe(3);
    // The leaping trout is the only rotating sprite in this activity.
    expect(ctx.rotate).not.toHaveBeenCalled();
    advance(3.6);
    expect(ctx.rotate).toHaveBeenCalledTimes(1);
    holes = 0;
    frame.dark = true;
    fishing.requestExit?.();
    advance(1.2);
    expect(holes).toBe(3);
    holes = 0;
    advance(4.2);
    expect(holes).toBe(0);
  });

  it.each(activities)("steps and paints %s in light and dark across sizes and a full cycle", (id) => {
    const theme = resolveIdleSceneTheme(id);
    const renderer = theme.createRenderer({ width: 0, height: 0 });
    expect(renderer).toBeInstanceOf(WinterRenderer);
    const pinned = renderer as WinterRenderer;
    expect(pinned.phase).toBe("enter");
    const ctx = createMockCanvasContext();
    renderer.step(1 / 60);
    renderer.draw(ctx, "light");
    expect(ctx.clearRect).not.toHaveBeenCalled();

    for (const [width, height] of viewports) {
      renderer.resize(width, height);
      for (const mode of ["light", "dark"] as const) {
        for (let i = 0; i < 190; i++) renderer.step(1 / 60);
        renderer.draw(ctx, mode);
        expect(ctx.clearRect).toHaveBeenLastCalledWith(0, 0, width, height);
        expect(ctx.fillRect).toHaveBeenCalled();
        expect(ctx.globalAlpha).toBe(1);
      }
    }
    expect(ctx.save).toHaveBeenCalledTimes(vi.mocked(ctx.restore).mock.calls.length);
    for (const fn of [ctx.fillRect, ctx.ellipse, ctx.translate, ctx.moveTo, ctx.lineTo, ctx.quadraticCurveTo]) {
      expect(vi.mocked(fn).mock.calls.every((args) => args.every(Number.isFinite))).toBe(true);
    }
    expect(vi.mocked(ctx.ellipse).mock.calls.every(([, , rx, ry]) => rx >= 0 && ry >= 0)).toBe(true);
    renderer.step(45);
    expect(pinned.phase).toBe("play");
    renderer.dispose?.();
  });
});

describe("Winter Mix", () => {
  const size = { width: 520, height: 96 };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("avoids the last activity on fresh activations even if the random source repeats", () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const first = new WinterMixRenderer(size);
    const second = new WinterMixRenderer(size);
    expect(second.debugStats.activityId).not.toBe(first.debugStats.activityId);
    second.step(18);
    const next = new WinterMixRenderer(size);
    expect(next.debugStats.activityId).not.toBe(second.debugStats.activityId);
  });

  class ObservedMix extends WinterMixRenderer {
    get cast() {
      return this.activity;
    }
  }

  it("keeps boots on the ice on every frame of all six handoffs, including the snowman melt", () => {
    vi.spyOn(Math, "random").mockImplementation(createRng(79));
    const headroom = resolveIdleSceneTheme("winter-mix").skyHeadroom!;
    for (const width of [240, 720]) {
      const renderer = new ObservedMix({ width, height: 88 });
      let switches = 0;
      let sawFlight = false;
      for (let i = 0; i < 60 * 230 && switches < 6; i++) {
        const previous = renderer.cast;
        const crossing = (previous.remainingOnstage ?? Infinity) <= 0.85;
        renderer.step(1 / 60);
        if (previous !== renderer.cast) {
          switches++;
          // Ice tracks, powder, frozen holes and footprints must outlive the
          // outgoing sprites and then disappear within the retention window.
          const frame = { width, height: 88, time: i / 60, dpr: 2, dark: false };
          const fresh = createStageProbe();
          const gone = createStageProbe();
          previous.drawTraces?.(fresh.ctx, frame, 0);
          previous.drawTraces?.(gone.ctx, frame, 6);
          expect(fresh.actors).toHaveLength(0);
          expect(fresh.bounds().left).toBeLessThan(width);
          expect(fresh.bounds().right).toBeGreaterThan(0);
          expect(gone.bounds().left).toBe(Infinity);
        }
        const { activityId, elapsed, opacity } = renderer.debugStats;
        if (!crossing && !(activityId === "winter-kite" && renderer.phase === "play" && !sawFlight)) continue;
        const ice = createStageProbe();
        const air = createStageProbe();
        renderer.draw(ice.ctx, width === 240 ? "light" : "dark", { ctx: air.ctx, headroom });
        expect(
          ice.actors.some((x) => x > 0 && x < width),
          `${width}px ${activityId} at ${elapsed}s`,
        ).toBe(true);
        expect(opacity).toBe(1);
        expect(ice.bounds()).toMatchObject({ depth: 0, alpha: 1 });
        expect(air.actors).toHaveLength(0);
        if (!crossing) {
          expect(air.bounds().top).toBeLessThan(0);
          sawFlight = true;
        }
      }
      expect(switches).toBe(6);
      expect(sawFlight).toBe(true);
      renderer.dispose();
    }
  });

  it("plays two full shuffled rounds without a single transparent frame or an early cut", () => {
    vi.spyOn(Math, "random").mockImplementation(createRng(512));
    const renderer = new ObservedMix(size);
    const order = [renderer.debugStats.activityId];
    let start = 0;
    let playStart = 0;
    for (let frame = 1; frame <= 450 * 60 && order.length <= 12; frame++) {
      if (frame === 45 * 60) renderer.resize(240, 88);
      const outgoing = renderer.cast;
      const phase = outgoing.phase;
      renderer.step(1 / 60);
      const { activityId, opacity, elapsed } = renderer.debugStats;
      expect(opacity).toBe(1);
      if (phase === "enter" && renderer.phase === "play") playStart = frame;
      if (phase === "play" && renderer.phase === "exit") {
        expect(playStart).toBeGreaterThan(start);
        expect(frame - playStart).toBeGreaterThanOrEqual(13 * 60);
        expect(frame - playStart).toBeLessThanOrEqual(17 * 60 + 1);
      }
      if (renderer.cast === outgoing) {
        expect(outgoing.isFinished?.()).toBe(false);
        continue;
      }
      expect(phase).toBe("exit");
      expect(outgoing.isFinished?.()).toBe(true);
      expect(renderer.phase).toBe("enter");
      expect(elapsed).toBe(0);
      expect(activityId).not.toBe(order.at(-1));
      order.push(activityId);
      start = frame;
    }
    expect(order).toHaveLength(13);
    for (const start of [0, 6]) expect(new Set(order.slice(start, start + 6))).toEqual(new Set(activities));
  });

  it("carries the same ice, falling flakes and fading blade tracks through a handoff", () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const renderer = new ObservedMix(size);
    for (let i = 0; i < 1800 && renderer.debugStats.activityId !== "ice-skating"; i++) renderer.step(0.1);
    expect(renderer.debugStats.activityId).toBe("ice-skating");
    while (renderer.phase !== "exit" && renderer.debugStats.elapsed < 30) renderer.step(1 / 60);
    expect(renderer.phase).toBe("exit");
    const outgoing = renderer.cast;
    const canvas = document.createElement("canvas");
    canvas.width = 1040;
    canvas.height = 192;
    const ctx = Object.assign(createMockCanvasContext(), { canvas });
    const ice = createMockCanvasContext();
    const makeLayer = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => ice);
    const flakes: number[] = [];
    const strokes: number[] = [];
    vi.mocked(ctx.ellipse).mockImplementation((_x, y, rx, ry) => {
      if (rx === ry && [0, 1, 2, 3].some((i) => rx === 0.38 + i * 0.24)) flakes.push(y);
    });
    // Hockey can be the next crew. Count only the outgoing skaters' marks.
    const drawTraces = outgoing.drawTraces?.bind(outgoing);
    let tracing = false;
    vi.spyOn(outgoing, "drawTraces").mockImplementation((context, frame, age) => {
      tracing = true;
      drawTraces?.(context, frame, age);
      tracing = false;
    });
    vi.mocked(ctx.stroke).mockImplementation(() => {
      if (tracing) strokes.push(ctx.globalAlpha);
    });
    const paint = () => {
      flakes.length = strokes.length = 0;
      renderer.draw(ctx, "light");
      expect(renderer.debugStats.opacity).toBe(1);
      return [...flakes];
    };
    renderer.step(2.28);
    expect(renderer.cast).toBe(outgoing);
    const before = paint();
    renderer.step(0.05);
    const after = paint();
    expect(renderer.cast).not.toBe(outgoing);
    expect(outgoing.isFinished?.()).toBe(true);
    expect(before.length).toBeGreaterThan(0);
    expect(after).toHaveLength(before.length);
    after.forEach((y, index) => {
      const distance = y - before[index];
      const travel = distance < 0 ? distance + size.height + 4 : distance;
      expect(travel).toBeGreaterThanOrEqual(4 * 0.05);
      expect(travel).toBeLessThanOrEqual(20 * 0.05);
    });
    expect(strokes.some((alpha) => alpha > 0 && alpha < 1)).toBe(true);
    renderer.step(3);
    paint();
    expect(strokes).toHaveLength(0);
    expect(makeLayer).toHaveBeenCalledTimes(1);
    expect(ice.createLinearGradient).toHaveBeenCalledTimes(1);
    const draws = vi.mocked(ctx.drawImage).mock.calls;
    expect(draws).toHaveLength(3);
    expect(draws.every(([source]) => source === draws[0][0])).toBe(true);
  });

  it("recovers if a future activity never signals completion", () => {
    const renderer = new ObservedMix(size);
    const stalled = renderer.cast;
    vi.spyOn(stalled, "isFinished").mockReturnValue(false);
    renderer.step(43);
    expect(renderer.cast).not.toBe(stalled);
    expect(renderer.debugStats.opacity).toBe(1);
  });
});

describe("SnowballFightRenderer", () => {
  it("scales fighters cleanly for wide, medium, and narrow composer widths", () => {
    const renderer = new SnowballFightRenderer({ width: 640, height: 100 }, 42);
    expect(renderer.debugStats.fighterCount).toBe(6);

    renderer.resize(360, 90);
    expect(renderer.debugStats.fighterCount).toBe(4);

    renderer.resize(200, 72);
    expect(renderer.debugStats.fighterCount).toBe(2);
  });

  it("simulates snowball launches and draws in both light and dark modes", () => {
    const renderer = new SnowballFightRenderer({ width: 600, height: 108 }, 12345);
    const ctx = createMockCanvasContext();

    let sawSnowball = false;
    for (let i = 0; i < 120; i++) {
      renderer.step(0.05);
      if (renderer.debugStats.snowballCount > 0) sawSnowball = true;
    }
    expect(sawSnowball).toBe(true);
    expect(renderer.debugStats.elapsed).toBeGreaterThan(5);

    renderer.draw(ctx, "light");
    renderer.draw(ctx, "dark");
    expect(ctx.clearRect).toHaveBeenCalledTimes(2);
    expect(ctx.fillRect).toHaveBeenCalled();
  });

  it("lets airborne snowballs land and never starts another throw after the exit cue", () => {
    class Fight extends SnowballFightRenderer {
      stop() {
        this.activity.requestExit?.();
      }
    }
    const fight = new Fight({ width: 800, height: 160 }, 104);
    const count = () => fight.debugStats.snowballCount;
    for (let i = 0; i < 10 * 60 && count() === 0; i++) fight.step(1 / 60);
    let airborne = count();
    expect(airborne).toBeGreaterThan(0);
    fight.stop();
    expect(count()).toBe(airborne);
    for (let frame = 0; frame < 10 * 60 && fight.phase !== "done"; frame++) {
      fight.step(1 / 60);
      expect(count()).toBeLessThanOrEqual(airborne);
      airborne = count();
    }
    expect(airborne).toBe(0);
    expect(fight.phase).toBe("done");
  });

  it("handles zero-sized containers without throwing", () => {
    const renderer = new SnowballFightRenderer({ width: 0, height: 0 }, 7);
    const ctx = createMockCanvasContext();
    expect(() => {
      renderer.step(0.05);
      renderer.draw(ctx, "dark");
      renderer.resize(520, 96);
      renderer.step(0.05);
      renderer.draw(ctx, "light");
    }).not.toThrow();
  });

  it("keeps volleys bounded across resizes and drawing does not consume simulation randomness", () => {
    const size = { width: 640, height: 105 };
    const rendered = new SnowballFightRenderer(size, 246);
    const control = new SnowballFightRenderer(size, 246);
    const ctx = createMockCanvasContext();
    let peak = 0;
    for (let i = 0; i < 3600; i++) {
      if (i % 900 === 450) {
        const width = [950, 430, 300, 200][Math.floor(i / 900)];
        rendered.resize(width, 76);
        control.resize(width, 76);
      }
      rendered.step(1 / 60);
      control.step(1 / 60);
      if (i % 450 === 70) rendered.draw(ctx, i % 900 < 450 ? "dark" : "light");
      peak = Math.max(peak, rendered.debugStats.snowballCount);
      if (i % 30 === 0) expect(rendered.debugStats).toEqual(control.debugStats);
    }
    expect(peak).toBeGreaterThan(0);
    expect(peak).toBeLessThanOrEqual(7);
    expect(rendered.debugStats.elapsed).toBeCloseTo(60);
    expect(ctx.save).toHaveBeenCalledTimes(vi.mocked(ctx.restore).mock.calls.length);
  });

  it("reuses the ice at backing resolution and repaints it for a new mode or DPR", () => {
    const renderer = new SnowballFightRenderer({ width: 400, height: 80 }, 123);
    const canvas = document.createElement("canvas");
    canvas.width = 800;
    canvas.height = 160;
    const ctx = Object.assign(createMockCanvasContext(), { canvas });
    const layer = createMockCanvasContext();
    const spy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => layer);
    try {
      renderer.draw(ctx, "light");
      renderer.step(1 / 60);
      renderer.draw(ctx, "light");
      expect(layer.setTransform).toHaveBeenCalledTimes(1);
      expect(layer.setTransform).toHaveBeenCalledWith(2, 0, 0, 2, 0, 0);
      renderer.draw(ctx, "dark");
      expect(layer.setTransform).toHaveBeenCalledTimes(2);
      canvas.width = 400;
      canvas.height = 80;
      renderer.draw(ctx, "dark");
      expect(layer.setTransform).toHaveBeenLastCalledWith(1, 0, 0, 1, 0, 0);
      expect(ctx.drawImage).toHaveBeenCalledTimes(4);
      renderer.resize(540, 96);
      canvas.width = 540;
      canvas.height = 96;
      renderer.draw(ctx, "dark");
      expect(spy).toHaveBeenCalledTimes(1);
      expect(layer.clearRect).toHaveBeenLastCalledWith(0, 0, 540, 96);
      const cached = vi.mocked(ctx.drawImage).mock.calls.map(([source]) => source);
      expect(new Set(cached).size).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("ComposerIdleScene component", () => {
  beforeEach(() => {
    Object.defineProperty(window, "localStorage", { value: createMemoryStorage(), configurable: true });
    setIdleScenePreferences(defaultIdleScenePreferences);
    vi.useFakeTimers();
    mockCanvasLayers();
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      width: 560,
      height: 96,
      top: 0,
      left: 0,
      right: 560,
      bottom: 96,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
  });

  afterEach(() => {
    delete document.documentElement.dataset.reduceEffects;
    delete document.documentElement.dataset.performanceMode;
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("clips only the frosted surface, sizes both layers on DPR change and releases listeners", () => {
    vi.stubGlobal("devicePixelRatio", 1);
    const media = new Map<string, EventTarget>();
    vi.stubGlobal("matchMedia", (query: string) => {
      const events = Object.assign(new EventTarget(), { matches: false });
      media.set(query, events);
      return events;
    });
    const cancel = vi.spyOn(window, "cancelAnimationFrame");
    const create = vi.spyOn(resolveIdleSceneTheme("winter-kite"), "createRenderer");
    setIdleScenePreferences({ themeId: "winter-kite" });
    const { unmount } = render(
      <div style={{ borderRadius: 26 }}>
        <style>{sceneStyles}</style>
        <ComposerIdleScene eligible idleDelayMs={1} />
      </div>,
    );
    act(() => {
      vi.advanceTimersByTime(1);
    });
    const scene = screen.getByTestId("composer-idle-scene");
    const surface = scene.querySelector(".composer-idle-scene__surface")!;
    const ground = surface.querySelector("canvas")!;
    const sky = scene.querySelector<HTMLCanvasElement>(".composer-idle-scene__sky")!;
    expect(getComputedStyle(scene).overflow).toBe("visible");
    expect(getComputedStyle(scene).pointerEvents).toBe("none");
    expect(getComputedStyle(scene).contain).not.toContain("paint");
    expect(getComputedStyle(surface).contain).toContain("paint");
    expect(getComputedStyle(surface).overflow).toBe("hidden");
    expect(getComputedStyle(surface).borderRadius).toBe("inherit");
    expect(sky.parentElement).toBe(scene);
    expect(getComputedStyle(sky).pointerEvents).toBe("none");
    expect(getComputedStyle(sky).backgroundColor).toBe("rgba(0, 0, 0, 0)");
    expect(ground.height).toBe(96);
    expect(sky.height).toBe(184);
    const get = vi.mocked(HTMLCanvasElement.prototype.getContext);
    const air = get.mock.results.find((r) => r.value?.canvas === sky)!.value;
    const resolution = media.get("(resolution: 1dppx)")!;
    const remove = vi.spyOn(resolution, "removeEventListener");
    vi.stubGlobal("devicePixelRatio", 2);
    resolution.dispatchEvent(new Event("change"));
    expect(ground.width).toBe(1120);
    expect(ground.height).toBe(192);
    expect(sky.width).toBe(1120);
    expect(sky.height).toBe(368);
    expect(air.setTransform).toHaveBeenLastCalledWith(2, 0, 0, 2, 0, 176);
    expect(air.clearRect).toHaveBeenLastCalledWith(0, -88, 560, 184);
    expect(air.createLinearGradient).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(1);
    const removeNew = vi.spyOn(media.get("(resolution: 2dppx)")!, "removeEventListener");
    const dispose = vi.spyOn(create.mock.results[0].value, "dispose");
    unmount();
    expect(removeNew).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalled();
  });

  it("maintains a 60 Hz cadence with rounded timestamps on 60 and 120 Hz displays", () => {
    const step = vi.fn();
    const theme = {
      ...resolveIdleSceneTheme("snowball-fight"),
      createRenderer: () => ({ step, draw: vi.fn(), resize: vi.fn() }),
    };
    let tick: FrameRequestCallback;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      tick = callback;
      return 1;
    });
    render(<IdleSceneCanvas theme={theme} playing />);
    for (let i = 0; i < 60; i++) tick!(Math.round((i * 1000) / 60));
    expect(step).toHaveBeenCalledTimes(60);
    for (let i = 0; i < 120; i++) tick!(1000 + Math.round((i * 1000) / 120));
    expect(step).toHaveBeenCalledTimes(120);
  });

  it("activates after 5s idle even when auto-focused, and dismisses immediately on click, focusin, or keydown", () => {
    const createRenderer = vi.spyOn(resolveIdleSceneTheme("winter-mix"), "createRenderer");
    render(
      <div className="composer-host">
        <textarea aria-label="Message" defaultValue="" />
        <ComposerIdleScene eligible />
      </div>,
    );

    const textarea = screen.getByRole("textbox", { name: "Message" });
    const overlay = screen.getByTestId("composer-idle-scene");
    expect(overlay.getAttribute("data-active")).toBe("false");

    act(() => {
      vi.advanceTimersByTime(DEFAULT_COMPOSER_IDLE_DELAY_MS - 100);
    });
    expect(overlay.getAttribute("data-active")).toBe("false");

    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(overlay.getAttribute("data-active")).toBe("true");
    expect(overlay.querySelector("canvas")).not.toBeNull();

    // Pointer interaction dismisses immediately
    fireEvent.pointerDown(textarea);
    expect(overlay.getAttribute("data-active")).toBe("false");

    expect(createRenderer).toHaveBeenCalledTimes(1);

    // Re-activates after another 5s idle
    act(() => {
      vi.advanceTimersByTime(DEFAULT_COMPOSER_IDLE_DELAY_MS);
    });
    expect(overlay.getAttribute("data-active")).toBe("true");

    expect(createRenderer).toHaveBeenCalledTimes(2);

    // Focusing textarea dismisses immediately, then re-activates after 5s of no typing
    act(() => {
      textarea.focus();
    });
    expect(overlay.getAttribute("data-active")).toBe("false");

    act(() => {
      vi.advanceTimersByTime(DEFAULT_COMPOSER_IDLE_DELAY_MS);
    });
    expect(overlay.getAttribute("data-active")).toBe("true");

    // Typing a key dismisses immediately
    fireEvent.keyDown(textarea, { key: "a" });
    expect(overlay.getAttribute("data-active")).toBe("false");
  });

  it("dismisses when eligible becomes false (e.g., user has draft text)", () => {
    const { rerender } = render(
      <div className="composer-host">
        <textarea aria-label="Message" />
        <ComposerIdleScene eligible />
      </div>,
    );

    act(() => {
      vi.advanceTimersByTime(DEFAULT_COMPOSER_IDLE_DELAY_MS);
    });
    expect(screen.getByTestId("composer-idle-scene").getAttribute("data-active")).toBe("true");

    rerender(
      <div className="composer-host">
        <textarea aria-label="Message" />
        <ComposerIdleScene eligible={false} />
      </div>,
    );
    expect(screen.getByTestId("composer-idle-scene").getAttribute("data-active")).toBe("false");
  });

  it("renders nothing when disabled in settings", () => {
    setIdleScenePreferences({ enabled: false });
    render(
      <div className="composer-host">
        <textarea aria-label="Message" />
        <ComposerIdleScene eligible />
      </div>,
    );
    expect(screen.queryByTestId("composer-idle-scene")).toBeNull();
  });

  it.each(["reduceEffects", "performanceMode"] as const)(
    "immediately disables ComposerIdleScene and cancels RAF when data-%s is enabled",
    async (attr) => {
      const cancel = vi.spyOn(window, "cancelAnimationFrame");
      vi.spyOn(window, "requestAnimationFrame").mockReturnValue(77);
      render(
        <div className="composer-host">
          <textarea aria-label="Message" />
          <ComposerIdleScene eligible idleDelayMs={1} />
        </div>,
      );
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(screen.getByTestId("composer-idle-scene")).toHaveAttribute("data-active", "true");

      await act(async () => {
        document.documentElement.dataset[attr] = "true";
        await Promise.resolve();
      });
      expect(screen.queryByTestId("composer-idle-scene")).toBeNull();
      expect(cancel).toHaveBeenCalledWith(77);

      await act(async () => {
        delete document.documentElement.dataset[attr];
        await Promise.resolve();
      });
      expect(screen.getByTestId("composer-idle-scene")).toBeInTheDocument();
    },
  );
});

describe("ComposerIdleSceneSettingsSection", () => {
  beforeEach(() => {
    Object.defineProperty(window, "localStorage", { value: createMemoryStorage(), configurable: true });
    setIdleScenePreferences(defaultIdleScenePreferences);
    mockCanvasLayers();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("previews and pins each radio choice immediately, including an explicit snowball choice", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 280, 88));
    render(
      <>
        <style>{sceneStyles}</style>
        <ComposerIdleSceneSettingsSection language="en" />
      </>,
    );
    const group = screen.getByRole("radiogroup", { name: "Composer idle scene theme" });
    const preview = screen.getByLabelText("Live preview of composer idle scene");
    expect(getComputedStyle(preview).overflow).toBe("clip");
    expect(preview).not.toContainElement(group);
    expect(within(group).getAllByRole("radio")).toHaveLength(7);
    expect(within(group).getByRole("radio", { name: "Winter Mix" })).toBeChecked();
    expect(within(group).queryByRole("button")).toBeNull();
    for (const id of [...activities, "winter-mix"]) {
      const theme = resolveIdleSceneTheme(id);
      const createRenderer = vi.spyOn(theme, "createRenderer");
      const radio = within(group).getByRole("radio", { name: theme.label.en });
      fireEvent.click(radio);
      expect(radio).toBeChecked();
      expect(within(group).getAllByRole("radio", { checked: true })).toHaveLength(1);
      expect(readIdleScenePreferences().themeId).toBe(id);
      expect(preview.querySelector("[data-theme-id]")).toHaveAttribute("data-theme-id", id);
      const air = preview.querySelector(".composer-idle-scene__sky");
      if (id === "winter-kite" || id === "winter-mix") {
        expect(air).toBeInTheDocument();
        expect(preview.style.paddingTop).toBe(`${theme.skyHeadroom}px`);
      } else {
        expect(air).toBeNull();
        expect(preview.style.paddingTop).toBe("");
      }
      expect(createRenderer).toHaveBeenCalledWith({ width: 280, height: 88 });
    }
  });

  it("lets the user toggle the idle scene on and off in Settings › Appearance", () => {
    render(<ComposerIdleSceneSettingsSection language="zh-CN" />);

    const toggle = screen.getByRole("switch", { name: "启用输入栏空闲动画" });
    expect(toggle).toBeChecked();
    expect(screen.getByRole("radio", { name: "冬日打雪仗" })).toBeInTheDocument();
    expect(screen.getByLabelText("空闲动画实时预览")).toBeInTheDocument();

    fireEvent.click(toggle);
    expect(toggle).not.toBeChecked();
    expect(readIdleScenePreferences().enabled).toBe(false);
    expect(screen.queryByLabelText("空闲动画实时预览")).toBeNull();
  });
});
