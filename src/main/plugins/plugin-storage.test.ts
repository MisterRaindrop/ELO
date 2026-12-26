import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PluginSnapshotWriter } from "./plugin-json-file";
import { PluginKvStore } from "./plugin-storage";

let directory: string;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "moshi-plugin-store-")); });
afterEach(() => rmSync(directory, { recursive: true, force: true }));

describe("async plugin persistence", () => {
  it("coalesces snapshots behind a single in-progress rename and saves the newest version", async () => {
    const file = join(directory, "schedules.json");
    const writer = new PluginSnapshotWriter(file);
    const first = writer.save({ version: 1 });
    expect(writer.save({ version: 2 })).toBe(first);
    await Promise.resolve();
    await Promise.resolve();
    const next = writer.save({ version: 3 });
    expect(next).not.toBe(first);
    for (let version = 4; version <= 100; version++) expect(writer.save({ version })).toBe(next);
    await Promise.all([first, next]);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ version: 100 });
    expect(readdirSync(directory)).toEqual(["schedules.json"]);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("serializes concurrent mutations, snapshots inputs and does not lose updates or removals", async () => {
    const store = new PluginKvStore(directory);
    const value = { nested: 1 };
    const writes = [store.set("a", value), store.set("b", 2), store.set("c", true), store.set("b", undefined)];
    value.nested = 3;
    expect(await store.get("a")).toEqual({ nested: 1 });
    await Promise.all(writes);
    expect(JSON.parse(readFileSync(join(directory, "storage.json"), "utf8"))).toEqual({ a: { nested: 1 }, c: true });
    expect(await new PluginKvStore(directory).get("b")).toBeUndefined();
  });

  it("recovers from a failed rename without publishing rejected values or retaining temporary files", async () => {
    const store = new PluginKvStore(directory);
    const file = join(directory, "storage.json");
    await store.get("a");
    mkdirSync(file);
    await expect(store.set("a", 1)).rejects.toThrow();
    expect(await store.get("a")).toBeUndefined();
    expect(readdirSync(directory)).toEqual(["storage.json"]);
    rmSync(file, { recursive: true });
    await store.set("b", 2);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ b: 2 });
  });

  it("enforces JSON, byte and write queue limits before acknowledging a value", async () => {
    const store = new PluginKvStore(directory);
    await expect(store.set("a", 1n)).rejects.toMatchObject({ code: "invalid_params" });
    await expect(store.set("b", "x".repeat(256 * 1024))).rejects.toMatchObject({ code: "too_large" });
    const writes = Array.from({ length: 64 }, (_, index) => store.set("counter", index));
    await expect(store.set("extra", 1)).rejects.toMatchObject({ code: "rate_limited" });
    await Promise.all(writes);
    expect(await store.get("counter")).toBe(63);
    await store.set("extra", 2);
    expect(await store.get("extra")).toBe(2);
  });
});
