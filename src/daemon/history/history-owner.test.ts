// Whether a terminal's owner daemon may still run it: only proof counts as dead.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { daemonEndpointPaths } from "../daemon-paths";
import { daemonRecords, historyOwnerIsAlive, historyOwnerState, type HistoryOwnerProbes } from "./history-owner";
import { terminalsElsewhere } from "./terminal-census";
import type { SocketProbeOutcome } from "../endpoint/daemon-endpoint-probe";

const PID = 4242;
const NONCE = "nonce-a";
/** When the owner's process started, as ps sees it. */
const OS_START = 1_796_029_088_000;

function probes(over: { gone?: boolean; started?: number | null; socket?: SocketProbeOutcome } = {}): HistoryOwnerProbes & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    isGone: () => over.gone ?? false,
    startTimeOf: async () => (over.started === undefined ? OS_START : over.started),
    probeSocket: async (path) => {
      asked.push(path);
      return over.socket ?? "connected";
    },
  };
}

describe("history owner", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "zzd-owner-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function record(name: string, pid: number, nonce: string, startedAtMs: number): void {
    writeFileSync(join(dir, `${name}.pid`), JSON.stringify({ pid, startedAtMs, launchNonce: nonce }));
  }

  it("keeps a running daemon alive whose own start time lags ps by seconds (the macOS helper's first launch)", async () => {
    // The daemon recorded Date.now() - process.uptime(): Node started 4.5 s after the process did.
    const recorded = OS_START + 4_500;
    record("moshi-v1-0.11.2", PID, NONCE, recorded);
    const checks = probes();
    expect(await historyOwnerState({ ownerPid: PID, ownerNonce: NONCE, ownerStartedAtMs: recorded }, dir, checks)).toBe("alive");
    expect(checks.asked).toEqual([daemonEndpointPaths(dir, "0.11.2").socketPath]);
    expect(await historyOwnerIsAlive({ ownerPid: PID, ownerNonce: NONCE, ownerStartedAtMs: recorded }, dir, checks)).toBe(true);
  });

  it("is dead only when the PID is gone or belongs to a process that started after the daemon", async () => {
    record("moshi-v1-0.11.2", PID, NONCE, OS_START + 400);
    const owner = { ownerPid: PID, ownerNonce: NONCE, ownerStartedAtMs: OS_START + 400 };
    expect(await historyOwnerState(owner, dir, probes({ gone: true }))).toBe("dead");
    // After a reboot: another process got the PID, long after the daemon started.
    const reboot = probes({ started: OS_START + 3 * 24 * 3600_000 });
    expect(await historyOwnerState(owner, dir, reboot)).toBe("dead");
    expect(reboot.asked).toEqual([]);
    expect(await historyOwnerIsAlive(owner, dir, reboot)).toBe(false);
    // ps reports whole seconds: up to a few seconds later still is the daemon.
    expect(await historyOwnerState(owner, dir, probes({ started: OS_START + 2_000 }))).toBe("alive");
  });

  it("does not take a live PID whose endpoint refuses, or that ps cannot place, for dead", async () => {
    record("moshi-v1-0.11.2", PID, NONCE, OS_START + 4_500);
    const owner = { ownerPid: PID, ownerNonce: NONCE, ownerStartedAtMs: OS_START + 4_500 };
    expect(await historyOwnerState(owner, dir, probes({ socket: "refused" }))).toBe("unknown");
    expect(await historyOwnerState(owner, dir, probes({ socket: "missing" }))).toBe("unknown");
    expect(await historyOwnerState(owner, dir, probes({ socket: "unknown" }))).toBe("unknown");
    expect(await historyOwnerState(owner, dir, probes({ started: null }))).toBe("alive");
    expect(await historyOwnerIsAlive(owner, dir, probes({ socket: "refused" }))).toBe(true);
  });

  it("without a PID record, trusts a start time that fits and nothing else", async () => {
    // An Agent record's claimant names no runtime directory.
    expect(await historyOwnerState({ ownerPid: PID, ownerNonce: NONCE, ownerStartedAtMs: OS_START + 4_500 }, "", probes())).toBe("alive");
    expect(await historyOwnerState({ ownerPid: PID, ownerNonce: NONCE, ownerStartedAtMs: OS_START + 4_500 }, "", probes({ started: null }))).toBe("unknown");
    // History older than the start-time field, and no record: nothing ties the PID to it.
    expect(await historyOwnerState({ ownerPid: PID, ownerNonce: NONCE }, dir, probes())).toBe("unknown");
    // The record's start time stands in for history without one.
    record("moshi-v1-0.9.6", PID, NONCE, OS_START + 300);
    expect(await historyOwnerState({ ownerPid: PID, ownerNonce: NONCE }, dir, probes())).toBe("alive");
    expect(await historyOwnerState({ ownerPid: PID, ownerNonce: NONCE }, dir, probes({ started: OS_START + 60_000 }))).toBe("dead");
  });

  it("names each daemon's endpoint and token after its PID record", () => {
    record("moshi-v1-0.12.0", 7, "n", 1);
    writeFileSync(join(dir, "moshi-v1-0.11.0.pid"), "not json");
    writeFileSync(join(dir, "other.pid"), JSON.stringify({ pid: 8, startedAtMs: 1, launchNonce: "m" }));
    expect(daemonRecords(dir)).toEqual([
      {
        pid: 7,
        startedAtMs: 1,
        launchNonce: "n",
        name: "moshi-v1-0.12.0",
        socketPath: daemonEndpointPaths(dir, "0.12.0").socketPath,
        tokenPath: join(dir, "moshi-v1-0.12.0.token"),
      },
    ]);
    expect(daemonRecords("")).toEqual([]);
  });
});

describe("terminal census", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "zzd-census-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function record(name: string, pid: number, nonce: string): void {
    writeFileSync(join(dir, `${name}.pid`), JSON.stringify({ pid, startedAtMs: OS_START + 4_000, launchNonce: nonce }));
  }

  it("collects what the other live daemons run, leaving out this one and dead ones", async () => {
    record("moshi-v1-0.12.0", 1, "self");
    record("moshi-v1-0.11.2", 2, "old");
    record("moshi-v1-0.9.6", 3, "gone");
    const listed: string[] = [];
    const ids = await terminalsElsewhere(dir, { pid: 1, nonce: "self" }, {
      isGone: (pid) => pid === 3,
      startTimeOf: async () => OS_START,
      probeSocket: async () => "connected",
      list: async (daemon) => {
        listed.push(daemon.name);
        return daemon.name === "moshi-v1-0.11.2" ? ["a", "b"] : [];
      },
    });
    expect(listed).toEqual(["moshi-v1-0.11.2"]);
    expect(ids && [...ids].sort()).toEqual(["a", "b"]);
  });

  it("is incomplete (null) when a daemon that may run cannot be asked", async () => {
    record("moshi-v1-0.11.2", 2, "old");
    const base = { isGone: () => false, startTimeOf: async () => OS_START };
    expect(await terminalsElsewhere(dir, { pid: 1, nonce: "self" }, { ...base, probeSocket: async () => "refused" })).toBeNull();
    expect(await terminalsElsewhere(dir, { pid: 1, nonce: "self" }, {
      ...base,
      probeSocket: async () => "connected",
      list: async () => {
        throw new Error("hello refused");
      },
    })).toBeNull();
    // A reused PID is no daemon at all.
    expect(await terminalsElsewhere(dir, { pid: 1, nonce: "self" }, { ...base, startTimeOf: async () => OS_START + 86_400_000 })).toEqual(new Set());
  });
});
