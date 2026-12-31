// @vitest-environment jsdom
import "../../testing/codemirror-dom";
import "@testing-library/jest-dom/vitest";
import { EditorView } from "@codemirror/view";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { MarkdownPopoutBridge, MarkdownPopoutEvent, MarkdownPopoutState } from "../../../../shared/markdown-popout";
import { documentText } from "../../markdown/test-client";
import { StandaloneMarkdownPopoutApp } from "./StandaloneMarkdownPopoutApp";

const draft = "# Heading\n\nunsaved text\nline four";

function setup(dirty = true) {
  const initial: MarkdownPopoutState = {
    windowId: "doc-1", language: "en", platform: "darwin", hostId: "dev", hostName: "SSH staging",
    filePath: "/repo/readme.md", appearance: { theme: "dark", skin: "iris", palette: { "--skin-base": "#123456" } },
    transfer: {
      draft, dirty, diskVersion: "v1", mode: "source", cursor: { anchor: 3, head: 5 },
      topSourceLine: 1, outlineVisible: true, scrollTop: 0,
    },
  };
  const listeners = new Set<(event: MarkdownPopoutEvent) => void>();
  const bridge = {
    getState: vi.fn<MarkdownPopoutBridge["getState"]>().mockResolvedValue(initial),
    ready: vi.fn<MarkdownPopoutBridge["ready"]>().mockResolvedValue(true),
    returnToSidebar: vi.fn<MarkdownPopoutBridge["returnToSidebar"]>().mockResolvedValue(true),
    confirmClose: vi.fn<MarkdownPopoutBridge["confirmClose"]>().mockResolvedValue(undefined),
    readDocument: vi.fn<MarkdownPopoutBridge["readDocument"]>().mockResolvedValue(documentText("from disk", "v2")),
    saveDocument: vi.fn<MarkdownPopoutBridge["saveDocument"]>().mockResolvedValue({ ...documentText(draft, "v2"), ok: true }),
    readAsset: vi.fn(), openExternal: vi.fn(),
    watchStart: vi.fn(async () => ({ diskVersion: "v1" })), watchStop: vi.fn(async () => {}),
    onEvent: vi.fn((listener: (event: MarkdownPopoutEvent) => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    }),
  } satisfies MarkdownPopoutBridge;
  vi.stubGlobal("moshiMarkdownPopout", bridge);
  const emit = (event: MarkdownPopoutEvent) => act(() => { for (const listener of listeners) listener(event); });
  const start = async () => {
    render(<StrictMode><StandaloneMarkdownPopoutApp /></StrictMode>);
    await waitFor(() => expect(bridge.ready).toHaveBeenCalledExactlyOnceWith({ restored: true }));
    return EditorView.findFromDOM(screen.getByRole("textbox", { name: "Markdown editor" }))!;
  };
  return { bridge, initial, listeners, emit, start };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete document.documentElement.dataset.theme;
  document.documentElement.style.removeProperty("color-scheme");
});

it("restores the live document before acknowledging once, updates the palette without remounting, and stops watching", async () => {
  const { bridge, listeners, start, emit } = setup();
  const view = await start();
  expect(bridge.getState).toHaveBeenCalled();
  expect(bridge.readDocument).not.toHaveBeenCalled();
  expect(view.state.doc.toString()).toBe(draft);
  expect(view.state.selection.main).toMatchObject({ anchor: 3, head: 5 });
  expect(screen.getByTitle("SSH staging · /repo/readme.md")).toHaveTextContent("readme.md");
  expect(screen.getByLabelText("Unsaved changes")).toBeVisible();
  expect(screen.getByRole("button", { name: "Outline", pressed: true })).toBeVisible();
  const root = screen.getByRole("main");
  expect(root).toHaveAttribute("data-platform", "darwin");
  expect(root).toHaveAttribute("data-skin", "iris");
  expect(root.style.getPropertyValue("--skin-base")).toBe("#123456");
  emit({ type: "appearance", appearance: { theme: "light", skin: "snow", palette: { "--skin-accent": "#0044aa" } } });
  expect(document.documentElement.dataset.theme).toBe("light");
  expect(root).toHaveAttribute("data-theme", "light");
  expect(root).toHaveAttribute("data-skin", "snow");
  expect(root.style.getPropertyValue("--skin-accent")).toBe("#0044aa");
  expect(root.style.getPropertyValue("--skin-base")).toBe("");
  expect(view.dom).toBeInTheDocument();
  expect(view.state.doc.toString()).toBe(draft);
  emit({ type: "appearance", appearance: { theme: "dark", palette: {} } });
  expect(root).not.toHaveAttribute("data-skin");
  expect(root.style.getPropertyValue("--skin-accent")).toBe("");
  cleanup();
  expect(listeners.size).toBe(0);
  expect(bridge.watchStop.mock.calls.length).toBe(bridge.watchStart.mock.calls.length);
});

it("sends the latest draft and viewport on return and ignores repeated clicks while handing off", async () => {
  const { bridge, start } = setup(false);
  const view = await start();
  act(() => view.dispatch({ changes: { from: draft.length, insert: "!" }, selection: { anchor: 13, head: 15 } }));
  Object.defineProperty(view.scrollDOM, "clientWidth", { configurable: true, value: 618 });
  view.scrollDOM.scrollTop = 27;
  const topBlock = view.lineBlockAt(view.state.doc.line(3).from);
  vi.spyOn(view, "lineBlockAtHeight").mockReturnValue(topBlock);
  const button = screen.getByRole("button", { name: "Return to Sidebar" });
  fireEvent.click(button);
  fireEvent.click(button);
  expect(bridge.returnToSidebar).toHaveBeenCalledExactlyOnceWith({ transfer: {
    draft: draft + "!", dirty: true, diskVersion: "v1", mode: "source", cursor: { anchor: 13, head: 15 },
    topSourceLine: 3, outlineVisible: true, scrollTop: 27, viewportWidth: 618,
  } });
  expect(bridge.saveDocument).not.toHaveBeenCalled();
  expect(view.dom.closest(".md-document")).toHaveAttribute("inert");
});

it.each(["negative", "cancel", "rejected"])("unfreezes the same draft on %s return", async reason => {
  const { bridge, start, emit } = setup();
  if (reason === "negative") bridge.returnToSidebar.mockResolvedValueOnce(false);
  if (reason === "rejected") bridge.returnToSidebar.mockRejectedValueOnce(new Error("offline"));
  if (reason === "cancel") bridge.returnToSidebar.mockReturnValueOnce(new Promise(() => {}));
  const view = await start();
  const button = screen.getByRole("button", { name: "Return to Sidebar" });
  fireEvent.click(button);
  if (reason === "cancel") emit({ type: "markdown-popout-cancel", windowId: "doc-1", requestId: "req" });
  expect(await screen.findByRole("alert")).toHaveTextContent(/edits are here/u);
  expect(view.dom.closest(".md-document")).not.toHaveAttribute("inert");
  expect(view.state.doc.toString()).toBe(draft);
  act(() => view.dispatch({ changes: { from: 0, insert: "+" } }));
  fireEvent.click(button);
  expect(bridge.returnToSidebar).toHaveBeenLastCalledWith({ transfer: expect.objectContaining({ draft: "+" + draft }) });
});

it("closes clean documents without a prompt", async () => {
  const { bridge, start, emit } = setup(false);
  await start();
  emit({ type: "close-request", requestId: "clean" });
  await waitFor(() => expect(bridge.confirmClose).toHaveBeenCalledExactlyOnceWith({ requestId: "clean", close: true }));
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(bridge.saveDocument).not.toHaveBeenCalled();
});

it.each(["Discard", "Cancel", "Escape", "Save and Close"])("protects a modified document on close via %s", async action => {
  const { bridge, start, emit } = setup();
  const view = await start();
  emit({ type: "close-request", requestId: "close" });
  const dialog = screen.getByRole("alertdialog");
  expect(bridge.confirmClose).not.toHaveBeenCalled();
  if (action === "Escape") fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  else fireEvent.click(within(dialog).getByRole("button", { name: action }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(bridge.confirmClose).toHaveBeenCalledExactlyOnceWith({ requestId: "close", close: action === "Save and Close" || action === "Discard" });
  if (action === "Save and Close") {
    expect(bridge.saveDocument).toHaveBeenCalledExactlyOnceWith({ content: draft, expectedDiskVersion: "v1", forceOverwrite: false });
    expect(bridge.saveDocument).toHaveBeenCalledBefore(bridge.confirmClose);
  } else expect(bridge.saveDocument).not.toHaveBeenCalled();
  expect(view.state.doc.toString()).toBe(draft);
});

it("restores interaction when the clean close IPC is rejected", async () => {
  const { bridge, start, emit } = setup(false);
  bridge.confirmClose.mockRejectedValueOnce(new Error("window unavailable"));
  const view = await start();
  emit({ type: "close-request", requestId: "clean" });
  await screen.findByRole("alert");
  expect(view.dom.closest(".md-document")).not.toHaveAttribute("inert");
});

it("keeps the editor open on a failed save during close", async () => {
  const { bridge, start, emit } = setup();
  bridge.saveDocument.mockRejectedValueOnce(new Error("SSH lost"));
  const view = await start();
  emit({ type: "close-request", requestId: "denied" });
  fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Save and Close" }));
  await waitFor(() => expect(bridge.confirmClose).toHaveBeenCalledWith({ requestId: "denied", close: false }));
  expect(await screen.findByRole("alert")).toHaveTextContent(/Could not save/u);
  expect(view.state.doc.toString()).toBe(draft);
});

it("locates a requested line again after the selection moves and accepts the bound watch id", async () => {
  const { start, emit } = setup(false);
  const view = await start();
  for (let i = 0; i < 2; i++) {
    act(() => view.dispatch({ selection: { anchor: 0 } }));
    emit({ type: "target-line", line: 4 });
    expect(view.state.selection.main.head).toBe(view.state.doc.line(4).from);
    expect(view.contentDOM.querySelector(".md-target")).toHaveAttribute("data-line", "4");
  }
  emit({ type: "markdown-doc-changed", filePath: "/repo/readme.md", hostId: "dev", subscriberId: "bound", diskVersion: "v2" });
  await waitFor(() => expect(view.state.doc.toString()).toBe("from disk"));
});

it.each(["state", "mount"])("reports a negative receipt if %s initialization fails", async phase => {
  const { bridge, initial } = setup();
  if (phase === "state") bridge.getState.mockRejectedValueOnce(new Error("missing state"));
  else {
    vi.spyOn(console, "error").mockImplementation(() => {});
    bridge.getState.mockResolvedValue({ ...initial, transfer: { ...initial.transfer, cursor: { anchor: NaN, head: NaN } } });
  }
  render(<StandaloneMarkdownPopoutApp />);
  await waitFor(() => expect(bridge.ready).toHaveBeenCalledExactlyOnceWith({ restored: false }));
  expect(bridge.returnToSidebar).not.toHaveBeenCalled();
});

it("only sends safe web links over the popout bridge and keeps other documents out of the bound editor", async () => {
  const { bridge, initial, start } = setup();
  initial.transfer = { ...initial.transfer, mode: "live", cursor: { anchor: 0, head: 0 },
    draft: "[external](https://example.org/page) [other](next.md) [local](file:///repo/next.md) [inside](#results)\n\n## Results" };
  const editor = await start();
  fireEvent.click(screen.getByText("external"), { metaKey: true });
  expect(bridge.openExternal).toHaveBeenCalledWith("https://example.org/page");
  fireEvent.click(screen.getByText("other"), { metaKey: true });
  expect(screen.getByText("Return to the sidebar to open another document")).toBeTruthy();
  fireEvent.click(screen.getByText("local"), { metaKey: true });
  fireEvent.click(screen.getByText("inside"), { metaKey: true });
  await waitFor(() => expect(editor.contentDOM.querySelector(".md-target")).toHaveAttribute("data-line", "3"));
  expect(bridge.openExternal).toHaveBeenCalledTimes(1);
  expect(bridge.readDocument).not.toHaveBeenCalled();
  expect(editor.state.doc.toString()).toBe(initial.transfer.draft);
});
