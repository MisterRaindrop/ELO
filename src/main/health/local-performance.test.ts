import { expect, it, vi } from "vitest";
import { LocalPerformance, localPerformance } from "./local-performance";
import { MeasuredDatabase } from "./measured-database";

it("tracks actual event loop samples, slow thresholds, and bounded immutable history", async () => {
  const metrics = new LocalPerformance();
  metrics.start();
  metrics.start();
  try {
    await vi.waitFor(() => expect(metrics.snapshot().eventLoop.samples).toBeGreaterThan(0));
    expect(metrics.snapshot().eventLoop.p99Ms).toBeGreaterThan(0);
    metrics.record("sql", "core.get", 4);
    metrics.record("sql", "core.get", 6);
    for (let n = 0; n < 70; n++) metrics.record("ipc", "host:get", 20 + n);
    const snapshot = metrics.snapshot();
    expect(snapshot.sql["core.get"]).toEqual({ calls: 2, slow: 1, maxMs: 6, totalMs: 10 });
    expect(snapshot.recent).toHaveLength(64);
    expect(snapshot.recent[0].durationMs).toBe(26);
    expect(snapshot.recent.at(-1)?.durationMs).toBe(89);
    snapshot.ipc["host:get"].calls = 0;
    expect(metrics.snapshot().ipc["host:get"].calls).toBe(70);
  } finally { metrics.stop(); }
});

it("times successful and failed IPC without altering sync results, errors, or collecting payloads", async () => {
  const metrics = new LocalPerformance();
  expect(metrics.measureIpc("test", () => 42)).toBe(42);
  const error = new Error("secret");
  expect(() => metrics.measureIpc("test", () => { throw error; })).toThrow(error);
  await expect(metrics.measureIpc("test", async () => { throw error; })).rejects.toBe(error);
  expect(metrics.snapshot().ipc.test.calls).toBe(3);
  expect(JSON.stringify(metrics.snapshot())).not.toContain("secret");
});

it("only fingerprints slow SQL templates and tolerates a finalized statement", () => {
  const metrics = new LocalPerformance();
  const read = vi.fn(() => "select secret from conversations where id = ?");
  const statement = { get sourceSQL() { return read(); } };
  metrics.record("sql", "chat.get", 1, statement);
  expect(read).not.toHaveBeenCalled();
  metrics.record("sql", "chat.get", 5, statement);
  metrics.record("sql", "chat.prepare", 6, read());
  read.mockImplementation(() => { throw new Error("finalized"); });
  metrics.record("sql", "chat.get", 7, statement);
  const { recent } = metrics.snapshot();
  expect(recent[0].queryId).toMatch(/^[a-f0-9]{16}$/u);
  expect(recent[1].queryId).toBe(recent[0].queryId);
  expect(recent[2].queryId).toBeUndefined();
  expect(JSON.stringify(recent)).not.toContain("secret");
});

it("measures SQLite calls including errors without retaining SQL or parameters", () => {
  const db = new MeasuredDatabase(":memory:", "core");
  try {
    const before = localPerformance.snapshot().sql["core.run"]?.calls ?? 0;
    db.exec("create table secret (value text unique)");
    const insert = db.prepare("insert into secret values(?)");
    insert.run("private");
    expect(() => insert.run("private")).toThrow();
    const read = db.prepare("select value from secret");
    expect(read.get()).toEqual({ value: "private" });
    expect(read.all()).toHaveLength(1);
    expect([...read.iterate()]).toHaveLength(1);
    const metrics = localPerformance.snapshot();
    expect(metrics.sql["core.run"].calls).toBe(before + 2);
    expect(JSON.stringify(metrics)).not.toMatch(/private|secret/);
  } finally { db.close(); }
});
