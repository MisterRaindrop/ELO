// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { floatingNoteDraft, flushFloatingNote, restoreFloatingNote, writeFloatingNote } from "./client";
import { floatingWorkspaceChannels as ch } from "../../../shared/settings/floating-workspace-channels";

beforeEach(() => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); sessionStorage.clear(); vi.unstubAllGlobals(); });

it("batches bursts and retains only the latest version during a slow write", async () => {
  vi.useFakeTimers();
  let finish!: () => void;
  const invoke = vi.fn().mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; })).mockResolvedValue(undefined);
  window.moshi = { invoke } as unknown as Window["moshi"];
  for (let i = 0; i < 30; i++) writeFloatingNote("note", String(i));
  expect(invoke).not.toHaveBeenCalled();
  expect(floatingNoteDraft("note")).toMatchObject({ status: "dirty", version: 30 });
  await vi.advanceTimersByTimeAsync(350);
  expect(invoke).toHaveBeenCalledExactlyOnceWith(ch.writeNote, { id: "note", text: "29" });
  expect(floatingNoteDraft("note")?.status).toBe("saving");
  writeFloatingNote("note", "superseded");
  writeFloatingNote("note", "last");
  const done = flushFloatingNote("note");
  expect(invoke).toHaveBeenCalledTimes(1);
  finish();
  await done;
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(invoke).toHaveBeenLastCalledWith(ch.writeNote, { id: "note", text: "last" });
  expect(floatingNoteDraft("note")).toBeUndefined();
});

it("keeps a failed draft independent, clears its rejected write and retries the same text", async () => {
  const invoke = vi.fn().mockRejectedValueOnce(new Error("full")).mockResolvedValue(undefined);
  window.moshi = { invoke } as unknown as Window["moshi"];
  writeFloatingNote("a", "unsaved");
  await expect(flushFloatingNote("a")).rejects.toThrow("full");
  expect(floatingNoteDraft("a")).toMatchObject({ text: "unsaved", status: "failed" });
  writeFloatingNote("b", "ok");
  await flushFloatingNote("b");
  expect(invoke).toHaveBeenCalledTimes(2);
  await flushFloatingNote("a");
  expect(invoke).toHaveBeenLastCalledWith(ch.writeNote, { id: "a", text: "unsaved" });
  expect(floatingNoteDraft("a")).toBeUndefined();
});

it("restores the latest edit after a quit before the debounce or any unload event", async () => {
  vi.useFakeTimers();
  const invoke = vi.fn().mockResolvedValue(undefined);
  window.moshi = { invoke } as unknown as Window["moshi"];
  writeFloatingNote("restart", "first edit");
  writeFloatingNote("restart", "last edit");
  expect(invoke).not.toHaveBeenCalled();
  sessionStorage.clear();
  vi.resetModules();
  const fresh = await import("./client");
  expect(fresh.restoreFloatingNote("restart")).toMatchObject({ text: "last edit", status: "failed" });
  await fresh.flushFloatingNote("restart");
  expect(invoke).toHaveBeenCalledExactlyOnceWith(ch.writeNote, { id: "restart", text: "last edit" });
  expect(fresh.restoreFloatingNote("restart")).toBeUndefined();
  await flushFloatingNote("restart");
});

it("keeps a newer recovery copy across a late acknowledgement and a failed final save", async () => {
  let finish!: () => void;
  const invoke = vi.fn().mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }))
    .mockRejectedValueOnce(new Error("disposed")).mockResolvedValue(undefined);
  window.moshi = { invoke } as unknown as Window["moshi"];
  writeFloatingNote("pending", "first edit");
  const saving = flushFloatingNote("pending");
  writeFloatingNote("pending", "");
  finish();
  await expect(saving).rejects.toThrow("disposed");
  sessionStorage.clear();
  vi.resetModules();
  const fresh = await import("./client");
  expect(fresh.restoreFloatingNote("pending")).toMatchObject({ text: "", status: "failed" });
  await fresh.flushFloatingNote("pending");
  await flushFloatingNote("pending");
  expect(restoreFloatingNote("pending")).toBeUndefined();
});

it("bypasses debounce if persistent storage is full and uses the session fallback until saved", async () => {
  const invoke = vi.fn().mockRejectedValueOnce(new Error("full")).mockResolvedValue(undefined);
  window.moshi = { invoke } as unknown as Window["moshi"];
  writeFloatingNote("quota", "old");
  vi.spyOn(localStorage, "setItem").mockImplementationOnce(() => { throw new DOMException("full", "QuotaExceededError"); });
  writeFloatingNote("quota", "new");
  expect(invoke).toHaveBeenCalledExactlyOnceWith(ch.writeNote, { id: "quota", text: "new" });
  await expect(flushFloatingNote("quota")).rejects.toThrow("full");
  vi.resetModules();
  const fresh = await import("./client");
  expect(fresh.restoreFloatingNote("quota")?.text).toBe("new");
  await fresh.flushFloatingNote("quota");
  await flushFloatingNote("quota");
  expect(restoreFloatingNote("quota")).toBeUndefined();
});

it.each(["beforeunload", "pagehide"])("flushes pending edits on %s and restores a recoverable draft in a fresh renderer", async (event) => {
  let finish!: () => void;
  const invoke = vi.fn().mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; })).mockResolvedValue(undefined);
  window.moshi = { invoke } as unknown as Window["moshi"];
  writeFloatingNote("reload", "last edit");
  window.dispatchEvent(new Event(event));
  expect(invoke).toHaveBeenCalledExactlyOnceWith(ch.writeNote, { id: "reload", text: "last edit" });
  vi.resetModules();
  const fresh = await import("./client");
  expect(fresh.restoreFloatingNote("reload")).toMatchObject({ text: "last edit", status: "failed" });
  await fresh.flushFloatingNote("reload");
  finish();
  await flushFloatingNote("reload");
  expect(restoreFloatingNote("reload")).toBeUndefined();
});

it("debounces continuous typing with a bounded wait and avoids sending oversized UTF-8 drafts", async () => {
  vi.useFakeTimers();
  const invoke = vi.fn().mockResolvedValue(undefined);
  window.moshi = { invoke } as unknown as Window["moshi"];
  for (let i = 0; i < 20; i++) {
    writeFloatingNote("typing", String(i));
    await vi.advanceTimersByTimeAsync(100);
  }
  expect(invoke).toHaveBeenCalledExactlyOnceWith(ch.writeNote, { id: "typing", text: "19" });
  const text = "文".repeat(666667);
  writeFloatingNote("typing", text);
  await expect(flushFloatingNote("typing")).rejects.toThrow(/too large/);
  expect(floatingNoteDraft("typing")?.tooLarge).toBe(true);
  expect(floatingNoteDraft("typing")?.text).toBe(text);
  expect(invoke).toHaveBeenCalledTimes(1);
  writeFloatingNote("typing", text.slice(1) + "ab");
  await flushFloatingNote("typing");
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(floatingNoteDraft("typing")).toBeUndefined();
});
