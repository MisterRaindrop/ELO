import { describe, expect, it } from "vitest";
import { RemoteHostCheckRunner } from "../executions/HostCheckRunner";
import { e2eHost, e2eTarget, KeySshRunner } from "./ssh-test-runner";

// Opt-in: MOSHI_E2E_SSH=root@host MOSHI_E2E_KEY=key MOSHI_E2E_TERMINAL=1 npx vitest run src/main/e2e/terminal
describe.skipIf(!e2eTarget || !process.env.MOSHI_E2E_TERMINAL)("acceptance checks on a real host", () => {
  const runner = new KeySshRunner();
  const terminal = new RemoteHostCheckRunner(runner);

  it("stops a hung check on the host itself when it times out", async () => {
    const marker = `/tmp/moshi-e2e-timeout-${Date.now()}`;
    const started = Date.now();
    const result = await terminal.runCheck(e2eHost, "/tmp", `sleep 40; touch ${marker}`, 6_000);
    expect(result.exitCode).toBe(124);
    expect(Date.now() - started).toBeLessThan(25_000);
    await new Promise((resolve) => setTimeout(resolve, 40_000));
    const after = await runner.run(e2eHost, ["sh", "-c", `test -e ${marker} && echo EXISTS || echo GONE; pgrep -f "[s]leep 40; touch ${marker}" || true`]);
    expect(after.stdout).toContain("GONE");
    expect(after.stdout.trim().split("\n")).toHaveLength(1);
  }, 90_000);

  it("reports exit codes and keeps only the output tail", async () => {
    expect(await terminal.runCheck(e2eHost, "/tmp", "echo hi; exit 4", 10_000)).toEqual({ exitCode: 4, output: "hi" });
    const big = await terminal.runCheck(e2eHost, "/tmp", "awk 'BEGIN { for (i = 0; i < 100000; i++) printf \"m\" }'", 10_000);
    expect(big.exitCode).toBe(0);
    expect(big.output.length).toBeLessThanOrEqual(20_000);
  }, 30_000);
});
