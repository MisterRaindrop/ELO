import { execFile } from "node:child_process";
import { expect, it, vi } from "vitest";
import { processTable, walkToRoot } from "./hook-owner";

vi.mock("node:child_process", () => ({ execFile: vi.fn() }));

it.each([
  "sh /tmp/codex SessionStart app-server",
  "/bin/sh /tmp/codex UserPromptSubmit app-server",
  "bash /tmp/codex Stop app-server",
  "sh /tmp/codex -c model=x app-server --listen stdio://",
  "sh /tmp/server-wrapper.sh app-server",
  "sh /tmp/daemon-server.sh Stop app-server",
])("routes shared server hooks via the session binding for %s", (command) => {
  const rows = new Map([[20, { ppid: 10, command }], [30, { ppid: 20, command: "sh -c hook" }]]);
  for (const root of [10, 20, 99]) {
    expect(walkToRoot(rows, 30, root, "codex")).toEqual({ inside: false, served: true });
  }
});

it.each([
  "codex app-server --stdio",
  "codex exec review app-server",
  "sh /tmp/codex Stop app-server --stdio",
  "sh /tmp/codex exec app-server",
  "sh /tmp/codex -c model=x exec review app-server",
  "sh /tmp/server.sh exec review app-server",
  "sh -c echo app-server",
  "echo app-server",
])("keeps the hook in its own terminal for %s", (command) => {
  const rows = new Map([[20, { ppid: 10, command }]]);
  expect(walkToRoot(rows, 20, 10, "codex")).toMatchObject({ inside: true, served: false });
});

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
