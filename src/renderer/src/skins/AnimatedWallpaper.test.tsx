// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { animatedPack } from "../../../shared/__fixtures__/animation-fixture";
import { AnimatedWallpaper } from "./AnimatedWallpaper";
const state = vi.hoisted(() => ({ instances: [] as { setPlaying: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> }[] }));
vi.mock("./animation-player", () => ({
  openAnimation: vi.fn(),
  AnimationPlayer: class {
    setPlaying = vi.fn(); dispose = vi.fn();
    constructor() { state.instances.push(this); }
  },
}));
beforeEach(() => {
  state.instances = [];
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({} as CanvasRenderingContext2D);
  Object.defineProperty(document, "hidden", { configurable: true, value: false });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const source = animatedPack().source;
if (source.kind !== "animation") throw new Error();
describe("animated wallpaper visibility", () => {
  it("honors pause/reduced-motion/suspension without recreating the player or clearing its frame", () => {
    const view = render(<AnimatedWallpaper source={source} playing />);
    const player = state.instances[0]; expect(player.setPlaying).toHaveBeenLastCalledWith(true);
    view.rerender(<AnimatedWallpaper source={source} playing={false} />);
    expect(player.setPlaying).toHaveBeenLastCalledWith(false);
    view.rerender(<AnimatedWallpaper source={source} playing />);
    expect(player.setPlaying).toHaveBeenLastCalledWith(true); expect(state.instances).toHaveLength(1);
    view.unmount(); expect(player.dispose).toHaveBeenCalledOnce();
  });
  it("cannot be restarted by React controls while the document is hidden", () => {
    const view = render(<AnimatedWallpaper source={source} playing />), player = state.instances[0];
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    view.rerender(<AnimatedWallpaper source={source} playing={false} />);
    view.rerender(<AnimatedWallpaper source={source} playing />);
    expect(player.setPlaying).toHaveBeenLastCalledWith(false);
    Object.defineProperty(document, "hidden", { configurable: true, value: false });
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    expect(player.setPlaying).toHaveBeenLastCalledWith(true);
  });
  it("stops when scrolled out of view and removes observers on replacement", () => {
    let callback!: IntersectionObserverCallback;
    const disconnect = vi.fn();
    vi.stubGlobal("IntersectionObserver", class { observe = vi.fn(); disconnect = disconnect; constructor(cb: IntersectionObserverCallback) { callback = cb; } });
    const view = render(<AnimatedWallpaper source={source} playing />), first = state.instances[0];
    act(() => callback([{ isIntersecting: false }] as IntersectionObserverEntry[], {} as IntersectionObserver));
    expect(first.setPlaying).toHaveBeenLastCalledWith(false);
    const next = animatedPack("sample.webp").source;
    if (next.kind !== "animation") throw new Error();
    view.rerender(<AnimatedWallpaper source={next} playing />);
    expect(first.dispose).toHaveBeenCalledOnce(); expect(disconnect).toHaveBeenCalledOnce(); expect(state.instances).toHaveLength(2);
  });
});
