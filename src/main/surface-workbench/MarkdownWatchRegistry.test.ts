import { EventEmitter } from "node:events";
import fs from "node:fs";
import { rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LocalHostRunner, makeScratch, testHost, type Scratch } from "../workbench/git-actions/git-actions-test-support";
import { MarkdownDocumentService } from "./MarkdownDocumentService";
import { MarkdownWatchRegistry } from "./MarkdownWatchRegistry";

let scratch: Scratch;
let documents: MarkdownDocumentService;
let registry: MarkdownWatchRegistry;
const request = (subscriberId: string, name = "a.md") => ({ subscriberId, hostId: testHost.id, filePath: join(scratch.root, name) });

beforeEach(() => {
  scratch = makeScratch("elo-watch-");
  documents = new MarkdownDocumentService(new LocalHostRunner(scratch.env));
  registry = new MarkdownWatchRegistry(documents);
});
afterEach(() => {
  registry.dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
  scratch.cleanup();
});

it("watches one parent across atomic replacements, targets the right file and matches the save receipt", async () => {
  const watch = vi.spyOn(fs, "watch");
  const a = request("sidebar");
  const duplicate = request("popout");
  const b = request("another", "b.md");
  const sidebar = vi.fn(), popout = vi.fn(), other = vi.fn();
  await writeFile(a.filePath, "alpha");
  await writeFile(b.filePath, "beta");
  const [baseline] = await Promise.all([
    registry.subscribe(testHost, true, a, sidebar, 1),
    registry.subscribe(testHost, true, duplicate, popout, 2),
    registry.subscribe(testHost, true, b, other, 2),
  ]);
  expect(watch).toHaveBeenCalledExactlyOnceWith(scratch.root, { persistent: false }, expect.any(Function));
  expect(baseline.diskVersion).toBe((await documents.readDocument(testHost, true, a.filePath)).diskVersion);
  const temp = join(scratch.root, "staged");
  await writeFile(temp, "external replacement");
  await rename(temp, a.filePath);
  const current = await documents.readDocument(testHost, true, a.filePath);
  const change = { type: "markdown-doc-changed", diskVersion: current.diskVersion };
  await vi.waitFor(() => expect(sidebar).toHaveBeenCalledExactlyOnceWith({ ...a, ...change }), { timeout: 2500 });
  expect(popout).toHaveBeenCalledExactlyOnceWith({ ...duplicate, ...change });
  expect(other).not.toHaveBeenCalled();

  registry.unsubscribe(a, 1);
  const saved = await documents.saveDocument(testHost, true, { ...duplicate, content: "own save", expectedDiskVersion: current.diskVersion });
  if (!saved.ok) throw new Error("Save failed");
  await vi.waitFor(() => expect(popout).toHaveBeenLastCalledWith({ ...duplicate, ...change, diskVersion: saved.diskVersion }), { timeout: 2500 });
  expect(sidebar).toHaveBeenCalledOnce();
  expect(other).not.toHaveBeenCalled();
  await unlink(a.filePath);
  await vi.waitFor(() => expect(popout).toHaveBeenLastCalledWith({ ...duplicate, ...change, diskVersion: "missing" }), { timeout: 2500 });
  registry.unsubscribe(duplicate, 2);
  registry.unsubscribe(b, 2);
}, 10_000);

it("debounces directory changes and suppresses unrelated events and unchanged snapshots", async () => {
  vi.useFakeTimers();
  const watcher = Object.assign(new EventEmitter(), { close: vi.fn() });
  const watch = vi.spyOn(fs, "watch").mockReturnValue(watcher as unknown as fs.FSWatcher);
  const versions = vi.spyOn(documents, "readVersions").mockResolvedValueOnce(["1"]).mockResolvedValueOnce(["1"]).mockResolvedValue(["2"]);
  const notify = vi.fn();
  const a = request("editor");
  await registry.subscribe(testHost, true, a, notify);
  const duplicate = request("copy");
  await registry.subscribe(testHost, true, duplicate, vi.fn());
  registry.unsubscribe(duplicate);
  expect(watcher.close).not.toHaveBeenCalled();
  const [, , change] = watch.mock.calls[0] as unknown as [string, fs.WatchOptions, fs.WatchListener<string>];
  change("rename", "a.md");
  change("rename", null);
  change("change", "other.md");
  await vi.advanceTimersByTimeAsync(100);
  expect(versions).toHaveBeenCalledTimes(2);
  expect(notify).not.toHaveBeenCalled();
  change("rename", "a.md");
  await vi.advanceTimersByTimeAsync(100);
  expect(notify).toHaveBeenCalledExactlyOnceWith({ ...a, type: "markdown-doc-changed", diskVersion: "2" });
  change("change", "a.md");
  registry.unsubscribe(a);
  registry.dispose();
  expect(watcher.close).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it("batches SSH metadata for the file union, including duplicate IDs from distinct windows", async () => {
  vi.useFakeTimers();
  const a = request("tab");
  const b = request("second", "b.md");
  const c = request("tab");
  const notifyA = vi.fn(), notifyB = vi.fn(), notifyC = vi.fn();
  const versions = vi.spyOn(documents, "readVersions").mockResolvedValueOnce(["a1", "b1"]);
  const start = await Promise.all([
    registry.subscribe(testHost, false, a, notifyA, 1),
    registry.subscribe(testHost, false, b, notifyB, 2),
    registry.subscribe(testHost, false, c, notifyC, 2),
  ]);
  expect(start.map(s => s.diskVersion)).toEqual(["a1", "b1", "a1"]);
  expect(versions).toHaveBeenCalledExactlyOnceWith(testHost, false, [a.filePath, b.filePath], expect.any(AbortSignal));
  expect(vi.getTimerCount()).toBe(1);
  versions.mockRejectedValueOnce(new Error("transport offline")).mockResolvedValueOnce(["a2", "b1"]);
  await vi.advanceTimersByTimeAsync(8000);
  expect(notifyA).toHaveBeenCalledExactlyOnceWith({ ...a, type: "markdown-doc-changed", diskVersion: "a2" });
  expect(notifyC).toHaveBeenCalledOnce();
  expect(notifyB).not.toHaveBeenCalled();
  registry.unsubscribe(a, 1);
  registry.unsubscribe(b, 2);
  versions.mockResolvedValueOnce(["a3"]);
  await vi.advanceTimersByTimeAsync(4000);
  expect(versions).toHaveBeenLastCalledWith(testHost, false, [a.filePath], expect.any(AbortSignal));
  expect(notifyA).toHaveBeenCalledOnce();
  expect(notifyC).toHaveBeenCalledTimes(2);
  registry.unsubscribeOwner(2);
  expect(vi.getTimerCount()).toBe(0);
});

it("does not let an old stop or delayed stat cancel a newer file in the same subscription", async () => {
  vi.useFakeTimers();
  const a = request("tab");
  const b = request("tab", "b.md");
  let complete!: (versions: string[]) => void;
  const versions = vi.spyOn(documents, "readVersions").mockReturnValueOnce(new Promise(resolve => { complete = resolve; }))
    .mockResolvedValueOnce(["b1"]).mockResolvedValueOnce(["b2"]);
  const notify = vi.fn();
  const old = registry.subscribe(testHost, false, a, notify);
  await Promise.resolve();
  expect(await registry.subscribe(testHost, false, b, notify)).toEqual({ diskVersion: "b1" });
  registry.unsubscribe(a);
  complete(["a1"]);
  await expect(old).rejects.toThrow();
  expect(versions.mock.calls[0][3].aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(4000);
  expect(notify).toHaveBeenCalledExactlyOnceWith({ ...b, type: "markdown-doc-changed", diskVersion: "b2" });
  registry.invalidateHost(testHost.id);
  expect(vi.getTimerCount()).toBe(0);
});

it("aborts an outstanding remote poll on disposal without starting overlapping polls or sending late events", async () => {
  vi.useFakeTimers();
  let finish!: (versions: string[]) => void;
  const versions = vi.spyOn(documents, "readVersions").mockResolvedValueOnce(["initial"])
    .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const notify = vi.fn();
  await registry.subscribe(testHost, false, request("editor"), notify);
  await vi.advanceTimersByTimeAsync(12000);
  expect(versions).toHaveBeenCalledTimes(2);
  const signal = versions.mock.calls[1][3];
  registry.dispose();
  expect(signal.aborted).toBe(true);
  finish(["late"]);
  await vi.advanceTimersByTimeAsync(0);
  expect(notify).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it("releases the last watch on registration failure and rejects malformed identities", async () => {
  vi.useFakeTimers();
  vi.spyOn(documents, "readVersions").mockRejectedValue(new Error("unavailable"));
  await expect(registry.subscribe(testHost, false, request("fail"), vi.fn())).rejects.toThrow("unavailable");
  await expect(registry.subscribe(testHost, false, request(""), vi.fn())).rejects.toThrow(/subscriber/);
  expect(vi.getTimerCount()).toBe(0);
});
