import { describe, expect, it } from "vitest";
import { HookInstaller } from "../hooks/HookInstaller";
import { e2eHost, e2eTarget, KeySshRunner } from "./ssh-test-runner";

// Opt-in: MOSHI_E2E_SSH=root@host MOSHI_E2E_KEY=~/.ssh/key MOSHI_E2E_HOOKS=install npx vitest run src/main/e2e/hooks
describe.skipIf(!e2eTarget || !process.env.MOSHI_E2E_HOOKS)("Moshi hooks on a real host", () => {
  const runner = new KeySshRunner();
  const installer = new HookInstaller(runner);
  const readConfigs = () => runner.run(e2eHost, ["sh", "-c", "cat ~/.codex/hooks.json 2>/dev/null || true; echo ---; cat ~/.claude/settings.json 2>/dev/null || true"]);
  const configs = (stdout: string): unknown[] => stdout.split(/^---$/mu).map((part) => part.trim() ? JSON.parse(part) : undefined);
  const commands = (stdout: string): string[] => Array.from(stdout.matchAll(/"command"\s*:\s*("(?:\\.|[^"\\])*")/gu), (match) => JSON.parse(match[1]));

  it("installs alongside existing hooks", async () => {
    const before = await readConfigs();
    const status = await installer.install(e2eHost);
    expect(status.installed).toBe(true);
    const after = await readConfigs();
    // Every pre-existing hook command is still present.
    expect(commands(after.stdout)).toEqual(expect.arrayContaining(commands(before.stdout)));
    if (process.env.MOSHI_E2E_HOOKS === "roundtrip") {
      const removed = await installer.uninstall(e2eHost);
      expect(removed.installed).toBe(false);
      expect(configs((await readConfigs()).stdout)).toEqual(configs(before.stdout));
      await installer.install(e2eHost);
    }
  }, 60_000);
});
