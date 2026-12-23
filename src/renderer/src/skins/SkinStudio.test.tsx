// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { builtinSkins, emptySkinLibrary, seasonalSkins } from "../../../shared/skins";
import { effectCopy } from "./skin-copy";
import type { SkinController } from "./useSkinLibrary";
import { SkinStudio } from "./SkinStudio";
import { defaultDisplaySettings } from "../display-settings";
import { animatedPack } from "../../../shared/__fixtures__/animation-fixture";

vi.mock("./skin-art", async (importOriginal) => ({ ...await importOriginal<typeof import("./skin-art")>(), skinArtwork: () => "data:image/jpeg;base64,AA==" }));
vi.mock("./AtmosphereEffect", () => ({ AtmosphereEffect: () => null, useReducedMotion: () => false }));
vi.mock("./SkinTerminalPreview", () => ({ SkinTerminalPreview: ({ followSkin }: { followSkin: boolean }) => <div data-testid="terminal-preview" data-follow-skin={followSkin} /> }));
vi.mock("./AnimatedWallpaper", () => ({ AnimatedWallpaper: ({ playing }: { playing: boolean }) => <canvas data-testid="animated-wallpaper" data-playing={playing} /> }));
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
function controller(): SkinController {
  return { library: emptySkinLibrary(), ready: true, error: "", apply: vi.fn(async () => emptySkinLibrary()),
    importSkin: vi.fn(async () => emptySkinLibrary()), remove: vi.fn(async () => emptySkinLibrary()), exportSkin: vi.fn(async () => true) };
}
describe("Skin studio", () => {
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
    expect(close).toHaveBeenCalled(); expect(change).not.toHaveBeenCalled();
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
  it("cancel and compare never persist drafts; restores the opener focus", () => {
    const opener = document.createElement("button"); document.body.append(opener); opener.focus();
    const state = controller(), close = vi.fn();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const { unmount } = render(<SkinStudio controller={state} language="zh-CN" light={false} onClose={close} />);
    fireEvent.click(screen.getByRole("radio", { name: /月下花影/ }));
    fireEvent.click(screen.getByRole("button", { name: "对比原生" }));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(confirm).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce(); expect(state.apply).not.toHaveBeenCalled();
    unmount(); expect(document.activeElement).toBe(opener); opener.remove();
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
