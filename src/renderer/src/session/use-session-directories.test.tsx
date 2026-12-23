// @vitest-environment jsdom

import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostRuntimeState, HostSnapshot, SessionRecord } from "../../../shared/contracts";
import { useSessionDirectories } from "./use-session-directories";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-20T10:00:00Z"));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const session = (id: string, provider: SessionRecord["provider"], cwd?: string): SessionRecord =>
  ({ id, hostId: "", provider, remoteSessionId: id, runtimeState: "idle", ...(cwd ? { cwd } : {}) });
const host = (id: string, sessions: SessionRecord[], runtimeState: HostRuntimeState = "online"): HostSnapshot => ({
  host: { id, displayName: id, address: `${id}.test`, sshPort: 22, username: "dev", authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "" },
  runtimeState,
  sessions: sessions.map((entry) => ({ ...entry, hostId: id })),
});
const settle = (): Promise<void> => act(async () => { await Promise.resolve(); });
const wait = (ms: number): Promise<void> => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

describe("useSessionDirectories", () => {
  it("asks each online host with a tmux or daemon session it cannot place, once, and merges the answers", async () => {
    const answers: Record<string, unknown> = {
      tmux: { "t-1": "/srv/app" },
      daemon: { "m-1": "/Users/dev/img" },
    };
    const read = vi.fn(async (hostId: string) => answers[hostId]);
    const hosts = [
      host("tmux", [session("t-1", "tmux")]),
      host("daemon", [session("m-1", "moshi")]),
      host("offline", [session("o-1", "tmux")], "offline"),
      // Plain shells are no backend's, and a session whose record has a directory needs nothing.
      host("placed", [session("s-1", "shell"), session("p-1", "tmux", "/srv/placed")]),
    ];
    const { result } = renderHook(() => useSessionDirectories(hosts, read));
    await settle();
    expect(read.mock.calls.map(([hostId]) => hostId)).toEqual(["tmux", "daemon"]);
    expect(result.current).toEqual({ "t-1": "/srv/app", "m-1": "/Users/dev/img" });
  });

  it("asks a host again when its sessions change, at most once every 30 seconds", async () => {
    let directory = "/srv/one";
    const read = vi.fn(async () => ({ "t-1": directory }));
    const { result, rerender } = renderHook(({ hosts }) => useSessionDirectories(hosts, read), {
      initialProps: { hosts: [host("a", [session("t-1", "tmux")])] },
    });
    await settle();
    expect(read).toHaveBeenCalledTimes(1);
    expect(result.current).toEqual({ "t-1": "/srv/one" });

    // Host syncs bring the sessions anew every few seconds; they wait for the 30 seconds to pass.
    directory = "/srv/two";
    await wait(5_000);
    rerender({ hosts: [host("a", [session("t-1", "tmux")])] });
    await wait(5_000);
    rerender({ hosts: [host("a", [session("t-1", "tmux"), session("t-2", "tmux")])] });
    await wait(19_000);
    expect(read).toHaveBeenCalledTimes(1);
    await wait(1_000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(result.current).toEqual({ "t-1": "/srv/two" });

    // Nothing changed since: nothing is asked.
    await wait(120_000);
    expect(read).toHaveBeenCalledTimes(2);
    rerender({ hosts: [host("a", [session("t-1", "tmux")])] });
    await settle();
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("takes only the latest answer, keeps it while the host is offline, and drops it with the host", async () => {
    const pending: Array<(answer: unknown) => void> = [];
    const read = vi.fn(() => new Promise<unknown>((resolve) => pending.push(resolve)));
    const sessions = [session("t-1", "tmux")];
    const { result, rerender } = renderHook(({ hosts }) => useSessionDirectories(hosts, read), {
      initialProps: { hosts: [host("a", sessions)] },
    });
    await wait(30_000);
    rerender({ hosts: [host("a", sessions)] });
    await settle();
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => { pending[1]({ "t-1": "/srv/latest" }); });
    await act(async () => { pending[0]({ "t-1": "/srv/stale" }); });
    expect(result.current).toEqual({ "t-1": "/srv/latest" });

    rerender({ hosts: [host("a", sessions, "offline")] });
    await wait(60_000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(result.current).toEqual({ "t-1": "/srv/latest" });
    rerender({ hosts: [] });
    await settle();
    expect(result.current).toEqual({});
  });

  it("prunes a removed online session immediately while a refresh is pending", async () => {
    const kept = session("kept", "tmux");
    const removed = session("removed", "moshi");
    const read = vi.fn()
      .mockResolvedValueOnce({ kept: "/srv/kept", removed: "/srv/removed" })
      .mockImplementationOnce(() => new Promise(() => {}));
    const { result, rerender } = renderHook(({ hosts }) => useSessionDirectories(hosts, read), {
      initialProps: { hosts: [host("a", [kept, removed])] },
    });
    await settle();
    expect(result.current).toEqual({ kept: "/srv/kept", removed: "/srv/removed" });

    await wait(30_000);
    rerender({ hosts: [host("a", [kept])] });
    expect(read).toHaveBeenCalledTimes(2);
    expect(result.current).toEqual({ kept: "/srv/kept" });

    rerender({ hosts: [host("a", [kept, removed])] });
    expect(read).toHaveBeenCalledTimes(2);
    expect(result.current).toEqual({ kept: "/srv/kept" });
  });

  it.each(["offline", "disconnected"] as const)("prunes removed sessions while retaining sessions on a %s host", async (runtimeState) => {
    const kept = session("kept", "tmux");
    const removed = session("removed", "moshi");
    const sessions = [kept, removed];
    let resolveRefresh!: (answer: unknown) => void;
    const read = vi.fn()
      .mockResolvedValueOnce({ kept: "/srv/kept", removed: "/srv/removed", unknown: "/srv/unknown" })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRefresh = resolve; }));
    const { result, rerender } = renderHook(({ hosts }) => useSessionDirectories(hosts, read), {
      initialProps: { hosts: [host("a", sessions)] },
    });
    await settle();
    expect(result.current).toEqual({ kept: "/srv/kept", removed: "/srv/removed" });

    await wait(30_000);
    rerender({ hosts: [host("a", sessions)] });
    rerender({ hosts: [host("a", [kept], runtimeState)] });
    expect(result.current).toEqual({ kept: "/srv/kept" });

    await act(async () => { resolveRefresh({ removed: "/srv/late" }); });
    // Reusing the ID cannot recover the answer discarded on removal, even without another read.
    rerender({ hosts: [host("a", sessions, runtimeState)] });
    expect(result.current).toEqual({ kept: "/srv/kept" });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("forgets what a host said, and asks at once, when the host is edited to reach another machine", async () => {
    const pending: Array<(answer: unknown) => void> = [];
    const read = vi.fn(() => new Promise<unknown>((resolve) => pending.push(resolve)));
    const sessions = [session("t-1", "tmux")];
    const before = host("a", sessions);
    const { result, rerender } = renderHook(({ hosts }) => useSessionDirectories(hosts, read), {
      initialProps: { hosts: [before] },
    });
    await act(async () => { pending[0]({ "t-1": "/old/machine" }); });
    expect(result.current).toEqual({ "t-1": "/old/machine" });
    // Another sync of the same machine within the 30 seconds asks nothing yet.
    rerender({ hosts: [host("a", sessions)] });
    await settle();
    expect(read).toHaveBeenCalledTimes(1);

    const moved = { ...before, host: { ...before.host, address: "new.test" } };
    rerender({ hosts: [moved] });
    await settle();
    expect(result.current).toEqual({});
    expect(read).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenLastCalledWith("a");
    await act(async () => { pending[1]({ "t-1": "/new/machine" }); });
    expect(result.current).toEqual({ "t-1": "/new/machine" });
  });

  it("drops a late answer from the machine a host reached before it was edited", async () => {
    const pending: Array<(answer: unknown) => void> = [];
    const read = vi.fn(() => new Promise<unknown>((resolve) => pending.push(resolve)));
    const before = host("a", [session("t-1", "tmux")]);
    const { result, rerender } = renderHook(({ hosts }) => useSessionDirectories(hosts, read), {
      initialProps: { hosts: [before] },
    });
    rerender({ hosts: [{ ...before, host: { ...before.host, sshPort: 2222 } }] });
    await settle();
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => { pending[0]({ "t-1": "/old/machine" }); });
    expect(result.current).toEqual({});
    await act(async () => { pending[1]({ "t-1": "/new/machine" }); });
    expect(result.current).toEqual({ "t-1": "/new/machine" });
  });

  it("keeps nothing but absolute paths, and survives a bridge that answers nothing or fails", async () => {
    const read = vi.fn()
      .mockResolvedValueOnce({ "t-1": "/srv/app", "t-2": "relative", "t-3": 7 })
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("bridge unavailable"));
    const { result } = renderHook(() => useSessionDirectories([
      host("a", [session("t-1", "tmux")]),
      host("b", [session("t-4", "tmux")]),
      host("c", [session("t-5", "moshi")]),
    ], read));
    await settle();
    expect(read).toHaveBeenCalledTimes(3);
    expect(result.current).toEqual({ "t-1": "/srv/app" });
  });
});
