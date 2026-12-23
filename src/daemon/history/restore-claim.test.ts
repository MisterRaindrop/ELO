import { mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claimRestore, holdsRestoreClaim } from "./restore-claim";

describe("restore claims", () => {
  let dir: string;
  const a = { pid: 1001, nonce: "daemon-a", startedAtMs: 1 };
  const b = { pid: 1002, nonce: "daemon-b", startedAtMs: 2 };
  const c = { pid: 1003, nonce: "daemon-c", startedAtMs: 3 };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "zzc-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("gives a terminal to exactly one of several daemons taking it over at once", async () => {
    const results = await Promise.all([a, b, c].map((self) => claimRestore(dir, self, async () => true)));
    expect(results.filter((result) => "path" in result)).toHaveLength(1);
    expect(results.filter((result) => "refused" in result)).toHaveLength(2);
  });

  it("takes over a dead holder's claim with the next generation, and keeps every claim so a late daemon is still refused", async () => {
    // A took the terminal over and died before it was its own.
    const first = await claimRestore(dir, a, async () => true);
    expect(first).toMatchObject({ generation: 1 });
    // B takes over from A.
    const second = await claimRestore(dir, b, async (holder) => holder.nonce !== "daemon-a");
    expect(second).toMatchObject({ generation: 2 });
    expect(readdirSync(dir).sort()).toEqual(["restore-1.claim", "restore-2.claim"]);
    // C, delayed with the same old view, finds B's claim and B running.
    expect(await claimRestore(dir, c, async (holder) => holder.nonce !== "daemon-a")).toEqual({ refused: "claimed by a running daemon" });
    // Only the highest generation's holder owns the restore.
    expect(holdsRestoreClaim(dir, (second as { path: string }).path, b)).toBe(true);
    expect(holdsRestoreClaim(dir, (first as { path: string }).path, a)).toBe(false);
    // Asking again, the holder keeps it.
    expect(await claimRestore(dir, b, async () => false)).toMatchObject({ generation: 2 });
  });

  it.skipIf(process.platform === "win32")("restores nothing when the highest claim is a POSIX symlink", async () => {
    const elsewhere = join(dir, "elsewhere.json");
    writeFileSync(elsewhere, JSON.stringify(b), { mode: 0o600 });
    symlinkSync(elsewhere, join(dir, "restore-1.claim"));
    expect(await claimRestore(dir, a, async () => false)).toMatchObject({ refused: expect.stringContaining("unreadable") });
  });

  it("restores nothing when a claim cannot be written", async () => {
    expect(await claimRestore(join(dir, "missing", "deeper"), a, async () => false)).toMatchObject({ refused: expect.stringContaining("claim not written") });
  });

  it.each(["", '{"pid":2147483647,"nonce":', '{"pid":1', '{"pid":0}'])("recovers an old claim left by a kill between create and write (%j)", async (content) => {
    const path = join(dir, "restore-1.claim");
    writeFileSync(path, content, { mode: 0o600 });
    const old = new Date(Date.now() - 60_000);
    utimesSync(path, old, old);
    const result = await claimRestore(dir, b, async () => false);
    expect(result).toMatchObject({ generation: 2 });
    expect(holdsRestoreClaim(dir, path, a)).toBe(false);
    expect(await claimRestore(dir, c, async () => true)).toEqual({ refused: "claimed by a running daemon" });
  });

  it("leaves a fresh malformed claim, and an old partial claim naming a live PID, alone", async () => {
    const path = join(dir, "restore-1.claim");
    writeFileSync(path, "", { mode: 0o600 });
    expect(await claimRestore(dir, b, async () => false)).toMatchObject({ refused: expect.stringContaining("unreadable") });
    writeFileSync(path, `{"pid":${process.pid},"nonce":`);
    const old = new Date(Date.now() - 60_000);
    utimesSync(path, old, old);
    expect(await claimRestore(dir, b, async () => false)).toMatchObject({ refused: expect.stringContaining("unreadable") });
  });
});
