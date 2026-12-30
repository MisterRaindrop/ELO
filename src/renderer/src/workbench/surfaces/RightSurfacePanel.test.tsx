// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ipcChannels } from "../../../../shared/contracts";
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

function dragFixture(dockMode: RightSurfacePanelProps["dockMode"]) {
  const bridge = mockCodePopout();
  vi.stubGlobal("innerWidth", 420);
  vi.stubGlobal("innerHeight", 360);
  const panelProps: RightSurfacePanelProps = {
    ...props, scopeKey: "session:a", dockMode: "left", onDockModeChange: vi.fn(),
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
    ownerScopeKey: "session:a", dockEdge: "left", screenX: 1045, screenY: 120,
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
    <RightSurfacePanel {...props} scopeKey={`session:${hostId}`} hostId={hostId}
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
  render(<RightSurfacePanel {...props} scopeKey={ownerScopeKey} intent={{ nonce: 1, kind: "code" }} />);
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
    if (channel === ipcChannels.remoteFileRead) return new Promise(resolve => { pending.set(req!.hostId, resolve); });
    if (channel === ch.codePopoutState) return { open: false };
  });
  vi.stubGlobal("moshi", { invoke });
  const view = render(<RightSurfacePanel {...props} intent={{ nonce: 1, kind: "markdown", filePath: "/repo/README.md" }} />);
  view.rerender(<RightSurfacePanel {...props} hostId="b" intent={{ nonce: 2, kind: "markdown", filePath: "/repo/README.md" }} />);
  await act(async () => { pending.get("b")!({ kind: "text", content: "Host B contents" }); });
  expect(await screen.findByText("Host B contents")).toBeVisible();
  await act(async () => { pending.get("a")!({ kind: "text", content: "Host A contents" }); });
  expect(screen.getByText("Host B contents")).toBeVisible();
  const tabs = screen.getAllByRole("tab");
  expect(tabs).toHaveLength(2);
  fireEvent.click(tabs[0]);
  expect(screen.getByText("Host A contents")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Reload" }));
  await waitFor(() => expect(invoke).toHaveBeenLastCalledWith(ipcChannels.remoteFileRead, { hostId: "a", path: "/repo/README.md" }));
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
    <RightSurfacePanel {...props} scopeKey="session:a" visible={visible} dockMode={dockMode} />;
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
  view.rerender(<RightSurfacePanel {...props} open={false} visible={false} dockMode="left" />);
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
  const view = render(<RightSurfacePanel {...props} dockMode="bottom" />);
  const separator = screen.getByRole("separator");
  const panel = screen.getByRole("complementary");
  pointer(separator, "pointerdown", 0, 200);
  pointer(separator, "pointermove", 0, 180);
  expect(panel.style.height).toBe("340px");
  pointer(separator, "pointerup", 0, 150);
  expect(panel.style.height).toBe("390px");
  view.rerender(<RightSurfacePanel {...props} dockMode="floating" />);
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
  view.rerender(<RightSurfacePanel {...props} dockMode="floating" visible={false} />);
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
  view.rerender(<div className="workspace__workbench"><RightSurfacePanel {...props} dockMode={dockMode} /></div>);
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
      dockMode="left"
      onOpenChange={onOpenChange}
      onOutwardStateChange={onOutwardStateChange}
    />,
  );
  expect(onOutwardStateChange).toHaveBeenLastCalledWith({ expanded: false, panelWidth: 560 });
});
