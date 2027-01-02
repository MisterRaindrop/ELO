import { afterEach, expect, it, vi } from "vitest";
import type { MarkdownDocumentResult, MarkdownSaveResult } from "../../../shared/surface-workbench";
import { MarkdownDocumentController } from "./document-controller";
import { documentText, mockClient, request } from "./test-client";

function fixture() {
  const { client, change } = mockClient();
  const controller = new MarkdownDocumentController(client, request);
  return { client, change, controller, state: controller.getSnapshot };
}

afterEach(() => vi.useRealTimers());

it("subscribes before reading, scopes notifications and does not reload a save echo", async () => {
  const { client, change, controller, state } = fixture();
  await controller.start();
  expect(client.watchStart).toHaveBeenCalledBefore(client.read);
  expect(state()).toMatchObject({ ready: true, dirty: false, diskVersion: "v1" });
  change("remote", { subscriberId: "other" });
  change("remote", { hostId: "other" });
  change("remote", { filePath: "/other" });
  expect(client.read).toHaveBeenCalledOnce();
  controller.edit("edited");
  const save = controller.save();
  change("v2");
  await save;
  change("v2");
  expect(client.save).toHaveBeenCalledExactlyOnceWith({ ...request, content: "edited", expectedDiskVersion: "v1", forceOverwrite: false });
  expect(state()).toMatchObject({ dirty: false, saving: false, diskVersion: "v2", conflict: undefined });
  expect(client.read).toHaveBeenCalledOnce();
  controller.dispose();
  expect(client.watchStop).toHaveBeenCalledWith(client.watchStart.mock.calls[0][0]);
  expect(client.onChange.mock.results[0].value).toHaveBeenCalledOnce();
  change("later");
  expect(client.read).toHaveBeenCalledOnce();
});

it("preserves edits during a save and advances the next baseline only on success", async () => {
  const { client, controller, state } = fixture();
  await controller.start();
  let finish!: (value: MarkdownSaveResult) => void;
  client.save.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  controller.edit("first");
  const pending = controller.save();
  expect(state().saving).toBe(true);
  controller.edit("second");
  finish({ ok: true, ...documentText("first", "saved") });
  await pending;
  expect(state()).toMatchObject({ dirty: true, saving: false, diskVersion: "saved" });
  expect(controller.content).toBe("second");
  await controller.save();
  expect(client.save).toHaveBeenLastCalledWith(expect.objectContaining({ content: "second", expectedDiskVersion: "saved" }));
  expect(state().dirty).toBe(false);
});

it("coalesces repeated manual saves behind the in-flight write", async () => {
  const { client, controller } = fixture();
  await controller.start();
  controller.edit("one");
  const save = controller.save();
  controller.edit("two");
  void controller.save();
  controller.edit("three");
  void controller.save();
  expect(client.save).toHaveBeenCalledOnce();
  await save;
  expect(client.save.mock.calls.map(([req]) => [req.content, req.expectedDiskVersion])).toEqual([["one", "v1"], ["three", "v2"]]);
});

it("ignores a conflict without rebasing, and only overwrites after explicit force", async () => {
  const { client, controller, change, state } = fixture();
  await controller.start();
  controller.edit("local");
  change("outside");
  expect(state().conflict?.diskVersion).toBe("outside");
  await controller.save();
  expect(client.save).not.toHaveBeenCalled();
  controller.ignore();
  expect(state()).toMatchObject({ diskVersion: "v1", dirty: true, conflict: undefined });
  client.save.mockResolvedValueOnce({ ok: false, conflict: true, kind: "conflict", diskVersion: "outside", diskContent: "changed" });
  await controller.save();
  expect(state().conflict?.diskContent).toBe("changed");
  expect(controller.content).toBe("local");
  await controller.save(true);
  expect(client.save).toHaveBeenLastCalledWith(expect.objectContaining({ content: "local", forceOverwrite: true }));
  expect(state().dirty).toBe(false);
});

it("hot-reloads a clean document, protects keystrokes during reload and allows explicit discard", async () => {
  const { client, controller, change, state } = fixture();
  await controller.start();
  client.read.mockResolvedValueOnce(documentText("second", "v2"));
  change("v2");
  await vi.waitFor(() => expect(controller.content).toBe("second"));
  let finish!: (doc: MarkdownDocumentResult) => void;
  client.read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  change("v3");
  controller.edit("mine");
  finish(documentText("third", "v3"));
  await vi.waitFor(() => expect(state().conflict?.diskVersion).toBe("v3"));
  expect(controller.content).toBe("mine");
  client.read.mockResolvedValueOnce(documentText("third", "v3"));
  await controller.reload();
  expect(controller.content).toBe("third");
  expect(state()).toMatchObject({ dirty: false, conflict: undefined });
});

it("debounces auto save and never saves unfinished composition, ignored conflicts or detached drafts", async () => {
  vi.useFakeTimers();
  const { client, controller, change } = fixture();
  await controller.start();
  controller.setAutoSave(true);
  controller.edit("a");
  await vi.advanceTimersByTimeAsync(600);
  controller.edit("ab");
  await vi.advanceTimersByTimeAsync(600);
  expect(client.save).not.toHaveBeenCalled();
  controller.setComposing(true);
  controller.edit("abc");
  await vi.advanceTimersByTimeAsync(1000);
  expect(client.save).not.toHaveBeenCalled();
  controller.setComposing(false);
  await vi.advanceTimersByTimeAsync(900);
  expect(client.save).toHaveBeenCalledOnce();
  controller.edit("conflicting");
  change("v3");
  controller.ignore();
  await vi.advanceTimersByTimeAsync(1000);
  expect(client.save).toHaveBeenCalledOnce();
  controller.dispose();
  expect(vi.getTimerCount()).toBe(0);
});

it("retains dirty drafts on save failure and reports oversize and binary loads", async () => {
  const { client, controller, state } = fixture();
  client.read.mockResolvedValueOnce({ ...documentText(""), kind: "binary" });
  await controller.start();
  expect(state().error).toBe("binary");
  client.read.mockResolvedValueOnce({ ...documentText(""), kind: "too-large", limitBytes: 4_194_304 });
  await controller.reload();
  expect(state().error).toBe("too-large");
  await controller.reload();
  controller.edit("retry");
  client.save.mockRejectedValueOnce(new Error("offline"));
  await controller.save();
  expect(state()).toMatchObject({ dirty: true, error: "save", diskVersion: "v1" });
  expect(controller.content).toBe("retry");
});

it("shows text before slow SSH watch registration and reconciles a changed baseline", async () => {
  const { controller, client, state } = fixture();
  let finish!: (result: { diskVersion: string }) => void;
  client.watchStart.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const start = controller.start();
  await vi.waitFor(() => expect(state().ready).toBe(true));
  expect(controller.content).toBe("# Title");
  client.read.mockResolvedValueOnce(documentText("newer", "v3"));
  finish({ diskVersion: "v3" });
  await start;
  await vi.waitFor(() => expect(controller.content).toBe("newer"));
  expect(client.read).toHaveBeenCalledTimes(2);
});

it("keeps a mounted draft usable after a failed watch and stops its pending autosave on close", async () => {
  vi.useFakeTimers();
  const { controller, client, state } = fixture();
  client.watchStart.mockRejectedValueOnce(new Error("offline"));
  await controller.start();
  expect(state()).toMatchObject({ watchFailed: true, ready: true });
  controller.setAutoSave(true);
  controller.edit("changed");
  controller.dispose();
  await vi.advanceTimersByTimeAsync(2000);
  expect(client.save).not.toHaveBeenCalled();
});
