import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { z } from "zod";
import { CatalogCacheFile, flushCatalogCaches } from "./catalog-cache-file";

const schema = z.record(z.string(), z.strictObject({ id: z.string() }));
let dir: string;
let path: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "elo-cache-"));
  path = join(dir, "catalog.json");
});
afterEach(async () => {
  await flushCatalogCaches();
  await rm(dir, { force: true, recursive: true });
});

it("orders removals after pending writes without losing other hosts, including across recreation", async () => {
  const file = new CatalogCacheFile(path, schema);
  const next = new CatalogCacheFile(path, schema);
  void file.write({ a: { id: "old" } });
  const snapshot = { a: { id: "new" }, b: { id: "keep" } };
  void file.write(snapshot);
  snapshot.b.id = "mutated";
  void next.update((values) => { delete values.a; });
  expect(await file.read()).toEqual({ b: { id: "keep" } });
  expect(await readdir(dir)).toEqual(["catalog.json"]);
  if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600);
});

it("recovers from corruption and never writes unvalidated extra fields or clobbers good data", async () => {
  const file = new CatalogCacheFile(path, schema);
  await writeFile(path, "{");
  expect(await file.read()).toBeUndefined();
  void file.write({ a: { id: "good" } });
  const bad = { a: { id: "bad", env: { API_KEY: "private" } } };
  void file.write(bad);
  await flushCatalogCaches();
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ a: { id: "good" } });
});

it("recovers from a failed directory creation and drains replacements enqueued during shutdown", async () => {
  const file = new CatalogCacheFile(join(path, "nested.json"), schema);
  await writeFile(path, "blocked");
  await file.write({ a: { id: "skipped" } });
  expect(await file.read()).toBeUndefined();
  await rm(path);
  void file.write({ a: { id: "first" } });
  const draining = flushCatalogCaches();
  void file.write({ a: { id: "last" } });
  await draining;
  expect(JSON.parse(await readFile(join(path, "nested.json"), "utf8"))).toEqual({ a: { id: "last" } });
});
