import { afterEach, expect, it, vi } from "vitest";
import type { RemoteDirectoryListing } from "../../../../../shared/contracts";
import { DirectoryRefreshQueue, type DirectoryChange } from "./directory-refresh";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup() {
  vi.useFakeTimers();
  const pending: Array<{
    path: string;
    signal: AbortSignal;
    finish(name: string): void;
    fail(): void;
  }> = [];
  const publish = vi.fn<(changes: DirectoryChange[]) => void>();
  const queue = new DirectoryRefreshQueue(
    (path, signal) => new Promise<RemoteDirectoryListing>((resolve, reject) => {
      pending.push({
        path, signal,
        finish: name => resolve({
          path, entries: [{ name, path: path + "/" + name, kind: "file", symbolicLink: false, size: 1 }],
        }),
        fail: () => reject(new Error("late failure")),
      });
    }),
    publish,
  );
  return { queue, publish, pending };
}

it("reads forty expanded directories four per frame, committing one group per frame", async () => {
  const { queue, publish, pending } = setup();
  const reads = Array.from({ length: 40 }, (_, i) => queue.refresh("/repo/" + i, true));
  for (let i = 0; i < 10; i++) {
    expect(pending).toHaveLength((i + 1) * 4);
    for (const request of pending.slice(i * 4)) request.finish("current");
    await vi.advanceTimersByTimeAsync(16);
    expect(publish).toHaveBeenCalledTimes(i + 1);
    expect(publish.mock.calls[i][0].filter(change => change.entries)).toHaveLength(4);
  }
  expect(await Promise.all(reads)).toEqual(Array(40).fill(true));
  queue.dispose();
});

it("coalesces repeated invalidations and drops stale successes, failures and unpainted results", async () => {
  const { queue, publish, pending } = setup();
  const done = queue.refresh("/repo");
  for (let i = 0; i < 20; i++) expect(queue.refresh("/repo", true)).toBe(done);
  expect(pending).toHaveLength(1);
  pending[0].fail();
  await vi.advanceTimersByTimeAsync(16);
  expect(pending).toHaveLength(2);
  queue.refresh("/repo");
  pending[1].finish("obsolete");
  await vi.advanceTimersByTimeAsync(16);
  expect(pending).toHaveLength(3);
  pending[2].finish("already superseded");
  await Promise.resolve();
  queue.refresh("/repo");
  expect(pending).toHaveLength(4);
  pending[3].finish("current");
  await vi.advanceTimersByTimeAsync(16);
  expect(await done).toBe(true);
  const changes = publish.mock.calls.flatMap(([batch]) => batch);
  expect(changes.filter(change => !change.loading)).toMatchObject([{ path: "/repo", entries: [{ name: "current" }] }]);
  expect(changes.some(change => change.error)).toBe(false);
  queue.dispose();
});

it("aborts a collapsed subtree and rejects a late result after reopening the same path", async () => {
  const { queue, publish, pending } = setup();
  const first = queue.refresh("/repo/a");
  const nested = queue.refresh("/repo/a/b");
  queue.refresh("/repo/ab");
  queue.cancelSubtree("/repo/a");
  expect(await first).toBe(false);
  expect(await nested).toBe(false);
  expect(pending.map(item => item.signal.aborted)).toEqual([true, true, false]);
  const reopened = queue.refresh("/repo/a");
  pending[3].finish("fresh");
  pending[1].fail();
  pending[0].finish("old");
  await vi.advanceTimersByTimeAsync(16);
  expect(await reopened).toBe(true);
  const changes = publish.mock.calls[0][0];
  expect(changes.filter(change => change.entries)).toMatchObject([{ path: "/repo/a", entries: [{ name: "fresh" }] }]);
  expect(changes.some(change => change.error)).toBe(false);
  queue.dispose();
});

it("cancels queued, active and completed-but-unpainted requests on workspace teardown", async () => {
  const { queue, publish, pending } = setup();
  const requests = Array.from({ length: 20 }, (_, i) => queue.refresh("/repo/" + i));
  pending[0].finish("not committed");
  await Promise.resolve();
  queue.dispose();
  for (const request of pending.slice(1)) {
    expect(request.signal.aborted).toBe(true);
    request.finish("stale");
  }
  await vi.runAllTimersAsync();
  expect(pending).toHaveLength(4);
  expect(publish).not.toHaveBeenCalled();
  expect(await Promise.all(requests)).toEqual(Array(20).fill(false));
  expect(await queue.refresh("/repo")).toBe(false);
});
