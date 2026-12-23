import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SandboxSettingsStore } from "./SandboxSettingsStore";

const defaults = { mode: "off", networkAccess: "loopback", autoApplyProjectContract: true };
const enabled = { mode: "workspace-write", networkAccess: "none", autoApplyProjectContract: false };

describe("SandboxSettingsStore", () => {
  let dataDirectory: string;
  let store: SandboxSettingsStore;

  beforeEach(async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), "elo-sandbox-settings-"));
    store = new SandboxSettingsStore({ dataDirectory });
  });

  afterEach(async () => {
    await rm(dataDirectory, { recursive: true, force: true });
  });

  it("uses the opt-in defaults for a missing file and persists a partial update across instances", async () => {
    await expect(store.get()).resolves.toEqual(defaults);
    expect(await readdir(dataDirectory)).toEqual([]);
    const expected = { ...defaults, mode: "read-only" };
    await expect(store.set({ mode: "read-only" })).resolves.toEqual(expected);
    expect(JSON.parse(await readFile(join(dataDirectory, "sandbox-settings.json"), "utf8"))).toEqual(expected);
    await expect(new SandboxSettingsStore({ dataDirectory }).get()).resolves.toEqual(expected);
    expect(await readdir(dataDirectory)).toEqual(["sandbox-settings.json"]);
  });

  it.each([
    null, [], "off", { mode: "full" }, { mode: undefined }, { networkAccess: false },
    { autoApplyProjectContract: "true" }, { networkAccess: "loopback", unexpected: true },
  ])("rejects an invalid update %j without modifying the saved settings", async (update) => {
    await store.set(enabled);
    const before = await readFile(store.filePath, "utf8");
    await expect(store.set(update)).rejects.toThrow();
    expect(await readFile(store.filePath, "utf8")).toBe(before);
  });

  it.each([
    "{", "null", "[]", '{"mode":"read-only"}',
    JSON.stringify({ ...enabled, networkAccess: "invalid" }),
    JSON.stringify({ ...enabled, extra: true }),
  ])("rejects a corrupt document %s and accepts a complete replacement", async (contents) => {
    await writeFile(store.filePath, contents);
    await expect(store.get()).rejects.toThrow();
    await expect(store.set({ mode: "off" })).rejects.toThrow();
    expect(await readFile(store.filePath, "utf8")).toBe(contents);
    await expect(store.set(enabled)).resolves.toEqual(enabled);
    await expect(store.get()).resolves.toEqual(enabled);
  });

  it("merges concurrent partial updates in order", async () => {
    const first = store.set({ mode: "workspace-write" });
    const second = store.set({ networkAccess: "none" });
    const third = store.set({ autoApplyProjectContract: false });
    await expect(Promise.all([first, second, third])).resolves.toEqual([
      { ...defaults, mode: "workspace-write" },
      { ...enabled, autoApplyProjectContract: true },
      enabled,
    ]);
    await expect(store.get()).resolves.toEqual(enabled);
  });

  it("removes the temporary file on a failed rename and allows retrying", async () => {
    await mkdir(store.filePath);
    await expect(store.set(enabled)).rejects.toThrow();
    expect(await readdir(dataDirectory)).toEqual(["sandbox-settings.json"]);
    await rm(store.filePath, { recursive: true });
    await expect(store.set({ networkAccess: "full" })).resolves.toEqual({ ...defaults, networkAccess: "full" });
  });
});
