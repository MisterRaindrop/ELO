// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addFloatingTab, closeFloatingTab, floatingPanes, defaultFloatingSettings, emptyFloatingWorkspace, type FloatingSnapshot, type FloatingWorkspaceEvent } from "../../../shared/floating-workspace";
import { floatingWorkspaceChannels as ch } from "../../../shared/settings/floating-workspace-channels";
import { agentCatalogChannels, type AgentLaunchDefaults } from "../../../shared/agent-launch-defaults";
import { FloatingWorkspace } from "./FloatingWorkspace";
import { writeFloatingNote } from "./client";
import { FloatingWorkspaceSettingsPage } from "./FloatingWorkspaceSettingsPage";

vi.mock("../terminal/TerminalView", () => ({ TerminalView: () => <div data-testid="local-terminal" tabIndex={0}>local terminal</div> }));
let snapshot: FloatingSnapshot;
let counter: number;
let floatingListeners: Set<(event: FloatingWorkspaceEvent) => void>;
let noteContent = "# Saved note";
let agentDefaults: AgentLaunchDefaults;
const invoke = vi.fn(async (channel: string, value?: unknown): Promise<unknown> => {
  const input = value as { id: string; kind: "terminal" | "browser" | "markdown" };
  if (channel === agentCatalogChannels.defaultsGet) return structuredClone(agentDefaults);
  if (channel === ch.get) return structuredClone(snapshot);
  if (channel === ch.create) snapshot.workspace = addFloatingTab(snapshot.workspace, { id: `tab-${++counter}`, title: input.kind, kind: input.kind });
  if (channel === ch.close) snapshot.workspace = closeFloatingTab(snapshot.workspace, input.id);
  if (channel === ch.save) snapshot.workspace = value as FloatingSnapshot["workspace"];
  if (channel === ch.settings) snapshot.settings = { ...snapshot.settings, ...value as object };
  if (channel === ch.pickDirectory) snapshot.settings.directory = "/picked/local";
  if (channel === ch.readNote) return noteContent;
  if (channel === ch.readAsset) return { mime: "image/png", encoding: "base64", data: "aW1hZ2U=" };
  if (channel === ch.notes) return [];
  return structuredClone(snapshot);
});
beforeEach(() => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key), clear: () => storage.clear() });
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => window.setTimeout(() => callback(0), 0));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => window.clearTimeout(id));
  vi.stubGlobal("PointerEvent", MouseEvent);
  agentDefaults = { agents: {} }; counter = 0; floatingListeners = new Set(); noteContent = "# Saved note"; invoke.mockClear();
  snapshot = { settings: { ...defaultFloatingSettings }, workspace: emptyFloatingWorkspace(), notesDirectory: "/data/floating-workspace" };
  window.moshi = { invoke, onFloatingWorkspace: (listener: (event: FloatingWorkspaceEvent) => void) => { floatingListeners.add(listener); return () => floatingListeners.delete(listener); } } as unknown as Window["moshi"];
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function controlLayoutFrames(): () => Promise<void> {
  const frames = new Map<number, FrameRequestCallback>(); let id = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frames.set(++id, callback); return id; });
  vi.stubGlobal("cancelAnimationFrame", (frame: number) => { frames.delete(frame); });
  return () => act(async () => {
    // Drain mutation deliveries as well as the two initial stable viewport frames.
    for (let i = 0; i < 4; i++) {
      await Promise.resolve(); const pending = [...frames.values()]; frames.clear();
      for (const callback of pending) callback(i * 16);
    }
    expect(frames.size).toBe(0);
  });
}

describe("floating workspace panel", () => {
  it.each(["disabled", "floating", "status-bar", "fixed panel", "custom trigger"])("does not commit on resize with unchanged visible layout (%s)", async (mode) => {
    const flushLayout = controlLayoutFrames();
    vi.stubGlobal("innerWidth", 1600); vi.stubGlobal("innerHeight", 960);
    if (mode === "disabled") snapshot.settings.enabled = false;
    if (mode === "status-bar") snapshot.settings.triggerLocation = "status-bar";
    if (mode === "fixed panel" || mode === "custom trigger") localStorage.setItem("moshi-floating-workspace:view:v2", JSON.stringify({
      open: mode === "fixed panel", maximized: false, boundsSource: "user",
      bounds: { anchorX: "left", anchorY: "top", offsetX: 100, offsetY: 100, width: 500, height: 300 },
      trigger: mode === "custom trigger" ? { x: 100, y: 100 } : null,
    }));
    let commits = 0;
    render(<Profiler id="floating" onRender={() => { commits += 1; }}><FloatingWorkspace language="en" /></Profiler>);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(ch.get, undefined)); await flushLayout();
    commits = 0;
    for (const width of [1500, 1400, 1300, 1200]) {
      vi.stubGlobal("innerWidth", width); act(() => { fireEvent.resize(window); }); await flushLayout();
    }
    vi.stubGlobal("innerHeight", 900); act(() => { fireEvent.resize(window); }); await flushLayout();
    expect(commits).toBe(0);
    if (mode === "floating") {
      const trigger = screen.getByRole("button", { name: "Toggle floating workspace" });
      expect(trigger.style.right).toBe("24px"); expect(trigger.style.bottom).toBe("72px");
      expect(trigger.style.left).toBe(""); expect(trigger.style.top).toBe("");
    }
  });
  it("only commits measured layout changes that move a visible surface", async () => {
    const flushLayout = controlLayoutFrames();
    vi.stubGlobal("innerWidth", 1500); vi.stubGlobal("innerHeight", 960);
    const composer = document.createElement("div"); composer.className = "chat-composer"; document.body.append(composer);
    let rect = new DOMRect(40, 120, 100, 100);
    vi.spyOn(composer, "getBoundingClientRect").mockImplementation(() => rect);
    let commits = 0;
    const rendered = render(<Profiler id="floating" onRender={() => { commits += 1; }}><FloatingWorkspace language="en" /></Profiler>);
    try {
      await screen.findByRole("button", { name: "Toggle floating workspace" }); await flushLayout(); commits = 0;
      composer.classList.add("unchanged"); await flushLayout();
      rect = new DOMRect(80, 120, 100, 100); composer.classList.add("moved"); await flushLayout();
      expect(commits).toBe(0);
      rect = new DOMRect(1200, 796, 300, 128); composer.classList.add("expanded"); await flushLayout();
      expect(commits).toBeGreaterThan(0);
      const trigger = screen.getByRole("button", { name: "Toggle floating workspace" });
      expect(Number.parseFloat(trigger.style.top) + 36).toBeLessThanOrEqual(788);
      commits = 0; act(() => { fireEvent.resize(window); }); await flushLayout();
      expect(commits).toBe(0);
    } finally { rendered.unmount(); composer.remove(); }
  });
  it("uses the latest hidden viewport on open and keeps maximized bounds responsive", async () => {
    const flushLayout = controlLayoutFrames();
    vi.stubGlobal("innerWidth", 1600); vi.stubGlobal("innerHeight", 960);
    const header = document.createElement("header"); header.className = "bot-chat__header";
    const status = document.createElement("div"); status.className = "status-bar";
    let headerHeight = 52; let statusHeight = 24;
    vi.spyOn(header, "getBoundingClientRect").mockImplementation(() => new DOMRect(290, 0, window.innerWidth - 290, headerHeight));
    vi.spyOn(status, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, window.innerHeight - statusHeight, window.innerWidth, statusHeight));
    document.body.append(header, status);
    const rendered = render(<FloatingWorkspace language="en" />);
    try {
      const trigger = await screen.findByRole("button", { name: "Toggle floating workspace" }); await flushLayout();
      vi.stubGlobal("innerWidth", 820); vi.stubGlobal("innerHeight", 600);
      act(() => { fireEvent.resize(window); }); fireEvent.click(trigger);
      const panel = screen.getByRole("region", { name: "Floating workspace" });
      expect(Number.parseFloat(panel.style.width)).toBe(772);
      expect(Number.parseFloat(panel.style.top)).toBeGreaterThanOrEqual(60);
      fireEvent.click(screen.getByRole("button", { name: "Maximize" }));
      expect(Number.parseFloat(panel.style.width)).toBe(796); expect(Number.parseFloat(panel.style.top)).toBe(60);
      vi.stubGlobal("innerWidth", 1000); vi.stubGlobal("innerHeight", 700);
      act(() => { fireEvent.resize(window); }); await flushLayout();
      expect(Number.parseFloat(panel.style.width)).toBe(976);
      expect(Number.parseFloat(panel.style.top) + Number.parseFloat(panel.style.height)).toBe(664);
      headerHeight = 76; statusHeight = 48; header.classList.add("expanded"); status.classList.add("expanded"); await flushLayout();
      expect(Number.parseFloat(panel.style.top)).toBe(84);
      expect(Number.parseFloat(panel.style.top) + Number.parseFloat(panel.style.height)).toBe(644);
      fireEvent.click(screen.getByRole("button", { name: "Restore" }));
      expect(Number.parseFloat(panel.style.width)).toBe(920);
    } finally { rendered.unmount(); header.remove(); status.remove(); }
  });
  it("starts launcher dragging at its current CSS position after a resize", async () => {
    const flushLayout = controlLayoutFrames();
    vi.stubGlobal("innerWidth", 1600); vi.stubGlobal("innerHeight", 960);
    render(<FloatingWorkspace language="en" />);
    const trigger = await screen.findByRole("button", { name: "Toggle floating workspace" }); await flushLayout();
    vi.stubGlobal("innerWidth", 1200); vi.stubGlobal("innerHeight", 900);
    act(() => { fireEvent.resize(window); }); await flushLayout();
    fireEvent.pointerDown(trigger, { button: 0, clientX: 1140, clientY: 792 });
    fireEvent.pointerMove(window, { clientX: 1090, clientY: 772 }); fireEvent.pointerUp(window);
    expect(JSON.parse(localStorage.getItem("moshi-floating-workspace:view:v2")!).trigger).toEqual({ x: 1090, y: 772 });
  });
  it.each(["Split right", "Split down"])("keeps the selected terminal visible when %s follows a note tab", async (label) => {
    render(<FloatingWorkspace language="en" />);
    fireEvent.click(await screen.findByRole("button", { name: "Toggle floating workspace" }));
    fireEvent.click(screen.getByRole("button", { name: "New terminal" }));
    await screen.findByRole("tab", { name: "Terminal" });
    fireEvent.click(screen.getByRole("button", { name: "New tab" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "New Markdown note" }));
    await screen.findByRole("textbox", { name: "Markdown note" });
    fireEvent.click(screen.getByRole("tab", { name: "Terminal" }));
    await waitFor(() => expect(screen.getByRole("tab", { name: "Terminal" })).toHaveAttribute("aria-selected", "true"));
    fireEvent.click(screen.getByRole("button", { name: "New tab" }));
    fireEvent.click(screen.getByRole("menuitem", { name: label }));
    await waitFor(() => expect(snapshot.workspace.layout.type).toBe("split"));
    const panes = floatingPanes(snapshot.workspace.layout);
    expect(panes.map((pane) => pane.activeTabId)).toEqual(["tab-1", "tab-3"]);
    expect(snapshot.workspace.tabs.find((tab) => tab.id === "tab-3")?.kind).toBe("terminal");
    expect(screen.queryByRole("textbox", { name: "Markdown note" })).not.toBeInTheDocument();
    expect(snapshot.workspace.layout.type === "split" && snapshot.workspace.layout.direction).toBe(label === "Split right" ? "vertical" : "horizontal");
  });
  it("keeps the selected source visible for the browser split shortcut too", async () => {
    for (const [id, kind] of [["note", "markdown"], ["term", "terminal"]] as const) snapshot.workspace = addFloatingTab(snapshot.workspace, { id, kind, title: kind });
    render(<FloatingWorkspace language="en" />);
    fireEvent.click(await screen.findByRole("button", { name: "Toggle floating workspace" }));
    fireEvent.click(screen.getByRole("tab", { name: "Terminal" }));
    await waitFor(() => expect(screen.getByRole("tab", { name: "Terminal" })).toHaveAttribute("aria-selected", "true"));
    fireEvent.keyDown(screen.getByRole("region"), { code: "KeyB", metaKey: true, altKey: true });
    await waitFor(() => expect(snapshot.workspace.layout.type).toBe("split"));
    expect(floatingPanes(snapshot.workspace.layout).map((pane) => pane.activeTabId)).toEqual(["term", "tab-1"]);
    expect(screen.queryByRole("textbox", { name: "Markdown note" })).not.toBeInTheDocument();
  });
  it("treats a maximized launcher docked in the status bar as a button, not a floating drag target", async () => {
    const slot = document.createElement("span"); slot.setAttribute("data-floating-workspace-status-slot", ""); document.body.append(slot);
    const rendered = render(<FloatingWorkspace language="en" />);
    fireEvent.click(await screen.findByRole("button", { name: "Toggle floating workspace" }));
    fireEvent.click(screen.getByRole("button", { name: "Maximize" }));
    const trigger = within(slot).getByRole("button", { name: "Toggle floating workspace" });
    fireEvent.pointerDown(trigger, { button: 0, clientX: 400, clientY: 700 });
    fireEvent.pointerMove(window, { clientX: 200, clientY: 500 }); fireEvent.pointerUp(window);
    expect(JSON.parse(localStorage.getItem("moshi-floating-workspace:view:v2")!).trigger).toBeNull();
    rendered.unmount(); slot.remove();
  });
  it.each(["maximize", "restore", "drag", "resize", "hide", "viewport", "outside"])("dismisses menus on %s", async (action) => {
    render(<FloatingWorkspace language="en" />);
    fireEvent.click(await screen.findByRole("button", { name: "Toggle floating workspace" }));
    const panel = screen.getByRole("region", { name: "Floating workspace" });
    if (action === "restore") fireEvent.click(screen.getByRole("button", { name: "Maximize" }));
    fireEvent.click(screen.getByRole("button", { name: "New tab" }));
    expect(screen.getByRole("menu")).toBeInTheDocument();
    if (action === "maximize" || action === "restore" || action === "hide") fireEvent.click(screen.getByRole("button", { name: action === "maximize" ? "Maximize" : action === "restore" ? "Restore" : "Hide" }));
    if (action === "drag" || action === "resize") {
      fireEvent.pointerDown(panel.querySelector(action === "drag" ? ".floating-workspace__grab" : "[data-resize-edge='se']")!, { button: 0, clientX: 300, clientY: 300 });
      fireEvent.pointerMove(window, { clientX: 280, clientY: 280 }); fireEvent.pointerUp(window);
    }
    if (action === "viewport") fireEvent.resize(window);
    if (action === "outside") fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });
  it("pins the reference empty strip: no tabs and one accessible plus button", async () => {
    render(<FloatingWorkspace language="en" />);
    fireEvent.click(await screen.findByRole("button", { name: "Toggle floating workspace" }));
    const panel = screen.getByRole("region", { name: "Floating workspace" });
    expect(within(panel).queryAllByRole("tab")).toHaveLength(0);
    expect(within(panel).getAllByRole("button", { name: "New tab" })).toHaveLength(1);
    expect(within(panel).getByRole("button", { name: "New terminal" })).toBeInTheDocument();
  });
  it.each([1500, 820])("keeps default/restored bounds off the composer at width %s and maximizes between header and status", async (width) => {
    vi.stubGlobal("innerWidth", width); vi.stubGlobal("innerHeight", width === 1500 ? 960 : 600);
    const height = window.innerHeight;
    const header = document.createElement("header"); header.className = "bot-chat__header";
    const status = document.createElement("div"); status.className = "status-bar";
    const slot = document.createElement("span"); slot.setAttribute("data-floating-workspace-status-slot", ""); status.append(slot);
    const composer = document.createElement("div"); composer.className = "bot-composer";
    document.body.append(header, status, composer);
    vi.spyOn(header, "getBoundingClientRect").mockReturnValue(new DOMRect(290, 0, width - 290, 52));
    vi.spyOn(status, "getBoundingClientRect").mockReturnValue(new DOMRect(0, height - 24, width, 24));
    vi.spyOn(composer, "getBoundingClientRect").mockReturnValue(new DOMRect(330, height - 164, width - 370, 128));
    let rendered = render(<FloatingWorkspace language="en" />);
    fireEvent.click(await screen.findByRole("button", { name: "Toggle floating workspace" }));
    let panel = screen.getByRole("region", { name: "Floating workspace" });
    const clear = (): void => {
      expect(Number.parseFloat(panel.style.top)).toBeGreaterThanOrEqual(60);
      expect(Number.parseFloat(panel.style.top) + Number.parseFloat(panel.style.height)).toBeLessThanOrEqual(height - 172);
    };
    clear();
    const restore = panel.getAttribute("style");
    fireEvent.click(screen.getByRole("button", { name: "Maximize" }));
    expect(Number.parseFloat(panel.style.top)).toBe(60);
    expect(Number.parseFloat(panel.style.top) + Number.parseFloat(panel.style.height)).toBe(height - 36);
    expect(Number.parseFloat(panel.style.left)).toBe(12);
    expect(Number.parseFloat(panel.style.width)).toBe(width - 24);
    expect(slot.querySelector("[data-floating-toggle]")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Restore" }));
    expect(panel.getAttribute("style")).toBe(restore); clear();
    rendered.unmount(); rendered = render(<FloatingWorkspace language="en" />);
    panel = await screen.findByRole("region", { name: "Floating workspace" }); clear();
    rendered.unmount(); header.remove(); status.remove(); composer.remove();
  });
  it("never repositions restored user bounds to avoid a composer", async () => {
    localStorage.setItem("moshi-floating-workspace:view:v1", JSON.stringify({ open: true, bounds: { anchorX: "left", anchorY: "top", offsetX: 90, offsetY: 100, width: 500, height: 300 }, trigger: null }));
    const composer = document.createElement("div"); composer.className = "chat-composer"; document.body.append(composer);
    vi.spyOn(composer, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 300, 700, 300));
    const rendered = render(<FloatingWorkspace language="en" />);
    const panel = await screen.findByRole("region", { name: "Floating workspace" });
    expect(Number.parseFloat(panel.style.top)).toBe(100); expect(Number.parseFloat(panel.style.left)).toBe(90);
    rendered.unmount(); composer.remove();
  });
  it("opens a keyboard navigable new-tab menu in a single chrome row", async () => {
    render(<FloatingWorkspace language="en" />);
    fireEvent.click(await screen.findByRole("button", { name: "Toggle floating workspace" }));
    const panel = screen.getByRole("region", { name: "Floating workspace" });
    const add = within(panel).getByRole("button", { name: "New tab" });
    fireEvent.click(add);
    const menu = screen.getByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: /New terminal/u })).toHaveFocus();
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(within(menu).getByRole("menuitem", { name: /New Markdown note/u })).toHaveFocus();
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(add).toHaveFocus();
    expect(panel.querySelector(".floating-workspace__toolbar")).toBeNull();
    expect(panel.querySelector(".floating-workspace__titlebar [role=tablist]")).not.toBeNull();
  });
  it("moves the trigger between supported placements and resets maximized geometry", async () => {
    const status = document.createElement("div"); status.className = "status-bar"; status.setAttribute("data-floating-workspace-status-slot", ""); document.body.append(status);
    const rendered = render(<FloatingWorkspace language="en" />);
    const trigger = await screen.findByRole("button", { name: "Toggle floating workspace" });
    fireEvent.contextMenu(trigger, { clientX: 700, clientY: 600 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Move to status bar" }));
    await waitFor(() => expect(status.querySelector("button")).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Toggle floating workspace" }));
    fireEvent.click(screen.getByRole("button", { name: "Maximize" }));
    fireEvent.contextMenu(screen.getByRole("button", { name: "Toggle floating workspace" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Reset position and size" }));
    expect(screen.getByRole("region", { name: "Floating workspace" })).toHaveAttribute("data-maximized", "false");
    fireEvent.contextMenu(screen.getByRole("button", { name: "Toggle floating workspace" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Move to floating button" }));
    await waitFor(() => expect(status.querySelector("button")).toBeNull());
    rendered.unmount(); status.remove();
  });
  it("parks the automatic launcher in the status bar when a reset would move it into the sidebar", async () => {
    const flushLayout = controlLayoutFrames();
    vi.stubGlobal("innerWidth", 1500); vi.stubGlobal("innerHeight", 960);
    const status = document.createElement("div"); status.className = "status-bar"; status.setAttribute("data-floating-workspace-status-slot", "");
    const composer = document.createElement("div"); composer.className = "chat-composer";
    vi.spyOn(composer, "getBoundingClientRect").mockReturnValue(new DOMRect(330, 796, 1170, 128));
    document.body.append(status, composer);
    const rendered = render(<FloatingWorkspace language="en" />);
    try {
      fireEvent.click(await screen.findByRole("button", { name: "Toggle floating workspace" })); await flushLayout();
      fireEvent.contextMenu(screen.getByRole("button", { name: "Toggle floating workspace" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Reset position and size" })); await flushLayout();
      expect(within(status).getByRole("button", { name: "Toggle floating workspace" })).toBeInTheDocument();
      expect(snapshot.settings.triggerLocation).toBe("floating-button");
      fireEvent.click(within(status).getByRole("button", { name: "Toggle floating workspace" })); await flushLayout();
      expect(status.querySelector("button")).toBeNull();
      const restored = screen.getByRole("button", { name: "Toggle floating workspace" });
      expect(Number.parseFloat(restored.style.left)).toBeGreaterThan(750);
      expect(Number.parseFloat(restored.style.top) + 36).toBeLessThanOrEqual(788);
    } finally { rendered.unmount(); status.remove(); composer.remove(); }
  });
  it("reclaims focus after closing the last tab and restores the previous app input on hide", async () => {
    snapshot.workspace = addFloatingTab(snapshot.workspace, { id: "browser", title: "browser", kind: "browser" });
    const outside = document.createElement("input"); document.body.append(outside); outside.focus();
    const rendered = render(<FloatingWorkspace language="en" />);
    fireEvent.keyDown(outside, { code: "KeyA", metaKey: true, altKey: true });
    await screen.findByRole("button", { name: "Toggle floating workspace" });
    // Settings hydration must finish before the toggle chord is accepted.
    if (!screen.queryByRole("region", { name: "Floating workspace" })) fireEvent.keyDown(outside, { code: "KeyA", metaKey: true, altKey: true });
    const panel = screen.getByRole("region", { name: "Floating workspace" });
    const address = screen.getByRole("textbox", { name: "URL" }); address.focus();
    fireEvent.keyDown(address, { code: "KeyW", metaKey: true });
    await waitFor(() => expect(snapshot.workspace.tabs).toHaveLength(0));
    await waitFor(() => expect(panel).toHaveFocus());
    fireEvent.keyDown(document.activeElement!, { code: "KeyT", metaKey: true });
    await waitFor(() => expect(snapshot.workspace.tabs).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Hide" }));
    expect(outside).toHaveFocus();
    rendered.unmount(); outside.remove();
  });
  it("middle-click closes the selected browser tab without ending other tabs", async () => {
    for (const id of ["a", "b"]) snapshot.workspace = addFloatingTab(snapshot.workspace, { id, title: id, kind: "browser" });
    render(<FloatingWorkspace language="en" />);
    fireEvent.click(await screen.findByRole("button", { name: "Toggle floating workspace" }));
    fireEvent(screen.getByRole("tab", { name: "b" }).closest(".floating-workspace__tab")!, new MouseEvent("auxclick", { button: 1, bubbles: true }));
    await waitFor(() => expect(snapshot.workspace.tabs.map((tab) => tab.id)).toEqual(["a"]));
  });
  it("drops a tab on either side of another tab and persists the visible order", async () => {
    for (const id of ["a", "b", "c"]) snapshot.workspace = addFloatingTab(snapshot.workspace, { id, title: id, kind: "browser" });
    render(<FloatingWorkspace language="en" />);
    fireEvent.click(await screen.findByRole("button", { name: "Toggle floating workspace" }));
    const source = screen.getByRole("tab", { name: "a" }).closest(".floating-workspace__tab")!;
    const target = screen.getByRole("tab", { name: "c" }).closest(".floating-workspace__tab")!;
    vi.spyOn(target, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 144, 36));
    const transfer = { setData: vi.fn(), effectAllowed: "", dropEffect: "" };
    fireEvent.dragStart(source, { dataTransfer: transfer });
    const drop = new MouseEvent("drop", { clientX: 10, bubbles: true, cancelable: true });
    Object.defineProperty(drop, "dataTransfer", { value: transfer }); fireEvent(target, drop);
    await waitFor(() => expect(snapshot.workspace.tabs.map((tab) => tab.id)).toEqual(["b", "a", "c"]));
    expect(snapshot.workspace.layout.type === "pane" && snapshot.workspace.layout.tabs).toEqual(["b", "a", "c"]);
    fireEvent.dragStart(source, { dataTransfer: transfer });
    const after = new MouseEvent("drop", { clientX: 140, bubbles: true, cancelable: true });
    Object.defineProperty(after, "dataTransfer", { value: transfer }); fireEvent(target, after);
    await waitFor(() => expect(snapshot.workspace.tabs.map((tab) => tab.id)).toEqual(["b", "c", "a"]));
  });
  it("scrolls overflowing tabs with buttons and the wheel and selects tabs with arrow keys", async () => {
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLElement) { return this.classList.contains("floating-workspace__tabs") ? 1000 : 0; });
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) { return this.classList.contains("floating-workspace__tabs") ? 240 : 0; });
    for (const id of ["a", "b", "c"]) snapshot.workspace = addFloatingTab(snapshot.workspace, { id, title: id, kind: "browser" });
    render(<FloatingWorkspace language="en" />);
    fireEvent.click(await screen.findByRole("button", { name: "Toggle floating workspace" }));
    expect(screen.getByRole("button", { name: "Scroll tabs left" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Scroll tabs right" }));
    const strip = screen.getByRole("tablist"); expect(strip.scrollLeft).toBe(168);
    fireEvent.wheel(strip, { deltaY: 120 }); expect(strip.scrollLeft).toBe(288);
    fireEvent.keyDown(screen.getByRole("tab", { name: "c" }), { key: "ArrowLeft" });
    await waitFor(() => expect(screen.getByRole("tab", { name: "b" })).toHaveAttribute("aria-selected", "true"));
    await waitFor(() => expect(screen.getByRole("tab", { name: "b" })).toHaveFocus());
  });
  it("traps focus in rename, dismisses it with Escape and returns to the note", async () => {
    snapshot.workspace = addFloatingTab(snapshot.workspace, { id: "note", title: "markdown", kind: "markdown" });
    render(<FloatingWorkspace language="en" />);
    fireEvent.click(await screen.findByRole("button", { name: "Toggle floating workspace" }));
    await screen.findByRole("textbox", { name: "Markdown note" });
    fireEvent.doubleClick(screen.getByRole("tab", { name: "Note" }));
    const name = screen.getByRole("textbox", { name: "Tab name" });
    expect(name).toHaveFocus();
    fireEvent.keyDown(name, { key: "Tab", shiftKey: true });
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Markdown note" })).toHaveFocus());
  });
  it("releases panel shortcut ownership on an outside press and restores terminal input after window focus", async () => {
    snapshot.workspace = addFloatingTab(snapshot.workspace, { id: "terminal", title: "terminal", kind: "terminal" });
    render(<FloatingWorkspace language="en" />);
    fireEvent.click(await screen.findByRole("button", { name: "Toggle floating workspace" }));
    const terminal = await screen.findByTestId("local-terminal"); terminal.focus();
    fireEvent.blur(window); terminal.blur(); fireEvent.focus(window);
    expect(terminal).toHaveFocus();
    fireEvent.pointerDown(document.body, { button: 0 });
    expect(terminal).not.toHaveFocus();
    fireEvent.keyDown(document.body, { code: "KeyT", metaKey: true });
    expect(snapshot.workspace.tabs).toHaveLength(1);
  });
  it("keeps the closed trigger off a visible composer as its layout changes", async () => {
    const composer = document.createElement("div"); composer.className = "chat-composer"; document.body.append(composer);
    let top = window.innerHeight - 130;
    vi.spyOn(composer, "getBoundingClientRect").mockImplementation(() => new DOMRect(window.innerWidth - 300, top, 300, window.innerHeight - 36 - top));
    const rendered = render(<FloatingWorkspace language="en" />);
    const trigger = await screen.findByRole("button", { name: "Toggle floating workspace" });
    await waitFor(() => expect(Number.parseFloat(trigger.style.top) + 36).toBeLessThanOrEqual(top - 8));
    top -= 50; composer.classList.add("expanded");
    await waitFor(() => expect(Number.parseFloat(trigger.style.top) + 36).toBeLessThanOrEqual(top - 8));
    fireEvent.click(trigger);
    const panel = screen.getByRole("region", { name: "Floating workspace" });
    const x = Number.parseFloat(trigger.style.left); const y = Number.parseFloat(trigger.style.top);
    const left = Number.parseFloat(panel.style.left); const panelTop = Number.parseFloat(panel.style.top);
    const overlaps = x < left + Number.parseFloat(panel.style.width) && x + 36 > left && y < panelTop + Number.parseFloat(panel.style.height) && y + 36 > panelTop;
    expect(overlaps).toBe(false);
    rendered.unmount(); composer.remove();
  });
  it("waits for a stable initial viewport before mounting restored terminal surfaces", async () => {
    snapshot.workspace = addFloatingTab(snapshot.workspace, { id: "terminal", title: "terminal", kind: "terminal" });
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frames.push(callback); return frames.length; });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const rendered = render(<FloatingWorkspace language="en" />);
    await screen.findByRole("button", { name: "Toggle floating workspace" });
    expect(screen.queryByTestId("local-terminal")).not.toBeInTheDocument();
    const { act } = await import("@testing-library/react");
    await act(async () => { for (let i = 0; i < 2; i++) { const pending = frames.splice(0); for (const frame of pending) frame(i * 16); } });
    expect(screen.getByTestId("local-terminal")).toBeInTheDocument();
    rendered.unmount();
  });
  it("captures drag and resize pointers so native browser surfaces cannot interrupt gestures", async () => {
    render(<FloatingWorkspace language="en" />);
    fireEvent.click(await screen.findByRole("button", { name: "Toggle floating workspace" }));
    const panel = screen.getByRole("region", { name: "Floating workspace" });
    const titlebar = panel.querySelector<HTMLElement>(".floating-workspace__titlebar")!;
    const resize = panel.querySelector<HTMLElement>("[data-resize-edge=se]")!;
    for (const node of [titlebar, resize]) {
      const capture = vi.fn(); node.setPointerCapture = capture;
      fireEvent.pointerDown(node, { button: 0, clientX: 100, clientY: 100 });
      expect(capture).toHaveBeenCalled(); fireEvent.pointerUp(window);
    }
  });
  it("reclaims native browser focus before its last-tab close shortcut", async () => {
    snapshot.workspace = addFloatingTab(snapshot.workspace, { id: "browser", title: "browser", kind: "browser" });
    render(<FloatingWorkspace language="en" />);
    fireEvent.click(await screen.findByRole("button", { name: "Toggle floating workspace" }));
    fireEvent.pointerDown(document.body, { button: 0 });
    const { act } = await import("@testing-library/react");
    await act(async () => { for (const listener of floatingListeners) listener({ type: "focus", id: "browser" }); });
    await act(async () => { for (const listener of floatingListeners) listener({ type: "shortcut", id: "browser", action: "close" }); });
    await waitFor(() => expect(snapshot.workspace.tabs).toHaveLength(0));
    await waitFor(() => expect(screen.getByRole("region", { name: "Floating workspace" })).toHaveFocus());
  });
  it("ignores late native browser shortcuts while minimized or a dialog owns input", async () => {
    snapshot.workspace = addFloatingTab(snapshot.workspace, { id: "browser", title: "browser", kind: "browser" });
    render(<FloatingWorkspace language="en" />);
    await screen.findByRole("button", { name: "Toggle floating workspace" });
    const { act } = await import("@testing-library/react");
    await act(async () => { for (const listener of floatingListeners) listener({ type: "shortcut", id: "browser", action: "terminal" }); });
    expect(snapshot.workspace.tabs).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Toggle floating workspace" }));
    fireEvent.click(screen.getByRole("button", { name: "Workspace settings" }));
    await act(async () => { for (const listener of floatingListeners) listener({ type: "shortcut", id: "browser", action: "close" }); });
    expect(snapshot.workspace.tabs).toHaveLength(1);
  });
  it("offers the supported default agent in window controls without exposing launch environment", async () => {
    agentDefaults = { defaultAgent: "codex", agents: { codex: { env: { API_KEY: "__MOSHI_STORED_ENV__" } } } };
    render(<FloatingWorkspace language="en" />);
    fireEvent.click(await screen.findByRole("button", { name: "Toggle floating workspace" }));
    const panel = screen.getByRole("region", { name: "Floating workspace" });
    fireEvent.click(await within(panel).findByRole("button", { name: "New Codex terminal" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(ch.create, { kind: "terminal", agent: "codex" }));
    expect(panel).not.toHaveTextContent("API_KEY");
    expect(panel).not.toHaveTextContent("__MOSHI_STORED_ENV__");
  });
  it("pins existing rename, directional close and browser duplication with persisted URLs", async () => {
    for (const id of ["a", "b", "c"]) snapshot.workspace = addFloatingTab(snapshot.workspace, { id, title: id, kind: "browser", url: `https://${id}.example.test/` });
    render(<FloatingWorkspace language="en" />);
    fireEvent.click(await screen.findByRole("button", { name: "Toggle floating workspace" }));
    fireEvent.doubleClick(screen.getByRole("tab", { name: "b" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Tab name" }), { target: { value: "Docs" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("tab", { name: "Docs" });
    fireEvent.contextMenu(screen.getByRole("tab", { name: "Docs" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Close tabs to the right" }));
    await waitFor(() => expect(snapshot.workspace.tabs.map((tab) => tab.id)).toEqual(["a", "b"]));
    fireEvent.contextMenu(screen.getByRole("tab", { name: "Docs" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Duplicate browser tab" }));
    await waitFor(() => expect(snapshot.workspace.tabs.at(-1)?.url).toBe("https://b.example.test/"));
    fireEvent.contextMenu(screen.getByRole("tab", { name: "Docs" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Close tabs to the left" }));
    await waitFor(() => expect(snapshot.workspace.tabs.map((tab) => tab.id)).toEqual(["b", "tab-1"]));
    fireEvent.contextMenu(screen.getByRole("tab", { name: "Docs" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Close other tabs" }));
    await waitFor(() => expect(snapshot.workspace.tabs.map((tab) => tab.id)).toEqual(["b"]));
    fireEvent.click(screen.getByRole("button", { name: "Close tab: Docs" }));
    await waitFor(() => expect(snapshot.workspace.tabs).toHaveLength(0));
  });
  it("pins the existing shortcut policy for editor input, repeats, IME and app dialogs", async () => {
    snapshot.workspace = addFloatingTab(snapshot.workspace, { id: "note", title: "markdown", kind: "markdown" });
    render(<FloatingWorkspace language="en" />);
    fireEvent.click(await screen.findByRole("button", { name: "Toggle floating workspace" }));
    const editor = await screen.findByRole("textbox", { name: "Markdown note" });
    for (const extra of [{ repeat: true }, { isComposing: true }]) fireEvent.keyDown(editor, { code: "KeyT", metaKey: true, ...extra });
    const copy = new KeyboardEvent("keydown", { code: "KeyC", ctrlKey: true, bubbles: true, cancelable: true });
    editor.dispatchEvent(copy); expect(copy.defaultPrevented).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Workspace settings" }));
    fireEvent.keyDown(screen.getByRole("dialog"), { code: "KeyT", metaKey: true });
    expect(snapshot.workspace.tabs).toHaveLength(1);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    fireEvent.keyDown(document.body, { code: "KeyT", metaKey: true });
    expect(snapshot.workspace.tabs).toHaveLength(1);
  });
  it("toggles, maximizes/restores and reloads geometry and view state", async () => {
    const rendered = render(<FloatingWorkspace language="en" />);
    fireEvent.click(await screen.findByRole("button", { name: "Toggle floating workspace" }));
    const panel = screen.getByRole("region", { name: "Floating workspace" });
    fireEvent.click(within(panel).getByRole("button", { name: "Maximize" }));
    expect(panel).toHaveAttribute("data-maximized", "true");
    expect(JSON.parse(localStorage.getItem("moshi-floating-workspace:view:v2")!).maximized).toBe(true);
    rendered.unmount(); render(<FloatingWorkspace language="en" />);
    const restored = await screen.findByRole("region", { name: "Floating workspace" });
    expect(restored).toHaveAttribute("data-maximized", "true");
    fireEvent.click(within(restored).getByRole("button", { name: "Restore" }));
    expect(restored).toHaveAttribute("data-maximized", "false");
    expect(JSON.parse(localStorage.getItem("moshi-floating-workspace:view:v2")!).bounds.width).toBeGreaterThan(0);
  });
  it("creates all kinds, splits panes, retains terminals on hide, and restores tabs", async () => {
    const rendered = render(<FloatingWorkspace language="en" />);
    fireEvent.click(await screen.findByRole("button", { name: "Toggle floating workspace" }));
    for (const label of ["New terminal", "New browser", "New Markdown note"]) {
      fireEvent.click(screen.getByRole("button", { name: "New tab" }));
      fireEvent.click(screen.getByRole("menuitem", { name: label }));
      await waitFor(() => expect(snapshot.workspace.tabs).toHaveLength(label === "New terminal" ? 1 : label === "New browser" ? 2 : 3));
    }
    await screen.findByRole("tab", { name: "Note" });
    fireEvent.click(screen.getByRole("button", { name: "New tab" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Split right" }));
    await waitFor(() => expect(snapshot.workspace.layout.type).toBe("split"));
    fireEvent.click(screen.getByRole("button", { name: "Hide" }));
    expect(screen.getAllByTestId("local-terminal")).toHaveLength(2);
    expect(invoke.mock.calls.some(([channel]) => channel === ch.close)).toBe(false);
    rendered.unmount(); render(<FloatingWorkspace language="en" />);
    fireEvent.click(await screen.findByRole("button", { name: "Toggle floating workspace" }));
    expect(await screen.findByRole("tab", { name: "Browser" })).toBeInTheDocument();
  });
  it("arbitrates capture shortcuts without taking terminal Control-C or outside tab actions", async () => {
    render(<FloatingWorkspace language="en" />);
    await screen.findByRole("button", { name: "Toggle floating workspace" });
    fireEvent.keyDown(document.body, { code: "KeyA", metaKey: true, altKey: true });
    const panel = screen.getByRole("region", { name: "Floating workspace" });
    const terminalKey = new KeyboardEvent("keydown", { code: "KeyC", ctrlKey: true, bubbles: true, cancelable: true });
    panel.dispatchEvent(terminalKey); expect(terminalKey.defaultPrevented).toBe(false);
    fireEvent.keyDown(document.body, { code: "KeyT", metaKey: true });
    expect(snapshot.workspace.tabs).toHaveLength(0);
    fireEvent.keyDown(panel, { code: "KeyT", metaKey: true });
    await waitFor(() => expect(snapshot.workspace.tabs).toHaveLength(1));
    fireEvent.keyDown(panel, { code: "KeyW", metaKey: true });
    fireEvent.click(await screen.findByRole("button", { name: "End and close" }));
    await waitFor(() => expect(snapshot.workspace.tabs).toHaveLength(0));
  });
  it("claims panel shortcuts before app-shell capture listeners", async () => {
    render(<FloatingWorkspace language="en" />);
    fireEvent.click(await screen.findByRole("button", { name: "Toggle floating workspace" }));
    const shell = vi.fn(); window.addEventListener("keydown", shell, true);
    try {
      fireEvent.keyDown(screen.getByRole("region", { name: "Floating workspace" }), { code: "KeyT", metaKey: true });
      expect(shell).not.toHaveBeenCalled();
    } finally { window.removeEventListener("keydown", shell, true); }
  });
  it("persists actual resize and drag gestures, retaining restore bounds when maximized", async () => {
    render(<FloatingWorkspace language="en" />);
    fireEvent.click(await screen.findByRole("button", { name: "Toggle floating workspace" }));
    const panel = screen.getByRole("region", { name: "Floating workspace" });
    const width = Number.parseFloat(panel.style.width);
    fireEvent.pointerDown(panel.querySelector("[data-resize-edge='se']")!, { button: 0, clientX: 400, clientY: 400 });
    fireEvent.pointerMove(window, { clientX: 350, clientY: 350 }); fireEvent.pointerUp(window);
    const resized = JSON.parse(localStorage.getItem("moshi-floating-workspace:view:v2")!);
    expect(resized.bounds.width).toBe(width - 50);
    fireEvent.pointerDown(panel.querySelector(".floating-workspace__grab")!, { button: 0, clientX: 300, clientY: 150 });
    fireEvent.pointerMove(window, { clientX: 260, clientY: 160 }); fireEvent.pointerUp(window);
    expect(JSON.parse(localStorage.getItem("moshi-floating-workspace:view:v2")!).bounds).not.toEqual(resized.bounds);
    fireEvent.click(within(panel).getByRole("button", { name: "Maximize" }));
    fireEvent.click(within(panel).getByRole("button", { name: "Restore" }));
    expect(Number.parseFloat(panel.style.width)).toBe(width - 50);
  });
  it("aligns agent creation rows with shared agent glyphs", async () => {
    render(<FloatingWorkspace language="en" />);
    fireEvent.click(await screen.findByRole("button", { name: "Toggle floating workspace" }));
    fireEvent.click(screen.getByRole("button", { name: "New tab" }));
    for (const agent of ["Claude", "Codex"]) {
      const row = screen.getByRole("menuitem", { name: `New ${agent} terminal` });
      expect(row.querySelector(`.agent-glyph--${agent.toLowerCase()} svg`)).not.toBeNull();
      expect(row.children[1]).toHaveTextContent(`New ${agent} terminal`);
    }
    fireEvent.click(screen.getByRole("menuitem", { name: "New Codex terminal" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(ch.create, { kind: "terminal", agent: "codex" }));
  });
  it.each(["en", "zh-CN"] as const)("offers a padded note mode group and localized empty hint in %s", async (language) => {
    noteContent = "";
    snapshot.workspace = addFloatingTab(snapshot.workspace, { id: "note", kind: "markdown", title: "markdown" });
    render(<FloatingWorkspace language={language} />);
    fireEvent.click(await screen.findByRole("button", { name: language === "en" ? "Toggle floating workspace" : "显示或隐藏浮动工作区" }));
    const editor = await screen.findByRole("textbox", { name: language === "en" ? "Markdown note" : "Markdown 笔记" });
    expect(editor).toHaveAttribute("placeholder", language === "en" ? "Write a note in Markdown…" : "用 Markdown 记点什么…");
    const modes = screen.getByRole("group", { name: language === "en" ? "Markdown note" : "Markdown 笔记" });
    const edit = within(modes).getByRole("button", { name: language === "en" ? "Edit" : "编辑" });
    const preview = within(modes).getByRole("button", { name: language === "en" ? "Preview" : "预览" });
    expect(edit).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(preview); expect(preview).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("status").closest(".floating-note__footer")).not.toBeNull();
    fireEvent.click(edit); expect(await screen.findByRole("textbox")).toHaveFocus();
  });
  it("rechecks the final note version before a queued close is dispatched", async () => {
    snapshot.workspace = addFloatingTab(snapshot.workspace, { id: "queued", title: "Queued", kind: "markdown" });
    render(<FloatingWorkspace language="en" />);
    fireEvent.click(await screen.findByRole("button", { name: "Toggle floating workspace" }));
    const editor = await screen.findByRole("textbox", { name: "Markdown note" });
    let release!: () => void;
    const pending = new Promise<FloatingSnapshot>((resolve) => { release = () => resolve(structuredClone(snapshot)); });
    invoke.mockImplementationOnce(() => pending);
    fireEvent.click(screen.getByRole("tab", { name: "Queued" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(ch.save, expect.anything()));
    fireEvent.change(editor, { target: { value: "earlier" } });
    fireEvent.click(screen.getByRole("button", { name: "Close tab: Queued" }));
    await act(async () => {});
    // Model an edit delivered after the first write while another tab operation owns the queue.
    await act(async () => { writeFloatingNote("queued", "final"); release(); });
    await waitFor(() => expect(snapshot.workspace.tabs).toHaveLength(0));
    expect(invoke.mock.calls.filter(([channel]) => channel === ch.writeNote || channel === ch.close)).toEqual([
      [ch.writeNote, { id: "queued", text: "earlier" }],
      [ch.writeNote, { id: "queued", text: "final" }],
      [ch.close, { id: "queued" }],
    ]);
  });
  it("closes unrelated tabs independently while a note close is saving and offers a retry on failure", async () => {
    for (const [id, kind] of [["Web", "browser"], ["Shell", "terminal"], ["Other", "markdown"], ["Draft", "markdown"]] as const) {
      snapshot.workspace = addFloatingTab(snapshot.workspace, { id, title: id, kind });
    }
    render(<FloatingWorkspace language="en" />);
    fireEvent.click(await screen.findByRole("button", { name: "Toggle floating workspace" }));
    const editor = await screen.findByRole("textbox", { name: "Markdown note" });
    let fail!: () => void;
    const pending = new Promise<void>((_, reject) => { fail = () => reject(new Error("disk full")); });
    invoke.mockImplementationOnce(() => pending);
    fireEvent.change(editor, { target: { value: "keep this draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Close tab: Draft" }));
    expect(editor).toHaveAttribute("readonly");
    expect(invoke).toHaveBeenCalledWith(ch.writeNote, { id: "Draft", text: "keep this draft" });
    for (const id of ["Web", "Other", "Shell"]) {
      fireEvent.click(screen.getByRole("button", { name: `Close tab: ${id}` }));
      if (id === "Shell") fireEvent.click(await screen.findByRole("button", { name: "End and close" }));
      await waitFor(() => expect(screen.queryByRole("tab", { name: id })).toBeNull());
    }
    expect(invoke).not.toHaveBeenCalledWith(ch.close, { id: "Draft" });
    await act(async () => fail());
    expect(editor).toHaveValue("keep this draft");
    expect(editor).not.toHaveAttribute("readonly");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Saved"));
    expect(invoke.mock.calls.filter(([channel]) => channel === ch.writeNote)).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Close tab: Draft" }));
    await waitFor(() => expect(snapshot.workspace.tabs).toHaveLength(0));
  });
  it.each(["floating-button", "status-bar"] as const)("restores a hidden maximized panel without a status slot (%s)", async (triggerLocation) => {
    snapshot.settings.triggerLocation = triggerLocation;
    render(<FloatingWorkspace language="en" />);
    fireEvent.click(await screen.findByRole("button", { name: "Toggle floating workspace" }));
    fireEvent.click(screen.getByRole("button", { name: "Maximize" }));
    fireEvent.click(screen.getByRole("button", { name: "Hide" }));
    const launcher = screen.getByRole("button", { name: "Toggle floating workspace" });
    expect(launcher).toHaveClass("floating-workspace-toggle");
    expect(launcher.closest("[data-floating-workspace-panel]")).toBeNull();
    fireEvent.click(launcher);
    expect(screen.getByRole("region")).toHaveAttribute("data-maximized", "true");
  });
  it("syncs pure panel moves once per frame without detaching the native browser", async () => {
    const flushLayout = controlLayoutFrames();
    snapshot.workspace = addFloatingTab(snapshot.workspace, { id: "web", kind: "browser", title: "Web" });
    render(<FloatingWorkspace language="en" />);
    const launcher = await screen.findByRole("button", { name: "Toggle floating workspace" });
    const panel = document.querySelector<HTMLElement>("[data-floating-workspace-panel]")!;
    const surface = panel.querySelector<HTMLElement>("[data-floating-browser-surface]")!;
    const rect = () => new DOMRect(parseFloat(panel.style.left), parseFloat(panel.style.top) + 50, 500, 300);
    vi.spyOn(surface, "getClientRects").mockReturnValue([rect()] as unknown as DOMRectList);
    vi.spyOn(surface, "getBoundingClientRect").mockImplementation(rect);
    fireEvent.click(launcher);
    await flushLayout();
    invoke.mockClear();
    const initial = rect();
    fireEvent.pointerDown(panel.querySelector(".floating-workspace__titlebar")!, { button: 0, clientX: 300, clientY: 300 });
    fireEvent.pointerMove(window, { clientX: 295, clientY: 295 });
    fireEvent.pointerMove(window, { clientX: 290, clientY: 290 });
    await flushLayout();
    expect(invoke.mock.calls.filter(([channel]) => channel === ch.browserSync)).toEqual([
      [ch.browserSync, [{ id: "web", bounds: { x: initial.x - 10, y: initial.y - 10, width: 500, height: 300 } }]],
    ]);
    fireEvent.pointerMove(window, { clientX: 285, clientY: 285 });
    fireEvent.pointerUp(window);
    await flushLayout();
    expect(invoke).toHaveBeenLastCalledWith(ch.browserSync, [{ id: "web", bounds: { x: initial.x - 15, y: initial.y - 15, width: 500, height: 300 } }]);
  });
  it("opens a restart draft in place of the older file and clears recovery only after retry succeeds", async () => {
    const key = "moshi-floating-note:draft:recovered";
    localStorage.setItem(key, "# Unfinished edit");
    snapshot.workspace = addFloatingTab(snapshot.workspace, { id: "recovered", kind: "markdown", title: "Note" });
    render(<FloatingWorkspace language="en" />);
    fireEvent.click(await screen.findByRole("button", { name: "Toggle floating workspace" }));
    expect(await screen.findByRole("textbox", { name: "Markdown note" })).toHaveValue("# Unfinished edit");
    expect(screen.getByRole("status")).toHaveTextContent("Unsaved");
    expect(invoke).not.toHaveBeenCalledWith(ch.readNote, { id: "recovered" });
    expect(localStorage.getItem(key)).toBe("# Unfinished edit");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Saved"));
    expect(invoke).toHaveBeenCalledWith(ch.writeNote, { id: "recovered", text: "# Unfinished edit" });
    expect(localStorage.getItem(key)).toBeNull();
  });
  it("loads, edits, saves and previews owned Markdown notes", async () => {
    snapshot.workspace = addFloatingTab(snapshot.workspace, { id: "note", kind: "markdown", title: "Note" });
    render(<FloatingWorkspace language="en" />);
    fireEvent.click(await screen.findByRole("button", { name: "Toggle floating workspace" }));
    const editor = await screen.findByRole("textbox", { name: "Markdown note" });
    await waitFor(() => expect(editor).toHaveValue("# Saved note"));
    expect(editor).toHaveFocus();
    fireEvent.change(editor, { target: { value: "# New content" } });
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(ch.writeNote, { id: "note", text: "# New content" }));
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(screen.getByRole("heading", { name: "New content" })).toBeInTheDocument();
  });
  it("loads local preview images through authorized main-process roots", async () => {
    noteContent = "![Diagram](diagram.png)";
    snapshot.workspace = addFloatingTab(snapshot.workspace, { id: "note", kind: "markdown", title: "Note" });
    render(<FloatingWorkspace language="en" />);
    fireEvent.click(await screen.findByRole("button", { name: "Toggle floating workspace" }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Markdown note" })).toHaveValue(noteContent));
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(await screen.findByRole("img", { name: "Diagram" })).toHaveAttribute("src", "data:image/png;base64,aW1hZ2U=");
    expect(invoke).toHaveBeenCalledWith(ch.readAsset, { path: "/data/floating-workspace/diagram.png" });
  });
  it("hides native browser views while a tab context menu is open", async () => {
    vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([new DOMRect(100, 100, 500, 400)] as unknown as DOMRectList);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 100, 500, 400));
    snapshot.workspace = addFloatingTab(snapshot.workspace, { id: "browser", kind: "browser", title: "browser" });
    render(<FloatingWorkspace language="en" />);
    fireEvent.click(await screen.findByRole("button", { name: "Toggle floating workspace" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(ch.browserSync, [{ id: "browser", bounds: { x: 100, y: 100, width: 500, height: 400 } }]));
    fireEvent.contextMenu(screen.getByRole("tab", { name: "Browser" }));
    await screen.findByRole("menu");
    await waitFor(() => expect(invoke.mock.calls.filter(([channel]) => channel === ch.browserSync).at(-1)?.[1]).toEqual([]));
  });
});
it("exports bilingual settings with a native directory picker and status-bar placement", async () => {
  render(<FloatingWorkspaceSettingsPage language="en" />);
  fireEvent.click(await screen.findByRole("button", { name: "Choose directory" }));
  expect(await screen.findByDisplayValue("/picked/local")).toBeInTheDocument();
  fireEvent.change(screen.getByRole("combobox", { name: "Toggle button location" }), { target: { value: "status-bar" } });
  await waitFor(() => expect(snapshot.settings.triggerLocation).toBe("status-bar"));
  fireEvent.click(screen.getByRole("switch", { name: "Enable floating workspace" }));
  await waitFor(() => expect(snapshot.settings.enabled).toBe(false));
});

it("stays clear of bottom controls when the preferred status bar is hidden at 820px", async () => {
  const flushLayout = controlLayoutFrames();
  vi.stubGlobal("innerWidth", 820);
  vi.stubGlobal("innerHeight", 620);
  snapshot.settings.triggerLocation = "status-bar";
  const view = render(<><FloatingWorkspace language="en" /><footer hidden data-floating-workspace-status-slot="" />
    <div className="monaco-code__footer" data-testid="footer" /></>);
  vi.spyOn(screen.getByTestId("footer"), "getBoundingClientRect").mockReturnValue(new DOMRect(520, 510, 300, 110));
  fireEvent.resize(window);
  await flushLayout();
  const trigger = screen.getByRole("button", { name: "Toggle floating workspace" });
  expect(trigger).toHaveClass("floating-workspace-toggle");
  expect(Number.parseFloat(trigger.style.top) + 36).toBeLessThanOrEqual(510);
  view.rerender(<><FloatingWorkspace language="en" /><footer data-floating-workspace-status-slot="" /></>);
  await flushLayout();
  expect(screen.getByRole("button", { name: "Toggle floating workspace" })).toHaveClass("floating-workspace-toggle--status");
});

it("moves the launcher into the board toolbar at 820px, then restores its floating placement", async () => {
  const flushLayout = controlLayoutFrames();
  vi.stubGlobal("innerWidth", 820);
  vi.stubGlobal("innerHeight", 620);
  const view = render(<><FloatingWorkspace language="en" /><div data-workspace-board-root="">
    <header className="wb-header__actions" data-testid="board-tools" />
    <div data-workspace-board-lanes-scroller=""><button>Card</button></div>
  </div></>);
  const tools = screen.getByTestId("board-tools");
  const button = await within(tools).findByRole("button", { name: "Toggle floating workspace" });
  expect(button).toHaveClass("floating-workspace-toggle--board");
  expect(button.style.left).toBe("");
  fireEvent.click(button);
  expect(button).toHaveAttribute("aria-expanded", "true");
  fireEvent.click(button);
  view.rerender(<><FloatingWorkspace language="en" /></>);
  await flushLayout();
  expect(screen.getByRole("button", { name: "Toggle floating workspace" })).toHaveClass("floating-workspace-toggle");
});
