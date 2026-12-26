// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { updaterChannels, type UpdateState } from "../../../shared/updater-contracts";
import { useAppUpdater } from "./useAppUpdater";
import { UpdateSettingsPanel } from "./UpdateSettingsPanel";

afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const baseState: UpdateState = {
  phase: "idle", currentVersion: "0.11.1", channel: "latest", autoDownload: true,
  manualCheck: false, hasPrivateToken: false, releasesUrl: "https://example.com/releases",
  updateDelayDays: 0, installOnQuitPending: false,
};

function mockBridge(invoke: (channel: string, input?: unknown) => Promise<UpdateState>) {
  let listener: ((next: UpdateState) => void) | undefined;
  vi.stubGlobal("moshi", { invoke, onUpdaterChanged: (callback: typeof listener) => { listener = callback; return vi.fn(); } });
  return (next: UpdateState) => listener?.(next);
}

describe("useAppUpdater", () => {
  it.each(["no response", "checking response"])("recovers after 15s with %s and ignores obsolete replies", async (mode) => {
    vi.useFakeTimers();
    let attempt = 0;
    let release!: (value: UpdateState) => void;
    const checking: UpdateState = { ...baseState, phase: "checking", manualCheck: true };
    const changed = mockBridge(async (channel) => {
      if (channel !== updaterChannels.check) return baseState;
      if (++attempt > 1) return { ...baseState, phase: "up_to_date", manualCheck: true };
      if (mode === "checking response") return checking;
      return new Promise<UpdateState>((resolve) => { release = resolve; });
    });
    const { result } = renderHook(() => useAppUpdater({ settingsOpen: true }));
    await act(async () => {});
    let pending!: Promise<void>;
    await act(async () => { pending = result.current.checkForUpdates(); });
    expect(result.current.state?.phase).toBe("checking");
    act(() => vi.advanceTimersByTime(14_999));
    act(() => changed(checking));
    expect(result.current.state?.phase).toBe("checking");
    await act(async () => { vi.advanceTimersByTime(1); await pending; });
    expect(result.current.state).toMatchObject({ phase: "error", errorStage: "check", manualCheck: true });
    act(() => changed({ ...checking, autoDownload: false }));
    expect(result.current.state).toMatchObject({ phase: "error", errorStage: "check", autoDownload: false });
    const updater = result.current;
    render(<UpdateSettingsPanel language="en" state={updater.state} onCheck={updater.checkForUpdates}
      onDownload={updater.downloadUpdate} onPause={updater.pauseDownload} onResume={updater.resumeDownload}
      onCancel={updater.cancelDownload} onOpenInstallDialog={updater.openDialog} onOpenReleases={updater.openReleases}
      onChangeAutoDownload={vi.fn()} />);
    const retry = screen.getByRole("button", { name: "Retry" });
    expect(retry).toBeEnabled();
    await act(async () => { fireEvent.click(retry); });
    expect(result.current.state?.phase).toBe("up_to_date");
    await act(async () => { release?.(checking); });
    act(() => vi.advanceTimersByTime(16_000));
    expect(result.current.state?.phase).toBe("up_to_date");
    expect(attempt).toBe(2);
  });

  it("clears the deadline when a driver result arrives before the manual IPC resolves", async () => {
    vi.useFakeTimers();
    const changed = mockBridge(async (channel) => channel === updaterChannels.check ? new Promise<UpdateState>(() => {}) : baseState);
    const { result } = renderHook(() => useAppUpdater({ settingsOpen: true }));
    await act(async () => {});
    await act(async () => {
      const pending = result.current.checkForUpdates();
      changed({ ...baseState, phase: "available", manualCheck: true, available: { version: "2" } });
      await pending;
    });
    act(() => vi.advanceTimersByTime(20_000));
    expect(result.current.state?.phase).toBe("available");
  });

  it("routes download controls over IPC and retains paused state when closed", async () => {
    let state: UpdateState = {
      ...baseState, phase: "downloading",
      available: { version: "0.11.2" }, progress: { percent: 45, bytesPerSecond: 1200, transferred: 450, total: 1000 },
    };
    const invoke = vi.fn(async (channel: string) => {
      if (channel === updaterChannels.pause) state = { ...state, phase: "paused", progress: { ...state.progress!, bytesPerSecond: 0 } };
      if (channel === updaterChannels.resume) state = { ...state, phase: "downloading" };
      if (channel === updaterChannels.cancel) state = { ...state, phase: "available", progress: undefined };
      return state;
    });
    mockBridge(invoke);
    const { result } = renderHook(() => useAppUpdater());
    await waitFor(() => expect(result.current.state?.phase).toBe("downloading"));
    act(() => result.current.openDialog());
    await act(() => result.current.pauseDownload());
    expect(invoke).toHaveBeenLastCalledWith(updaterChannels.pause);
    expect(result.current.state?.progress?.bytesPerSecond).toBe(0);
    await act(() => result.current.dismissDialog());
    expect(result.current.dialogOpen).toBe(false);
    expect(result.current.state?.phase).toBe("paused");
    await act(() => result.current.resumeDownload());
    expect(invoke).toHaveBeenLastCalledWith(updaterChannels.resume);
    expect(result.current.state?.phase).toBe("downloading");
    await act(() => result.current.cancelDownload());
    expect(invoke).toHaveBeenLastCalledWith(updaterChannels.cancel);
    expect(result.current.state?.phase).toBe("available");
    expect(result.current.state?.available?.version).toBe("0.11.2");
  });

  it("keeps a background completion silent and opens on explicit request", async () => {
    const downloaded = { ...baseState, phase: "downloaded", available: { version: "0.11.2" } } as const;
    const changed = mockBridge(async () => ({ ...baseState, phase: "downloading" }));
    const { result } = renderHook(() => useAppUpdater());
    await waitFor(() => expect(result.current.state?.phase).toBe("downloading"));
    act(() => changed(downloaded));
    expect(result.current.state).toMatchObject(downloaded);
    expect(result.current.dialogOpen).toBe(false);
    act(() => result.current.openDialog());
    expect(result.current.dialogOpen).toBe(true);
  });

  it("opens once when manual intent takes over a background check and stays closed after dismissal", async () => {
    const checking: UpdateState = { ...baseState, phase: "checking" };
    const changed = mockBridge(async () => checking);
    const { result } = renderHook(() => useAppUpdater());
    await waitFor(() => expect(result.current.state?.phase).toBe("checking"));
    expect(result.current.dialogOpen).toBe(false);
    act(() => changed({ ...checking, manualCheck: true }));
    expect(result.current.dialogOpen).toBe(true);
    await act(() => result.current.dismissDialog());
    act(() => changed({ ...checking, manualCheck: true, phase: "downloading" }));
    act(() => changed({ ...checking, manualCheck: true, phase: "downloaded", available: { version: "0.11.2" } }));
    expect(result.current.dialogOpen).toBe(false);
  });

  it("allows delay and quit-install changes from settings without opening the dialog", async () => {
    let state: UpdateState = {
      ...baseState, phase: "up_to_date", updateDelayDays: 3,
      delayedRelease: { version: "0.11.2", availableAt: "2026-12-11T12:00:00.000Z" },
    };
    const invoke = vi.fn(async (channel: string, input?: unknown) => {
      if (channel === updaterChannels.setPreferences) state = { ...state, ...(input as object) };
      if (channel === updaterChannels.check) {
        state = { ...state, phase: "downloaded", manualCheck: true, delayedRelease: undefined, available: { version: "0.11.2" } };
      }
      if (channel === updaterChannels.scheduleInstallOnQuit || channel === updaterChannels.cancelInstallOnQuit) {
        state = { ...state, installOnQuitPending: channel === updaterChannels.scheduleInstallOnQuit };
      }
      return state;
    });
    mockBridge(invoke);

    function Settings() {
      const updater = useAppUpdater({ settingsOpen: true });
      return (
        <>
          <UpdateSettingsPanel
            language="zh-CN" state={updater.state}
            onCheck={updater.checkForUpdates} onDownload={updater.downloadUpdate}
            onPause={updater.pauseDownload} onResume={updater.resumeDownload} onCancel={updater.cancelDownload}
            onOpenInstallDialog={updater.openDialog} onOpenReleases={updater.openReleases}
            onChangeAutoDownload={() => undefined}
            onChangeUpdateDelayDays={(updateDelayDays) => void updater.setPreferences({ updateDelayDays })}
            onScheduleInstallOnQuit={updater.scheduleInstallOnQuit} onCancelInstallOnQuit={updater.cancelInstallOnQuit}
          />
          {updater.dialogOpen ? <div role="dialog" /> : null}
        </>
      );
    }
    render(<Settings />);
    expect(await screen.findByText(/新版本 v0\.11\.2 已暂缓/u)).toBeInTheDocument();
    const select = screen.getByRole("combobox", { name: "更新延迟" });
    expect(select).toHaveValue("3");
    fireEvent.change(select, { target: { value: "7" } });
    await waitFor(() => expect(select).toHaveValue("7"));
    expect(invoke).toHaveBeenLastCalledWith(updaterChannels.setPreferences, { updateDelayDays: 7 });

    fireEvent.click(screen.getByRole("button", { name: "检查更新" }));
    fireEvent.click(await screen.findByRole("button", { name: "退出时安装" }));
    expect(invoke).toHaveBeenLastCalledWith(updaterChannels.scheduleInstallOnQuit);
    fireEvent.click(await screen.findByRole("button", { name: "取消退出时安装" }));
    expect(invoke).toHaveBeenLastCalledWith(updaterChannels.cancelInstallOnQuit);
    await screen.findByRole("button", { name: "退出时安装" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重启并升级" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });
});
