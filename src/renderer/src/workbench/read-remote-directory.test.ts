// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { ipcChannels } from "../../../shared/contracts";
import { readRemoteDirectory } from "./read-remote-directory";

afterEach(() => vi.unstubAllGlobals());

it("scopes cancel to one host and request, preserving untracked callers and dropping late results", async () => {
  let finish!: () => void;
  const listing = { path: "/repo", entries: [] };
  const invoke = vi.fn().mockResolvedValue(listing).mockImplementationOnce(
    () => new Promise(resolve => { finish = () => resolve(listing); }),
  );
  vi.stubGlobal("moshi", { invoke });
  const old = new AbortController(), next = new AbortController();
  const pending = readRemoteDirectory("host", "/repo", old.signal);
  const fresh = await readRemoteDirectory("host", "/repo", next.signal);
  expect(fresh).toBe(listing);
  expect(invoke.mock.calls[0][1].requestId).not.toBe(invoke.mock.calls[1][1].requestId);
  next.abort();
  old.abort();
  finish();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(invoke).toHaveBeenCalledTimes(3);
  expect(invoke).toHaveBeenLastCalledWith(ipcChannels.remoteDirectoryList, {
    hostId: "host", requestId: invoke.mock.calls[0][1].requestId, cancel: true,
  });
  await expect(readRemoteDirectory("host", "/repo", old.signal)).rejects.toMatchObject({ name: "AbortError" });
  expect(invoke).toHaveBeenCalledTimes(3);
  await readRemoteDirectory("host");
  expect(invoke).toHaveBeenLastCalledWith(ipcChannels.remoteDirectoryList, { hostId: "host" });
});

it("rejects an invalid directory response", async () => {
  vi.stubGlobal("moshi", { invoke: vi.fn().mockResolvedValue({ path: "/repo" }) });
  await expect(readRemoteDirectory("host", "/repo")).rejects.toThrow("invalid response");
});
