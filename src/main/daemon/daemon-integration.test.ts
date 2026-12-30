// End to end: the real daemon bundle (built here from vite.daemon.config.ts) launched under plain
// Node by Moshi's launcher, in a private runtime directory. Kills the daemon with SIGKILL and
// checks that Moshi relaunches it and the terminal comes back from the history on disk.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DaemonManager } from "./daemon-manager";
import { DaemonClient } from "./daemon-client";
import { launchDaemon } from "./daemon-launcher";
import { daemonEndpointPaths } from "../../daemon/daemon-paths";
import { processIsGone } from "../../daemon/endpoint/daemon-pid-file";

async function until<T>(read: () => Promise<T> | T, done: (value: T) => boolean, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  let lastError: unknown;
  for (;;) {
    try {
      last = await read();
      lastError = undefined;
      if (done(last)) return last;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() > deadline) throw new Error(`Timed out; last value: ${JSON.stringify(last)}`, { cause: lastError });
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
}

describe.skipIf(process.platform === "win32")("daemon process with POSIX shells", { timeout: 60_000 }, () => {
  let root: string;
  let entryPath: string;
  let home: string;
  const managers: DaemonManager[] = [];

  function manager(runtimeDir: string, daemonVersion: string, extra: Partial<ConstructorParameters<typeof DaemonManager>[0]> = {}, shell = "/bin/sh", moreArgs: string[] = []): DaemonManager {
    const created = new DaemonManager({
      ...extra,
      runtimeDir,
      daemonVersion,
      entryPath,
      execPath: process.execPath,
      env: { ...process.env, HOME: home },
      extraArgs: ["--shell", shell, "--history-flush-ms", "100", ...moreArgs],
      reconnectDelaysMs: extra.reconnectDelaysMs ?? [50, 200],
    });
    managers.push(created);
    return created;
  }

  function launchArgs(runtimeDir: string) {
    return {
      entryPath,
      runtimeDir,
      execPath: process.execPath,
      env: { ...process.env, HOME: home },
      extraArgs: ["--shell", "/bin/sh", "--history-flush-ms", "100"],
    };
  }

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "zzd-int-"));
    home = join(root, "home");
    mkdirSync(home);
    // The bundle loads node-pty from a node_modules above it, as it does in app.asar.unpacked.
    symlinkSync(resolve("node_modules"), join(root, "node_modules"));
    const outDir = join(root, "bundle");
    await build({ configFile: resolve("vite.daemon.config.ts"), logLevel: "silent", build: { outDir, emptyOutDir: true } });
    entryPath = join(outDir, "daemon-entry.js");
    expect(existsSync(entryPath)).toBe(true);
  });

  afterAll(async () => {
    const daemonPids = readdirSync(root)
      .filter((name) => name.startsWith("rt"))
      .flatMap((dir) =>
        readdirSync(join(root, dir))
          .filter((name) => name.endsWith(".pid"))
          .map((name) => Number(JSON.parse(readFileSync(join(root, dir, name), "utf8")).pid)),
      );
    for (const created of managers) await created.shutdownDaemons({ killTerminals: true });
    // A daemon no manager reached (a test that failed before connecting one) is ended here.
    const end = (signal: NodeJS.Signals) => {
      for (const pid of daemonPids.filter((candidate) => !processIsGone(candidate))) {
        try {
          process.kill(pid, signal);
        } catch {
          // Gone meanwhile.
        }
      }
    };
    await until(() => daemonPids.every(processIsGone), Boolean, 3_000).catch(() => end("SIGTERM"));
    await until(() => daemonPids.every(processIsGone), Boolean, 10_000).catch(() => end("SIGKILL"));
    await until(() => daemonPids.every(processIsGone), Boolean);
    // Remove the link itself first, never what it points at.
    unlinkSync(join(root, "node_modules"));
    rmSync(root, { recursive: true, force: true });
  });

  it("runs sh, captures echo hi, and cold-restores the terminal after the daemon is killed", async () => {
    const runtimeDir = join(root, "rt1");
    const moshi = manager(runtimeDir, "0.0.1");
    await moshi.start();
    const terminal = await moshi.createTerminal({ id: "it1", cols: 80, rows: 24, cwd: home });
    expect(terminal).toMatchObject({ id: "it1", daemonVersion: "0.0.1", coldRestored: false });
    await moshi.request("sendText", { id: "it1", text: "echo hi\r" });
    const captured = await until(
      () => moshi.request("capture", { id: "it1" }),
      (value) => /^(?:\$ )?hi$/mu.test(value.text),
    );
    expect(captured.text).toContain("echo hi");

    const paths = daemonEndpointPaths(runtimeDir, "0.0.1");
    await until(() => readdirSync(join(paths.historyDir, "it1")), (files) => files.includes("output.log"));
    await new Promise((resolveWait) => setTimeout(resolveWait, 300));

    const before = await moshi.request("info", { id: "it1" });
    const reconnected = new Promise<void>((resolveReconnect) => moshi.onReconnected(resolveReconnect));
    const daemonPid = Number(JSON.parse(readFileSync(paths.pidPath, "utf8")).pid);
    process.kill(daemonPid, "SIGKILL");
    await until(() => processIsGone(daemonPid), Boolean);
    // The shell went with its daemon (its PTY closed).
    await until(() => processIsGone(before.pid), Boolean);

    await reconnected;
    const [restored] = await until(() => moshi.listTerminals(), (list) => list.length === 1);
    expect(restored).toMatchObject({ id: "it1", coldRestored: true });
    expect(restored.pid).not.toBe(before.pid);
    const text = (await moshi.request("capture", { id: "it1", historyLines: 100 })).text;
    expect(text).toContain("echo hi");
    expect(text).toMatch(/^(?:\$ )?hi$/mu);
    await moshi.request("sendText", { id: "it1", text: "echo back-$((1+1))\r" });
    await until(() => moshi.request("capture", { id: "it1" }), (value) => /^(?:\$ )?back-2$/mu.test(value.text));
  });

  it("resumes the Agent still running in a terminal when its daemon is killed, not one that had exited", async () => {
    const runtimeDir = join(root, "rt-resume");
    // A shell that only notes each line typed into it: no real Agent is ever started by the test.
    // It marks its prompts as Moshi's shell integration does (OSC 133;A).
    const typed = join(root, "typed.log");
    const notingShell = join(root, "noting-sh");
    writeFileSync(notingShell, [
      "#!/bin/sh",
      "prompt() { printf '\\033]133;A\\007$ '; }",
      "prompt",
      "while IFS= read -r line; do",
      `  case "$line" in agent-*) sleep "\${line#agent-}" & ;; *) printf '%s\\n' "$line" >> '${typed}' ;; esac`,
      "  prompt",
      "done",
      "",
    ].join("\n"), { mode: 0o755 });
    const moshi = manager(runtimeDir, "0.0.1", {}, notingShell);
    await moshi.start();
    const agentTerm = await moshi.createTerminal({ id: "agent", cols: 80, rows: 24, cwd: home });
    const exitedTerm = await moshi.createTerminal({ id: "exited", cols: 80, rows: 24, cwd: home });
    const table = () => execFileSync("ps", ["-A", "-o", "pid=,ppid=,command="], { encoding: "utf8" });
    const startStandIn = async (id: string, parentPid: number): Promise<number> => {
      await moshi.request("sendText", { id, text: "agent-600\r" });
      return until(() => {
        const line = table().split("\n").find((row) => new RegExp(`^\\s*\\d+\\s+${parentPid}\\s+sleep 600`, "u").test(row));
        return line ? Number(line.trim().split(/\s+/u)[0]) : 0;
      }, (pid) => pid > 0);
    };
    const killPid = (pid: number | undefined): void => {
      if (!pid) return;
      try { process.kill(pid, "SIGKILL"); } catch { /* already exited */ }
    };
    // Processes inside each terminal standing in for the Agents the terminals' shells started.
    let runningPid: number | undefined;
    let exitingPid: number | undefined;
    const sessionId = "bd3d8348-3362-4ee0-802e-ec44cfe628a3";
    try {
      runningPid = await startStandIn("agent", agentTerm.pid);
      exitingPid = await startStandIn("exited", exitedTerm.pid);
      for (const [id, pid] of [["agent", runningPid], ["exited", exitingPid]] as const) {
        // What moshi-pane sends for Claude Code's SessionStart in that terminal.
        await moshi.request("hookEvent", {
          id, agent: "claude", event: "SessionStart", detail: "", agentPid: pid,
          session: { sessionId, transcriptPath: join(home, "transcript.jsonl"), cwd: home, effort: "low", source: "startup" },
        });
      }
      const record = (id: string) => JSON.parse(readFileSync(join(home, ".moshi", "state", `moshi-${id}.resume.json`), "utf8")) as Record<string, unknown>;
      expect(record("agent")).toMatchObject({ agent: "claude", pid: runningPid, running: true, session: { id: sessionId, effort: "low" } });
      // One Agent exits on its own while its daemon runs: the daemon notices its process is gone.
      killPid(exitingPid);
      await until(() => record("exited"), (value) => value.running === false);

      const paths = daemonEndpointPaths(runtimeDir, "0.0.1");
      for (const id of ["agent", "exited"]) await until(() => readdirSync(join(paths.historyDir, id)), (files) => files.includes("output.log"));
      await new Promise((resolveWait) => setTimeout(resolveWait, 300));
      const reconnected = new Promise<void>((resolveReconnect) => moshi.onReconnected(resolveReconnect));
      const daemonPid = Number(JSON.parse(readFileSync(paths.pidPath, "utf8")).pid);
      process.kill(daemonPid, "SIGKILL");
      await until(() => processIsGone(daemonPid), Boolean);
      await reconnected;
      await until(() => moshi.listTerminals(), (list) => list.length === 2 && list.every((info) => info.coldRestored));

      // The restored terminal got the Agent's resume typed at its new shell, once.
      const lines = await until(() => readFileSync(typed, "utf8").split("\n").filter(Boolean), (all) => all.length > 0);
      expect(lines).toEqual([`claude --effort low --resume ${sessionId}`]);
      const events = () => readFileSync(paths.logPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { event: string; id?: string; result?: string });
      await until(events, (all) => all.some((entry) => entry.event === "agent-resume-typed"));
      expect(events().filter((entry) => entry.event === "agent-resume" || entry.event === "agent-resume-typed")).toEqual([
        expect.objectContaining({ event: "agent-resume", id: "agent" }),
        expect.objectContaining({ event: "agent-resume-typed", id: "agent", result: "sent" }),
      ]);
      expect(record("agent")).toMatchObject({ running: true, pid: 0, launchedAt: expect.any(Number) });
      expect(record("agent")).not.toHaveProperty("claim");
      expect(record("exited")).toMatchObject({ running: false });
    } finally {
      killPid(runningPid);
      killPid(exitingPid);
    }
  });

  it("restores only the running Antigravity root through moshi-pane after SIGKILL", async () => {
    const runtimeDir = join(root, "rt-agy");
    const paths = daemonEndpointPaths(runtimeDir, "0.0.1");
    const moshi = manager(runtimeDir, "0.0.1", {}, "/bin/bash", ["--agent-check-ms", "100"]);
    await moshi.start();
    writeFileSync(join(home, "agy"), readFileSync(resolve("tests/fixtures/agy-resume.sh")), { mode: 0o700 });
    const sessionId = "d576e891-51ed-44ea-a600-59309fcd4303";
    const launchId = "0123456789abcdef";
    const launch = { agent: "antigravity" as const, args: ["--model", "test"], env: {} };
    const command = 'export HOME="$PWD" PATH="$PWD:/usr/bin:/bin" PS1=\'\\[\\e]133;A\\a\\]agy-ready> \'; unset MOSHI_HOOK_ANY_PROCESS; exec /bin/bash --noprofile --norc -i';
    const launches = (id: string) => readFileSync(join(home, `${id}.launches`), "utf8").trim().split("\n");
    const state = (id: string, kind: string) => JSON.parse(readFileSync(join(home, ".moshi/state", `moshi-${id}.${kind}.json`), "utf8"));
    for (const id of ["agy-live", "agy-exited"]) {
      await moshi.createTerminal({ id, command, cwd: home, cols: 100, rows: 24 });
      await until(() => moshi.request("capture", { id }), (output) => output.text.includes("agy-ready>"));
      expect(await moshi.request("noteAgentLaunch", { id, launch, launchId })).toEqual({ noted: true });
      await moshi.request("sendText", { id, text: `env MOSHI_LAUNCH_ID=${launchId} agy --model test --prompt-interactive first\r` });
      await until(() => launches(id), (lines) => lines.length === 1);
      expect(state(id, "resume")).toMatchObject({ running: true, session: { id: sessionId }, launch });
      expect(state(id, "start").conversationId).toBe(sessionId);
      expect(state(id, "transcript").payload.conversationId).toBe(sessionId);
      expect(state(id, "stop").conversationId).toBe(sessionId);
      expect((await moshi.request("info", { id })).options["@moshi_seq"]).toBe("3");
      await until(() => readdirSync(join(paths.historyDir, id)), (files) => files.includes("output.log"));
    }
    await moshi.request("sendText", { id: "agy-exited", text: "exit\r" });
    await until(() => state("agy-exited", "resume"), (record) => record.running === false);
    const reconnected = new Promise<void>((done) => moshi.onReconnected(done));
    const pid = Number(JSON.parse(readFileSync(paths.pidPath, "utf8")).pid);
    process.kill(pid, "SIGKILL");
    await until(() => processIsGone(pid), Boolean);
    await reconnected;
    const restored = await until(() => moshi.request("info", { id: "agy-live" }), (info) => info.daemon?.resume?.state === "resumed");
    const identity = { agent: "antigravity", sessionId };
    expect(restored).toMatchObject({ coldRestored: true, daemon: { agentSession: identity, resume: { ...identity, state: "resumed" } } });
    const lines = await until(() => launches("agy-live"), (all) => all.length === 2);
    expect(lines[1]).toMatch(new RegExp(`^[0-9a-f]{16} --model test --resume ${sessionId}$`, "u"));
    expect(lines[1]).not.toContain(launchId);
    expect(state("agy-live", "resume")).toMatchObject({ running: true, session: { id: sessionId }, launch });
    expect(await moshi.request("info", { id: "agy-exited" })).toMatchObject({
      coldRestored: true, daemon: { resume: { state: "failed", reason: "The agent has already exited." } },
    });
    expect(launches("agy-exited")).toHaveLength(1);
  });

  it("does not resume an Agent that exited just before its daemon was killed", async () => {
    const runtimeDir = join(root, "rt-exited");
    // A shell that runs only `agent-<seconds>` (a stand-in Agent: sleep), marks its prompts and
    // command ends as Moshi's shell integration does, and only notes any other line.
    const typed = join(root, "typed-exited.log");
    const shell = join(root, "agent-sh");
    writeFileSync(shell, [
      "#!/bin/sh",
      "prompt() { printf '\\033]133;A\\007$ '; }",
      "prompt",
      "while IFS= read -r line; do",
      `  case "$line" in agent-*) sleep "\${line#agent-}"; printf 'agent-exited\\n\\033]133;D;0\\007' ;; *) printf '%s\\n' "$line" >> '${typed}' ;; esac`,
      "  prompt",
      "done",
      "",
    ].join("\n"), { mode: 0o755 });
    // Without the daemon's periodic check: only what the terminal shows can tell the Agent exited.
    const moshi = manager(runtimeDir, "0.0.1", { extraArgs: [] }, shell, ["--agent-check-ms", "600000"]);
    await moshi.start();
    const terminal = await moshi.createTerminal({ id: "quick", cols: 80, rows: 24, cwd: home });
    await moshi.request("sendText", { id: "quick", text: "agent-1\r" });
    const table = () => execFileSync("ps", ["-A", "-o", "pid=,ppid=,command="], { encoding: "utf8" });
    const agentPid = await until(() => {
      const line = table().split("\n").find((row) => new RegExp(`^\\s*\\d+\\s+${terminal.pid}\\s+sleep 1`, "u").test(row));
      return line ? Number(line.trim().split(/\s+/u)[0]) : 0;
    }, (pid) => pid > 0);
    await moshi.request("hookEvent", {
      id: "quick", agent: "claude", event: "SessionStart", detail: "", agentPid,
      session: { sessionId: "3c3c3c3c-0000-4000-8000-00000000000d", transcriptPath: join(home, "t.jsonl"), cwd: home, source: "startup" },
    });
    const record = () => JSON.parse(readFileSync(join(home, ".moshi", "state", "moshi-quick.resume.json"), "utf8")) as { running: boolean };
    expect(record().running).toBe(true);
    // The Agent exits; the daemon dies right after, long before any periodic check.
    await until(() => moshi.request("capture", { id: "quick" }), (value) => /agent-exited$/mu.test(value.text));
    const paths = daemonEndpointPaths(runtimeDir, "0.0.1");
    const reconnected = new Promise<void>((resolveReconnect) => moshi.onReconnected(resolveReconnect));
    process.kill(Number(JSON.parse(readFileSync(paths.pidPath, "utf8")).pid), "SIGKILL");
    expect(record().running).toBe(false);
    await reconnected;
    await until(() => moshi.listTerminals(), (list) => list.length === 1 && list[0].coldRestored);
    // Time for a resume to have been typed (the shell is ready within a second).
    await new Promise((resolveWait) => setTimeout(resolveWait, 1_500));
    expect(existsSync(typed) ? readFileSync(typed, "utf8") : "").toBe("");
    expect(readFileSync(paths.logPath, "utf8")).not.toContain('"agent-resume"');
  });

  it("adopts one daemon when two Moshi instances start together", async () => {
    const runtimeDir = join(root, "rt2");
    const first = manager(runtimeDir, "0.0.1");
    const second = manager(runtimeDir, "0.0.1");
    await Promise.all([first.start(), second.start()]);
    const created = await first.createTerminal({ id: "shared", cols: 80, rows: 24, cwd: home });
    const seen = await second.listTerminals();
    expect(seen.map((info) => info.id)).toEqual(["shared"]);
    expect(seen[0].pid).toBe(created.pid);
    const pids = readdirSync(runtimeDir).filter((name) => name.endsWith(".pid"));
    expect(pids).toHaveLength(1);
  });

  it("keeps using an old build's daemon while it runs terminals, then starts the new build's once it runs none", async () => {
    const runtimeDir = join(root, "rt3");
    const oldMoshi = manager(runtimeDir, "0.0.1");
    await oldMoshi.start();
    await oldMoshi.createTerminal({ id: "old-term", cols: 80, rows: 24, cwd: home });
    const oldPaths = daemonEndpointPaths(runtimeDir, "0.0.1");
    oldMoshi.stop();

    const newMoshi = manager(runtimeDir, "0.0.2");
    await newMoshi.start();
    // One daemon per protocol: the old build's takes new terminals too, and no second one starts.
    const next = await newMoshi.createTerminal({ id: "new-term", cols: 80, rows: 24, cwd: home });
    expect(next.daemonVersion).toBe("0.0.1");
    expect(existsSync(daemonEndpointPaths(runtimeDir, "0.0.2").pidPath)).toBe(false);
    expect((await newMoshi.listTerminals()).map((info) => [info.id, info.daemonVersion]).sort()).toEqual([
      ["new-term", "0.0.1"],
      ["old-term", "0.0.1"],
    ]);
    // Once it runs nothing, the next terminal starts the new build's daemon; the old one leaves.
    for (const id of ["old-term", "new-term"]) await newMoshi.request("sendText", { id, text: "exit\r" });
    await until(() => newMoshi.listTerminals(), (list) => list.length === 0);
    const fresh = await newMoshi.createTerminal({ id: "fresh", cols: 80, rows: 24, cwd: home });
    expect(fresh.daemonVersion).toBe("0.0.2");
    await until(() => existsSync(oldPaths.tokenPath), (exists) => !exists);
    expect((await newMoshi.listTerminals()).map((info) => [info.id, info.daemonVersion])).toEqual([["fresh", "0.0.2"]]);
  });

  it("never restores the terminals of an older daemon still running beside it, even one that recorded its start seconds late", async () => {
    const runtimeDir = join(root, "rt6");
    const oldMoshi = manager(runtimeDir, "0.0.1");
    await oldMoshi.start();
    await oldMoshi.createTerminal({ id: "busy", cols: 80, rows: 24, cwd: home });
    const oldPaths = daemonEndpointPaths(runtimeDir, "0.0.1");
    const metaPath = join(oldPaths.historyDir, "busy", "meta.json");
    await until(() => existsSync(metaPath), Boolean);
    oldMoshi.stop();
    // As the macOS daemon helper's first launch from a fresh copy: Node started 4.5 s after the
    // process did, and the daemon recorded that later time.
    const late = (value: number) => value + 4_500;
    const record = JSON.parse(readFileSync(oldPaths.pidPath, "utf8"));
    writeFileSync(oldPaths.pidPath, JSON.stringify({ ...record, startedAtMs: late(record.startedAtMs) }));
    const meta = JSON.parse(readFileSync(metaPath, "utf8"));
    writeFileSync(metaPath, JSON.stringify({ ...meta, ownerStartedAtMs: late(meta.ownerStartedAtMs) }));

    // A new build's daemon starting beside it (as every Moshi before one daemon per protocol did).
    await launchDaemon({ ...launchArgs(runtimeDir), daemonVersion: "0.0.2" });
    const newPaths = daemonEndpointPaths(runtimeDir, "0.0.2");
    const client = new DaemonClient({ socketPath: newPaths.socketPath, tokenPath: newPaths.tokenPath });
    await client.connect();
    try {
      await client.request("restoreOrphans");
      expect(await client.request("list")).toEqual([]);
      expect(readdirSync(join(oldPaths.historyDir, "busy")).filter((name) => name.endsWith(".claim"))).toEqual([]);
    } finally {
      client.disconnect();
    }
    expect((await manager(runtimeDir, "0.0.2").listTerminals()).map((info) => [info.id, info.daemonVersion])).toEqual([["busy", "0.0.1"]]);
  });

  it("restores the terminals of an older daemon running beside its own when that one dies, without restarting its own", async () => {
    const runtimeDir = join(root, "rt4");
    const oldMoshi = manager(runtimeDir, "0.0.1");
    await oldMoshi.start();
    await oldMoshi.createTerminal({ id: "orphan", cols: 80, rows: 24, cwd: home });
    await oldMoshi.request("sendText", { id: "orphan", text: "echo orphan-$((20+1))\r" });
    await until(() => oldMoshi.request("capture", { id: "orphan" }), (value) => /^(?:\$ )?orphan-21$/mu.test(value.text));
    const oldPaths = daemonEndpointPaths(runtimeDir, "0.0.1");
    await until(() => readdirSync(join(oldPaths.historyDir, "orphan")), (files) => files.includes("output.log"));
    await new Promise((resolveWait) => setTimeout(resolveWait, 300));
    oldMoshi.stop();
    // Its own build's daemon runs beside the older one (started by a Moshi before one daemon per protocol).
    await launchDaemon({ ...launchArgs(runtimeDir), daemonVersion: "0.0.2" });

    const newMoshi = manager(runtimeDir, "0.0.2", { discoveryRefreshMs: 200, orphanRestoreDelaysMs: [100, 500, 1_500] });
    await newMoshi.start();
    expect((await newMoshi.listTerminals()).map((info) => [info.id, info.daemonVersion])).toEqual([["orphan", "0.0.1"]]);
    const newPid = Number(JSON.parse(readFileSync(daemonEndpointPaths(runtimeDir, "0.0.2").pidPath, "utf8")).pid);
    const oldPid = Number(JSON.parse(readFileSync(oldPaths.pidPath, "utf8")).pid);
    process.kill(oldPid, "SIGKILL");
    await until(() => processIsGone(oldPid), Boolean);

    const [adopted] = await until(
      () => newMoshi.listTerminals(),
      (list) => list.length === 1 && list[0].daemonVersion === "0.0.2",
    );
    expect(adopted).toMatchObject({ id: "orphan", coldRestored: true });
    expect((await newMoshi.request("capture", { id: "orphan", historyLines: 100 })).text).toMatch(/^(?:\$ )?orphan-21$/mu);
    expect(processIsGone(newPid)).toBe(false);
    expect(Number(JSON.parse(readFileSync(daemonEndpointPaths(runtimeDir, "0.0.2").pidPath, "utf8")).pid)).toBe(newPid);
  });

  it("finds another build's daemon that starts after the first look", async () => {
    const runtimeDir = join(root, "rt5");
    const moshi = manager(runtimeDir, "0.0.2", { discoveryRefreshMs: 200 });
    await moshi.start();
    expect(await moshi.listTerminals()).toEqual([]);
    // Start a daemon alongside the first, as builds before one daemon per protocol did.
    await launchDaemon({ ...launchArgs(runtimeDir), daemonVersion: "0.0.3" });
    const { socketPath, tokenPath } = daemonEndpointPaths(runtimeDir, "0.0.3");
    const later = new DaemonClient({ socketPath, tokenPath });
    await later.connect();
    try {
      await later.request("create", { id: "later-term", cols: 80, rows: 24, cwd: home });
    } finally {
      later.disconnect();
    }
    const seen = await until(() => moshi.listTerminals(), (list) => list.length === 1);
    expect(seen.map((info) => [info.id, info.daemonVersion])).toEqual([["later-term", "0.0.3"]]);
    expect(moshi.ownPaths.daemonVersion).toBe("0.0.2");
  });

  it("reconnects to a newer daemon after its own daemon retires", async () => {
    const runtimeDir = join(root, "rt-upgrade");
    // Let the foreground list request drive reconnect once the new daemon is ready.
    const oldMoshi = manager(runtimeDir, "0.0.2", { reconnectDelaysMs: [60_000] });
    await oldMoshi.start();
    const oldPaths = daemonEndpointPaths(runtimeDir, "0.0.2");
    const oldPid = Number(JSON.parse(readFileSync(oldPaths.pidPath, "utf8")).pid);

    const newMoshi = manager(runtimeDir, "0.0.3");
    await newMoshi.start();
    await until(() => processIsGone(oldPid), Boolean);

    const listed = await until(() => oldMoshi.listTerminals(), () => oldMoshi.ownPaths.daemonVersion === "0.0.3");
    expect(listed).toEqual([]);
    expect(await oldMoshi.createTerminal({ id: "after-upgrade", cols: 80, rows: 24, cwd: home })).toMatchObject({
      daemonVersion: "0.0.3",
    });
    expect((await newMoshi.listTerminals()).map(({ id }) => id)).toEqual(["after-upgrade"]);
    expect(existsSync(oldPaths.pidPath)).toBe(false);
  });
});
