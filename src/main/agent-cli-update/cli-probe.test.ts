import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import type { RemoteCommandRunner, RemoteCommandResult } from "../remote";
import { AgentCliProbeService } from "./cli-probe";

const host = { id: "host-a", displayName: "host-a" } as HostRecord;
const BEGIN = "__MOSHI_CLI_PROBE_BEGIN__";
const END = "__MOSHI_CLI_PROBE_END__";
const connectionKey = "ssh:a:1";
const clockStart = new Date(0).toISOString();
const path = "/fake/bin:/usr/bin:/bin";
const isPosix = process.platform !== "win32";

function text64(text: string): string {
  return Buffer.from(text).toString("base64");
}

function frame(token: string, rows: readonly string[]): RemoteCommandResult {
  return { exitCode: 0, stdout: [BEGIN, token, ...rows, END, token, ""].join("\n"), stderr: "" };
}

function discoveryLine(command: string, programPath: string, realPath: string | null, stamp: string | null): string {
  return ["cli", command, text64(programPath), text64(realPath ?? ""), stamp ?? ""].join("\t");
}

function versionLine(agent: string, output: string, status = 0, timedOut = false): string {
  return [agent, status, Number(timedOut), text64(output)].join("\t");
}

function isDiscovery(argv: readonly string[]): boolean {
  return argv[2].includes("for command do");
}

function setup(now?: () => number) {
  const run = vi.fn<RemoteCommandRunner["run"]>();
  const service = new AgentCliProbeService({ runner: { run }, now });
  return { service, run };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

describe("AgentCliProbeService", () => {
  it("uses one discovery trip and one aggregated version trip, skipping requested agents", async () => {
    const { run, service } = setup(() => 0);
    const cli = "/fake/bin with spaces/codex";
    run.mockImplementationOnce(async (_host, argv) => {
      expect(argv.slice(5)).toEqual(["codex", "cursor-agent"]);
      const good = frame(argv[4], [
        "path\t" + text64(path),
        discoveryLine("codex", cli, "/fake/pkg/codex", "2:42:8"),
        discoveryLine("cursor-agent", "/fake/cursor-agent", null, null),
        discoveryLine("claude", "/fake/claude", "/fake/claude", "1:2:3"),
      ]);
      good.stdout = frame("startup-noise", [discoveryLine("codex", "/bad/path", "/bad/path", "2:42:8")]).stdout
        + good.stdout + discoveryLine("codex", "/ignored/path", null, null);
      return good;
    }).mockImplementationOnce(async (_host, argv) => {
      expect(argv.slice(5)).toEqual([path, cli, "/fake/cursor-agent"]);
      expect(argv[2]).toContain("'--disable-auto-update' '--version'");
      return frame(argv[4], [
        versionLine("codex", "codex-cli 0.126.0"),
        versionLine("cursor", "Cursor Agent 2026.02.03-41ac335"),
      ]);
    });
    const result = await service.probeHost(host, connectionKey, {
      agents: ["codex", "claude", "cursor"], skipAgents: new Set(["claude"]),
    });
    expect(result).toMatchObject({ hostId: host.id, connectionKey, probedAt: clockStart, discovered: [
      { agent: "codex", command: "codex", programPath: cli, realPath: "/fake/pkg/codex",
        canonicalTarget: "/fake/pkg/codex", stamp: "2:42:8", installId: expect.any(String), installedVersion: "0.126.0" },
      { agent: "cursor", programPath: "/fake/cursor-agent", realPath: null, stamp: null, installedVersion: "2026.02.03" },
    ] });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("skips version reads on unchanged fingerprints, rechecks selected CLIs and scopes cache by connection", async () => {
    const { run, service } = setup();
    let stamp = "1:2:3";
    let reads = 0;
    run.mockImplementation(async (_host, argv) => {
      if (isDiscovery(argv)) return frame(argv[4], [
        "path\t" + text64(path),
        discoveryLine("codex", "/x/codex", "/x/codex", stamp),
      ]);
      reads++;
      return frame(argv[4], [versionLine("codex", "0.126." + reads)]);
    });
    const probe = (key = connectionKey, recheck = false) => service.probeHost(host, key, {
      agents: ["codex"], recheckVersions: new Set(recheck ? ["codex"] : []),
    });
    expect((await probe()).discovered[0].installedVersion).toBe("0.126.1");
    expect((await probe()).discovered[0].installedVersion).toBe("0.126.1");
    expect(run).toHaveBeenCalledTimes(3);
    expect((await probe("ssh:a:changed")).discovered[0].installedVersion).toBe("0.126.2");
    expect((await probe(connectionKey, true)).discovered[0].installedVersion).toBe("0.126.3");
    stamp = "1:2:4";
    expect((await probe()).discovered[0].installedVersion).toBe("0.126.4");
    expect(run).toHaveBeenCalledTimes(9);
  });

  it("never reuses a successful version without a fingerprint", async () => {
    const { run, service } = setup();
    run.mockImplementation(async (_host, args) => isDiscovery(args)
      ? frame(args[4], ["path\t" + text64(path), discoveryLine("grok", "/x/grok", null, null)])
      : frame(args[4], [versionLine("grok", "1.0.0")]));
    await service.probeHost(host, connectionKey);
    await service.probeHost(host, connectionKey);
    expect(run).toHaveBeenCalledTimes(4);
  });

  it("backs off unsuccessful version reads for ten minutes and supports a forced recheck", async () => {
    let clock = 0;
    const { run, service } = setup(() => clock);
    let reads = 0;
    run.mockImplementation(async (_host, args) => {
      if (isDiscovery(args)) return frame(args[4], [
        "path\t" + text64(path), discoveryLine("grok", "/x/grok", "/x/grok", "1:2:3"),
      ]);
      reads++;
      if (reads === 1) return frame(args[4], [versionLine("grok", "grok 1.0.0", 124, true)]);
      if (reads === 2) return frame(args[4], [versionLine("grok", "grok 1.0.0", 2)]);
      return frame(args[4], [versionLine("grok", "grok 1.0.1")]);
    });
    const failed = { agent: "grok", installedVersion: null, versionReadFailed: true };
    expect((await service.probeHost(host, connectionKey)).discovered).toMatchObject([failed]);
    clock = 1000;
    expect((await service.probeHost(host, connectionKey)).discovered).toMatchObject([failed]);
    expect(reads).toBe(1);
    expect((await service.probeHost(host, connectionKey, { recheckVersions: new Set(["grok"]) })).discovered)
      .toMatchObject([failed]);
    clock += 10 * 60_000 - 1;
    await service.probeHost(host, connectionKey);
    expect(reads).toBe(2);
    clock++;
    expect((await service.probeHost(host, connectionKey)).discovered).toMatchObject([{ installedVersion: "1.0.1" }]);
    expect(reads).toBe(3);
  });

  it("invalidates every alias of a canonical target and leaves other cached targets available", async () => {
    const { run, service } = setup();
    const pkg = "/opt/global/node_modules/@opencode/cli";
    const cli = "/x/opencode";
    const cli2 = "/x/opencode2";
    const grok = "/x/grok";
    run.mockImplementation(async (_host, argv) => {
      if (isDiscovery(argv)) return frame(argv[4], [
        "path\t" + text64(path), discoveryLine("opencode", cli, pkg + "/one", "1:1:1"),
        discoveryLine("opencode2", cli2, pkg + "/two", "1:1:2"),
        discoveryLine("grok", grok, grok, "1:1:3"),
      ]);
      const agents = new Map([[cli, "opencode"], [cli2, "opencode2"], [grok, "grok"]]);
      return frame(argv[4], argv.slice(6).map((name) => versionLine(agents.get(name)!, "2.0.0")));
    });
    await service.probeHost(host, connectionKey);
    service.invalidateVersionCache(connectionKey, pkg);
    await service.probeHost(host, connectionKey);
    expect(run.mock.calls[3][1].slice(6)).toEqual([cli, cli2]);
    service.forgetHost(connectionKey);
    await service.probeHost(host, connectionKey);
    expect(run.mock.calls[5][1].slice(6)).toEqual([cli, cli2, grok]);
  });

  it("does not let a read in flight repopulate an invalidated connection", async () => {
    const { run, service } = setup();
    const pending = deferred<RemoteCommandResult>();
    const started = deferred<string>();
    let reads = 0;
    run.mockImplementation(async (_host, argv) => {
      if (isDiscovery(argv)) return frame(argv[4], [
        "path\t" + text64(path), discoveryLine("grok", "/x/grok", "/x/grok", "1:1:1"),
      ]);
      if (++reads === 1) {
        started.resolve(argv[4]);
        return pending.promise;
      }
      return frame(argv[4], [versionLine("grok", "2.0.0")]);
    });
    const first = service.probeHost(host, connectionKey);
    const token = await started.promise;
    service.invalidateVersionCache(connectionKey, "/x/grok");
    pending.resolve(frame(token, [versionLine("grok", "1.0.0")]));
    await first;
    expect((await service.probeHost(host, connectionKey)).discovered).toMatchObject([{ installedVersion: "2.0.0" }]);
    expect(reads).toBe(2);
  });

  it("reports incomplete transport output and does not cache missing rows", async () => {
    const { run, service } = setup();
    run.mockResolvedValueOnce({ exitCode: 0, stdout: BEGIN + "\nwrong marker", stderr: "" });
    expect(await service.probeHost(host, connectionKey)).toMatchObject({ discovered: [], error: expect.any(String) });
    let reads = 0;
    run.mockImplementation(async (_host, argv) => {
      if (isDiscovery(argv)) return frame(argv[4], [
        "path\t" + text64(path), discoveryLine("grok", "/x/grok", "/x/grok", "1:1:1"),
      ]);
      return frame(argv[4], ++reads === 1 ? [] : [versionLine("grok", "2.0.0")]);
    });
    expect(await service.probeHost(host, connectionKey)).toMatchObject({
      discovered: [{ installedVersion: null, versionReadFailed: true }], error: expect.any(String),
    });
    expect((await service.probeHost(host, connectionKey)).discovered).toMatchObject([{ installedVersion: "2.0.0" }]);
  });

  it("uses the local runner only for local probes and skips local Windows", async () => {
    const local = vi.fn<RemoteCommandRunner["run"]>(async (_host, argv) => frame(argv[4], ["path\t" + text64(path)]));
    const remote = vi.fn<RemoteCommandRunner["run"]>(async (_host, argv) => frame(argv[4], ["path\t" + text64(path)]));
    const options = { runner: { run: remote }, localRunner: { run: local }, now: () => 0 };
    const win = new AgentCliProbeService({ ...options, platform: "win32" });
    expect(await win.probeHost(host, connectionKey, { isLocal: true })).toEqual({
      hostId: host.id, connectionKey, probedAt: clockStart, discovered: [],
    });
    await win.probeHost(host, connectionKey);
    expect(remote).toHaveBeenCalledOnce();
    expect(local).not.toHaveBeenCalled();
    const mac = new AgentCliProbeService({ ...options, platform: "darwin" });
    await mac.probeHost(host, connectionKey, { isLocal: true });
    expect(local).toHaveBeenCalledOnce();
  });
});

describe.skipIf(!isPosix)("POSIX probe scripts", process.platform === "darwin" ? { timeout: 15_000 } : {}, () => {
  let temp: string | undefined;

  afterEach(() => {
    if (temp) rmSync(temp, { recursive: true, force: true });
    temp = undefined;
  });

  function executable(path: string, script: string): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "#!/bin/sh\n" + script + "\n", { mode: 0o755 });
  }

  function fixture(versionPath?: string) {
    const home = (temp = realpathSync(mkdtempSync(join(tmpdir(), "moshi-cli-probe-"))));
    const login = join(home, "login 'quoted path'\nsecond line");
    const parentPath = join(home, "parentPath");
    const shell = join(home, "shell/sh");
    const outputs: string[] = [];
    executable(shell, [
      "printf 'profile noise\\n__MOSHI_CLI_PROBE_BEGIN__\\nbogus token\\n__MOSHI_CLI_PROBE_END__\\n'",
      'PATH="$PROBE_LOGIN_PATH" exec /bin/sh -c "$2"',
    ].join("\n"));
    const run = vi.fn<RemoteCommandRunner["run"]>(async (_host, argv, options) => {
      const args = versionPath && !isDiscovery(argv) ? [...argv.slice(0, 5), join(home, versionPath), ...argv.slice(6)] : argv;
      const stdout = execFileSync("/bin/sh", args.slice(1), {
        cwd: home,
        encoding: "utf8",
        timeout: options?.timeoutMs,
        env: { ...process.env, HOME: home, SHELL: shell, PATH: parentPath + ":/usr/bin:/bin", PROBE_LOGIN_PATH: login },
      });
      outputs.push(stdout);
      return { exitCode: 0, stdout, stderr: "" };
    });
    return { home, login, parentPath, run, outputs, service: new AgentCliProbeService({ runner: { run } }) };
  }

  const hasPython = isPosix && spawnSync("python3", ["-c", "import os,sys"], { stdio: "ignore" }).status === 0;

  it.skipIf(!hasPython)("prefers login PATH, preserves quoting and newlines, and probes the symlink target with Python", async () => {
    const { home, login, parentPath, service, run } = fixture();
    const program = join(login, "claude");
    const target = join(home, "native install", "actual claude\n");
    executable(target, 'test "$1" = --version && test "$DISABLE_AUTOUPDATER" = 1 && probe-test-runtime');
    executable(join(login, "probe-test-runtime"), "printf 'Claude Code 2.0.3\\n' >&2");
    executable(join(parentPath, "claude"), "printf 'wrong copy 9.9.9\\n'");
    symlinkSync(target, program);
    const data = statSync(target, { bigint: true });
    const result = await service.probeHost(host, connectionKey, { agents: ["claude"] });
    expect(result.error).toBeUndefined();
    expect(result.discovered).toMatchObject([{
      programPath: program, realPath: target, stamp: [data.mtimeNs, data.size, data.ino].join(":"),
      installedVersion: "2.0.3",
    }]);
    await service.probeHost(host, connectionKey, { agents: ["claude"] });
    expect(run).toHaveBeenCalledTimes(3);
  });

  it.each(["bsd", "gnu"] as const)("uses the %s stat branch with missing Python", async (statKind) => {
    const { home, login, service } = fixture();
    const program = join(home, ".nvm/versions/node/v22/bin/grok");
    const target = join(home, "native path", "grok\n");
    executable(target, 'test "$GROK_DISABLE_AUTOUPDATER" = 1 && printf "grok 1.2.3\\n"');
    mkdirSync(dirname(program), { recursive: true });
    symlinkSync(target, program);
    executable(join(login, "python3"), "exit 127");
    executable(join(login, "readlink"), 'test "$1" = -f && printf "%s\\n" "$HOME/native path/grok\n"');
    executable(join(login, "stat"), statKind === "bsd"
      ? 'test "$1" = -Lf && test "$2" = "%m:%z:%i" && printf "10:20:30\\n"'
      : 'if [ "$1" = -Lf ]; then printf "non-fingerprint stdout\\n"; exit 1; fi\n'
        + 'test "$1" = -Lc && test "$2" = "%Y:%s:%i" && printf "11:21:31\\n"');
    const result = await service.probeHost(host, connectionKey, { agents: ["grok"] });
    expect(result.error).toBeUndefined();
    expect(result.discovered).toMatchObject([{
      programPath: program, realPath: target, stamp: statKind === "bsd" ? "10:20:30" : "11:21:31",
      installedVersion: "1.2.3",
    }]);
  });

  it("uses null metadata when realpath and both stat formats are unavailable", async () => {
    const { login, service } = fixture();
    executable(join(login, "codebuddy"), "printf 'codebuddy 1.2.3\\n'");
    for (const tool of ["python3", "readlink", "stat"]) executable(join(login, tool), "exit 1");
    const result = await service.probeHost(host, connectionKey, { agents: ["codebuddy"] });
    expect(result.discovered).toMatchObject([{
      programPath: join(login, "codebuddy"), realPath: null, stamp: null, installedVersion: "1.2.3",
    }]);
  });

  it.each(["timeout", "gtimeout", "perl", "direct"] as const)("falls back to %s when Python is unavailable", async (capability) => {
    const { home, login, service, outputs } = fixture("tools");
    const tools = join(home, "tools");
    mkdirSync(tools);
    for (const name of ["env", "head", "base64", "tr"]) symlinkSync("/usr/bin/" + name, join(tools, name));
    if (capability !== "direct") {
      executable(join(tools, capability), capability === "perl"
        ? 'test "$1" = -e || exit 2\ncase "$2" in "alarm 8;"*) exit 142;; *) exit 3;; esac'
        : 'test "$1 $2 $3" = "-k 1 8" && exit 124\nexit 3');
    }
    executable(join(login, "codebuddy"), "printf 'codebuddy 1.2.3\\n'");
    const result = await service.probeHost(host, connectionKey, { agents: ["codebuddy"] });
    if (capability === "direct") {
      expect(result.discovered).toMatchObject([{ installedVersion: "1.2.3" }]);
    } else {
      expect(result.discovered).toMatchObject([{ installedVersion: null, versionReadFailed: true }]);
      expect(outputs[1]).toContain(versionLine("codebuddy", "", capability === "perl" ? 142 : 124, true));
    }
  });

  it.skipIf(!hasPython)("marks timed-out versions and continues the same SSH batch", async () => {
    const { login, service, outputs } = fixture();
    executable(join(login, "grok"), "exec /bin/sleep 30");
    executable(join(login, "codebuddy"), "printf 'codebuddy 1.2.3\\n'");
    const result = await service.probeHost(host, connectionKey, { agents: ["grok", "codebuddy"] });
    expect(result.error).toBeUndefined();
    expect(result.discovered).toMatchObject([
      { agent: "grok", installedVersion: null, versionReadFailed: true },
      { agent: "codebuddy", installedVersion: "1.2.3" },
    ]);
    expect(outputs[1]).toContain(versionLine("grok", "", 124, true));
  }, 14_000);

  it("returns the resolved login searchPath and probes Copilot without --no-auto-update so cached versions are detected", async () => {
    const { home, login, service } = fixture();
    const versionFile = join(home, "copilot-cached-version");
    writeFileSync(versionFile, "1.5.0", "utf8");
    executable(
      join(login, "copilot"),
      `for arg do if [ "$arg" = "--no-auto-update" ]; then printf "copilot 0.0.1\\n"; exit 0; fi; done; printf "copilot %s\\n" "$(cat ${JSON.stringify(versionFile)})"`,
    );
    const result = await service.probeHost(host, connectionKey, { agents: ["copilot"] });
    expect(result.error).toBeUndefined();
    expect(result.searchPath).toContain(login);
    expect(result.discovered).toMatchObject([{ agent: "copilot", installedVersion: "1.5.0" }]);

    // Even when the launcher stamp is unchanged, updatesOutsideLauncher CLIs re-probe effective version.
    writeFileSync(versionFile, "1.6.0", "utf8");
    const updated = await service.probeHost(host, connectionKey, { agents: ["copilot"] });
    expect(updated.discovered).toMatchObject([{ agent: "copilot", installedVersion: "1.6.0" }]);
  });
});
