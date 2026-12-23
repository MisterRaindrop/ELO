import { describe, expect, it } from "vitest";
import { runLocalCheck } from "./LocalCheckRunner";

function stillRunning(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error; }
}

describe("runLocalCheck timeout", () => {
  it("returns a completed acceptance command's output and exit code", async () => {
    expect(await runLocalCheck(process.cwd(), "printf '%s\\n' finished; exit 7", 2_000))
      .toEqual({ exitCode: 7, output: "finished" });
  });

  it("terminates an acceptance command that ignores SIGTERM before returning", async () => {
    let pid: number | undefined;
    try {
      const result = await runLocalCheck(process.cwd(), "trap '' TERM; printf '%s\\n' $$; while :; do sleep 1; done", 1_500);
      pid = Number(result.output.match(/^\d+/u)?.[0]);
      expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);
      expect(result.exitCode).toBe(124);
      expect(result.output).toContain("验收命令超时");
      expect(stillRunning(pid)).toBe(false);
    } finally {
      if (pid && stillRunning(pid)) {
        try { process.kill(-pid, "SIGKILL"); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
    }
  }, 10_000);
});
