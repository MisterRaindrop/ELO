// @vitest-environment jsdom
import "../../testing/codemirror-dom";
import "@testing-library/jest-dom/vitest";
import { EditorView } from "@codemirror/view";
import type { MarkdownPopoutOpen, MarkdownRestore } from "../../../../shared/markdown-popout";
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { surfaceWorkbenchChannels as ch, type SurfaceTunnelResolveResult, type SurfaceWorkbenchEvent } from "../../../../shared/surface-workbench";
import { RightSurfacePanel, type RightSurfacePanelProps } from "./RightSurfacePanel";
import { HoverTooltip } from "../../components/HoverTooltip";

const editorModuleLoaded = vi.hoisted(() => vi.fn());
vi.mock("./MonacoCodeSurface", () => {
  editorModuleLoaded();
  return {
    MonacoCodeSurface: ({ hostId, openTarget }: { hostId?: string; openTarget?: { path: string; line?: number } }) => (
      <div data-testid={`editor-${hostId}`} data-path={openTarget?.path} data-line={openTarget?.line} />
    ),
  };
});
afterEach(async () => { cleanup(); await Promise.resolve(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const props: RightSurfacePanelProps = {
  open: true, hostId: "a", language: "en", colorScheme: "dark", onOpenChange: vi.fn(),
  onBrowseDirectory: vi.fn(), onReadRemoteDirectory: async path => ({ path, entries: [] }),
  onRefreshExplorer: vi.fn(), onOpenFileInWorkbench: vi.fn(), onOpenFileAtLine: vi.fn(),
  onUploadRemoteFiles: vi.fn(), onUploadRemoteEntries: vi.fn(), onDownloadRemoteFile: vi.fn(),
  onDeleteRemoteEntry: vi.fn(), onPrepareRemoteFileDrag: vi.fn(), onStartRemoteFileDrag: vi.fn(), onOpenInExternalBrowser: vi.fn(),
};

function mockCodePopout(initialState: { open: boolean; payload?: { ownerScopeKey: string } } = { open: false }) {
  let listener: (event: SurfaceWorkbenchEvent) => void;
  const onSurfaceWorkbench = vi.fn((callback: typeof listener) => {
    listener = callback;
    return () => {};
  });
  const openPopout = vi.fn<() => Promise<{ open: boolean }>>().mockResolvedValue({ open: true });
  const invoke = vi.fn(async (channel: string, _payload?: unknown) => {
    if (channel === ch.codePopoutState) return initialState;
    if (channel === ch.codePopoutOpen) return openPopout();
  });
  vi.stubGlobal("moshi", { invoke, onSurfaceWorkbench });
  return { invoke, onSurfaceWorkbench, openPopout, emit: (event: SurfaceWorkbenchEvent) => act(() => listener(event)) };
}

function pointer(target: Window | HTMLElement, type: string, clientX: number, clientY = 120, screenX = clientX) {
  fireEvent(target, Object.assign(new MouseEvent(type, { bubbles: true, clientX, clientY, screenX, screenY: clientY }), { pointerId: 1 }));
}

function animationFrames() {
  const pending = new Map<number, FrameRequestCallback>();
  let next = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    pending.set(++next, callback);
    return next;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => pending.delete(id));
  const flush = () => act(() => {
    const callbacks = [...pending.values()];
    pending.clear();
    for (const callback of callbacks) callback(0);
  });
  return { pending, flush };
}

function dragFixture(dockMode: RightSurfacePanelProps["dockMode"], dockingEnabled = true) {
  const bridge = mockCodePopout();
  vi.stubGlobal("innerWidth", 420);
  vi.stubGlobal("innerHeight", 360);
  const panelProps: RightSurfacePanelProps = {
    ...props, scopeKey: "session:a", dockMode: "left", dockingEnabled, onDockModeChange: vi.fn(),
    intent: { nonce: 1, kind: "code" },
  };
  const panel = (overrides?: Partial<RightSurfacePanelProps>) => (
    <div className="workspace__workbench"><RightSurfacePanel {...panelProps} {...overrides} /></div>
  );
  const view = render(panel());
  view.rerender(panel({ dockMode }));
  vi.spyOn(view.container.firstElementChild!, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 420, 360));
  const tab = screen.getByRole("tab", { name: /^Code/ });
  const capture = {
    setPointerCapture: vi.fn(),
    hasPointerCapture: vi.fn(() => true),
    releasePointerCapture: vi.fn(),
  };
  Object.assign(tab, capture);
  return { ...bridge, view, panel, tab, capture, onDockModeChange: panelProps.onDockModeChange };
}

it("loads the editor when Code opens and keeps it mounted during tab switches", async () => {
  mockCodePopout();
  render(<RightSurfacePanel {...props} />);
  expect(editorModuleLoaded).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: /^Code / }));
  const editor = await screen.findByTestId("editor-a");
  expect(editorModuleLoaded).toHaveBeenCalledOnce();
  expect(editor.parentElement).toHaveClass("right-surface-monaco-host");
  fireEvent.click(screen.getByRole("button", { name: "Open a surface" }));
  expect(screen.getByTestId("editor-a")).toBe(editor);
  expect(editor.parentElement).toHaveAttribute("hidden");
  expect(editor).not.toBeVisible();
});

it.each(["left", "top", "bottom", "floating"] as const)("ignores %s and only offers tab-specific actions until opted in", (dockMode) => {
  const { emit } = mockCodePopout();
  const onDockModeChange = vi.fn();
  const panel = (dockingEnabled?: boolean) => (
    <RightSurfacePanel {...props} dockMode={dockMode} dockingEnabled={dockingEnabled} onDockModeChange={onDockModeChange} />
  );
  const view = render(panel());
  const launcher = screen.getByRole("tab");
  expect(launcher).toHaveAttribute("data-tab-id", "launcher-init");
  expect(screen.getByRole("complementary")).toHaveClass("right-surface-panel--dock-right");
  expect(screen.getByRole("separator")).toHaveAttribute("aria-orientation", "vertical");
  fireEvent.contextMenu(launcher);
  expect(screen.queryByRole("menu")).toBeNull();
  pointer(launcher, "pointerdown", 100);
  pointer(window, "pointermove", 5, 5);
  pointer(window, "pointerup", 5, 5);
  emit({ type: "code-popout-snap-preview", edge: "left" });
  expect(document.querySelector(".right-surface-dropzone")).toBeNull();
  expect(onDockModeChange).not.toHaveBeenCalled();
  emit({ type: "code-popout-snap-preview", edge: null });
  view.rerender(panel(true));
  expect(screen.getByRole("complementary")).toHaveClass(`right-surface-panel--dock-${dockMode}`);
  fireEvent.contextMenu(launcher);
  expect(screen.getAllByRole("menuitemradio")).toHaveLength(4);
  fireEvent.click(screen.getByRole("menuitem", { name: dockMode === "floating" ? "Dock back to sidebar" : "Pop out into floating window" }));
  expect(onDockModeChange).toHaveBeenCalledWith(dockMode === "floating" ? "right" : "floating");
  view.rerender(panel(false));
  expect(screen.getByRole("complementary")).toHaveClass("right-surface-panel--dock-right");
});

it("detaches Code only after leaving the tab bar, cancels on return or Escape, and never moves the panel", async () => {
  const { tab, invoke, capture, onDockModeChange, openPopout } = dragFixture("floating", false);
  const panel = screen.getByRole("complementary");
  const tabbar = tab.closest(".right-surface-tabbar")!;
  vi.spyOn(tabbar, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 100, 420, 46));
  expect(tab.dataset.tabId).toMatch(/^code-/);
  pointer(tab, "pointerdown", 200);
  pointer(window, "pointermove", 415, 160);
  expect(document.querySelector(".right-surface-detach-hint")).toBeNull();
  pointer(window, "pointermove", 415, 161);
  expect(screen.getByText("Release to open in a separate window")).toBeVisible();
  expect(panel).toHaveClass("right-surface-panel--dock-right");
  expect(panel).not.toHaveClass("right-surface-panel--dragging");
  expect(document.querySelector(".right-surface-dropzone")).toBeNull();
  pointer(window, "pointermove", 400, 120);
  expect(document.querySelector(".right-surface-detach-hint")).toBeNull();
  pointer(window, "pointerup", 400, 120);
  pointer(tab, "pointerdown", 200);
  pointer(window, "pointermove", 430);
  expect(document.querySelector(".right-surface-detach-hint")).toBeVisible();
  fireEvent.keyDown(window, { key: "Escape" });
  expect(document.querySelector(".right-surface-detach-hint")).toBeNull();
  pointer(window, "pointerup", 430);
  expect(capture.releasePointerCapture).toHaveBeenCalledTimes(2);
  pointer(tab, "pointerdown", 4);
  pointer(window, "pointerup", -2);
  expect(openPopout).not.toHaveBeenCalled();
  pointer(tab, "pointerdown", 200);
  await act(async () => pointer(window, "pointerup", 200, 180, -740));
  expect(invoke).toHaveBeenCalledWith(ch.codePopoutOpen, expect.objectContaining({
    ownerScopeKey: "session:a", screenX: -740, screenY: 180, snapDockingEnabled: false,
  }));
  expect(invoke.mock.calls.find(([channel]) => channel === ch.codePopoutOpen)?.[1]).not.toHaveProperty("dockEdge");
  expect(onDockModeChange).not.toHaveBeenCalled();
});

it("uses the screen coordinates of a fast horizontal exit and leaves Code active on failure", async () => {
  const { tab, invoke, openPopout, onDockModeChange } = dragFixture("top", false);
  openPopout.mockResolvedValueOnce({ open: false });
  pointer(tab, "pointerdown", 205);
  await act(async () => pointer(window, "pointerup", 421, 120, 1560));
  expect(invoke).toHaveBeenCalledWith(ch.codePopoutOpen, expect.objectContaining({
    screenX: 1560, screenY: 120, snapDockingEnabled: false,
  }));
  expect(onDockModeChange).not.toHaveBeenCalled();
  expect(screen.getByRole("alert")).toHaveTextContent("Your edits are still here");
  expect(tab).toHaveAttribute("aria-selected", "true");
  expect(await screen.findByTestId("editor-a")).toBeVisible();
});

it("allows a non-Code tab to float and snap only in legacy mode", () => {
  mockCodePopout();
  const onDockModeChange = vi.fn();
  const view = render(<div className="workspace__workbench">
    <RightSurfacePanel {...props} dockingEnabled dockMode="right" onDockModeChange={onDockModeChange} />
  </div>);
  vi.spyOn(view.container.firstElementChild!, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 600));
  pointer(screen.getByRole("tab"), "pointerdown", 300);
  pointer(window, "pointermove", 300, 10);
  expect(onDockModeChange).toHaveBeenCalledWith("floating");
  expect(screen.getByText("Release to dock to Top")).toBeVisible();
  pointer(window, "pointerup", 300, 10);
  expect(onDockModeChange).toHaveBeenLastCalledWith("top");
});

it("collapses the only Code tab on confirmation, focuses its window from the launcher and ignores a plain close", async () => {
  const { invoke, emit, openPopout } = mockCodePopout();
  const onOpenChange = vi.fn();
  const ownerScopeKey = "session:a";
  const panel = (open: boolean, nonce = 1) => <RightSurfacePanel {...props} open={open} scopeKey={ownerScopeKey}
    onOpenChange={onOpenChange} intent={{ nonce, kind: "code" }} />;
  const view = render(panel(true));
  const tab = screen.getByRole("tab", { name: /^Code/ });
  fireEvent.contextMenu(tab);
  expect(screen.queryByRole("menuitemradio")).toBeNull();
  expect(screen.getAllByRole("menuitem")).toHaveLength(1);
  onOpenChange.mockClear();
  await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Open in Separate Window" })));
  expect(invoke).toHaveBeenCalledWith(ch.codePopoutOpen, expect.objectContaining({ snapDockingEnabled: false }));
  expect(onOpenChange).not.toHaveBeenCalled();
  emit({ type: "code-popout-changed", open: true, ownerScopeKey });
  expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
  view.rerender(panel(false));
  expect(document.querySelector(".right-surface-edge-handle--popped")).toBeNull();
  expect(screen.queryByTestId("editor-a")).toBeNull();
  view.rerender(panel(true));
  fireEvent.click(screen.getByRole("button", { name: /^Code / }));
  expect(openPopout).toHaveBeenCalledTimes(2);
  view.rerender(panel(true, 2));
  expect(openPopout).toHaveBeenCalledTimes(3);
  expect(screen.queryByTestId("editor-a")).toBeNull();
  onOpenChange.mockClear();
  emit({ type: "code-popout-changed", open: false, ownerScopeKey, reason: "closed" });
  expect(onOpenChange).not.toHaveBeenCalled();
  expect(screen.getByRole("tab", { name: "Workbench" })).toHaveAttribute("aria-selected", "true");
  fireEvent.click(screen.getByRole("button", { name: /^Code / }));
  expect(await screen.findByTestId("editor-a")).toBeVisible();
  expect(openPopout).toHaveBeenCalledTimes(3);
});

it.each(["return", "legacy edge"] as const)("keeps a neighbor active until an explicit Code return via %s", async (reason) => {
  const { emit, invoke, openPopout } = mockCodePopout();
  const onOpenChange = vi.fn();
  const onDockModeChange = vi.fn();
  const ownerScopeKey = "session:a";
  render(<RightSurfacePanel {...props} scopeKey={ownerScopeKey} onOpenChange={onOpenChange} onDockModeChange={onDockModeChange} />);
  fireEvent.click(screen.getByRole("button", { name: /^Global Search/ }));
  const search = screen.getByRole("tab", { name: /^Global Search/ });
  fireEvent.click(screen.getByRole("button", { name: "Open a surface" }));
  fireEvent.click(screen.getByRole("button", { name: /^Code / }));
  const code = screen.getByRole("tab", { name: /^Code/ });
  fireEvent.contextMenu(search);
  expect(screen.queryByRole("menu")).toBeNull();
  onOpenChange.mockClear();
  emit({ type: "code-popout-changed", open: true, ownerScopeKey });
  expect(search).toHaveAttribute("aria-selected", "true");
  expect(onOpenChange).not.toHaveBeenCalled();
  fireEvent.click(code);
  expect(openPopout).toHaveBeenCalledOnce();
  expect(search).toHaveAttribute("aria-selected", "true");
  fireEvent.contextMenu(code);
  fireEvent.click(screen.getByRole("menuitem", { name: "Return to Sidebar" }));
  expect(invoke).toHaveBeenCalledWith(ch.codePopoutDock, {});
  const transfer = { id: "back", time: Date.now(), drafts: [], tabs: [], hostId: "a", activeTabId: null };
  emit({ type: "code-popout-restore", ownerScopeKey, transfer });
  const editor = await screen.findByTestId("editor-a");
  expect(editor).not.toBeVisible();
  expect(onOpenChange).not.toHaveBeenCalled();
  emit({ type: "code-popout-changed", ownerScopeKey, open: false, activeFilePath: "/repo/file.ts", activeLine: 42,
    ...(reason === "return" ? { reason } : { dockEdge: "bottom" as const }) });
  expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(true);
  expect(onDockModeChange).not.toHaveBeenCalled();
  expect(code).toHaveAttribute("aria-selected", "true");
  expect(editor).toBeVisible();
  expect(editor).toHaveAttribute("data-path", "/repo/file.ts");
  expect(editor).toHaveAttribute("data-line", "42");
});

it.each(["left", "floating"] as const)("pops out %s Code when release crosses a snap edge", async (dockMode) => {
  const { tab, capture, invoke, openPopout, onDockModeChange } = dragFixture(dockMode);
  let finish!: (response: { open: boolean }) => void;
  openPopout.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  const tabbar = tab.closest(".right-surface-tabbar")!;
  // Top-right surface actions strictly show only 2 icons: Maximize and Collapse/Toggle.
  expect(within(tabbar.querySelector<HTMLElement>(".right-surface-actions")!).getAllByRole("button")).toHaveLength(2);
  fireEvent.contextMenu(tabbar, { clientX: 200, clientY: 20 });
  expect(screen.getByRole("menuitem", { name: "Standalone OS Window" })).toHaveAttribute("title", "Standalone OS Window");
  fireEvent.keyDown(window, { key: "Escape" });
  pointer(tab, "pointerdown", 205);
  expect(capture.setPointerCapture).toHaveBeenCalledWith(1);
  pointer(window, "pointermove", 415);
  expect(screen.getByText("Release to dock to Right")).toBeVisible();
  await act(async () => pointer(window, "pointerup", 421, 120, 1045));
  expect(invoke).toHaveBeenCalledWith(ch.codePopoutOpen, expect.objectContaining({
    ownerScopeKey: "session:a", dockEdge: "left", snapDockingEnabled: true, screenX: 1045, screenY: 120,
  }));
  expect(onDockModeChange).not.toHaveBeenCalled();
  expect(capture.releasePointerCapture).toHaveBeenCalledWith(1);
  expect(screen.queryByText("Release to dock to Right")).toBeNull();
  await act(async () => finish({ open: true }));
  if (dockMode === "floating") expect(onDockModeChange).toHaveBeenCalledExactlyOnceWith("left");
  else expect(onDockModeChange).not.toHaveBeenCalled();
});

it("classifies a fast release without a pointermove and keeps floating if popout fails", async () => {
  const { tab, openPopout, onDockModeChange } = dragFixture("floating");
  openPopout.mockResolvedValueOnce({ open: false });
  pointer(tab, "pointerdown", 14);
  await act(async () => pointer(window, "pointerup", -1));
  expect(openPopout).toHaveBeenCalledOnce();
  expect(onDockModeChange).not.toHaveBeenCalled();
  expect(screen.getByRole("complementary")).toHaveClass("right-surface-panel--dock-floating");
});

it("docks at the release edge when the pointer returns inside", async () => {
  const { tab, openPopout, onDockModeChange } = dragFixture("left");
  pointer(tab, "pointerdown", 205);
  pointer(window, "pointermove", 430);
  expect(screen.getByText("Drop to pop out into standalone window")).toBeVisible();
  await act(async () => pointer(window, "pointerup", 415));
  expect(onDockModeChange).toHaveBeenCalledExactlyOnceWith("right");
  expect(openPopout).not.toHaveBeenCalled();
});

it("switches tabs when the captured pointer stays within the click threshold", async () => {
  const { tab, invoke, capture } = dragFixture("left");
  fireEvent.click(screen.getByRole("button", { name: "Open a surface" }));
  pointer(tab, "pointerdown", 100);
  pointer(window, "pointermove", 106);
  await act(async () => {
    pointer(window, "pointerup", 106);
    fireEvent.click(tab);
  });
  expect(capture.setPointerCapture).toHaveBeenCalledWith(1);
  expect(screen.getByRole("tab", { name: /^Code/ })).toHaveAttribute("aria-selected", "true");
  expect(invoke).not.toHaveBeenCalledWith(ch.codePopoutOpen, expect.anything());
});

it.each(["lostpointercapture", "blur", "pointercancel", "hide"])("cancels a Code drag on %s", async (reason) => {
  const { tab, capture, invoke, view, panel } = dragFixture("left");
  const previous = document.body.style.userSelect;
  document.body.style.userSelect = "text";
  try {
    pointer(tab, "pointerdown", 205);
    pointer(window, "pointermove", 430);
    expect(document.body.style.userSelect).toBe("none");
    expect(screen.getByText("Drop to pop out into standalone window")).toBeVisible();
    if (reason === "hide") view.rerender(panel({ scopeKey: "session:b" }));
    else if (reason === "blur") fireEvent.blur(window);
    else pointer(reason === "lostpointercapture" ? tab : window, reason, 430);
    expect(capture.releasePointerCapture).toHaveBeenCalledExactlyOnceWith(1);
    expect(document.body.style.userSelect).toBe("text");
    await act(async () => {
      pointer(window, "pointermove", 435);
      pointer(window, "pointerup", 435);
    });
    expect(document.body.style.userSelect).toBe("text");
    expect(invoke).not.toHaveBeenCalledWith(ch.codePopoutOpen, expect.anything());
    view.rerender(panel());
    expect(screen.queryByText("Drop to pop out into standalone window")).toBeNull();
  } finally {
    document.body.style.userSelect = previous;
  }
});

it.each(["event", "initial query"])("isolates the owning Code scope on %s and docks it back while hidden", async (source) => {
  const bridge = mockCodePopout(source === "event" ? undefined : { open: true, payload: { ownerScopeKey: "session:a" } });
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn() });
  const openA = vi.fn();
  const openB = vi.fn();
  const scope = (hostId: string, intent?: RightSurfacePanelProps["intent"]) => (
    <RightSurfacePanel {...props} dockingEnabled scopeKey={`session:${hostId}`} hostId={hostId}
      intent={intent} onOpenChange={hostId === "a" ? openA : openB} />
  );
  const view = render(scope("b", { nonce: 1, kind: "code" }));
  const editorB = screen.getByTestId("editor-b");
  view.rerender(scope("a", { nonce: 1, kind: "code" }));
  if (source === "event") {
    expect(screen.getByTestId("editor-a")).toBeVisible();
    fireEvent.contextMenu(screen.getByRole("tab", { name: /^Code/ }).closest(".right-surface-tabbar")!);
    fireEvent.click(screen.getByRole("menuitem", { name: "Standalone OS Window" }));
    await waitFor(() => expect(bridge.invoke).toHaveBeenCalledWith(ch.codePopoutOpen, expect.objectContaining({ ownerScopeKey: "session:a" })));
    bridge.emit({ type: "code-popout-changed", open: true, ownerScopeKey: "session:a" });
  }
  await screen.findByRole("button", { name: /Code open in standalone window/ });
  expect(screen.queryByTestId("editor-a")).toBeNull();
  expect(screen.getByTestId("editor-b")).toBe(editorB);
  bridge.emit({ type: "code-popout-snap-preview", edge: "right" });
  expect(screen.getByText("Release to dock to Right")).toBeVisible();
  view.rerender(scope("b"));
  bridge.emit({ type: "code-popout-snap-preview", edge: null });
  expect(screen.queryByText("Release to dock to Right")).toBeNull();
  expect(editorB).toBeVisible();
  expect(screen.queryByRole("button", { name: /Code open in standalone window/ })).toBeNull();
  openA.mockClear();
  openB.mockClear();
  bridge.emit({ type: "code-popout-changed", open: false, ownerScopeKey: "session:a", dockEdge: "bottom", activeFilePath: "/a/file.ts", activeLine: 42 });
  expect(openA).toHaveBeenCalledExactlyOnceWith(true);
  expect(openB).not.toHaveBeenCalled();
  expect(screen.getByTestId("editor-b")).toBe(editorB);
  view.rerender(scope("a"));
  expect(screen.getByRole("complementary")).toHaveClass("right-surface-panel--dock-bottom");
  expect(screen.getByTestId("editor-a")).toHaveAttribute("data-path", "/a/file.ts");
  expect(screen.getByTestId("editor-a")).toHaveAttribute("data-line", "42");
  expect(screen.queryByText("Release to dock to Right")).toBeNull();
  expect(bridge.onSurfaceWorkbench).toHaveBeenCalledOnce();
  expect(bridge.invoke.mock.calls.filter(([channel]) => channel === ch.codePopoutState)).toHaveLength(1);
});

it("discards a cancelled dock and reveals the same restored editor only on commit", async () => {
  const ownerScopeKey = "session:a";
  const bridge = mockCodePopout({ open: true, payload: { ownerScopeKey } });
  render(<RightSurfacePanel {...props} dockingEnabled scopeKey={ownerScopeKey} intent={{ nonce: 1, kind: "code" }} />);
  await screen.findByRole("button", { name: /Code open in standalone window/ });
  const transfer = { id: "dock", time: Date.now(), drafts: [], tabs: [], hostId: "a", activeTabId: null };
  bridge.emit({ type: "code-popout-restore", ownerScopeKey, transfer: { ...transfer, hostId: "b" } });
  expect(bridge.invoke).toHaveBeenCalledWith(ch.codePopoutReady, { id: transfer.id, restored: false });
  expect(screen.queryByTestId("editor-a")).toBeNull();
  bridge.emit({ type: "code-popout-restore", ownerScopeKey, transfer });
  expect(await screen.findByTestId("editor-a")).not.toBeVisible();
  bridge.emit({ type: "code-popout-cancel", ownerScopeKey, id: transfer.id });
  expect(screen.queryByTestId("editor-a")).toBeNull();
  bridge.emit({ type: "code-popout-restore", ownerScopeKey, transfer: { ...transfer, id: "retry" } });
  const editor = await screen.findByTestId("editor-a");
  expect(editor).not.toBeVisible();
  bridge.emit({ type: "code-popout-changed", open: false, ownerScopeKey, dockEdge: "left" });
  expect(screen.getByTestId("editor-a")).toBe(editor);
  expect(editor).toBeVisible();
});

function browserFixture() {
  const pending = new Map<string, (value: SurfaceTunnelResolveResult) => void>();
  const invoke = vi.fn(async (channel: string, request?: { url?: string }) => {
    if (channel === ch.tunnelResolve) return new Promise(resolve => { pending.set(request!.url!, resolve); });
    if (channel === ch.codePopoutState) return { open: false };
  });
  vi.stubGlobal("moshi", { invoke });
  const view = render(<StrictMode><RightSurfacePanel {...props} intent={{ nonce: 1, kind: "browser", url: "http://localhost:3000/first" }} /></StrictMode>);
  const navigate = (url: string) => {
    fireEvent.change(screen.getByPlaceholderText("http://127.0.0.1:5173"), { target: { value: url } });
    fireEvent.click(screen.getByRole("button", { name: "Go" }));
  };
  const resolve = async (url: string, port: number) => {
    await act(async () => { pending.get(url)!({ originalUrl: url, targetUrl: `http://127.0.0.1:${port}/`,
      tunneled: true, hostId: "a", remotePort: port, localPort: port }); });
  };
  return { view, invoke, navigate, resolve };
}

it("publishes the current Code popout target from fresh scopes and answers request-target only once", async () => {
  const channels: Array<{ onmessage?: (event: { data: unknown }) => void; postMessage: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }> = [];
  vi.stubGlobal("BroadcastChannel", class {
    onmessage?: (event: { data: unknown }) => void;
    postMessage = vi.fn();
    close = vi.fn();
    constructor() { channels.push(this); }
  });
  vi.stubGlobal("moshi", { invoke: vi.fn(async () => ({ open: false })) });
  const view = render(<RightSurfacePanel {...props} scopeKey="session:a" targetSessionName="alpha" />);
  view.rerender(<RightSurfacePanel {...props} scopeKey="session:b" targetSessionName="beta" />);
  const active = channels.filter((channel) => !channel.close.mock.calls.length);
  expect(active).toHaveLength(1);
  active[0].onmessage?.({ data: { type: "request-target" } });
  expect(active[0].postMessage).toHaveBeenLastCalledWith({ type: "target-session", targetSessionName: "beta" });
});

it.each(["close", "unmount", "late"])("releases HTML preview registrations on %s", async (action) => {
  let finish!: (value: unknown) => void;
  const url = "http://127.0.0.1:43210/token/id/index.html";
  const invoke = vi.fn(async (channel: string) => {
    if (channel === ch.htmlPreview) return new Promise((resolve) => { finish = resolve; });
    if (channel === ch.codePopoutState) return { open: false };
  });
  vi.stubGlobal("moshi", { invoke });
  const view = render(<RightSurfacePanel {...props} intent={{ nonce: 1, kind: "browser", filePath: "/repo/index.html" }} />);
  if (action === "late") view.unmount();
  await act(async () => { finish({ url, title: "index.html", filePath: "/repo/index.html" }); });
  if (action === "close") fireEvent.click(within(screen.getByRole("tab")).getByRole("button", { name: "Close" }));
  if (action === "unmount") { view.unmount(); await act(async () => undefined); }
  expect(invoke).toHaveBeenCalledWith(ch.htmlPreviewRelease, { url });
});

it("balances tunnel leases across navigation, repeated ports and tab closure", async () => {
  const { invoke, navigate, resolve } = browserFixture();
  await resolve("http://localhost:3000/first", 3000);
  navigate("http://localhost:4000/second");
  await resolve("http://localhost:4000/second", 4000);
  expect(invoke).toHaveBeenCalledWith(ch.tunnelRelease, { hostId: "a", remotePort: 3000 });
  navigate("http://localhost:4000/third");
  await resolve("http://localhost:4000/third", 4000);
  fireEvent.click(within(screen.getByRole("tab")).getByRole("button", { name: "Close" }));
  expect(invoke.mock.calls.filter(([channel]) => channel === ch.tunnelRelease)).toEqual([
    [ch.tunnelRelease, { hostId: "a", remotePort: 3000 }],
    [ch.tunnelRelease, { hostId: "a", remotePort: 4000 }],
    [ch.tunnelRelease, { hostId: "a", remotePort: 4000 }],
  ]);
});

it.each(["close", "unmount"])("releases a late tunnel after %s instead of resurrecting the guest", async action => {
  const { view, invoke, resolve } = browserFixture();
  if (action === "close") fireEvent.click(within(screen.getByRole("tab")).getByRole("button", { name: "Close" }));
  else view.unmount();
  await resolve("http://localhost:3000/first", 3000);
  expect(invoke).toHaveBeenCalledWith(ch.tunnelRelease, { hostId: "a", remotePort: 3000 });
  expect(invoke.mock.calls.some(([channel]) => channel === ch.webAction)).toBe(false);
});

it("ignores out-of-order browser navigation replies and releases their tunnels", async () => {
  const { invoke, navigate, resolve } = browserFixture();
  navigate("http://localhost:4000/second");
  await resolve("http://localhost:4000/second", 4000);
  await resolve("http://localhost:3000/first", 3000);
  expect(screen.getByPlaceholderText("http://127.0.0.1:5173")).toHaveValue("http://localhost:4000/second");
  expect(invoke).toHaveBeenCalledWith(ch.tunnelRelease, { hostId: "a", remotePort: 3000 });
  expect(invoke.mock.calls.filter(([channel]) => channel === ch.webAction)).toHaveLength(1);
});

it("keeps same-path Markdown tabs and late reads isolated by host, including Refresh", async () => {
  const pending = new Map<string, (value: unknown) => void>();
  const invoke = vi.fn(async (channel: string, req?: { hostId: string }) => {
    if (channel === ch.markdownDocumentRead) return new Promise(resolve => { pending.set(req!.hostId, resolve); });
    if (channel === ch.codePopoutState) return { open: false };
  });
  vi.stubGlobal("moshi", { invoke });
  const view = render(<RightSurfacePanel {...props} intent={{ nonce: 1, kind: "markdown", filePath: "/repo/README.md" }} />);
  view.rerender(<RightSurfacePanel {...props} hostId="b" intent={{ nonce: 2, kind: "markdown", filePath: "/repo/README.md" }} />);
  await waitFor(() => expect(pending.size).toBe(2), { timeout: 5000 });
  await act(async () => { pending.get("b")!({ kind: "text", diskVersion: "b", content: "Host B contents" }); });
  expect(await screen.findByText("Host B contents")).toBeVisible();
  await act(async () => { pending.get("a")!({ kind: "text", diskVersion: "a", content: "Host A contents" }); });
  expect(screen.getByText("Host B contents")).toBeVisible();
  const tabs = screen.getAllByRole("tab");
  expect(tabs).toHaveLength(2);
  fireEvent.click(tabs[0]);
  expect(screen.getByText("Host A contents")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Reload" }));
  await waitFor(() => expect(invoke).toHaveBeenLastCalledWith(ch.markdownDocumentRead, { hostId: "a", filePath: "/repo/README.md" }));
});

it.each([
  ["zh-CN", ["后退", "前进", "刷新", "系统浏览器打开"], "关闭标签页", "新建标签页"],
  ["en", ["Back", "Forward", "Reload", "Open externally"], "Close tab", "New tab"],
] as const)("labels browser toolbar and tab actions in %s and explains disabled navigation on hover", async (language, labels, close, newTab) => {
  vi.stubGlobal("moshi", { invoke: vi.fn(async (channel: string) => {
    if (channel === ch.codePopoutState) return { open: false };
    if (channel === ch.tunnelResolve) return { originalUrl: "https://example.com", targetUrl: "https://example.com", tunneled: false };
  }) });
  await act(async () => {
    render(<><RightSurfacePanel {...props} language={language} intent={{ nonce: 1, kind: "browser", url: "https://example.com" }} /><HoverTooltip /></>);
  });
  for (const name of labels) expect(screen.getByRole("button", { name })).toHaveAttribute("title", name);
  expect(within(screen.getByRole("tab")).getByRole("button", { name: language === "zh-CN" ? "关闭" : "Close" })).toHaveAttribute("title", close);
  expect(screen.getByRole("button", { name: language === "zh-CN" ? "打开工作台视图" : "Open a surface" })).toHaveAttribute("data-tooltip", newTab);
  const back = screen.getByRole("button", { name: labels[0] });
  expect(back).toBeDisabled();
  vi.useFakeTimers();
  try {
    fireEvent.mouseOver(back);
    act(() => vi.advanceTimersByTime(260));
    expect(document.querySelector('[data-hover-tooltip="true"]')).toHaveTextContent(labels[0]);
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.mouseOut(back);
    expect(back).toHaveAttribute("title", labels[0]);
  } finally { vi.useRealTimers(); }
});

it.each([
  ["zh-CN", "区分大小写", "正则匹配"],
  ["en", "Match case", "Regex"],
] as const)("labels search flags in %s and exposes their toggle state", async (language, matchCase, regex) => {
  vi.stubGlobal("moshi", { invoke: vi.fn(async () => ({ open: false })) });
  await act(async () => { render(<RightSurfacePanel {...props} language={language} intent={{ nonce: 1, kind: "search" }} />); });
  for (const name of [matchCase, regex]) {
    const button = screen.getByRole("button", { name });
    expect(button).toHaveAttribute("title", name);
    expect(button).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-pressed", "true");
  }
});

it("opens HTML as a local preview without tunneling the loopback URL through a remote host", async () => {
  const invoke = vi.fn(async (channel: string) => {
    if (channel === ch.htmlPreview) return { url: "http://127.0.0.1:43210/token/id/mock.html", title: "mock.html", filePath: "/repo/mock.html" };
    if (channel === ch.codePopoutState) return { open: false };
  });
  vi.stubGlobal("moshi", { invoke });
  render(<RightSurfacePanel {...props} open={false} intent={{ nonce: 1, kind: "browser", hostId: "remote", filePath: "/repo/mock.html" }} />);
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(ch.webAction, expect.objectContaining({
    action: "navigate-preview", url: "http://127.0.0.1:43210/token/id/mock.html",
  })));
  expect(invoke).toHaveBeenCalledWith(ch.htmlPreview, { hostId: "remote", filePath: "/repo/mock.html" });
  expect(invoke.mock.calls.some(([channel]) => channel === ch.tunnelResolve)).toBe(false);
  expect(props.onOpenChange).toHaveBeenCalledWith(true);
});

it("refreshes an unchanged HTML address as a preview and releases the previous registration", async () => {
  let count = 0;
  const invoke = vi.fn(async (channel: string) => {
    if (channel === ch.htmlPreview) return { url: `http://127.0.0.1:43210/token/id${++count}/index.html`, title: "index.html", filePath: "/repo/index.html" };
    if (channel === ch.codePopoutState) return { open: false };
  });
  vi.stubGlobal("moshi", { invoke });
  render(<RightSurfacePanel {...props} intent={{ nonce: 1, kind: "browser", filePath: "/repo/index.html" }} />);
  await waitFor(() => expect(screen.getByPlaceholderText("http://127.0.0.1:5173")).toHaveValue("/repo/index.html"));
  expect(screen.getByText("Reopening a reclaimed preview resets its scroll position.")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Go" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(ch.htmlPreviewRelease, { url: "http://127.0.0.1:43210/token/id1/index.html" }));
  expect(count).toBe(2);
  expect(invoke.mock.calls.some(([channel]) => channel === ch.tunnelResolve)).toBe(false);
});

it("isolates scope tabs and address drafts, restores native IDs, and disposes removed scopes", async () => {
  const rect = new DOMRect(10, 20, 500, 400);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(rect);
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([rect] as unknown as DOMRectList);
  const invoke = vi.fn(async (channel: string, request?: { url?: string }) => {
    if (channel === ch.tunnelResolve) return { originalUrl: request!.url, targetUrl: request!.url, tunneled: true, hostId: "a", remotePort: 3000 };
    if (channel === ch.codePopoutState) return { open: false };
  });
  vi.stubGlobal("moshi", { invoke });
  const retainedScopeKeys = ["session:a", "session:b"];
  const view = render(<RightSurfacePanel {...props} scopeKey="session:a" retainedScopeKeys={retainedScopeKeys} intent={{ nonce: 1, kind: "browser", url: "http://localhost:3000/a" }} />);
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(ch.webAction, expect.objectContaining({ action: "navigate" })));
  const id = document.querySelector<HTMLElement>("[data-surface-web-id]")!.dataset.surfaceWebId;
  fireEvent.change(within(screen.getByRole("complementary")).getByPlaceholderText("http://127.0.0.1:5173"), { target: { value: "unfinished address" } });
  view.rerender(<RightSurfacePanel {...props} scopeKey="session:b" retainedScopeKeys={retainedScopeKeys} open={false} />);
  expect(screen.queryByRole("tab")).toBeNull();
  expect(screen.queryByRole("complementary")).toBeNull();
  expect(invoke).not.toHaveBeenCalledWith(ch.webClose, { id });
  expect(invoke).toHaveBeenCalledWith(ch.webSync, []);
  view.rerender(<RightSurfacePanel {...props} scopeKey="session:b" retainedScopeKeys={retainedScopeKeys} intent={{ nonce: 2, kind: "browser", url: "http://localhost:3000/b" }} />);
  await waitFor(() => expect(within(screen.getByRole("complementary")).getByPlaceholderText("http://127.0.0.1:5173")).toHaveValue("http://localhost:3000/b"));
  const ids = [...document.querySelectorAll<HTMLElement>("[data-surface-web-id]")].map((node) => node.dataset.surfaceWebId);
  expect(new Set(ids).size).toBe(2);
  view.rerender(<RightSurfacePanel {...props} scopeKey="session:a" retainedScopeKeys={retainedScopeKeys} />);
  expect(within(screen.getByRole("complementary")).getByPlaceholderText("http://127.0.0.1:5173")).toHaveValue("unfinished address");
  expect(screen.getByRole("complementary").querySelector<HTMLElement>("[data-surface-web-id]")!.dataset.surfaceWebId).toBe(id);
  expect(invoke).toHaveBeenCalledWith(ch.webSync, [expect.objectContaining({ id })]);
  expect(invoke.mock.calls.filter(([channel]) => channel === ch.webSync).at(-1)?.[1]).toEqual([expect.objectContaining({ id })]);
  view.rerender(<RightSurfacePanel {...props} scopeKey="session:b" retainedScopeKeys={["session:b"]} />);
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(ch.webClose, { id }));
  expect(invoke).toHaveBeenCalledWith(ch.tunnelRelease, { hostId: "a", remotePort: 3000 });
  view.rerender(<RightSurfacePanel {...props} scopeKey="session:a" retainedScopeKeys={retainedScopeKeys} open={false} />);
  expect(screen.queryByRole("tab")).toBeNull();
});

it("clears the shared host once per visible-to-hidden transition even when the panel was already empty", async () => {
  const { invoke } = mockCodePopout();
  const panel = (visible: boolean, dockMode: "right" | "left" = "right") =>
    <RightSurfacePanel {...props} dockingEnabled scopeKey="session:a" visible={visible} dockMode={dockMode} />;
  const view = render(panel(true));
  const syncs = () => invoke.mock.calls.filter(([channel]) => channel === ch.webSync).map(([, payload]) => payload);
  expect(syncs()).toEqual([[]]);
  invoke.mockClear();

  view.rerender(panel(false));
  expect(syncs()).toEqual([[]]);
  view.rerender(panel(false, "left"));
  view.rerender(panel(true));
  pointer(screen.getByRole("separator"), "pointerdown", 300);
  expect(syncs()).toEqual([[]]);
  view.rerender(panel(false));
  expect(syncs()).toEqual([[], []]);
  view.unmount();
  await act(async () => {});
  expect(syncs()).toEqual([[], []]);
});

it("clears the host once when the cached composer takes over from an empty session panel", async () => {
  const { invoke } = mockCodePopout();
  const composer = <RightSurfacePanel {...props} open={false} visible={false} />;
  const view = render(composer);
  view.rerender(<RightSurfacePanel {...props} scopeKey="session:a" />);
  invoke.mockClear();

  view.rerender(composer);
  view.rerender(<RightSurfacePanel {...props} dockingEnabled open={false} visible={false} dockMode="left" />);
  view.unmount();
  await act(async () => {});
  expect(invoke.mock.calls.filter(([channel]) => channel === ch.webSync)).toEqual([[ch.webSync, []]]);
});

it.each(["covered", "closed"])("immediately hides native webviews when %s and restores the same guest", async (state) => {
  const rect = new DOMRect(10, 20, 500, 400);
  const bounds = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(rect);
  const rects = vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([rect] as unknown as DOMRectList);
  const invoke = vi.fn(async (channel: string, request?: { url?: string }) => {
    if (channel === ch.tunnelResolve) return { originalUrl: request!.url, targetUrl: request!.url, tunneled: false, hostId: "a" };
    if (channel === ch.codePopoutState) return { open: false };
  });
  vi.stubGlobal("moshi", { invoke });
  try {
    const view = render(<RightSurfacePanel {...props} scopeKey="session:a" intent={{ nonce: 1, kind: "browser", url: "https://example.com/a" }} />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(ch.webSync, [expect.objectContaining({ url: "https://example.com/a" })]));
    invoke.mockClear();
    view.rerender(<RightSurfacePanel {...props} scopeKey="session:a" open={state !== "closed"} visible={state !== "covered"} />);
    expect(invoke).toHaveBeenCalledWith(ch.webSync, []);
    expect(invoke.mock.calls.filter(([channel]) => channel === ch.webSync).every(([, specs]) => Array.isArray(specs) && specs.length === 0)).toBe(true);
    view.rerender(<RightSurfacePanel {...props} scopeKey="session:a" />);
    expect(invoke).toHaveBeenCalledWith(ch.webSync, [expect.objectContaining({ url: "https://example.com/a" })]);
    expect(invoke).not.toHaveBeenCalledWith(ch.webClose, expect.anything());
  } finally {
    bounds.mockRestore();
    rects.mockRestore();
  }
});

it("lets only the active scope publish the standalone Code window's session target", async () => {
  const channels: FakeChannel[] = [];
  class FakeChannel {
    closed = false;
    onmessage?: (event: { data: { type: string } }) => void;
    postMessage = vi.fn();
    constructor(_name: string) { channels.push(this); }
    close() { this.closed = true; }
  }
  vi.stubGlobal("BroadcastChannel", FakeChannel);
  vi.stubGlobal("moshi", { invoke: vi.fn(async (channel: string) => channel === ch.codePopoutState ? { open: true } : undefined) });
  const view = render(<RightSurfacePanel {...props} scopeKey="session:a" targetSessionName="alpha" />);
  await waitFor(() => expect(channels.filter((channel) => !channel.closed)).toHaveLength(1));
  expect(channels.at(-1)!.postMessage).toHaveBeenCalledWith({ type: "target-session", targetSessionName: "alpha" });
  view.rerender(<RightSurfacePanel {...props} scopeKey="session:b" targetSessionName="beta" />);
  await waitFor(() => expect(channels.at(-1)!.postMessage).toHaveBeenCalledWith({ type: "target-session", targetSessionName: "beta" }));
  expect(channels.filter((channel) => !channel.closed)).toHaveLength(1);
  expect(channels[0].closed).toBe(true);
  channels.at(-1)!.onmessage?.({ data: { type: "request-target" } });
  expect(channels.at(-1)!.postMessage).toHaveBeenLastCalledWith({ type: "target-session", targetSessionName: "beta" });
});

it("routes HTML previews and interactive web tabs through WebContentsView with reclaimPolicy and no legacy iframe/webview", async () => {
  const rect = new DOMRect(0, 0, 500, 400);
  const bounds = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(rect);
  const rects = vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([rect] as unknown as DOMRectList);
  const previewUrl = "http://127.0.0.1:43210/token/lease-1/design.html";
  const invoke = vi.fn(async (channel: string, request?: { url?: string }) => {
    if (channel === ch.htmlPreview) return { url: previewUrl, title: "design.html", filePath: "/repo/design.html" };
    if (channel === ch.tunnelResolve) return { originalUrl: request!.url, targetUrl: request!.url, tunneled: false, hostId: "a" };
    if (channel === ch.codePopoutState) return { open: false };
  });
  vi.stubGlobal("moshi", { invoke });
  try {
    const view = render(
      <RightSurfacePanel
        {...props}
        scopeKey="session:design"
        intent={{ nonce: 1, kind: "browser", filePath: "/repo/design.html" }}
      />,
    );
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(ch.webSync, [
        expect.objectContaining({
          url: previewUrl,
          kind: "browser",
          reclaimPolicy: "ephemeral-preview",
        }),
      ]),
    );
    expect(document.querySelector("iframe")).toBeNull();
    expect(document.querySelector("webview")).toBeNull();

    view.rerender(
      <RightSurfacePanel
        {...props}
        scopeKey="session:design"
        intent={{ nonce: 2, kind: "browser", url: "http://127.0.0.1:5173/" }}
      />,
    );
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(ch.webSync, [
        expect.objectContaining({
          url: "http://127.0.0.1:5173/",
          kind: "browser",
          reclaimPolicy: "stateful-interactive",
        }),
      ]),
    );
    expect(document.querySelector("iframe")).toBeNull();
    expect(document.querySelector("webview")).toBeNull();
  } finally {
    bounds.mockRestore();
    rects.mockRestore();
  }
});

it("opens DevicePanel as a workbench surface tab from the launcher and via intent", async () => {
  const invoke = vi.fn(async (channel: string) => {
    if (channel === ch.codePopoutState) return { open: false };
    if (channel === "devices:list") {
      return {
        devices: [
          {
            id: "sim-1",
            name: "iPhone 17 Pro",
            platform: "ios-simulator",
            state: "shutdown",
            osVersion: "26.4",
            isPhysical: false,
          },
        ],
      };
    }
    if (channel === "devices:agent-control-get") return { enabled: false };
    return undefined;
  });
  vi.stubGlobal("moshi", { invoke });

  render(<RightSurfacePanel {...props} />);
  fireEvent.click(screen.getByRole("button", { name: /^Devices / }));

  expect(screen.getByRole("tab", { name: /^Devices/ })).toHaveAttribute("aria-selected", "true");
  expect(await screen.findByText("iPhone 17 Pro")).toBeInTheDocument();
  expect(invoke).toHaveBeenCalledWith("devices:list", {});
  expect(invoke).toHaveBeenCalledWith("devices:agent-control-get", {});
});

it("shows one localized launcher and opens the local workspace without requiring Enter", async () => {
  mockCodePopout();
  const browse = vi.fn();
  const view = render(<RightSurfacePanel {...props} isLocalHost workspacePath="/repo" onBrowseDirectory={browse} />);
  expect(screen.queryByRole("button", { name: "Open a surface" })).toBeNull();
  view.rerender(<RightSurfacePanel {...props} language="zh-CN" isLocalHost workspacePath="/repo" onBrowseDirectory={browse} />);
  expect(screen.queryByText("Open a surface")).toBeNull();
  expect(screen.getByText("打开工作台视图")).toBeVisible();
  expect(screen.getByRole("tab", { name: "工作台" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: /^Files / }));
  expect(browse).toHaveBeenCalledExactlyOnceWith("/repo");
  expect(screen.getByRole("textbox", { name: "本机目录" })).toHaveValue("/repo");
  fireEvent.click(screen.getByRole("button", { name: "打开工作台视图" }));
  expect(screen.queryByRole("button", { name: "打开工作台视图" })).toBeNull();
  expect(screen.getAllByText("打开工作台视图")).toHaveLength(1);
  await act(async () => {});
});

it.each(["pointerup", "pointercancel", "lostpointercapture"])("coalesces splitter moves and flushes the last width on %s", async (end) => {
  const { invoke } = mockCodePopout();
  const { pending, flush } = animationFrames();
  const report = vi.fn();
  const view = render(<RightSurfacePanel {...props} dockMode="right" onOutwardStateChange={report} />);
  const separator = screen.getByRole("separator");
  const panel = screen.getByRole("complementary");
  const syncs = () => invoke.mock.calls.filter(([channel]) => channel === ch.webSync);
  expect(syncs()).toHaveLength(1);
  pointer(separator, "pointerdown", 300);
  report.mockClear();
  pointer(separator, "pointermove", 310);
  pointer(separator, "pointermove", 340);
  expect(panel.style.width).toBe("560px");
  expect(pending.size).toBe(1);
  flush();
  expect(panel.style.width).toBe("520px");
  expect(report).not.toHaveBeenCalled();
  pointer(separator, "pointermove", 360);
  pointer(separator, end, end === "pointerup" ? 380 : 0, 0);
  const expected = end === "pointerup" ? 480 : 500;
  expect(pending.size).toBe(0);
  expect(separator).toHaveAttribute("aria-valuenow", String(expected));
  expect(report).toHaveBeenCalledExactlyOnceWith({ expanded: true, panelWidth: expected });
  expect(separator).not.toHaveClass("right-surface-resizer--dragging");
  view.unmount();
  await act(async () => {});
  expect(syncs()).toHaveLength(1);
});

it("flushes dock height and floating corner changes and cancels outstanding frames when hidden", async () => {
  mockCodePopout();
  const { pending, flush } = animationFrames();
  const view = render(<RightSurfacePanel {...props} dockingEnabled dockMode="bottom" />);
  const separator = screen.getByRole("separator");
  const panel = screen.getByRole("complementary");
  pointer(separator, "pointerdown", 0, 200);
  pointer(separator, "pointermove", 0, 180);
  expect(panel.style.height).toBe("340px");
  pointer(separator, "pointerup", 0, 150);
  expect(panel.style.height).toBe("390px");
  view.rerender(<RightSurfacePanel {...props} dockingEnabled dockMode="floating" />);
  const corner = panel.querySelector<HTMLElement>(".right-surface-float-resize--corner")!;
  const width = parseInt(panel.style.width, 10);
  const height = parseInt(panel.style.height, 10);
  pointer(corner, "pointerdown", 200, 200);
  pointer(corner, "pointermove", 180, 160);
  pointer(corner, "pointermove", 155, 150);
  expect(pending.size).toBe(1);
  flush();
  expect(panel.style.width).toBe(`${width - 45}px`);
  expect(panel.style.height).toBe(`${height - 50}px`);
  pointer(corner, "pointermove", 140, 130);
  pointer(corner, "lostpointercapture", 0, 0);
  expect(panel.style.width).toBe(`${width - 60}px`);
  expect(panel.style.height).toBe(`${height - 70}px`);
  pointer(corner, "pointerdown", 100);
  pointer(corner, "pointermove", 95);
  view.rerender(<RightSurfacePanel {...props} dockingEnabled dockMode="floating" visible={false} />);
  expect(pending.size).toBe(0);
  await act(async () => {});
});

it("pauses a native guest once per panel drag or sidebar motion, then syncs only its final bounds", async () => {
  let rect = new DOMRect(10, 20, 500, 400);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => rect);
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(() => [rect] as unknown as DOMRectList);
  const invoke = vi.fn(async (channel: string, request?: { url?: string }) => {
    if (channel === ch.tunnelResolve) return { originalUrl: request!.url, targetUrl: request!.url, tunneled: false, hostId: "a" };
    if (channel === ch.codePopoutState) return { open: false };
  });
  vi.stubGlobal("moshi", { invoke });
  const { flush } = animationFrames();
  const syncs = () => invoke.mock.calls.filter(([channel]) => channel === ch.webSync).map(([, payload]) => payload);
  const view = render(<div className="hub-layout">
    <RightSurfacePanel {...props} dockMode="right" intent={{ nonce: 1, kind: "browser", url: "https://example.com/a" }} />
  </div>);
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(ch.webSync, [expect.objectContaining({ url: "https://example.com/a" })]));
  const layout = view.container.firstElementChild as HTMLElement;
  const separator = screen.getByRole("separator");
  invoke.mockClear();
  pointer(separator, "pointerdown", 300);
  for (let i = 1; i <= 5; i++) {
    pointer(separator, "pointermove", 300 + i * 10);
    flush();
  }
  expect(syncs()).toEqual([[]]);
  rect = new DOMRect(60, 20, 450, 400);
  pointer(separator, "pointerup", 350);
  expect(syncs()).toEqual([[], [expect.objectContaining({ bounds: { x: 60, y: 20, width: 450, height: 400 } })]]);
  invoke.mockClear();
  for (const direction of ["hiding", "showing"]) {
    await act(async () => { layout.dataset.sidebarMotion = direction; });
    for (let i = 1; i <= 5; i++) {
      rect = new DOMRect(i * 20, 20, 450, 400);
      fireEvent.resize(window);
      flush();
    }
    expect(syncs()).toEqual([[]]);
  }
  await act(async () => { delete layout.dataset.sidebarMotion; });
  fireEvent.resize(window);
  flush();
  fireEvent.resize(window);
  flush();
  expect(syncs()).toEqual([[], [expect.objectContaining({ bounds: { x: 100, y: 20, width: 450, height: 400 } })]]);
});

it.each(["right", "left"] as const)("clamps the %s dock to the actual workbench and restores its desired width", async (dockMode) => {
  mockCodePopout();
  let available = 560;
  const observers = new Map<Element, () => void>();
  vi.stubGlobal("ResizeObserver", class {
    constructor(private readonly callback: () => void) {}
    observe(element: Element) { observers.set(element, this.callback); }
    disconnect() {}
  });
  const view = render(<div className="workspace__workbench" />);
  const workbench = view.container.firstElementChild!;
  vi.spyOn(workbench, "getBoundingClientRect").mockImplementation(() => new DOMRect(260, 46, available, 574));
  view.rerender(<div className="workspace__workbench"><RightSurfacePanel {...props} dockingEnabled={dockMode === "left"} dockMode={dockMode} /></div>);
  const panel = screen.getByRole("complementary");
  const separator = screen.getByRole("separator");
  expect(panel.style.width).toBe("300px");
  expect(separator).toHaveAttribute("aria-valuemax", "300");
  pointer(separator, "pointerdown", 320);
  pointer(separator, "pointermove", dockMode === "right" ? 0 : 800);
  pointer(separator, "pointerup", 320);
  expect(separator).toHaveAttribute("aria-valuenow", "300");
  available = 800;
  act(() => observers.get(workbench)!());
  expect(panel.style.width).toBe("520px");
  available = 1240;
  act(() => observers.get(workbench)!());
  expect(panel.style.width).toBe("560px");
  await act(async () => {});
});

it("resizes the fixed panel from its left edge and commits outward width on release", () => {
  mockCodePopout();
  const { flush } = animationFrames();
  vi.stubGlobal("innerWidth", 1400);
  const onOutwardStateChange = vi.fn();
  render(<RightSurfacePanel {...props} dockMode="bottom" onOutwardStateChange={onOutwardStateChange} />);
  const resizer = screen.getByRole("separator");
  pointer(resizer, "pointerdown", 750);
  pointer(resizer, "pointermove", 690);
  flush();
  expect(screen.getByRole("complementary").style.width).toBe("620px");
  expect(onOutwardStateChange).toHaveBeenCalledExactlyOnceWith({ expanded: true, panelWidth: 560 });
  pointer(resizer, "pointerup", 690);
  expect(onOutwardStateChange).toHaveBeenLastCalledWith({ expanded: true, panelWidth: 620 });
  fireEvent.click(screen.getByRole("button", { name: "Maximize" }));
  expect(screen.queryByRole("separator")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Restore" }));
  expect(screen.getByRole("separator")).toHaveAttribute("aria-valuenow", "620");
});

it("keeps strictly 2 top-right icons, omits collapsed edge handle, and reports right-dock outward state", async () => {
  mockCodePopout();
  const onOutwardStateChange = vi.fn();
  const onOpenChange = vi.fn();
  const view = render(
    <RightSurfacePanel
      {...props}
      open={false}
      dockMode="right"
      onOpenChange={onOpenChange}
      onOutwardStateChange={onOutwardStateChange}
    />,
  );
  // No protruding < edge handle when normally collapsed.
  expect(document.querySelector(".right-surface-edge-handle")).toBeNull();
  expect(onOutwardStateChange).toHaveBeenLastCalledWith({ expanded: false, panelWidth: 560 });

  view.rerender(
    <RightSurfacePanel
      {...props}
      open
      dockMode="right"
      onOpenChange={onOpenChange}
      onOutwardStateChange={onOutwardStateChange}
    />,
  );
  expect(onOutwardStateChange).toHaveBeenLastCalledWith({ expanded: true, panelWidth: 560 });
  const actions = screen.getByRole("complementary").querySelector<HTMLElement>(".right-surface-actions")!;
  const buttons = within(actions).getAllByRole("button");
  expect(buttons).toHaveLength(2);
  expect(buttons[0]).toHaveAttribute("aria-label", "Maximize");
  expect(buttons[1]).toHaveAttribute("aria-label", "Right Surface Workbench");
  expect(buttons[1]).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(buttons[1]);
  expect(onOpenChange).toHaveBeenCalledWith(false);

  // Switching dock mode away from right collapses outward expansion.
  view.rerender(
    <RightSurfacePanel
      {...props}
      open
      dockingEnabled
      dockMode="left"
      onOpenChange={onOpenChange}
      onOutwardStateChange={onOutwardStateChange}
    />,
  );
  expect(onOutwardStateChange).toHaveBeenLastCalledWith({ expanded: false, panelWidth: 560 });
});

it("reveals terminal and global search lines in the same Markdown tab without a second read", async () => {
  const filePath = "/repo/guide.md";
  const invoke = vi.fn(async (channel: string) => {
    if (channel === ch.markdownDocumentRead) return { kind: "text", content: "# Start\none\ntwo\nthree", diskVersion: "v1" };
    if (channel === ch.markdownWatchStart) return { diskVersion: "v1" };
    if (channel === ch.searchRun) return {
      engine: "rg", durationMs: 2, totalMatches: 1,
      groups: [{ path: filePath, relativePath: "guide.md", matches: [{ line: 4, text: "three" }] }],
    };
    if (channel === ch.codePopoutState) return { open: false };
  });
  vi.stubGlobal("moshi", { invoke });
  const session = { ...props, workspacePath: "/repo" };
  const view = render(<RightSurfacePanel {...session} intent={{ nonce: 10, kind: "markdown", filePath, line: 2 }} />);
  const target = () => view.container.querySelector(".md-target")?.getAttribute("data-line");
  await waitFor(() => expect(target()).toBe("2"), { timeout: 5000 });
  const cm = view.container.querySelector(".cm-editor");
  view.rerender(<RightSurfacePanel {...session} intent={{ nonce: 11, kind: "search", query: "three" }} />);
  fireEvent.click(await screen.findByRole("button", { name: "Search" }));
  fireEvent.click(await screen.findByRole("button", { name: /:4.*three/u }));
  await waitFor(() => expect(target()).toBe("4"));
  expect(view.container.querySelector(".cm-editor")).toBe(cm);
  expect(invoke.mock.calls.filter(([channel]) => channel === ch.markdownDocumentRead)).toHaveLength(1);
  expect(screen.getAllByRole("tab", { name: /guide\.md/u })).toHaveLength(1);
});

function markdownBridge() {
  const listeners = new Set<(event: SurfaceWorkbenchEvent) => void>();
  const open = vi.fn<(request: MarkdownPopoutOpen) => Promise<{ open: boolean; reused?: boolean }>>().mockResolvedValue({ open: true });
  const restored = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
  const invoke = vi.fn(async (channel: string, request?: unknown) => {
    if (channel === ch.codePopoutState) return { open: false };
    if (channel === ch.markdownDocumentRead) return {
      kind: "text", diskVersion: "v1", content: "# " + (request as { filePath: string }).filePath + "\n\nbody",
    };
    if (channel === ch.markdownWatchStart) return { diskVersion: "v1" };
    if (channel === ch.markdownPopoutOpen) return open(request as MarkdownPopoutOpen);
    if (channel === ch.markdownPopoutFocus) return true;
    if (channel === ch.markdownPopoutRestored) return restored();
  });
  vi.stubGlobal("moshi", { invoke, onSurfaceWorkbench: (listener: (event: SurfaceWorkbenchEvent) => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  } });
  const emit = (event: SurfaceWorkbenchEvent) => act(() => { for (const listener of listeners) listener(event); });
  const session = { ...props, workspacePath: "/repo", scopeKey: "session:a", onOpenChange: vi.fn() };
  const intent = (filePath: string, nonce: number) => ({ kind: "markdown" as const, filePath, nonce });
  return { session, emit, invoke, open, restored, intent };
}

const returnRequest: MarkdownRestore = {
  type: "markdown-popout-restore", windowId: "w1", requestId: "r1", filePath: "/repo/notes.md", hostId: "a",
  ownerTabId: "md-original", ownerScopeKey: "session:a", workspaceRoot: "/repo",
  transfer: { draft: "my unsaved draft", dirty: true, diskVersion: "v1", mode: "source",
    topSourceLine: 1, scrollTop: 0, outlineVisible: true, cursor: { anchor: 3, head: 5 } },
};

it.each([false, true])("detaches the grabbed inactive Markdown tab with its own draft, docking enabled=%s", async dockingEnabled => {
  const { open, session, intent } = markdownBridge();
  const options = { ...session, dockingEnabled, onDockModeChange: vi.fn() };
  const view = render(<RightSurfacePanel {...options} intent={intent("/repo/a.md", 1)} />);
  const cm = EditorView.findFromDOM(await screen.findByRole("textbox", { name: "Markdown editor" }))!;
  act(() => cm.dispatch({ changes: { from: 0, insert: "local " }, selection: { anchor: 2, head: 5 } }));
  view.rerender(<RightSurfacePanel {...options} intent={intent("/repo/b.md", 2)} />);
  const tab = screen.getByRole("tab", { name: /^a\.md/u, selected: false });
  await screen.findByRole("textbox", { name: "Markdown editor" });
  const bar = tab.closest(".right-surface-tabbar")!;
  vi.spyOn(bar, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 100, 420, 46));
  vi.spyOn(tab, "getBoundingClientRect").mockReturnValue(new DOMRect(30, 100, 110, 36));
  expect(bar.querySelectorAll(".right-surface-actions button")).toHaveLength(2);
  pointer(tab, "pointerdown", 70);
  pointer(window, "pointermove", 70, 160);
  expect(document.querySelector(".right-surface-detach-hint")).toBeNull();
  pointer(window, "pointermove", 70, 161);
  expect(document.querySelector(".right-surface-detach-hint")).toHaveTextContent("a.md");
  expect(document.querySelector(".right-surface-dropzone")).toBeNull();
  pointer(window, "pointerup", 70, 120);
  pointer(tab, "pointerdown", 70);
  pointer(window, "pointermove", 70, 210);
  fireEvent.keyDown(window, { key: "Escape" });
  pointer(window, "pointerup", 70, 210);
  expect(open).not.toHaveBeenCalled();
  pointer(tab, "pointerdown", 70);
  await act(async () => pointer(window, "pointerup", 90, 180, -712));
  expect(open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    ownerTabId: tab.dataset.tabId, ownerScopeKey: "session:a", workspaceRoot: "/repo", filePath: "/repo/a.md", hostId: "a",
    drop: { screenX: -712, screenY: 180, grabOffsetX: 40, grabOffsetY: 20 },
    transfer: expect.objectContaining({ dirty: true, draft: "local # /repo/a.md\n\nbody", cursor: { anchor: 2, head: 5 } }),
  }));
  expect(tab).not.toBeInTheDocument();
  expect(screen.getByRole("tab", { name: /^b\.md/u, selected: true })).toBeVisible();
  expect(options.onDockModeChange).not.toHaveBeenCalled();
  expect(session.onOpenChange).not.toHaveBeenCalledWith(false);
});

it.each(["menu", "toolbar", "shortcut"])("retains the only Markdown tab until %s handoff commits and refocuses it from a new intent", async entry => {
  const { session, intent, open, emit, invoke } = markdownBridge();
  let finish!: (value: { open: boolean }) => void;
  open.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const request = intent("/repo/notes.md", 10);
  const view = render(<RightSurfacePanel {...session} intent={request} />);
  const editor = await screen.findByRole("textbox", { name: "Markdown editor" });
  const tab = screen.getByRole("tab", { name: /^notes\.md/u });
  if (entry === "menu") {
    fireEvent.contextMenu(tab);
    fireEvent.click(screen.getByRole("menuitem", { name: "Open in Separate Window" }));
  } else if (entry === "toolbar") fireEvent.click(screen.getByRole("button", { name: "Open in window" }));
  else fireEvent.keyDown(editor, { key: "ø", code: "KeyO", altKey: true, metaKey: true });
  expect(open).toHaveBeenCalledOnce();
  expect(tab).toBeInTheDocument();
  expect(editor.closest(".md-document")).toHaveAttribute("inert");
  emit({ type: "markdown-popout-changed", open: true, windowId: "w1", ownerTabId: tab.dataset.tabId!,
    ownerScopeKey: session.scopeKey, hostId: "a", filePath: request.filePath });
  await act(async () => finish({ open: true }));
  expect(tab).not.toBeInTheDocument();
  expect(session.onOpenChange).toHaveBeenLastCalledWith(false);
  session.onOpenChange.mockClear();
  view.rerender(<RightSurfacePanel {...session} open={false} intent={{ ...request, nonce: 11, line: 42 }} />);
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(ch.markdownPopoutFocus, { hostId: "a", filePath: request.filePath, line: 42 }));
  expect(session.onOpenChange).not.toHaveBeenCalled();
  expect(invoke.mock.calls.filter(([channel]) => channel === ch.markdownDocumentRead)).toHaveLength(1);
});

it("does not move placeholders and rolls back failed handoffs without discarding edits", async () => {
  const { session, intent, open } = markdownBridge();
  const view = render(<RightSurfacePanel {...session} intent={{ kind: "markdown", nonce: 1 }} />);
  const placeholder = screen.getByRole("tab", { name: /^Markdown/u });
  pointer(placeholder, "pointerdown", 101);
  pointer(window, "pointerup", -1);
  fireEvent.contextMenu(placeholder);
  expect(screen.queryByRole("menu")).toBeNull();
  expect(open).not.toHaveBeenCalled();
  view.rerender(<RightSurfacePanel {...session} intent={intent("/repo/a.md", 2)} />);
  const cm = EditorView.findFromDOM(await screen.findByRole("textbox", { name: "Markdown editor" }))!;
  act(() => cm.dispatch({ changes: { from: 0, insert: "keep " } }));
  for (const outcome of [{ open: false }, { open: true, reused: true }]) {
    open.mockResolvedValueOnce(outcome);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Open in window" })));
    expect(cm.dom.closest(".md-document")).not.toHaveAttribute("inert");
    expect(cm.state.doc.toString()).toMatch(/^keep /u);
  }
});

it("restores a draft to a recreated LRU scope and acknowledges the actual editor only once", async () => {
  const { session, emit, invoke, restored } = markdownBridge();
  const route = vi.fn((scope: string) => scope);
  const view = render(<RightSurfacePanel {...session} onRouteMarkdownReturn={route} />);
  for (const key of ["b", "c", "d", "e"]) view.rerender(
    <RightSurfacePanel {...session} scopeKey={"session:" + key} onRouteMarkdownReturn={route} />);
  emit(returnRequest);
  expect(route).toHaveBeenCalledExactlyOnceWith("session:a");
  expect(restored).not.toHaveBeenCalled();
  view.rerender(<RightSurfacePanel {...session} onRouteMarkdownReturn={route} />);
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(ch.markdownPopoutRestored, {
    windowId: "w1", requestId: "r1", restored: true,
  }));
  const editor = await screen.findByRole("textbox", { name: "Markdown editor" });
  const cm = EditorView.findFromDOM(editor)!;
  expect(cm.state.doc.toString()).toBe(returnRequest.transfer.draft);
  expect(cm.state.selection.main).toMatchObject(returnRequest.transfer.cursor);
  expect(editor.closest(".md-document")).not.toHaveAttribute("inert");
  expect(screen.getByRole("tab", { selected: true })).toHaveAttribute("data-tab-id", "md-original");
  expect(restored).toHaveBeenCalledOnce();
  expect(invoke.mock.calls.some(([channel]) => channel === ch.markdownDocumentRead)).toBe(false);
});

it("removes a provisional tab if the return is cancelled before the ACK resolves", async () => {
  const { session, emit, restored } = markdownBridge();
  restored.mockReturnValueOnce(new Promise(() => {}));
  render(<RightSurfacePanel {...session} />);
  emit(returnRequest);
  await waitFor(() => expect(restored).toHaveBeenCalledOnce());
  emit({ type: "markdown-popout-cancel", requestId: "r1", windowId: "w1" });
  await waitFor(() => expect(screen.queryByRole("tab", { name: /^notes\.md/u })).toBeNull());
});

it("focuses a document detached from a sibling scope when its retained tab is clicked", async () => {
  const { session, intent, emit, invoke } = markdownBridge();
  const view = render(<RightSurfacePanel {...session} intent={intent("/repo/notes.md", 1)} />);
  await screen.findByRole("textbox", { name: "Markdown editor" });
  view.rerender(<RightSurfacePanel {...session} intent={intent("/repo/other.md", 2)} />);
  await screen.findByRole("textbox", { name: "Markdown editor" });
  const owner = { hostId: "a", filePath: "/repo/notes.md", windowId: "w", ownerScopeKey: "session:b", ownerTabId: "another" };
  emit({ type: "markdown-popout-changed", open: true, ...owner });
  const retained = screen.getByRole("tab", { name: /^notes\.md/u });
  fireEvent.click(retained);
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(ch.markdownPopoutFocus, expect.objectContaining({
    hostId: "a", filePath: "/repo/notes.md",
  })));
  expect(retained).toHaveAttribute("aria-selected", "false");
  emit({ type: "markdown-popout-changed", open: false, reason: "closed", ...owner });
  fireEvent.click(retained);
  expect(retained).toHaveAttribute("aria-selected", "true");
  expect(invoke.mock.calls.filter(([channel]) => channel === ch.markdownDocumentRead)).toHaveLength(2);
});

it("serializes return requests without merging their owners, drafts or ACKs", async () => {
  const { session, restored, invoke, emit } = markdownBridge();
  const route = vi.fn((scope: string) => scope);
  const view = render(<RightSurfacePanel {...session} onRouteMarkdownReturn={route} />);
  let finish!: (ok: boolean) => void;
  restored.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  emit(returnRequest);
  emit({ ...returnRequest, requestId: "r2", windowId: "w2", ownerTabId: "tab-2",
    ownerScopeKey: "chat:b", filePath: "/repo/second.md", transfer: { ...returnRequest.transfer, draft: "another draft" } });
  await waitFor(() => expect(restored).toHaveBeenCalledTimes(1));
  expect(route).toHaveBeenCalledExactlyOnceWith("session:a");
  await act(async () => finish(true));
  expect(route).toHaveBeenLastCalledWith("chat:b");
  view.rerender(<RightSurfacePanel {...session} scopeKey="chat:b" onRouteMarkdownReturn={route} />);
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(ch.markdownPopoutRestored, { windowId: "w2", requestId: "r2", restored: true }));
  expect(screen.getByRole("textbox", { name: "Markdown editor" })).toHaveTextContent("another draft");
  view.rerender(<RightSurfacePanel {...session} onRouteMarkdownReturn={route} />);
  expect(screen.getByRole("textbox", { name: "Markdown editor" })).toHaveTextContent(returnRequest.transfer.draft);
  expect(restored).toHaveBeenCalledTimes(2);
});

it("follows a relative Markdown link on the tab's host and reveals its section without replacing the draft", async () => {
  const { session, invoke, intent } = markdownBridge();
  const prior = invoke.getMockImplementation()!;
  invoke.mockImplementation(async (channel, req) => {
    if (channel === ch.markdownDocumentRead) {
      const content = (req as { filePath: string }).filePath === "/repo/docs/start.md"
        ? "[guide](../guide.md#next-step) [web](https://example.com/test)" : "# Guide\n\n## Next step";
      return { kind: "text", diskVersion: "v1", content };
    }
    return prior(channel, req);
  });
  const external = vi.fn();
  render(<RightSurfacePanel {...session} onOpenInExternalBrowser={external} intent={intent("/repo/docs/start.md", 1)} />);
  const view = EditorView.findFromDOM(await screen.findByRole("textbox", { name: "Markdown editor" }))!;
  act(() => view.dispatch({ changes: { from: view.state.doc.length, insert: "\n\nDraft" } }));
  fireEvent.click(screen.getByText("web"), { metaKey: true });
  expect(external).toHaveBeenCalledWith("https://example.com/test");
  fireEvent.click(screen.getByText("guide"), { ctrlKey: true });
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(ch.markdownDocumentRead, { hostId: "a", filePath: "/repo/guide.md" }));
  await waitFor(() => expect(document.querySelector('.md-target[data-line="3"]')).toHaveTextContent("Next step"));
  fireEvent.click(screen.getByRole("tab", { name: /start\.md/u }));
  expect(screen.getByRole("textbox", { name: "Markdown editor" })).toHaveTextContent("Draft");
  expect(external).toHaveBeenCalledTimes(1);
});
