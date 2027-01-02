// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState, type ComponentProps } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ipcChannels } from "../../../shared/contracts";
import { defaultDisplaySettings } from "../display-settings";
import { SessionTerminalView } from "./SessionTerminalView";
import { TerminalWorkspacePane, type TerminalWorkspacePaneProps } from "./TerminalWorkspacePane";
import { isTransientTerminalError, terminalRetryDelay } from "./terminal-reconnect";

const view = vi.hoisted(() => ({
  onReady: (_cols: number, _rows: number) => {},
  reconnectPaused: false,
  onInput: (_id: string, _data: string) => {},
  onResize: (_id: string, _cols: number, _rows: number) => {},
  restoreFromMirror: undefined as boolean | string | undefined,
}));
vi.mock("../terminal", () => ({
  TerminalView: (props: typeof view) => {
    view.onReady = props.onReady;
    view.onInput = props.onInput;
    view.onResize = props.onResize;
    view.restoreFromMirror = props.restoreFromMirror;
    view.reconnectPaused = props.reconnectPaused;
    return null;
  },
}));
vi.mock("../chat/ChatView", () => ({ ChatView: () => null }));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function fixture() {
  const session = { id: "session", hostId: "host", remoteSessionId: "remote", kind: "tmux", runtimeState: "idle" };
  const current = {
    invoke: vi.fn(),
    terminalOwnerMounted: { current: true },
    connectionIdsRef: { current: {} },
    openingSessions: { current: new Set() },
    hostTerminalChanges: { current: new Map() },
    connectionGenerations: { current: new Map() },
    sessionCatalogRef: { current: [session] },
    activityTracker: { connecting: vi.fn(), disconnected: vi.fn(), connected: vi.fn(), input: vi.fn() },
    takeoverGuard: { allowInput: vi.fn() },
    onTerminalInput: vi.fn(),
    pendingTerminalStartups: { current: new Map() },
    setConnectionIds: vi.fn(),
    setEndedSessions: vi.fn(),
    setTerminalErrors: vi.fn(),
    clearTerminalNotes: vi.fn(),
  };
  const props = {
    sessionId: "session",
    hostId: "host",
    connectionId: null,
    reconnectPaused: false,
    actions: { current },
    displaySettings: defaultDisplaySettings,
  } as unknown as ComponentProps<typeof SessionTerminalView>;
  return { session, current, props };
}

it("requests a fresh mirror for an existing connection and reports only accepted input before writing", () => {
  const { current, props } = fixture();
  const send = vi.fn();
  vi.stubGlobal("moshi", { send });
  current.connectionIdsRef.current = { session: "live" };
  render(<SessionTerminalView {...props} connectionId="live" />);
  expect(view.restoreFromMirror).toBe("park-first");
  view.onInput("old", "a");
  view.onInput("live", "b");
  expect(current.onTerminalInput).not.toHaveBeenCalled();
  current.takeoverGuard.allowInput.mockReturnValue(true);
  view.onInput("live", "c");
  expect(current.onTerminalInput).toHaveBeenCalledExactlyOnceWith("session");
  expect(current.onTerminalInput).toHaveBeenCalledBefore(send);
  expect(send).toHaveBeenCalledExactlyOnceWith(ipcChannels.terminalWrite, { connectionId: "live", data: "c" });
});

it.each(["opened", "ended"])("keeps transient discovery retryable until the next %s reply", async (status) => {
  vi.useFakeTimers();
  const { current, props } = fixture();
  current.invoke.mockResolvedValueOnce({ status: "retry" }).mockResolvedValueOnce({ status, connectionId: "new" });
  render(<SessionTerminalView {...props} />);
  view.onReady(80, 24);
  await vi.advanceTimersByTimeAsync(0);
  expect(current.setEndedSessions).not.toHaveBeenCalled();
  expect(current.clearTerminalNotes).not.toHaveBeenCalled();
  expect(current.setTerminalErrors).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1_500);
  expect(current.invoke).toHaveBeenCalledTimes(2);
  expect(current.setEndedSessions).toHaveBeenCalledTimes(status === "ended" ? 1 : 0);
  expect(current.activityTracker.connected).toHaveBeenCalledTimes(status === "opened" ? 1 : 0);
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  "Network changed",
  "Uplink timeout",
  "read ECONNRESET",
  "Connection timed out",
  "connect ETIMEDOUT",
  "socket hang up",
  "Uplink SSH connection closed",
  "SSH host is unreachable",
  "SSH command timed out after 15 seconds",
])("recognizes IPC-wrapped transient failures (%s)", (message) => {
  expect(isTransientTerminalError(`Error invoking remote method 'terminal:open': Error: ${message}`)).toBe(true);
});

it.each([
  "SSH authentication failed",
  "Permission denied (publickey)",
  "SSH host key verification failed",
  "Keychain locked",
  "Tmux session not found",
  "Session ended",
  "posix_spawnp failed.",
  "Unknown host",
  "Permission denied (publickey). Connection closed",
])("pauses after %s", async (message) => {
  vi.useFakeTimers();
  const { current, props } = fixture();
  current.invoke.mockRejectedValue(new Error(message));
  render(<SessionTerminalView {...props} />);
  view.onReady(80, 24);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(isTransientTerminalError(message)).toBe(false);
  expect(current.invoke).toHaveBeenCalledOnce();
  expect(current.setTerminalErrors).toHaveBeenCalledOnce();
});

it("backs off with the latest measured grid and cancels the pending open on unmount", async () => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0);
  const { current, props } = fixture();
  current.invoke.mockRejectedValue(new Error("Network changed"));
  const mounted = render(<SessionTerminalView {...props} />);
  view.onReady(80, 24);
  await vi.advanceTimersByTimeAsync(1_199);
  view.onReady(100, 31);
  expect(current.invoke).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(current.invoke).toHaveBeenLastCalledWith(
    ipcChannels.terminalOpen,
    expect.objectContaining({ columns: 100, rows: 31 }),
  );
  await vi.advanceTimersByTimeAsync(2_399);
  expect(current.invoke).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(current.invoke).toHaveBeenCalledTimes(3);
  expect(terminalRetryDelay(100)).toBeLessThanOrEqual(30_000);
  mounted.unmount();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(current.invoke).toHaveBeenCalledTimes(3);
});

it.each(["Uplink timeout", "SSH authentication failed"])(
  "retries %s from the pane immediately without replaying input",
  async (message) => {
    vi.useFakeTimers();
    const { session, current } = fixture();
    current.invoke.mockRejectedValueOnce(new Error(message)).mockResolvedValue({ connectionId: "new" });
    function Pane() {
      const [terminalErrors, setTerminalErrors] = useState<Record<string, string>>({});
      const props = {
        ...current,
        openedSessions: [session],
        sessionsById: new Map([[session.id, session]]),
        sessionNames: new Map(),
        hostsById: new Map(),
        paneTabs: {},
        terminalLayouts: {},
        mode: "terminal",
        activeTerminalSessionId: session.id,
        frontTerminalSessionId: session.id,
        switching: new Set(),
        settingsOpen: false,
        endedSessions: new Set(),
        connectionIds: {},
        terminalNotes: {},
        terminalErrors,
        setTerminalErrors,
        foundDirectories: {},
        language: "en",
        copy: {},
        takeoverGuard: { takeover: () => false },
        parkedTerminals: {},
        displaySettings: defaultDisplaySettings,
      } as unknown as TerminalWorkspacePaneProps;
      return <TerminalWorkspacePane {...props} />;
    }
    render(<Pane />);
    await act(async () => view.onReady(92, 30));
    expect(view.reconnectPaused).toBe(message.includes("authentication"));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Retry connection" }));
    });
    expect(current.invoke).toHaveBeenCalledTimes(2);
    expect(current.invoke).toHaveBeenLastCalledWith(
      ipcChannels.terminalOpen,
      expect.objectContaining({ columns: 92, rows: 30 }),
    );
    expect(screen.queryByRole("button", { name: "Retry connection" })).toBeNull();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(current.invoke).toHaveBeenCalledTimes(2);
  },
);

it("suppresses redundant PTY resize IPC across park/unpark at the same grid and forwards real size changes", async () => {
  const { current, props } = fixture();
  const send = vi.fn();
  vi.stubGlobal("moshi", { send });
  current.invoke.mockResolvedValueOnce({ status: "opened", connectionId: "live" });
  const mounted = render(<SessionTerminalView {...props} />);
  await act(async () => {
    view.onReady(115, 48);
  });
  current.connectionIdsRef.current = { session: "live" };
  mounted.rerender(<SessionTerminalView {...props} connectionId="live" />);

  // Initial sync at the open grid does not re-send resize.
  view.onResize("live", 115, 48);
  expect(send).not.toHaveBeenCalledWith(ipcChannels.terminalResize, expect.anything());

  // Park and unpark at the same geometry must not send a spurious SIGWINCH.
  mounted.rerender(<SessionTerminalView {...props} connectionId="live" parked />);
  mounted.rerender(<SessionTerminalView {...props} connectionId="live" parked={false} />);
  view.onResize("live", 115, 48);
  expect(send).not.toHaveBeenCalledWith(ipcChannels.terminalResize, expect.anything());

  // A genuine pane resize while parked is still reported immediately on remount.
  mounted.rerender(<SessionTerminalView {...props} connectionId="live" parked />);
  mounted.rerender(<SessionTerminalView {...props} connectionId="live" parked={false} />);
  view.onResize("live", 100, 40);
  expect(send).toHaveBeenCalledExactlyOnceWith(ipcChannels.terminalResize, {
    connectionId: "live",
    columns: 100,
    rows: 40,
  });
});

it("binds an approval writer to a focused session and revokes it across switches and replacement runs", () => {
  const { current, props } = fixture();
  const send = vi.fn();
  vi.stubGlobal("moshi", { send });
  current.connectionIdsRef.current = { session: "live" };
  current.takeoverGuard.allowInput.mockReturnValue(true);
  const register = vi.fn<NonNullable<TerminalWorkspacePaneProps["onTerminalApprovalWriter"]>>();
  const tab = (takeFocus: boolean) => (
    <SessionTerminalView
      {...props}
      language="zh-CN"
      connectionId="live"
      takeFocus={takeFocus}
      onTerminalApprovalWriter={register}
    />
  );
  const pane = render(tab(true));
  const answer = register.mock.calls[0][1]!;
  const request = { terminalId: "session", runId: "live" };
  expect(answer({ ...request, terminalId: "other" }, "y").ok).toBe(false);
  expect(send).not.toHaveBeenCalled();
  expect(answer({ ...request }, "y").ok).toBe(true);
  expect(send).toHaveBeenCalledExactlyOnceWith(ipcChannels.terminalWrite, { connectionId: "live", data: "y" });
  pane.rerender(tab(false));
  expect(answer({ ...request }, "y")).toEqual({ ok: false, message: "这个请求已经失效" });
  pane.rerender(tab(true));
  const latest = register.mock.calls.at(-1)![1]!;
  current.connectionIdsRef.current = { session: "restarted" };
  expect(latest({ ...request }, "y").ok).toBe(false);
  expect(send).toHaveBeenCalledOnce();
});
