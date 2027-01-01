import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { detectionCommands } from "../../shared/agent-catalog";
import type { HostRecord } from "../../shared/contracts";
import { flushCatalogCaches } from "../catalog-cache-file";
import type { RemoteCommandRunner } from "../remote";
import { AgentDetectionService, detectionScript, parseDetectionOutput } from "./AgentDetectionService";

const host = { id: "host-a", displayName: "host-a" } as HostRecord;
const done = "__MOSHI_AGENTS_DONE__";

function service(stdout: string | (() => Promise<string>), now = () => 0) {
  const run = vi.fn(async () => ({ stdout: typeof stdout === "string" ? stdout : await stdout(), stderr: "", exitCode: 0 }));
  const runner: RemoteCommandRunner = { run };
  return { run, detection: new AgentDetectionService({ runner, host: async (id) => (id === host.id ? host : undefined), now }) };
}

describe("AgentDetectionService", () => {
  it("runs one script on the host with every detection name as an argument, and maps names to Agents", async () => {
    const { run, detection } = service(`login noise\nFOUND claude\nFOUND kimi\nFOUND cbc\nFOUND cursor-agent\nFOUND dsh-tui\n${done}\n`);
    const result = await detection.detect("host-a");
    // cbc alone is not CodeBuddy (its launch types codebuddy); dsh-tui needs dsh too.
    expect(result).toEqual({ hostId: "host-a", installed: ["claude", "kimi", "cursor"], checkedAt: new Date(0).toISOString() });
    expect(run).toHaveBeenCalledWith(host, ["sh", "-c", detectionScript, "sh", ...detectionCommands()], { timeoutMs: 25_000 });
  });

  it("keeps a result until it is refreshed or ten minutes old, and runs once for callers at the same time", async () => {
    let clock = 0;
    const { run, detection } = service(`FOUND gemini\n${done}\n`, () => clock);
    await Promise.all([detection.detect("host-a"), detection.detect("host-a")]);
    expect(run).toHaveBeenCalledTimes(1);
    clock = 60_000;
    await detection.detect("host-a");
    expect(run).toHaveBeenCalledTimes(1);
    await detection.detect("host-a", true);
    expect(run).toHaveBeenCalledTimes(2);
    clock = 60_000 + 10 * 60_000;
    await detection.detect("host-a");
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("reports a failed check as an error, not as nothing installed, and does not keep it", async () => {
    let fail = true;
    const { run, detection } = service(async () => {
      if (fail) throw new Error("The remote SSH command failed");
      return `FOUND codex\n${done}\n`;
    });
    expect(await detection.detect("host-a")).toMatchObject({ installed: [], error: expect.stringContaining("没能检查 host-a") });
    fail = false;
    expect((await detection.detect("host-a")).installed).toEqual(["codex"]);
    expect(run).toHaveBeenCalledTimes(2);
    // Cut-off output (no end marker) is a failure too.
    const cut = service("FOUND codex\n");
    expect((await cut.detection.detect("host-a")).error).toContain("检测输出不完整");
    expect((await cut.detection.detect("unknown")).error).toBe("找不到这台主机");
  });

  it("answers cold, stale and manual snapshot requests while the one real check is unresolved", async () => {
    let time = 0;
    let finish!: (stdout: string) => void;
    const run = vi.fn(async () => ({
      stdout: await new Promise<string>((resolve) => { finish = resolve; }), stderr: "", exitCode: 0,
    }));
    const onUpdated = vi.fn();
    const service = new AgentDetectionService({ runner: { run }, host: async () => host, onUpdated, now: () => time });
    expect(await service.snapshot(host.id)).toMatchObject({ hostId: host.id, pending: true });
    expect(await service.snapshot(host.id, true)).toMatchObject({ pending: true });
    expect(run).toHaveBeenCalledOnce();
    finish(`FOUND claude\n${done}`);
    await service.detect(host.id);
    time = 600_000;
    const stale = await service.snapshot(host.id);
    expect(stale.installed).toEqual(["claude"]);
    stale.installed.length = 0;
    expect((await service.snapshot(host.id, true)).installed).toEqual(["claude"]);
    expect(run).toHaveBeenCalledTimes(2);
    finish(`FOUND codex\n${done}`);
    await service.detect(host.id);
    expect(onUpdated).toHaveBeenLastCalledWith(expect.objectContaining({ installed: ["codex"] }));
  });

  it("does not report an interrupted check as an empty successful installation", async () => {
    const onUpdated = vi.fn();
    const run = vi.fn().mockResolvedValueOnce({ stdout: `FOUND claude\n${done}`, stderr: "", exitCode: 0 })
      .mockResolvedValueOnce({ stdout: done, stderr: "token=private", exitCode: 1 })
      .mockRejectedValueOnce(Error("token=private"));
    const service = new AgentDetectionService({ runner: { run }, host: async () => host, onUpdated });
    await service.detect(host.id);
    expect((await service.detect(host.id, true)).error).toBeTruthy();
    expect((await service.detect(host.id, true)).error).toBeTruthy();
    expect((await service.snapshot(host.id)).installed).toEqual(["claude"]);
    expect(JSON.stringify(onUpdated.mock.calls)).not.toContain("private");
  });

  it("forgets a host during initial restore without losing a concurrent host or returning a ghost result", async () => {
    const dir = mkdtempSync(join(tmpdir(), "elo-forget-"));
    try {
      const cacheFile = join(dir, "hosts.json");
      const run = vi.fn(async () => ({ stdout: `FOUND codex\n${done}`, stderr: "", exitCode: 0 }));
      const options = { cacheFile, runner: { run }, host: async (id: string) => ({ ...host, id }) };
      const first = new AgentDetectionService(options);
      await first.warmup("a");
      const restored = new AgentDetectionService(options);
      const old = restored.snapshot("a");
      const other = restored.detect("b");
      restored.forget("a");
      expect(await old).toMatchObject({ pending: true });
      await other;
      const next = new AgentDetectionService(options);
      expect((await next.snapshot("b")).installed).toEqual(["codex"]);
      expect((await next.snapshot("a")).pending).toBe(true);
      await next.detect("a");
      expect(run).toHaveBeenCalledTimes(3);
    } finally {
      await flushCatalogCaches();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("warms and restores per host, returns stale results during one slow refresh, and preserves successes on failure", async () => {
    const dir = mkdtempSync(join(tmpdir(), "elo-detection-"));
    try {
      const cacheFile = join(dir, "agents.json");
      writeFileSync(cacheFile, "{invalid");
      let time = 0;
      const onUpdated = vi.fn();
      const run = vi.fn(async () => ({ stdout: `FOUND claude\n${done}`, stderr: "", exitCode: 0 }));
      const options = { cacheFile, runner: { run }, staleWhileRevalidate: true, onUpdated,
        now: () => time, host: async (id: string) => ({ ...host, id }) };
      const first = new AgentDetectionService(options);
      await first.warmup("a");
      await first.warmup("b");
      expect(onUpdated).toHaveBeenCalledTimes(2);
      const restored = new AgentDetectionService(options);
      expect((await restored.detect("a")).installed).toEqual(["claude"]);
      expect(run).toHaveBeenCalledTimes(2);
      time = 600_000;
      let finish!: () => void;
      run.mockImplementationOnce(() => new Promise((resolve) => {
        finish = () => resolve({ stdout: `FOUND codex\n${done}`, stderr: "", exitCode: 0 });
      }));
      const stale = new AgentDetectionService(options);
      const reads = await Promise.all([stale.detect("a"), stale.detect("a")]);
      expect(reads.map((item) => item.installed)).toEqual([["claude"], ["claude"]]);
      expect(await stale.mobileSnapshot("a", true)).toMatchObject({ installed: ["claude"], pending: true });
      expect(run).toHaveBeenCalledTimes(3);
      finish();
      await vi.waitFor(() => expect(onUpdated).toHaveBeenCalledTimes(3));
      expect(onUpdated).toHaveBeenLastCalledWith(expect.objectContaining({ hostId: "a", installed: ["codex"] }));
      run.mockRejectedValueOnce(Error("offline"));
      expect((await stale.detect("a", true)).error).toContain("offline");
      const next = new AgentDetectionService(options);
      expect((await next.detect("a")).installed).toEqual(["codex"]);
      next.forget("b");
      expect((await new AgentDetectionService(options).detect("a")).installed).toEqual(["codex"]);
      expect(run).toHaveBeenCalledTimes(4);
      await new AgentDetectionService(options).detect("b");
      expect(run).toHaveBeenCalledTimes(5);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 3000);

  it("ignores a forgotten host's in-flight result and suppresses timestamp-only updates", async () => {
    let finish!: () => void;
    const run = vi.fn(async () => ({ stdout: `FOUND gemini\n${done}`, stderr: "", exitCode: 0 }));
    run.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ stdout: `FOUND claude\n${done}`, stderr: "", exitCode: 0 });
    }));
    let clock = 10;
    const onUpdated = vi.fn();
    const service = new AgentDetectionService({ runner: { run }, host: async () => host, now: () => clock, onUpdated });
    const old = service.detect(host.id);
    service.forget(host.id);
    await service.detect(host.id);
    finish();
    expect((await old).error).toContain("主机信息已变更");
    clock += 600_000;
    expect((await service.detect(host.id)).installed).toEqual(["gemini"]);
    expect(onUpdated).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("reads only FOUND lines before the end marker", () => {
    expect(parseDetectionOutput(`FOUND a\nFOUND b\r\nFOUND not one\n${done}\nFOUND late\n`)).toEqual(new Set(["a", "b"]));
    expect(parseDetectionOutput("FOUND a\n")).toBeUndefined();
  });
});

describe("detectionScript on this machine's /bin/sh", () => {
  let home: string | undefined;
  afterEach(() => {
    if (home) rmSync(home, { recursive: true, force: true });
    home = undefined;
  });

  it("finds executables in install folders and on PATH, not plain files or folders", () => {
    home = mkdtempSync(join(tmpdir(), "moshi-detect-"));
    const executable = (path: string): void => {
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, "#!/bin/sh\nexit 0\n");
      chmodSync(path, 0o755);
    };
    executable(join(home, ".local/bin/moshi-fake-gemini"));
    executable(join(home, ".nvm/versions/node/v22.1.0/bin/moshi-fake-qwen"));
    executable(join(home, "onpath/moshi-fake-goose"));
    writeFileSync(join(home, ".local/bin/moshi-fake-plain"), "not executable");
    mkdirSync(join(home, ".local/bin/moshi-fake-dir"));
    // No login shell: SHELL is empty, so the user's profile never runs in a test.
    const stdout = execFileSync("/bin/sh", ["-c", detectionScript, "sh", "moshi-fake-gemini", "moshi-fake-qwen", "moshi-fake-goose", "moshi-fake-plain", "moshi-fake-dir", "moshi-fake-none", "*"], {
      encoding: "utf8",
      env: { HOME: home, SHELL: "", PATH: `${join(home, "onpath")}:/usr/bin:/bin` },
    });
    expect(parseDetectionOutput(stdout)).toEqual(new Set(["moshi-fake-gemini", "moshi-fake-qwen", "moshi-fake-goose"]));
  });

  it("adds the PATH of the user's login shell, read between markers", () => {
    home = mkdtempSync(join(tmpdir(), "moshi-detect-"));
    mkdirSync(join(home, "shell"));
    symlinkSync("/bin/sh", join(home, "shell/sh"));
    mkdirSync(join(home, "profile-bin"));
    writeFileSync(join(home, "profile-bin/moshi-fake-kimi"), "#!/bin/sh\n");
    chmodSync(join(home, "profile-bin/moshi-fake-kimi"), 0o755);
    writeFileSync(join(home, ".profile"), `echo "a chatty profile"\nexport PATH="${join(home, "profile-bin")}:$PATH"\n`);
    const stdout = execFileSync("/bin/sh", ["-c", detectionScript, "sh", "moshi-fake-kimi"], {
      encoding: "utf8",
      env: { HOME: home, SHELL: join(home, "shell/sh"), PATH: "/usr/bin:/bin", ENV: "" },
    });
    expect(parseDetectionOutput(stdout)).toEqual(new Set(["moshi-fake-kimi"]));
  });
});
