// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { floatingNoteDraft, flushFloatingNote, restoreFloatingNote, writeFloatingNote } from "./client";
import { floatingWorkspaceChannels as ch } from "../../../shared/settings/floating-workspace-channels";

afterEach(() => { vi.useRealTimers(); sessionStorage.clear(); });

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

it("checkpoints pending edits on reload and restores a recoverable draft in a fresh renderer", async () => {
  let finish!: () => void;
  const invoke = vi.fn().mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; })).mockResolvedValue(undefined);
  window.moshi = { invoke } as unknown as Window["moshi"];
  writeFloatingNote("reload", "last edit");
  window.dispatchEvent(new Event("pagehide"));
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
