import { tmpdir, userInfo } from "node:os";
// End to end on this Mac: a real daemon (bundled here from vite.daemon.config.ts) launched by
// DaemonManager in a private runtime directory, driven through DaemonBackend and the PTY adapter
// the way the desktop terminal and the Bot use them. Nothing touches the user's tmux or home.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import { processIsGone } from "../../daemon/endpoint/daemon-pid-file";
import { DaemonManager } from "../daemon/daemon-manager";
import { openDaemonPty } from "../terminal/daemon-pty";
import { DaemonBackend } from "./DaemonBackend";

async function until<T>(read: () => Promise<T> | T, done: (value: T) => boolean, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  for (;;) {
    try {
      last = await read();
      if (done(last)) return last;
    } catch {
      // Not ready yet.
    }
    if (Date.now() > deadline) throw new Error(`Timed out; last value: ${JSON.stringify(last)}`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
}

const local = { id: "local", address: "127.0.0.1", sshPort: 22, username: userInfo().username, displayName: "Mac" } as HostRecord;

describe("DaemonBackend with a real daemon", { timeout: 60_000 }, () => {
  let root: string;
  let home: string;
  let manager: DaemonManager;

  beforeAll(async () => {
    // Short paths: the daemon's socket lives under the runtime directory.
    root = mkdtempSync(join(tmpdir(), "zzc-"));
    home = join(root, "home");
    mkdirSync(home);
    symlinkSync(resolve("node_modules"), join(root, "node_modules"));
    const outDir = join(root, "bundle");
    await build({ configFile: resolve("vite.daemon.config.ts"), logLevel: "silent", build: { outDir, emptyOutDir: true } });
    const entryPath = join(outDir, "daemon-entry.js");
    expect(existsSync(entryPath)).toBe(true);
    manager = new DaemonManager({
      runtimeDir: join(root, "rt"),
      daemonVersion: "0.0.1",
      entryPath,
      execPath: process.execPath,
      env: { ...process.env, HOME: home, SHELL: "/bin/sh" },
      extraArgs: ["--shell", "/bin/sh", "--history-flush-ms", "100"],
    });
  });

  afterAll(async () => {
    const runtimeDir = join(root, "rt");
    const pids = existsSync(runtimeDir)
      ? readdirSync(runtimeDir).filter((name) => name.endsWith(".pid"))
        .map((name) => Number(JSON.parse(readFileSync(join(runtimeDir, name), "utf8")).pid))
      : [];
    await manager.shutdownDaemons({ killTerminals: true });
    await until(() => pids.every(processIsGone), Boolean);
    unlinkSync(join(root, "node_modules"));
    rmSync(root, { recursive: true, force: true });
  });

  it("creates a session, shows it in a terminal, runs echo hi, captures, lists, refuses a fill at the shell, and ends it", async () => {
    const backend = new DaemonBackend(manager, { gitRoot: async () => undefined });
    const created = await backend.createSession(local, { hostId: "local", name: "it-work", cwd: home });
    expect(created).toMatchObject({ name: "it-work", backend: "moshi", windows: 1 });

    const id = await backend.terminalId(local, "it-work");
    expect(backend.isTerminalId(id)).toBe(true);
    const pty = await openDaemonPty(manager, id, 100, 30);
    let screen = "";
    pty.onData((data) => {
      screen += data;
    });
    pty.write("echo hi\r");
    const captured = await until(() => backend.capture(local, id, { lines: 50 }), (text) => /^hi$/mu.test(text));
    expect(captured).toContain("echo hi");
    await until(() => screen, (text) => /\bhi\b/u.test(text));

    expect((await backend.listSessions(local)).map((session) => session.name)).toEqual(["it-work"]);
    const panes = await until(() => backend.panes(local), (list) => /^(?:sh|bash|zsh)$/u.test(list[0]?.currentCommand ?? ""));
    expect(panes[0]).toMatchObject({ paneId: id, sessionName: "it-work", seq: 0 });
    expect(backend.resolveTarget(panes, "it-work")?.paneId).toBe(id);
    expect(await backend.currentProjectPath(local, "it-work")).toMatchObject({ cwd: expect.stringContaining("home") });
    expect(await backend.captureHistory(local, "it-work")).toContain("echo hi");

    // The real daemon-side check: text meant for an Agent never goes into a plain shell.
    expect(await backend.sendText(local, id, "rm -rf /", 0)).toBe("shell");
    expect(await backend.capture(local, id)).not.toContain("rm -rf");

    pty.kill();
    // Detaching leaves the terminal running.
    expect((await backend.listSessions(local)).map((session) => session.name)).toEqual(["it-work"]);
    await backend.killSession(local, "it-work");
    await until(() => backend.listSessions(local), (list) => list.length === 0);
  });
});
