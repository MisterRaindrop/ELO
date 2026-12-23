import { execFile } from "node:child_process";
import { expect, it, vi } from "vitest";
import { processTable } from "./hook-owner";

vi.mock("node:child_process", () => ({ execFile: vi.fn() }));

it("coalesces concurrent ps probes but never caches a completed PID table", async () => {
  const first = processTable();
  const second = processTable();
  expect(execFile).toHaveBeenCalledTimes(1);
  const callback = (vi.mocked(execFile).mock.calls as unknown[][])[0][3] as unknown as (error: Error | null, stdout: string) => void;
  callback(null, "110 100 codex\n");
  expect(await first).toEqual(await second);
  expect((await first).get(110)?.command).toBe("codex");
  const next = processTable();
  expect(execFile).toHaveBeenCalledTimes(2);
  const finish = (vi.mocked(execFile).mock.calls as unknown[][])[1][3] as unknown as typeof callback;
  finish(new Error("timeout"), "110 100 reused\n");
  expect((await next).size).toBe(0);
});
