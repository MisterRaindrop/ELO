// @vitest-environment jsdom

import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostSnapshot } from "../../../shared/contracts";
import { hostConnectionKey } from "../../../shared/session-keeper";
import type { WorktreeOverview } from "../../../shared/worktrees";
import { useWorktreeOverviews } from "./useWorktreeOverviews";

afterEach(cleanup);

const host = (id: string): HostSnapshot => ({
  host: { id, displayName: id, address: `${id}.test`, sshPort: 22, username: "dev", authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "" },
  runtimeState: "online",
  sessions: [],
});

const answer = (hostId: string): WorktreeOverview => ({ hostId, directories: {}, repos: [], checkedAt: 1 });

describe("useWorktreeOverviews", () => {
  it.each(["removed", "edited"])("evicts the cached overview when a host is %s", (change) => {
    const first = host("first");
    const second = host("second");
    const firstKey = hostConnectionKey(first.host);
    const secondKey = hostConnectionKey(second.host);
    const firstAnswer = answer(first.host.id);
    const secondAnswer = answer(second.host.id);
    const { result, rerender } = renderHook(useWorktreeOverviews, { initialProps: [first, second] });
    act(() => {
      result.current.receive(firstKey, firstAnswer);
      result.current.receive(secondKey, secondAnswer);
    });
    expect(result.current.overviews).toEqual({ first: firstAnswer, second: secondAnswer });

    const edited = { ...first, host: { ...first.host, sshPort: 2222 } };
    rerender(change === "removed" ? [second] : [edited, second]);
    expect(result.current.overviews).toEqual({ second: secondAnswer });
    rerender([first, second]);
    expect(result.current.overviews).toEqual({ second: secondAnswer });

    // A late answer for an invalid destination must not repopulate the evicted entry.
    rerender(change === "removed" ? [second] : [edited, second]);
    act(() => { result.current.receive(firstKey, firstAnswer); });
    rerender([first, second]);
    expect(result.current.overviews).toEqual({ second: secondAnswer });

    act(() => { result.current.receive(firstKey, firstAnswer); });
    expect(result.current.overviews).toEqual({ first: firstAnswer, second: secondAnswer });
  });

  it("retains a disconnected host's answer without a second render on ordinary snapshots", () => {
    const machine = host("dev");
    const renderOverview = vi.fn(useWorktreeOverviews);
    const { result, rerender } = renderHook(renderOverview, { initialProps: [machine] });
    const overview = answer(machine.host.id);
    act(() => { result.current.receive(hostConnectionKey(machine.host), overview); });
    renderOverview.mockClear();

    rerender([{ ...machine, runtimeState: "disconnected" }]);
    expect(result.current.overviews.dev).toBe(overview);
    expect(renderOverview).toHaveBeenCalledTimes(1);
  });

  it("optimistically registers a newly created worktree, retains it across failed scans, and prunes it after a fresh scan", () => {
    const machine = host("dev");
    const key = hostConnectionKey(machine.host);
    const wtPath = "/home/dev/.moshi/worktrees/moshihub-7649ab70";
    const { result } = renderHook(useWorktreeOverviews, { initialProps: [machine] });
    act(() => {
      result.current.registerWorktree?.("dev", {
        repo: "/repos/moshihub",
        path: wtPath,
        branch: "moshi/7649ab70",
        head: "abcdef1234567",
      });
    });
    expect(result.current.overviews.dev?.directories[wtPath]).toEqual({
      repo: "/repos/moshihub",
      worktree: wtPath,
      top: true,
    });
    expect(result.current.overviews.dev?.repos[0].worktrees.map((entry) => ({ path: entry.path, main: entry.main, branch: entry.branch, moshi: entry.moshi }))).toEqual([
      { path: "/repos/moshihub", main: true, branch: undefined, moshi: false },
      { path: wtPath, main: false, branch: "moshi/7649ab70", moshi: true },
    ]);

    // A timed-out / error-bearing scan must not erase the pending worktree grouping.
    act(() => {
      result.current.receive(key, { hostId: "dev", directories: {}, repos: [], checkedAt: Date.now() + 500, error: "主机响应超时" });
    });
    expect(result.current.overviews.dev?.error).toBe("主机响应超时");
    expect(result.current.overviews.dev?.repos[0]?.worktrees.some((entry) => entry.path === wtPath)).toBe(true);

    // Once a fresh successful scan finishes without that worktree, the provisional hint is pruned.
    act(() => {
      result.current.receive(key, {
        hostId: "dev",
        directories: { "/repos/moshihub": { repo: "/repos/moshihub", worktree: "/repos/moshihub", top: true } },
        repos: [{ path: "/repos/moshihub", worktrees: [{ path: "/repos/moshihub", main: true, branch: "main", bare: false, locked: false, prunable: false, moshi: false }] }],
        checkedAt: Date.now() + 2_000,
      });
    });
    expect(result.current.overviews.dev?.repos[0]?.worktrees.map((entry) => entry.path)).toEqual(["/repos/moshihub"]);
  });

  it("optimistically forgets a deleted worktree from both cached overviews and pending hints immediately", () => {
    const machine = host("dev");
    const key = hostConnectionKey(machine.host);
    const repo = "/repos/moshihub";
    const wtPath = "/home/dev/.moshi/worktrees/moshihub-deadbeef";
    const { result } = renderHook(useWorktreeOverviews, { initialProps: [machine] });
    act(() => {
      result.current.receive(key, {
        hostId: "dev",
        directories: {
          [repo]: { repo, worktree: repo, top: true },
          [wtPath]: { repo, worktree: wtPath, top: true },
        },
        repos: [{
          path: repo,
          worktrees: [
            { path: repo, main: true, branch: "main", bare: false, locked: false, prunable: false, moshi: false },
            { path: wtPath, main: false, branch: "fix/deleted", bare: false, locked: false, prunable: false, moshi: true },
          ],
        }],
        checkedAt: 100,
      });
      result.current.registerWorktree?.("dev", { repo, path: wtPath, branch: "fix/deleted" });
    });
    expect(result.current.overviews.dev?.repos[0]?.worktrees.map((entry) => entry.path)).toEqual([repo, wtPath]);

    act(() => {
      result.current.forgetWorktree?.("dev", `${wtPath}/`);
    });
    expect(result.current.overviews.dev?.repos[0]?.worktrees.map((entry) => entry.path)).toEqual([repo]);
    expect(result.current.overviews.dev?.directories[wtPath]).toBeUndefined();
  });
});
