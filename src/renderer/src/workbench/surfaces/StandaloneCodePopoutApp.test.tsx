// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { surfaceWorkbenchChannels as ch, type CodeSurfaceTransfer, type SurfaceWorkbenchEvent } from "../../../../shared/surface-workbench";
import { useLayoutEffect, type ComponentProps } from "react";
import type { MonacoCodeSurface } from "./MonacoCodeSurface";
import { StandaloneCodePopoutApp } from "./StandaloneCodePopoutApp";

const id = "00000000-0000-4000-8000-000000000007";
const prompt = "Review parser.ts\n请检查空值";
const transfer: CodeSurfaceTransfer = { id: "back", time: 1, tabs: [], drafts: [], activeTabId: null };
const flushDirty = vi.hoisted(() => vi.fn<() => Promise<CodeSurfaceTransfer>>());
vi.mock("./MonacoCodeSurface", () => ({
  MonacoCodeSurface: ({ onSendToSession, gitLabPopout, onRegisterFlushDirty }: ComponentProps<typeof MonacoCodeSurface>) => {
    useLayoutEffect(() => { onRegisterFlushDirty?.(flushDirty); }, [onRegisterFlushDirty]);
    const source = gitLabPopout?.source;
    return <>
      <button type="button" onClick={() => void onSendToSession?.(prompt, id)}>Fill review</button>
      {source && <button type="button" onClick={() => void gitLabPopout.fill("Build failed", {
        hostId: source.hostId, sessionId: source.sessionId, sourceDirectory: source.directory, repositoryPath: "/repo",
      })}>Fill log</button>}
    </>;
  },
}));
afterEach(() => { cleanup(); flushDirty.mockReset(); vi.unstubAllGlobals(); });

it("shows the unavailable state when the preload bridge is missing", () => {
  vi.stubGlobal("moshi", undefined);
  render(<StandaloneCodePopoutApp />);
  expect(screen.getByText("独立窗口状态不可用，请关闭后从主窗口重新打开。")).toBeDefined();
  expect(screen.queryByText("正在加载 Code 工作区…")).toBeNull();
});

it.each([
  { language: "en", snapDockingEnabled: undefined, button: "Return to Sidebar" },
  { language: "zh-CN", snapDockingEnabled: false, button: "返回侧边栏" },
])("returns with the live transfer and ignores snap previews in $language by default", async ({ language, snapDockingEnabled, button }) => {
  let emit!: (event: SurfaceWorkbenchEvent) => void;
  const invoke = vi.fn(async (channel: string, _payload?: unknown) => channel === ch.codePopoutState
    ? { open: true, payload: { language, snapDockingEnabled, dockEdge: "top", colorScheme: "dark" } } : true);
  vi.stubGlobal("moshi", { invoke, onSurfaceWorkbench: (listener: typeof emit) => {
    emit = listener;
    return () => {};
  } });
  flushDirty.mockResolvedValue(transfer);
  render(<StandaloneCodePopoutApp />);
  await screen.findByRole("button", { name: "Fill review" });
  expect(document.querySelector(".standalone-code-popout__hint")).toBeNull();
  act(() => emit({ type: "code-popout-snap-preview", edge: "left" }));
  expect(document.querySelector(".standalone-code-popout--snapping")).toBeNull();
  expect(screen.queryByRole("status")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: button }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(ch.codePopoutDock, { transfer }));
  expect(flushDirty).toHaveBeenCalledOnce();
});

it.each(["top", undefined] as const)("flushes before docking to the originating edge (%s)", async (dockEdge) => {
  const invoke = vi.fn(async (channel: string, _payload?: unknown) => channel === ch.codePopoutState
    ? { open: false, payload: { dockEdge, snapDockingEnabled: true, language: "en", colorScheme: "dark" } }
    : undefined);
  vi.stubGlobal("moshi", { invoke });
  let finishFlush!: (transfer: CodeSurfaceTransfer) => void;
  flushDirty.mockReturnValue(new Promise((resolve) => { finishFlush = resolve; }));
  render(<StandaloneCodePopoutApp />);
  await screen.findByRole("button", { name: "Fill review" });
  expect(screen.getByText("Drag toward main window edge to snap & dock")).toBeDefined();
  fireEvent.click(screen.getByRole("button", { name: "Return to Sidebar" }));
  expect(flushDirty).toHaveBeenCalledOnce();
  expect(invoke).not.toHaveBeenCalledWith(ch.codePopoutDock, expect.anything());
  finishFlush(transfer);
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(ch.codePopoutDock, { dockEdge: dockEdge ?? "right", transfer }));
});

it("forwards a receipt with review text and the original session only with its GitLab log, keeping the main window in the background", async () => {
  const gitLabLogSource = { hostId: "h", sessionId: "a", directory: "/repo", sessionName: "Alpha" };
  const invoke = vi.fn(async (channel: string) => channel === ch.codePopoutState
    ? { open: true, payload: { hostId: "h", workspacePath: "/repo", targetSessionName: "Beta", gitLabLogSource, language: "en", colorScheme: "dark" } }
    : { ok: true });
  vi.stubGlobal("moshi", { invoke, onSurfaceWorkbench: () => () => {} });
  render(<StandaloneCodePopoutApp />);
  fireEvent.click(await screen.findByRole("button", { name: "Fill review" }));
  fireEvent.click(screen.getByRole("button", { name: "Fill log" }));
  await waitFor(() => expect(invoke.mock.calls.filter(([channel]) => channel === ch.codeSendToAgent)).toEqual([
    [ch.codeSendToAgent, { prompt, reviewReceiptId: id, focusMain: false }],
    [ch.codeSendToAgent, {
      prompt: "Build failed", focusMain: false,
      gitLabLogTarget: { hostId: "h", sessionId: "a", sourceDirectory: "/repo", repositoryPath: "/repo" },
    }],
  ]));
});

it("captures the popout once on native snap and keeps it usable when the main window rejects the dock", async () => {
  const unsubscribe = vi.fn();
  const onSurfaceWorkbench = vi.fn((_listener: (event: SurfaceWorkbenchEvent) => void) => unsubscribe);
  const invoke = vi.fn(async (channel: string) => channel === ch.codePopoutState
    ? { open: true, payload: { language: "en", colorScheme: "dark", snapDockingEnabled: true } } : false);
  vi.stubGlobal("moshi", { invoke, onSurfaceWorkbench });
  flushDirty.mockResolvedValue(transfer);
  const { unmount } = render(<StandaloneCodePopoutApp />);
  // The listener installed before the payload resolves must handle the first snap.
  const [emit] = onSurfaceWorkbench.mock.calls[0];
  const editor = await screen.findByRole("button", { name: "Fill review" });
  act(() => emit({ type: "code-popout-snap-preview", edge: "bottom" }));
  expect(screen.getByRole("status").textContent).toBe("Drop to dock to Main Window Bottom");
  await act(async () => {
    emit({ type: "code-popout-dock-request", dockEdge: "bottom" });
    emit({ type: "code-popout-dock-request", dockEdge: "top" });
  });
  expect(flushDirty).toHaveBeenCalledOnce();
  expect(invoke).toHaveBeenCalledWith(ch.codePopoutDock, { dockEdge: "bottom", transfer });
  expect(screen.getByRole("alert").textContent).toContain("Your edits are still here");
  expect(screen.getByRole("button", { name: "Fill review" })).toBe(editor);
  expect(editor.closest("[inert]")).toBeNull();
  expect(onSurfaceWorkbench).toHaveBeenCalledOnce();
  expect(unsubscribe).not.toHaveBeenCalled();
  unmount();
  expect(unsubscribe).toHaveBeenCalledOnce();
});

it("keeps the popout usable when preparing the transfer fails", async () => {
  const invoke = vi.fn(async (channel: string) => channel === ch.codePopoutState
    ? { open: true, payload: { language: "en", colorScheme: "dark" } } : undefined);
  vi.stubGlobal("moshi", { invoke });
  flushDirty.mockRejectedValueOnce(new Error("Disk full"));
  render(<StandaloneCodePopoutApp />);
  const editor = await screen.findByRole("button", { name: "Fill review" });
  fireEvent.click(screen.getByRole("button", { name: "Return to Sidebar" }));
  expect((await screen.findByRole("alert")).textContent).toContain("Your edits are still here");
  expect(screen.getByRole("button", { name: "Fill review" })).toBe(editor);
  expect(invoke).not.toHaveBeenCalledWith(ch.codePopoutDock, expect.anything());
});
