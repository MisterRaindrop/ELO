// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { builtinSkins, emptySkinLibrary, seasonalSkins } from "../../../shared/skins";
import { effectCopy } from "./skin-copy";
import type { SkinController } from "./useSkinLibrary";
import { SkinStudio } from "./SkinStudio";
import { SkinLayer } from "./SkinLayer";
import type { ArtworkRequest } from "./skin-art";
import { defaultDisplaySettings } from "../display-settings";
import { animatedPack } from "../../../shared/__fixtures__/animation-fixture";

vi.mock("./AtmosphereEffect", () => ({ AtmosphereEffect: () => null, useReducedMotion: () => false }));
vi.mock("./SkinTerminalPreview", () => ({ SkinTerminalPreview: ({ followSkin }: { followSkin: boolean }) => <div data-testid="terminal-preview" data-follow-skin={followSkin} /> }));
vi.mock("./AnimatedWallpaper", () => ({ AnimatedWallpaper: ({ playing }: { playing: boolean }) => <canvas data-testid="animated-wallpaper" data-playing={playing} /> }));
const idle = new Map<number, () => void>();
beforeEach(() => {
  let id = 0;
  vi.stubGlobal("requestIdleCallback", (callback: () => void) => { idle.set(++id, callback); return id; });
  vi.stubGlobal("cancelIdleCallback", (handle: number) => { idle.delete(handle); });
});
afterEach(() => { cleanup(); idle.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function runNext(): void {
  expect(idle.size).toBe(1);
  const [id, callback] = [...idle][0];
  idle.delete(id);
  act(callback);
}
function controller(): SkinController {
  return { library: emptySkinLibrary(), ready: true, error: "", apply: vi.fn(async () => emptySkinLibrary()),
    importSkin: vi.fn(async () => emptySkinLibrary()), remove: vi.fn(async () => emptySkinLibrary()), exportSkin: vi.fn(async () => true) };
}
describe("Skin studio", () => {
  it("opens on placeholders, prioritizes only the current wallpaper, and reuses small thumbnails on reopen", () => {
    const requests: ArtworkRequest[] = [];
    const workers: ArtworkWorker[] = [];
    class ArtworkWorker {
      constructor() { workers.push(this); }
      terminate = vi.fn();
      onmessage?: (event: { data: Blob }) => void;
      postMessage = (message: ArtworkRequest) => requests.push(message);
      deliver(): void { act(() => this.onmessage?.({ data: new Blob(["jpeg"]) })); }
    }
    vi.stubGlobal("Worker", ArtworkWorker);
    vi.stubGlobal("OffscreenCanvas", class {});
    const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:skin");
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const studio = <SkinStudio controller={controller()} language="en" light onClose={vi.fn()} />;
    const view = render(studio);
    const spring = screen.getByRole("radio", { name: /Spring · Blossom/ });
    expect(spring.firstElementChild?.getAttribute("style")).toContain("linear-gradient");
    expect(workers).toHaveLength(0);
    fireEvent.click(spring);
    runNext();
    expect(requests).toEqual([{ kind: "spring", width: 1440 }]);
    expect(idle.size).toBe(0);
    fireEvent.click(screen.getByRole("radio", { name: /Summer · Fireflies/ }));
    expect(workers[0].terminate).toHaveBeenCalledOnce();
    runNext();
    expect(requests[1]).toEqual({ kind: "summer", width: 1440 });
    workers[0].deliver();
    expect(create).not.toHaveBeenCalled();
    workers[1].deliver();
    expect(view.container.querySelector(".skin-wallpaper")?.getAttribute("style")).toContain("blob:skin");
    for (let i = 0; i < builtinSkins.length; i++) {
      runNext();
      expect(requests.at(-1)?.width).toBe(288);
      expect(idle.size).toBe(0);
      workers[1].deliver();
    }
    expect(spring.firstElementChild?.getAttribute("style")).toContain("blob:skin");
    expect(workers[1].terminate).toHaveBeenCalledOnce();
    view.unmount();
    expect(revoke).toHaveBeenCalledTimes(builtinSkins.length + 1);
    const reopened = render(studio);
    expect(reopened.container.querySelectorAll('.skin-gallery span[style*="blob:skin"]')).toHaveLength(builtinSkins.length);
    expect(idle.size).toBe(0);
    fireEvent.click(screen.getByRole("radio", { name: /Aurora/ }));
    expect(idle.size).toBe(1);
    reopened.unmount();
    expect(idle.size).toBe(0);
  });

  it("defers drawing and JPEG encoding without a worker and ignores a late blob after close", () => {
    vi.stubGlobal("Worker", undefined);
    const skin = builtinSkins[0];
    const create = vi.spyOn(URL, "createObjectURL");
    const draw = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) {
      return { canvas: this, scale: vi.fn(), fillRect: vi.fn() } as unknown as CanvasRenderingContext2D;
    });
    const encode = vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(() => {});
    const view = render(<SkinLayer skin={skin} tuning={skin.tuning} />);
    expect(draw).not.toHaveBeenCalled();
    runNext();
    expect(encode).toHaveBeenCalledWith(expect.any(Function), "image/jpeg", .9);
    expect(encode.mock.contexts[0]).toMatchObject({ width: 1440, height: 900 });
    view.unmount();
    encode.mock.calls[0][0](new Blob(["late"]));
    expect(create).not.toHaveBeenCalled();
  });

  it("loads the saved skin when the library finishes loading after the studio opens", async () => {
    const state = controller();
    state.ready = false;
    const { rerender } = render(<SkinStudio controller={state} language="en" light onClose={vi.fn()} />);
    expect(screen.getByRole("radio", { name: /Spring · Blossom/ }).getAttribute("aria-checked")).toBe("false");
    state.library = { ...state.library, settings: { ...seasonalSkins[0].tuning, id: "spring" } };
    state.ready = true;
    rerender(<SkinStudio controller={state} language="en" light onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByRole("radio", { name: /Spring · Blossom/ }).getAttribute("aria-checked")).toBe("true"));
    fireEvent.click(screen.getByRole("button", { name: /Apply & close/ }));
    await waitFor(() => expect(state.apply).toHaveBeenCalledWith(state.library.settings));
  });
  it("keeps a user choice made while the library was loading", async () => {
    const state = controller();
    state.ready = false;
    const { rerender } = render(<SkinStudio controller={state} language="en" light onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole("radio", { name: /Spring · Blossom/ }));
    state.library = { ...state.library, settings: { ...seasonalSkins[1].tuning, id: "summer" } };
    state.ready = true;
    rerender(<SkinStudio controller={state} language="en" light onClose={vi.fn()} />);
    expect(screen.getByRole("radio", { name: /Spring · Blossom/ }).getAttribute("aria-checked")).toBe("true");
  });
  it("pauses animated backgrounds independently of particles and exports the original V2 asset", async () => {
    const state = controller(), pack = animatedPack(), close = vi.fn();
    state.library.custom = [{ ...pack, id: "custom-motion" }];
    state.library.settings = { ...pack.tuning, id: "custom-motion", effect: "sakura", playing: true };
    render(<SkinStudio controller={state} language="zh-CN" light={false} onClose={close} />);
    fireEvent.click(screen.getByRole("button", { name: /暂停背景动图/ }));
    expect(screen.getByTestId("animated-wallpaper").dataset.playing).toBe("false");
    expect(screen.getByRole("button", { name: /暂停飘落/ }).getAttribute("aria-pressed")).toBe("true");
    expect(state.apply).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "导出" }));
    await waitFor(() => expect(state.exportSkin).toHaveBeenCalledOnce());
    expect(state.exportSkin).toHaveBeenCalledWith(expect.objectContaining({ version: 2, source: pack.source, tuning: expect.objectContaining({ backgroundPlaying: false, playing: true }) }));
    await waitFor(() => expect((screen.getByRole("button", { name: /应用皮肤/ }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: /应用皮肤/ }));
    await waitFor(() => expect(close).toHaveBeenCalledWith(true));
    expect(state.apply).toHaveBeenCalledWith(expect.objectContaining({ backgroundPlaying: false, playing: true }));
  });
  it("previews terminal skin without saving and persists the local preference only after Apply succeeds", async () => {
    const state = controller(), close = vi.fn(), change = vi.fn();
    let finish!: () => void;
    state.apply = vi.fn(() => new Promise<ReturnType<typeof emptySkinLibrary>>((resolve) => { finish = () => resolve(emptySkinLibrary()); }));
    render(<SkinStudio controller={state} language="zh-CN" light={false} onClose={close} onTerminalFollowSkinChange={change} />);
    fireEvent.click(screen.getByRole("radio", { name: /春 · 樱花庭/ }));
    const toggle = screen.getByRole("switch", { name: "终端跟随皮肤" }) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);
    expect(screen.getByTestId("terminal-preview").dataset.followSkin).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "对比原生" }));
    expect(screen.getByTestId("terminal-preview").dataset.followSkin).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "返回皮肤效果" }));
    expect(screen.getByTestId("terminal-preview").dataset.followSkin).toBe("true");
    expect(change).not.toHaveBeenCalled(); expect(state.apply).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /应用皮肤/ }));
    expect(change).not.toHaveBeenCalled();
    finish(); await waitFor(() => expect(close).toHaveBeenCalledWith(true));
    expect(change).toHaveBeenCalledWith(true);
    expect(state.apply).toHaveBeenCalledWith({ ...seasonalSkins[0].tuning, id: "spring" });
  });

  it("does not save the terminal preference when a preview is cancelled or apply fails", async () => {
    const state = controller(), close = vi.fn(), change = vi.fn();
    state.apply = vi.fn(async () => { throw new Error("disk unavailable"); });
    render(<SkinStudio controller={state} language="en" light onClose={close} onTerminalFollowSkinChange={change} />);
    fireEvent.click(screen.getByRole("radio", { name: /Spring · Blossom/ }));
    fireEvent.click(screen.getByRole("switch", { name: "Terminal follows skin" }));
    fireEvent.click(screen.getByRole("button", { name: /Apply skin/ }));
    await screen.findByRole("alert");
    expect(change).not.toHaveBeenCalled(); expect(close).not.toHaveBeenCalled();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", { name: "Close skin studio" }));
    expect(confirm).toHaveBeenCalledOnce();
    await waitFor(() => expect(close).toHaveBeenCalled());
    expect(change).not.toHaveBeenCalled();
  });

  it("can turn terminal skin back off without changing the selected skin or exporting the preference", async () => {
    const state = controller(), change = vi.fn();
    state.library.settings = { ...seasonalSkins[0].tuning, id: "spring" };
    render(<SkinStudio controller={state} language="en" light={false} onClose={vi.fn()} terminalSettings={{ ...defaultDisplaySettings, terminalFollowSkin: true }} onTerminalFollowSkinChange={change} />);
    fireEvent.click(screen.getByRole("switch", { name: "Terminal follows skin" }));
    expect(screen.getByTestId("terminal-preview").dataset.followSkin).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    await waitFor(() => expect(state.exportSkin).toHaveBeenCalledOnce());
    expect(vi.mocked(state.exportSkin).mock.calls[0][0].tuning).not.toHaveProperty("terminalFollowSkin");
    await waitFor(() => expect((screen.getByRole("button", { name: /Apply skin/ }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: /Apply skin/ }));
    await waitFor(() => expect(change).toHaveBeenCalledWith(false));
    expect(state.apply).toHaveBeenCalledWith(state.library.settings);
  });

  it.each(seasonalSkins)("previews, controls and applies $id with its own motion", async (skin) => {
    const state = controller(), close = vi.fn();
    render(<SkinStudio controller={state} language="zh-CN" light={false} onClose={close} />);
    expect(screen.getByRole("radiogroup", { name: "四季皮肤" }).querySelectorAll('[role="radio"]')).toHaveLength(4);
    fireEvent.click(screen.getByRole("radio", { name: new RegExp(skin.name) }));
    expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe(skin.tuning.effect);
    if (skin.tuning.effect === "none") throw new Error("Season must be animated");
    const copy = effectCopy[skin.tuning.effect];
    fireEvent.change(screen.getByRole("slider", { name: copy.density[0] }), { target: { value: "75" } });
    fireEvent.click(screen.getByRole("button", { name: new RegExp(copy.pause[0]) }));
    fireEvent.click(screen.getByRole("checkbox", { name: "跟随鼠标的微交互" }));
    expect(state.apply).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /应用皮肤/ }));
    await waitFor(() => expect(close).toHaveBeenCalledWith(true));
    expect(state.apply).toHaveBeenCalledWith({ ...skin.tuning, id: skin.id, density: 75, playing: false, pointerMotion: false });
  });
  it("allows mixing a landscape with another seasonal effect or still scenery", () => {
    render(<SkinStudio controller={controller()} language="en" light onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole("radio", { name: /Spring · Blossom/ }));
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "fireflies" } });
    expect(screen.getByRole("slider", { name: "Firefly density" })).toBeTruthy();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "none" } });
    expect(screen.queryByRole("slider", { name: /density/ })).toBeNull();
  });
  it("keeps preview changes private until Apply, including live effect controls", async () => {
    const state = controller(), close = vi.fn();
    render(<SkinStudio controller={state} language="zh-CN" light={false} onClose={close} />);
    fireEvent.click(screen.getByRole("radio", { name: /月下花影/ }));
    fireEvent.change(screen.getByRole("slider", { name: /花瓣密度/ }), { target: { value: "83" } });
    fireEvent.click(screen.getByRole("button", { name: /暂停飘落/ }));
    expect(state.apply).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /应用皮肤/ }));
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(state.apply).toHaveBeenCalledWith({ ...builtinSkins[4].tuning, id: "rose", density: 83, playing: false });
  });
  it("cancel and compare never persist drafts; restores the opener focus", async () => {
    const opener = document.createElement("button"); document.body.append(opener); opener.focus();
    const state = controller(), close = vi.fn();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const { unmount } = render(<SkinStudio controller={state} language="zh-CN" light={false} onClose={close} />);
    fireEvent.click(screen.getByRole("radio", { name: /月下花影/ }));
    fireEvent.click(screen.getByRole("button", { name: "对比原生" }));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(confirm).toHaveBeenCalledOnce();
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(state.apply).not.toHaveBeenCalled();
    unmount(); expect(document.activeElement).toBe(opener); opener.remove();
  });
  it("keeps Tab inside the studio and gives composing text priority over discard", () => {
    const close = vi.fn();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<SkinStudio controller={controller()} language="en" light onClose={close} />);
    const first = screen.getByRole("button", { name: "Close skin studio" });
    const last = screen.getByRole("button", { name: "Apply & close" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
    fireEvent.keyDown(last, { key: "Tab" });
    expect(document.activeElement).toBe(first);
    fireEvent.click(screen.getByRole("radio", { name: /Aurora/ }));
    const field = screen.getByRole("textbox", { name: "Name a custom copy" });
    field.focus();
    fireEvent.keyDown(field, { key: "Escape", isComposing: true });
    expect(confirm).not.toHaveBeenCalled();
    fireEvent.keyDown(field, { key: "Escape" });
    expect(confirm).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(field);
  });
  it("asks before Escape, the close button or the backdrop discard unapplied edits", () => {
    const state = controller(), close = vi.fn();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<SkinStudio controller={state} language="zh-CN" light={false} onClose={close} />);
    fireEvent.click(screen.getByRole("radio", { name: /月下花影/ }));

    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "关闭外观工作室" }));
    const backdrop = document.querySelector(".skin-studio-backdrop")!;
    fireEvent.mouseDown(backdrop, { target: backdrop });

    expect(confirm).toHaveBeenCalledTimes(3);
    expect(confirm.mock.calls[0][0]).toContain("放弃");
    expect(close).not.toHaveBeenCalled();
    expect(screen.getByRole("radio", { name: /月下花影/ }).getAttribute("aria-checked")).toBe("true");
  });
  it("closes without asking when nothing was changed", () => {
    const close = vi.fn(), confirm = vi.spyOn(window, "confirm");
    render(<SkinStudio controller={controller()} language="en" light onClose={close} />);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(confirm).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });
  it("shows a write failure and leaves the studio open for retry", async () => {
    const state = controller(); state.apply = vi.fn(async () => { throw new Error("disk unavailable"); });
    const close = vi.fn(); render(<SkinStudio controller={state} language="en" light onClose={close} />);
    fireEvent.click(screen.getByRole("radio", { name: /Aurora/ }));
    fireEvent.click(screen.getByRole("button", { name: /Apply skin/ }));
    expect((await screen.findByRole("alert")).textContent).toContain("disk unavailable");
    expect(close).not.toHaveBeenCalled();
    expect((screen.getByRole("button", { name: /Apply skin/ }) as HTMLButtonElement).disabled).toBe(false);
  });
  it("explains an old backend without resetting the selected season or pretending the apply succeeded", async () => {
    const state = controller(), close = vi.fn();
    state.apply = vi.fn(async () => { throw new Error("Error invoking remote method 'skin:apply': Error: Unsupported theme effect"); });
    render(<SkinStudio controller={state} language="zh-CN" light={false} onClose={close} />);
    fireEvent.click(screen.getByRole("radio", { name: /夏 · 流萤夜/ }));
    fireEvent.click(screen.getByRole("button", { name: /应用皮肤/ }));
    expect((await screen.findByRole("alert")).textContent).toContain("后台尚未载入新版动效");
    expect(screen.getByRole("radio", { name: /夏 · 流萤夜/ }).getAttribute("aria-checked")).toBe("true");
    expect(close).not.toHaveBeenCalled();
    expect(state.library.settings.id).toBe("classic");
    expect(state.importSkin).not.toHaveBeenCalled(); expect(state.remove).not.toHaveBeenCalled();
  });
  it("treats restore as a draft and does not close during an in-flight write", async () => {
    const state = controller(); state.library.settings = { ...builtinSkins[4].tuning, id: "rose" };
    let finish!: () => void;
    state.apply = vi.fn(() => new Promise<ReturnType<typeof emptySkinLibrary>>((resolve) => { finish = () => resolve(emptySkinLibrary()); }));
    const close = vi.fn(); render(<SkinStudio controller={state} language="zh-CN" light={false} onClose={close} />);
    fireEvent.click(screen.getByRole("button", { name: "恢复原生" }));
    expect(state.apply).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /应用皮肤/ }));
    fireEvent.keyDown(document, { key: "Escape" }); expect(close).not.toHaveBeenCalled();
    finish(); await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(state.apply).toHaveBeenCalledWith(expect.objectContaining({ id: "classic" }));
  });
  it("restores the original skin without quietly changing whether the terminal follows", async () => {
    const state = controller(), change = vi.fn(), close = vi.fn();
    state.library.settings = { ...seasonalSkins[0].tuning, id: "spring" };
    render(<SkinStudio controller={state} language="zh-CN" light={false} onClose={close} terminalSettings={{ ...defaultDisplaySettings, terminalFollowSkin: true }} onTerminalFollowSkinChange={change} />);
    fireEvent.click(screen.getByRole("button", { name: "恢复原生" }));
    expect((screen.getByRole("switch", { name: "终端跟随皮肤" }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /应用皮肤/ }));
    await waitFor(() => expect(close).toHaveBeenCalledWith(true));
    expect(change).not.toHaveBeenCalled();
  });
  it("marks the tuning that reaches the terminal while it follows, and shows glass on its own scale", () => {
    const state = controller();
    state.library.settings = { ...seasonalSkins[0].tuning, id: "spring", glass: 30 };
    render(<SkinStudio controller={state} language="zh-CN" light={false} onClose={vi.fn()} />);
    expect(screen.queryByText("也影响终端")).toBeNull();
    // Stored 0–60; the end of the slider reads 100%.
    expect(screen.getByRole("slider", { name: "玻璃通透度" }).closest("label")?.textContent).toContain("50%");
    expect(screen.getByText(/跟随时终端不用 WebGL 加速/)).toBeTruthy();
    fireEvent.click(screen.getByRole("switch", { name: "终端跟随皮肤" }));
    const notes = screen.getAllByText("也影响终端");
    expect(notes).toHaveLength(2);
    expect(notes[0].closest("label")?.contains(screen.getByRole("slider", { name: "玻璃通透度" }))).toBe(true);
    expect(notes[1].closest(".skin-control")?.contains(screen.getByRole("radiogroup", { name: "点睛色" }))).toBe(true);
  });
});
