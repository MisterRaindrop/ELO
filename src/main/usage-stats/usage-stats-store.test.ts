import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { UsageStatsStore } from "./usage-stats-store";

it("streams a large v1 usage cache and restores remapped tuples through a shared load", async () => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "elo-usage-cache-"));
  try {
    const store = new UsageStatsStore({ dataDirectory });
    const key = 'host:"测试"';
    const source = store.source(key);
    store.source("empty");
    source.intern("unused");
    const model = source.intern("model");
    const file = { p: "/work/a", a: "claude" as const, i: "1", s: 100, m: 2, o: 10, ev: "", e: false, c: null, pr: [] };
    source.files.set(file.p, { ...file, r: Array.from({ length: 20_000 }, (_, i) =>
      ["event-" + i, i, -1, model, -1, i, 2, 3, 4, 5]) });
    source.files.set("b", { ...file, p: "b", r: [] });
    await store.save();
    const content = await readFile(store.filePath);
    expect(content.length).toBeGreaterThan(512 * 1024);
    const parsed = JSON.parse(content.toString("utf8"));
    expect(parsed.sources[key].strings).toEqual(["model"]);
    expect(parsed.sources[key].files[0].r[19_999]).toEqual(["event-19999", 19999, -1, 0, -1, 19999, 2, 3, 4, 5]);
    const copy = new UsageStatsStore({ dataDirectory });
    const first = copy.load();
    expect(copy.load()).toBe(first);
    await first;
    expect(copy.source(key).files.size).toBe(2);
    expect(copy.source(key).files.get(file.p)?.r).toHaveLength(20_000);
    expect(copy.source(key).string(0)).toBe("model");
    expect(copy.peek("empty")).toBeDefined();
    expect(await readdir(dataDirectory)).toEqual(["usage-stats.json"]);
    await writeFile(store.filePath, "{".repeat(550_000));
    const damaged = new UsageStatsStore({ dataDirectory });
    await damaged.load();
    expect(damaged.peek(key)).toBeUndefined();
  } finally { await rm(dataDirectory, { recursive: true, force: true }); }
});
