// The daemon server in this process with real PTYs (/bin/sh with a private HOME), driven through
// Moshi's client over its unix sockets.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonServer } from "./daemon-server";
import { DaemonClient } from "../../main/daemon/daemon-client";
import { daemonEndpointPaths } from "../daemon-paths";
import type { DaemonEvent, TerminalInfo } from "../protocol/daemon-protocol";
import type { SpawnPty } from "../session/session";
import { historySessionDir } from "../history/terminal-history-files";
import { parseElapsed } from "../history/history-owner";
import { processIsGone, publishDaemonPidFileReplacingDead } from "../endpoint/daemon-pid-file";

const pty = createRequire(import.meta.url)("node-pty") as typeof import("node-pty");
const spawnPty: SpawnPty = (file, args, options) => pty.spawn(file, args, options);

async function until<T>(read: () => Promise<T> | T, done: (value: T) => boolean, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`Timed out; last value: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
}

describe.skipIf(process.platform === "win32")("DaemonServer with Unix sockets and POSIX shells", () => {
  let dir: string;
  let home: string;
  let server: DaemonServer;
  let client: DaemonClient;
  let events: DaemonEvent[];

  async function start(extra: Partial<ConstructorParameters<typeof DaemonServer>[0]> = {}): Promise<void> {
    const paths = daemonEndpointPaths(dir, "test");
    server = new DaemonServer({
      socketPath: paths.socketPath,
      tokenPath: paths.tokenPath,
      historyDir: paths.historyDir,
      historyFlushIntervalMs: 50,
      spawnPty,
      shell: "/bin/sh",
      homeDir: home,
      ...extra,
    });
    await server.start();
    client = new DaemonClient({ socketPath: paths.socketPath, tokenPath: paths.tokenPath });
    await client.connect();
    events = [];
    client.onEvent((event) => events.push(event));
  }

  async function create(id?: string): Promise<TerminalInfo> {
    return client.request("create", { ...(id ? { id } : {}), cols: 80, rows: 24, cwd: home, env: { HOME: home, PS1: "$ " } });
  }

  async function screen(id: string): Promise<string> {
    return (await client.request("capture", { id, historyLines: 200 })).text;
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "zzd-srv-"));
    home = mkdtempSync(join(tmpdir(), "zzd-home-"));
  });

  afterEach(async () => {
    client?.disconnect();
    await server?.stop("shutdown", true);
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  it("returns stale notification receipts for the original Node lineage without touching the replacement", async () => {
    const { socketPath, tokenPath } = daemonEndpointPaths(dir, "test");
    server = new DaemonServer({ socketPath, tokenPath, spawnPty, shell: "/bin/sh", homeDir: home });
    const id = "work";
    const create = () => server.host.create({ id, cols: 80, rows: 24, cwd: home, env: { HOME: home } });
    // Drive the real server dispatcher without binding a filesystem socket.
    const socket = new Socket();
    const writes = vi.spyOn(socket, "write").mockReturnValue(true);
    try {
      const original = create();
      const { lineageId, generation } = original.identity;
      const pid = original.pid;
      server.host.kill(id);
      await until(() => server.host.find(id), (session) => !session);
      const replacement = create();
      const input = vi.spyOn(replacement, "write");
      const resize = vi.spyOn(replacement, "resize");
      for (const [type, expectedPid] of [["write", pid], ["resize", undefined]] as const) {
        const notificationId = "notify_" + type;
        await server["handleRequest"](socket, "viewer", { id: notificationId, type, payload: {
          id, data: "unsafe\r", rows: 36, cols: 100, expectedGeneration: generation, expectedLineageId: lineageId,
          ...(expectedPid === undefined ? {} : { expectedPid }),
        } });
        expect(JSON.parse(String(writes.mock.calls.at(-1)![0]))).toMatchObject({
          event: "inputInterrupted", sessionId: id, notificationId, terminal: { id, lineageId, generation, pid: expectedPid ?? 0 },
        });
      }
      expect(writes).toHaveBeenCalledTimes(2);
      expect(input).not.toHaveBeenCalled();
      expect(resize).not.toHaveBeenCalled();
    } finally {
      socket.destroy();
      await server.host.endProcessesKeepingHistory(50, 500);
      server.host.disposeAll();
    }
  });

  it("broadcasts program status and hook options to an unattached control client", async () => {
    await start();
    await create("status-push");
    await client.request("sendText", { id: "status-push", text: "printf '\\033]7501;state=working:app=antigravity\\007'\r" });
    await until(() => events, (all) => all.some((event) => event.event === "programStatus" && event.programStatus?.state === "working"));
    await client.request("hookEvent", { id: "status-push", agent: "antigravity", event: "PreInvocation", detail: "" });
    await until(() => events, (all) => all.some((event) => event.event === "options" && event.options["@moshi_state"] === "working"));
    await client.request("sendText", { id: "status-push", text: "printf '\\033]7501;state=blocked:kind=permission:app=antigravity\\007'\r" });
    await until(() => events, (all) => all.some((event) => event.event === "programStatus" && event.programStatus?.kind === "permission"));
    expect(events.some((event) => event.event === "data")).toBe(false);
  });

  it("runs a shell, captures its screen and gives it MOSHI_PANE and MOSHI_DAEMON", async () => {
    await start();
    const terminal = await create("t1");
    expect(terminal).toMatchObject({ id: "t1", cols: 80, rows: 24, coldRestored: false });
    await client.request("sendText", { id: "t1", text: "echo hi; echo pane=$MOSHI_PANE; echo daemon=$MOSHI_DAEMON\r" });
    const text = await until(() => screen("t1"), (value) => value.includes("daemon=/"));
    expect(text).toMatch(/(?:^|\$ )hi$/mu);
    expect(text).toContain("pane=t1");
    expect(text).toContain(`daemon=${daemonEndpointPaths(dir, "test").socketPath}`);
    expect((await client.request("list")).map((info) => info.id)).toEqual(["t1"]);
    expect(events.some((event) => event.event === "created" && event.sessionId === "t1")).toBe(true);
  });

  it("attaches with a snapshot, then streams live output and the exit", async () => {
    await start();
    const created = await create("t2");
    await client.request("sendText", { id: "t2", text: "echo before\r" });
    await until(() => screen("t2"), (value) => /(?:^|\$ )before$/mu.test(value));
    const { snapshot } = await client.request("attach", { id: "t2" });
    expect(snapshot.snapshotAnsi).toContain("before");
    client.notify("write", { id: "t2", data: "echo after-attach\r" });
    await until(
      () => events.filter((event) => event.event === "data" && event.sessionId === "t2").map((event) => (event as { data: string }).data).join(""),
      (data) => data.includes("after-attach\r\n"),
    );
    client.notify("write", { id: "t2", data: "exit\r" });
    await until(() => events, (all) => all.some((event) => event.event === "closed" && event.sessionId === "t2"));
    const exitAt = events.findIndex((event) => event.event === "exit");
    expect(exitAt).toBeGreaterThan(-1);
    const terminal = { id: created.id, pid: created.pid, lineageId: created.daemon!.lineageId, generation: created.daemon!.generation };
    expect(events[exitAt]).toMatchObject({ terminal });
    expect(events.find((event) => event.event === "closed")).toMatchObject({ terminal });
    expect(await client.request("list")).toEqual([]);
  });

  it("keeps a shared PTY live while a second client stalls, resnapshots, then detaches", async () => {
    await start();
    const id = "shared";
    await create(id);
    const observer = new DaemonClient(daemonEndpointPaths(dir, "test"));
    const observed: DaemonEvent[] = [];
    observer.onSessionEvent(id, (event) => observed.push(event));
    await observer.connect();
    const output = (all: DaemonEvent[]) => all.map((event) => event.event === "data" ? event.data : "").join("");
    try {
      await client.request("attach", { id });
      await observer.request("attach", { id, attachmentId: "first" });
      await until(() => observed, (all) => all.some((event) => event.event === "attached"));
      const stream = server["connections"].get(observer.clientId)!.streamSocket!;
      Object.defineProperty(stream, "writableNeedDrain", { configurable: true, value: true });
      server["batcher"].enqueue(observer.clientId, id, "x".repeat(2 * 1024 * 1024));
      await client.request("sendText", { id, text: "echo healthy-$((2+3))\r" });
      await until(() => output(events), (data) => data.includes("healthy-5"));
      expect(events.some((event) => event.event === "dataGap")).toBe(false);
      expect(output(observed)).not.toContain("healthy-5");
      Reflect.deleteProperty(stream, "writableNeedDrain");
      stream.emit("drain");
      await until(() => observed, (all) => all.some((event) => event.event === "dataGap"));
      const { snapshot } = await observer.request("attach", { id, attachmentId: "recovered" });
      expect(snapshot.snapshotAnsi).toContain("healthy-5");
      await client.request("sendText", { id, text: "echo resumed-$((3+4))\r" });
      await until(() => output(observed), (data) => data.includes("resumed-7"));
      expect(observed.filter((event) => event.event === "dataGap")).toHaveLength(1);
      await observer.request("detach", { id });
      await client.request("detach", { id });
      expect(server["attachments"].size).toBe(0);
      expect(server["batcher"]["gaps"].size).toBe(0);
    } finally {
      observer.disconnect();
    }
  });

  it("writes binary input to the program byte for byte, and text UTF-8 encoded", async () => {
    await start();
    await create("tb");
    // The shell reads 8 raw bytes and prints them in hex.
    await client.request("sendText", { id: "tb", text: "stty raw -echo; od -An -tx1 -N8; stty sane\r" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    // An X10 wheel report at column 121 (its column byte is 0x99), then é as text (c3 a9).
    client.notify("write", { id: "tb", data: "\x1b[M`\x99#", binary: true });
    client.notify("write", { id: "tb", data: "é" });
    const text = await until(() => screen("tb"), (value) => /1b\s+5b\s+4d/u.test(value));
    expect(text.replace(/\s+/gu, " ")).toContain("1b 5b 4d 60 99 23 c3 a9");
  });

  it("keeps option values per terminal, with compare-and-set and lookup", async () => {
    await start();
    await create("t3");
    expect(await client.request("setOptions", { id: "t3", set: { "@moshi_state": "idle", "@moshi_seq": "1" } })).toMatchObject({ ok: true });
    expect(
      await client.request("setOptions", { id: "t3", set: { "@moshi_state": "working" }, expect: { "@moshi_seq": "2" } }),
    ).toMatchObject({ ok: false, options: { "@moshi_state": "idle", "@moshi_seq": "1" } });
    expect(
      await client.request("setOptions", {
        id: "t3",
        set: { "@moshi_state": "working", "@moshi_seq": "2", "@moshi_permseq": null },
        expect: { "@moshi_seq": "1", "@moshi_permseq": null },
      }),
    ).toMatchObject({ ok: true, options: { "@moshi_state": "working", "@moshi_seq": "2" } });
    await client.request("setOptions", { id: "t3", set: { "@moshi_bind": "abcdef123456" } });
    expect(await client.request("findByOption", { key: "@moshi_bind", value: "abcdef123456" })).toEqual(["t3"]);
    await until(() => events, (all) => all.some((event) => event.event === "options" && event.options["@moshi_bind"] === "abcdef123456"));
    // A guarded write whose expectation no longer holds writes nothing.
    expect(
      await client.request("sendText", { id: "t3", text: "echo never\r", expect: { "@moshi_state": "idle" } }),
    ).toMatchObject({ result: "stale" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await screen("t3")).not.toContain("never");
  });

  it("sends named keys in the program's cursor-key mode and brackets pastes it asked for", { timeout: 15_000 }, async () => {
    await start();
    // One reader changes modes itself. After Ctrl-C, dash can discard a command
    // queued before the shell regains the terminal, even if the PTY echoed it.
    const command = [
      "stty -echo",
      "printf '\\033[?1h\\033[?2004happlication-ready\\n'",
      "IFS= read -r key",
      "IFS= read -r paste_start",
      "IFS= read -r paste_end",
      "printf 'application: %s\\npaste: %s\\n%s\\n' \"$key\" \"$paste_start\" \"$paste_end\" | cat -v",
      "printf '\\033[?1lnormal-ready\\n'",
      "IFS= read -r key",
      "printf 'normal: %s\\n' \"$key\" | cat -v",
      "printf 'normal-done\\n'",
      "IFS= read -r keep_open", // Keep the terminal available for the final capture.
    ].join(" && ");
    await client.request("create", { id: "t4", cols: 80, rows: 24, cwd: home, env: { HOME: home }, command });
    const waitForOutput = (marker: string) => until(() => screen("t4"), (value) => value.includes(marker), 3_000);

    await waitForOutput("application-ready");
    await client.request("sendKeys", { id: "t4", keys: ["Up", "Enter"] });
    await client.request("sendText", { id: "t4", text: "x\ny", paste: true });
    await client.request("sendKeys", { id: "t4", keys: ["Enter"] });
    const application = await waitForOutput("normal-ready");
    expect(application).toContain("application: ^[OA\npaste: ^[[200~x\ny^[[201~\n");

    await client.request("sendKeys", { id: "t4", keys: ["Up", "Enter"] });
    expect(await waitForOutput("normal-done")).toContain("normal: ^[[A\n");
  });

  it("reports the foreground program and its directory like tmux", async () => {
    await start();
    const terminal = await create("t5");
    await client.request("sendText", { id: "t5", text: "sleep 30\r" });
    const info = await until(
      () => client.request("processInfo", { id: "t5" }),
      // The kernel command name can change before ps/lsof publish its group and cwd.
      (value) => value.foreground === "sleep" && typeof value.foregroundPid === "number" && Boolean(value.cwd),
    );
    expect(info).toMatchObject({ pid: terminal.pid, agentInTree: false });
    expect(info.foregroundPid).toBeGreaterThan(0);
    expect(info.cwd && info.cwd.endsWith(home.split("/").pop()!)).toBe(true);
    expect((await client.request("kill", { id: "t5" })).killed).toBe(true);
    await until(() => client.request("list"), (list) => list.length === 0);
  });

  it("writes history while running and restores a terminal whose daemon is gone", { timeout: 20_000 }, async () => {
    await start();
    const original = await create("t6");
    expect(original.daemon).toMatchObject({ lineageId: expect.any(String), generation: 0 });
    await client.request("sendText", { id: "t6", text: "echo restore-marker-$((40+2))\r" });
    await until(() => screen("t6"), (value) => value.includes("restore-marker-42"));
    const historyDir = daemonEndpointPaths(dir, "test").historyDir;
    const metaPath = join(historyDir, "t6", "meta.json");
    await until(() => readdirSync(join(historyDir, "t6")), (files) => files.includes("output.log"));
    await new Promise((resolve) => setTimeout(resolve, 200));
    // An orderly stop that keeps terminals leaves them restorable.
    client.disconnect();
    await server.stop("signal");
    const meta = JSON.parse(readFileSync(metaPath, "utf8"));
    expect(meta.endedAt).toBeNull();
    // Pretend the owner died (it is this test process, so it would count as alive).
    writeFileSync(metaPath, JSON.stringify({ ...meta, ownerPid: 4_194_305 }));

    await start();
    const [restored] = await client.request("list");
    expect(restored).toMatchObject({ id: "t6", name: "t6", coldRestored: true });
    expect(restored.daemon).toMatchObject({ lineageId: original.daemon!.lineageId, generation: 1, resume: { state: "failed", reason: "No agent recovery record was found." } });
    const text = await screen("t6");
    expect(text).toContain("restore-marker-42");
    // A fresh shell runs below the restored screen, which stays intact above it.
    await client.request("sendText", { id: "t6", text: "echo alive-again\r" });
    const after = await until(() => screen("t6"), (value) => /(?:^|\$ )alive-again$/mu.test(value));
    expect(after.indexOf("restore-marker-42\n")).toBeLessThan(after.indexOf("alive-again\n"));
  });

  it("restores a terminal whose owner PID now belongs to another process (reboot), never one a live daemon owns", { timeout: 20_000 }, async () => {
    await start();
    await create("t8");
    await create("t9");
    const historyDir = daemonEndpointPaths(dir, "test").historyDir;
    await until(() => readdirSync(historyDir), (names) => names.includes("t8") && names.includes("t9"));
    client.disconnect();
    await server.stop("signal");
    const meta = (id: string) => JSON.parse(readFileSync(join(historyDir, id, "meta.json"), "utf8"));
    // The owner's PID is alive (this test process), but that process started long after the
    // daemon that wrote t8's history: the PID was reused.
    expect(meta("t8").ownerStartedAtMs).toBe(server.identity.startedAtMs);
    writeFileSync(join(historyDir, "t8", "meta.json"), JSON.stringify({ ...meta("t8"), ownerNonce: "before-reboot", ownerStartedAtMs: Date.now() - 3 * 24 * 3600_000 }));
    // t9 belongs to another daemon that really runs in this process (same PID and start time).
    writeFileSync(join(historyDir, "t9", "meta.json"), JSON.stringify({ ...meta("t9"), ownerNonce: "other-live-daemon" }));

    await start();
    expect((await client.request("list")).map((info) => [info.id, info.coldRestored])).toEqual([["t8", true]]);
  });

  it("lets only one of two daemons restore a terminal whose daemon died, when both start at once", { timeout: 20_000 }, async () => {
    await start();
    await create("t10");
    const historyDir = daemonEndpointPaths(dir, "test").historyDir;
    await until(() => readdirSync(join(historyDir, "t10")), (files) => files.includes("output.log"));
    client.disconnect();
    await server.stop("signal");
    const metaPath = join(historyDir, "t10", "meta.json");
    writeFileSync(metaPath, JSON.stringify({ ...JSON.parse(readFileSync(metaPath, "utf8")), ownerPid: 4_194_305 }));
    // Two builds' daemons over the same history (a newer one starting beside an older one).
    const daemons = ["a", "b"].map((version) => {
      const paths = daemonEndpointPaths(dir, version);
      return new DaemonServer({
        socketPath: paths.socketPath, tokenPath: paths.tokenPath, historyDir: paths.historyDir, historyFlushIntervalMs: 50,
        spawnPty, shell: "/bin/sh", homeDir: home, daemonVersion: version,
      });
    });
    try {
      await Promise.all(daemons.map((daemon) => daemon.start()));
      await new Promise((resolve) => setTimeout(resolve, 300));
      const restored = daemons.flatMap((daemon) => daemon.host.list().map((info) => info.id));
      expect(restored).toEqual(["t10"]);
      // The claim names the daemon that restored it.
      const claims = readdirSync(join(historyDir, "t10")).filter((name) => name.endsWith(".claim"));
      expect(claims).toHaveLength(1);
      const winner = daemons.find((daemon) => daemon.host.list().length === 1)!;
      expect(JSON.parse(readFileSync(join(historyDir, "t10", claims[0]), "utf8"))).toMatchObject({ pid: process.pid, nonce: winner.identity.launchNonce });
    } finally {
      await Promise.all(daemons.map((daemon) => daemon.stop("shutdown", true)));
    }
  });

  /** A daemon of `version` over the shared runtime directory, with its PID record (as daemon-main). */
  function build(version: string, extra: Partial<ConstructorParameters<typeof DaemonServer>[0]> = {}): DaemonServer {
    const paths = daemonEndpointPaths(dir, version);
    const launchNonce = `nonce-${version.replace(/[^A-Za-z0-9_-]/gu, "_")}`;
    const startedAtMs = extra.startedAtMs ?? Math.round(Date.now() - process.uptime() * 1000);
    return new DaemonServer({
      socketPath: paths.socketPath, tokenPath: paths.tokenPath, pidPath: paths.pidPath, historyDir: paths.historyDir,
      historyFlushIntervalMs: 50, spawnPty, shell: "/bin/sh", homeDir: home, daemonVersion: version,
      launchNonce, startedAtMs,
      publishEndpointOwnership: () => publishDaemonPidFileReplacingDead(paths.pidPath, { pid: process.pid, startedAtMs, launchNonce }),
      ...extra,
    });
  }

  it("never restores a running daemon's terminals when its start was recorded seconds after ps saw it start", { timeout: 20_000 }, async () => {
    // The macOS daemon helper's first launch from a fresh copy: Node starts 4-5 s after the
    // process, and the daemon records Date.now() - process.uptime().
    const older = build("0.11.2", { startedAtMs: Math.round(Date.now() - process.uptime() * 1000) + 4_500 });
    const newer = build("0.12.0");
    try {
      await older.start();
      older.host.create({ id: "busy", cols: 80, rows: 24, cwd: home, env: { HOME: home, PS1: "$ " } });
      const historyDir = daemonEndpointPaths(dir, "0.11.2").historyDir;
      await until(() => readdirSync(join(historyDir, "busy")), (files) => files.includes("meta.json"));
      await newer.start();
      await newer.restoreOrphans();
      expect(newer.host.list()).toEqual([]);
      expect(readdirSync(join(historyDir, "busy")).filter((name) => name.endsWith(".claim"))).toEqual([]);
    } finally {
      await Promise.all([older.stop("shutdown", true), newer.stop("shutdown", true)]);
    }
  });

  it("never restores a terminal another live daemon runs, even when its history names a dead owner", { timeout: 20_000 }, async () => {
    const older = build("0.11.2");
    const newer = build("0.12.0");
    try {
      await older.start();
      older.host.create({ id: "twice", cols: 80, rows: 24, cwd: home, env: { HOME: home, PS1: "$ " } });
      const historyDir = daemonEndpointPaths(dir, "0.11.2").historyDir;
      const metaPath = join(historyDir, "twice", "meta.json");
      await until(() => existsSync(metaPath), Boolean);
      // An older Moshi's daemon restored it (and is gone since): the history names it, not `older`.
      writeFileSync(metaPath, JSON.stringify({ ...JSON.parse(readFileSync(metaPath, "utf8")), ownerPid: 4_194_305, ownerNonce: "gone" }));
      await newer.start();
      await newer.restoreOrphans();
      expect(newer.host.list()).toEqual([]);
      // Once `older` goes (keeping the terminal restorable), it is restored.
      await older.stop("signal");
      writeFileSync(metaPath, JSON.stringify({ ...JSON.parse(readFileSync(metaPath, "utf8")), ownerPid: 4_194_305, ownerNonce: "gone" }));
      expect(await newer.restoreOrphans()).toEqual(["twice"]);
    } finally {
      await Promise.all([older.stop("shutdown", true), newer.stop("shutdown", true)]);
    }
  });

  it("restores nothing while a daemon that may run cannot be asked what it runs", { timeout: 20_000 }, async () => {
    const newer = build("0.12.0");
    try {
      await start();
      await create("orphan");
      const historyDir = daemonEndpointPaths(dir, "test").historyDir;
      const metaPath = join(historyDir, "orphan", "meta.json");
      await until(() => existsSync(metaPath), Boolean);
      client.disconnect();
      await server.stop("signal");
      writeFileSync(metaPath, JSON.stringify({ ...JSON.parse(readFileSync(metaPath, "utf8")), ownerPid: 4_194_305 }));
      // A live process (this one) whose record names an endpoint nobody serves.
      const silent = daemonEndpointPaths(dir, "0.11.9");
      writeFileSync(silent.pidPath, JSON.stringify({ pid: process.pid, startedAtMs: Math.round(Date.now() - process.uptime() * 1000), launchNonce: "silent" }));
      await newer.start();
      expect(newer.host.list()).toEqual([]);
      rmSync(silent.pidPath);
      expect(await newer.restoreOrphans()).toEqual(["orphan"]);
    } finally {
      await newer.stop("shutdown", true);
    }
  });

  it("reads a process's elapsed time as ps prints it", () => {
    expect(parseElapsed("00:01")).toBe(1);
    expect(parseElapsed(" 12:03:04\n")).toBe(12 * 3600 + 3 * 60 + 4);
    expect(parseElapsed("2-01:00:00")).toBe(2 * 86_400 + 3600);
    expect(parseElapsed("")).toBeNull();
  });

  it("ends a terminal's history with it", async () => {
    await start();
    await create("t7");
    const historyDir = daemonEndpointPaths(dir, "test").historyDir;
    await until(() => readdirSync(historyDir), (names) => names.includes("t7"));
    await client.request("kill", { id: "t7" });
    await until(() => readdirSync(historyDir), (names) => !names.includes("t7"));
  });

  it("refuses dots-only terminal ids, so no terminal's history is the daemon's directory", async () => {
    await start();
    const paths = daemonEndpointPaths(dir, "test");
    await create("keep");
    for (const id of [".", "..", "..."]) {
      await expect(create(id)).rejects.toThrow(/Invalid terminal id/);
    }
    await create("a.b");
    await client.request("kill", { id: "a.b" });
    await until(() => readdirSync(paths.historyDir), (names) => !names.includes("a.b"));
    expect(existsSync(paths.tokenPath)).toBe(true);
    expect(existsSync(join(paths.historyDir, "keep", "meta.json"))).toBe(true);
    expect(() => historySessionDir(paths.historyDir, "..")).toThrow(/does not name a history directory/);
    expect(() => historySessionDir(paths.historyDir, ".")).toThrow(/does not name a history directory/);
    expect(historySessionDir(paths.historyDir, "a/b")).toBe(join(paths.historyDir, "a%2Fb"));
  });

  it("removes a terminal's hook state files when it ends, and never serves a payload from before it started", async () => {
    await start();
    const state = join(home, ".moshi/state");
    mkdirSync(state, { recursive: true });
    const file = (id: string, kind: string) => join(state, `moshi-${id}.${kind}.json`);
    // Left by an earlier terminal t10 (or the Agent of a terminal that died before a cold restore).
    writeFileSync(file("t10", "stop"), JSON.stringify({ last_assistant_message: "old" }));
    const old = new Date(Date.now() - 60_000);
    utimesSync(file("t10", "stop"), old, old);
    await create("t10");
    expect(await client.request("readPayload", { id: "t10", kind: "stop" })).toEqual({ payload: null });
    // Written by the hook of this terminal's Agent.
    writeFileSync(file("t10", "stop"), JSON.stringify({ last_assistant_message: "new" }));
    expect(await client.request("readPayload", { id: "t10", kind: "stop" })).toEqual({ payload: JSON.stringify({ last_assistant_message: "new" }) });
    for (const kind of ["permission", "start", "transcript"]) writeFileSync(file("t10", kind), "{}");
    writeFileSync(file("other", "stop"), "{}");

    await client.request("kill", { id: "t10" });
    await until(() => client.request("list"), (list) => list.length === 0);
    expect(readdirSync(state)).toEqual(["moshi-other.stop.json"]);
  });

  it("on a stop that keeps terminals, ends even programs that ignore SIGHUP before it finishes", { timeout: 20_000 }, async () => {
    await start();
    const terminal = await client.request("create", {
      id: "t11", cols: 80, rows: 24, cwd: home, env: { HOME: home },
      command: "trap '' HUP; sleep 1000 & echo child=$!; wait",
    });
    const child = Number((await until(() => screen("t11"), (value) => /child=\d+/u.test(value))).match(/child=(\d+)/u)![1]);
    const exits: DaemonEvent[] = [];
    client.onEvent((event) => { if (event.event === "exit" || event.event === "closed") exits.push(event); });
    await client.request("attach", { id: "t11" });
    const startedAt = Date.now();
    await server.stop("signal");
    expect(Date.now() - startedAt).toBeLessThan(6_000);
    expect(processIsGone(terminal.pid)).toBe(true);
    expect(processIsGone(child)).toBe(true);
    // Still restorable by the next daemon, and no reader was told the terminal ended.
    const historyDir = daemonEndpointPaths(dir, "test").historyDir;
    expect(JSON.parse(readFileSync(join(historyDir, "t11", "meta.json"), "utf8")).endedAt).toBeNull();
    expect(exits).toEqual([]);
  });

  it("refuses a client with the wrong token or protocol version", async () => {
    await start();
    const paths = daemonEndpointPaths(dir, "test");
    const badToken = join(dir, "bad.token");
    writeFileSync(badToken, "not-the-token");
    await expect(new DaemonClient({ socketPath: paths.socketPath, tokenPath: badToken }).connect()).rejects.toThrow(/Invalid token/);
    await expect(
      new DaemonClient({ socketPath: paths.socketPath, tokenPath: paths.tokenPath, protocolVersion: 999 }).connect(),
    ).rejects.toThrow(/Protocol version mismatch/);
  });
});
