import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { coreSchemaVersion } from "../core/database";
import { CoreBridge, CORE_BRIDGE_IPC_CHANNELS } from "./core-bridge";
import { CoreLauncher } from "./core-launcher";
import { DUAL_TRACK_IPC_STATS_CHANNEL, installDualTrackIpcRouter } from "./ipc-domain-proxy";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const BIN_EXT = process.platform === "win32" ? ".exe" : "";
const REAL_CORE_BINARY = [
  process.env.ELO_CORE_BIN,
  join(REPO_ROOT, "build", "runtime", "bin", `elo-core${BIN_EXT}`),
  join(REPO_ROOT, "target", "release", `elo-core${BIN_EXT}`),
  join(REPO_ROOT, "target", "debug", `elo-core${BIN_EXT}`),
].find((candidate): candidate is string => Boolean(candidate && existsSync(candidate)));

const describeRealBinary = REAL_CORE_BINARY && process.platform !== "win32" ? describe : describe.skip;

describeRealBinary("CoreLauncher <-> real compiled Rust elo-core binary (E2E)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("spawns real elo-core, completes authenticated handshake, pings, routes all domains, and retires cleanly", async () => {
    const profileDir = mkdtempSync(join(tmpdir(), "elo-e2e-"));
    tempDirs.push(profileDir);

    const launcher = new CoreLauncher({
      binaryPath: REAL_CORE_BINARY!,
      profileDir,
      clientName: "elo-shell-e2e-test",
      clientVersion: "0.20.0",
      startupTimeoutMs: 10_000,
      healthIntervalMs: 60_000,
    });

    try {
      const handshake = await launcher.start();
      expect(handshake.protocolVersion).toBe(1);
      expect(handshake.instanceId.length).toBeGreaterThan(0);
      expect(handshake.pid).toBeGreaterThan(0);

      // 1. Built-in health probe (`core.ping`) must succeed on real elo-core
      const ping = await launcher.call<{ ok: boolean; protocolVersion: number }>("core.ping", {});
      expect(ping.ok).toBe(true);
      expect(ping.protocolVersion).toBe(1);

      // 2. Enable Rust routing for core-db and agents, then invoke live mounted Rust modules
      await launcher.call("core.set-domain-routing", { domain: "core-db", target: "rust" });
      await launcher.call("core.set-domain-routing", { domain: "agents", target: "rust" });

      const schema = await launcher.call<number>("core-db.schema-version", {});
      expect(schema).toBe(coreSchemaVersion);

      const health = await launcher.call<{ ok: boolean; schemaVersion: number }>("core-db.health", {});
      expect(health.ok).toBe(true);
      expect(health.schemaVersion).toBe(coreSchemaVersion);

      const integrity = await launcher.call<{ ok: boolean }>("core-db.integrity-check", {});
      expect(integrity.ok).toBe(true);

      const catalog = await launcher.call<unknown[]>("agents.catalog.list", {});
      expect(Array.isArray(catalog)).toBe(true);
      expect(catalog.length).toBeGreaterThanOrEqual(44);
    } finally {
      await launcher.stop();
    }
    expect(launcher.currentState).toBe("stopped");
  }, 20_000);

  it("reaps a paused core before starting another instance on the same profile", async () => {
    const profileDir = mkdtempSync(join(tmpdir(), "elo-reap-e2e-"));
    tempDirs.push(profileDir);
    const launcher = new CoreLauncher({
      binaryPath: REAL_CORE_BINARY!,
      profileDir,
      attachExisting: false,
      healthIntervalMs: 0,
      shutdownGraceMs: 25,
    });

    try {
      const initial = await launcher.start();
      // A paused process cannot handle the retire RPC or resume to handle SIGTERM.
      process.kill(initial.pid, "SIGSTOP");
      await launcher.stop();
      expect(launcher.currentState).toBe("stopped");
      expect(() => process.kill(initial.pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));

      const replacement = await launcher.start();
      expect(replacement.instanceId).not.toBe(initial.instanceId);
    } finally {
      await launcher.stop();
    }
  }, 20_000);

  it("routes live Electron IPC channels through installDualTrackIpcRouter and CoreBridge to real elo-core", async () => {
    const profileDir = mkdtempSync(join(tmpdir(), "elo-dual-track-e2e-"));
    tempDirs.push(profileDir);

    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    const fakeIpcMain = {
      handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) {
        handlers.set(channel, listener);
      },
      removeHandler(channel: string) {
        handlers.delete(channel);
      },
    };
    const trustedEvent = { sender: { id: 1 } };

    const bridge = new CoreBridge({
      dataDirectory: profileDir,
      binaryPath: REAL_CORE_BINARY!,
      ipcMain: fakeIpcMain,
      isTrustedSender: (event) => event === trustedEvent,
      launcherOptions: {
        startupTimeoutMs: 10_000,
        healthIntervalMs: 60_000,
      },
    });
    const router = installDualTrackIpcRouter(fakeIpcMain, bridge, {
      isTrustedSender: (event) => event === trustedEvent,
    });

    // Register legacy stubs after installing dual-track router (mirroring src/main/index.ts).
    fakeIpcMain.handle("elo-core-db:schema-version", () => "legacy-schema");
    fakeIpcMain.handle("mobile:health", () => ({ protocol: "legacy" }));
    fakeIpcMain.handle("bot:snapshot", () => ({ source: "legacy-bot" }));
    fakeIpcMain.handle("mobile:command", () => "legacy-command");
    fakeIpcMain.handle("voice:action:approve", () => "legacy-approval");

    try {
      // 1. Default legacy-node mode invokes legacy handlers directly.
      expect(await handlers.get("elo-core-db:schema-version")!(trustedEvent)).toBe("legacy-schema");
      expect(await handlers.get("bot:snapshot")!(trustedEvent)).toEqual({ source: "legacy-bot" });

      // 2. Flip domains to Rust via the Settings IPC channel — lazily boots real elo-core and persists settings.json.
      const setRouting = handlers.get(CORE_BRIDGE_IPC_CHANNELS.engineRoutingSet)!;
      await setRouting(trustedEvent, {
        domains: {
          "core-db": "rust",
          mobile: "rust",
          bots: "rust",
          "voice-control": "rust",
        },
      });

      // 3. Health and schema probes switch to Rust while Bot entry points stay on Node.
      expect(await handlers.get("elo-core-db:schema-version")!(trustedEvent)).toBe(coreSchemaVersion);
      const mobileHealth = (await handlers.get("mobile:health")!(trustedEvent)) as { protocol?: unknown };
      expect(mobileHealth.protocol).toBeDefined();
      expect(mobileHealth.protocol).not.toBe("legacy");

      expect(await handlers.get("bot:snapshot")!(trustedEvent)).toEqual({ source: "legacy-bot" });
      expect(await handlers.get("mobile:command")!(trustedEvent, { command: "mobile:bot-send" })).toBe("legacy-command");
      expect(await handlers.get("voice:action:approve")!(trustedEvent)).toBe("legacy-approval");

      // 4. Verify live routing telemetry recorded both legacy and Rust traffic.
      const stats = (await handlers.get(DUAL_TRACK_IPC_STATS_CHANNEL)!(trustedEvent)) as Record<
        string,
        { rustCalls: number; legacyCalls: number; fallbacks: number; errors: number }
      >;
      expect(stats["core-db"].legacyCalls).toBe(1);
      expect(stats["core-db"].rustCalls).toBe(1);
      expect(stats.bots).toEqual({ legacyCalls: 2, rustCalls: 0, fallbacks: 0, errors: 0 });
      expect(stats.mobile).toEqual({ legacyCalls: 1, rustCalls: 1, fallbacks: 0, errors: 0 });
      expect(stats["voice-control"]).toEqual({ legacyCalls: 1, rustCalls: 0, fallbacks: 0, errors: 0 });
    } finally {
      router.dispose();
      await bridge.shutdown();
    }
  }, 25_000);
});
