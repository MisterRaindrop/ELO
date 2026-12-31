import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { build, normalizePath } from "vite";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { CoreDatabase } from "../../core/database";
import { BotRuntimeLogger, exportBotRuntimeDiagnostics } from "./runtime-logger";
import { RuntimeOwnerConflictError, RuntimeOwnerCoordinator } from "./runtime-owner";
import { BotRuntimeSwitches, BotRuntimeSwitchKey } from "./runtime-switches";

function tempDirectory(): string {
  const dir = mkdtempSync(join(tmpdir(), "moshi-bot-runtime-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function database(path = ":memory:"): CoreDatabase {
  const core = new CoreDatabase(path);
  onTestFinished(() => core.close());
  return core;
}

function coordinator(core: CoreDatabase, lockPath?: string): RuntimeOwnerCoordinator {
  const owner = new RuntimeOwnerCoordinator(core, { engine: "ts-headless", lockPath });
  onTestFinished(() => owner.release());
  return owner;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("BotRuntimeLogger", () => {
  it("redacts nested keys before capture, rotates owner-only JSONL and keeps the last entries in order", () => {
    const filePath = join(tempDirectory(), "logs", "runtime.jsonl");
    const logger = new BotRuntimeLogger({ capacity: 2, filePath, maxFileBytes: 1 });
    const detail = { githubPAT: "raw-pat", accessToken: "raw-token", client_secret: "raw-secret", id: 7 };
    logger.debug("turn", "started");
    logger.info("turn", "sent", { headers: { Authorization: "raw-auth" }, list: [detail] });
    detail.id = 8;
    logger.warn("turn", "unknown", { Password: "raw-password" });
    const entries = logger.recent();
    expect(entries).toMatchObject([
      { level: "info", module: "turn", message: "sent", context: {
        headers: { Authorization: "[REDACTED]" },
        list: [{ githubPAT: "[REDACTED]", accessToken: "[REDACTED]", client_secret: "[REDACTED]", id: 7 }],
      } },
      { level: "warn", message: "unknown", context: { Password: "[REDACTED]" } },
    ]);
    expect([filePath + ".1", filePath].map((path) => JSON.parse(readFileSync(path, "utf8")))).toEqual(entries);
    if (process.platform !== "win32") expect(statSync(filePath).mode & 0o777).toBe(0o600);
    entries[1].context.Password = "changed";
    expect(logger.recent(1)[0].context.Password).toBe("[REDACTED]");
    expect(logger.recent(0)).toEqual([]);
  });

  it("bounds the default buffer and retains diagnostics if the file output is unavailable", () => {
    const filePath = tempDirectory();
    const logger = new BotRuntimeLogger({ filePath, maxFileBytes: 1 });
    for (let i = 0; i <= 500; i++) logger.error("db", String(i));
    expect(statSync(filePath).isDirectory()).toBe(true);
    expect(logger.recent()).toHaveLength(500);
    expect(logger.recent()[0].message).toBe("1");
    expect(logger.recent(1)[0]).toMatchObject({ level: "error", message: "500" });
  });
});

describe("exportBotRuntimeDiagnostics", () => {
  it("reads v43 owners, writers, leases, breakers, recent failures and uncertain turns without exporting private payloads", async () => {
    const core = database();
    await coordinator(core).acquire("main");
    core.db.exec(`
      INSERT INTO checkout_writers (host_identity, checkout_root, owner_epoch, writer_turn_id,
        writer_owner_instance, writer_pid, acquired_at, updated_at) VALUES ('local', '/repo', 1, 't', 'owner', 12, 1, 1);
      INSERT INTO workspace_leases (lease_id, lease_key, owner_kind, owner_id, host_identity, repo_common_dir,
        source_cwd, checkout_root, git_admin_dir, lease_nonce, initial_branch, original_base_oid, comparison_base_oid,
        state, created_at, updated_at) VALUES ('l', 'conv:c', 'conversation', 'c', 'local', '.git', '.', '/repo',
        '.git', 'private-nonce', 'main', 'abc', 'abc', 'active', 1, 1);
      INSERT INTO conversations (id, kind, name, created_at, updated_at) VALUES ('c', 'direct', 'direct', '1', '1');
      INSERT INTO bot_schedules (id, conversation_id, name, prompt, kind, created_at, updated_at,
        breaker_state, breaker_epoch, breaker_reason) VALUES ('s', 'c', 's', 'private-prompt', 'daily', '1', '1',
        'open', 3, 'password=private-reason');
      INSERT INTO executions (id, bot_id, conversation_id, host_id, target, goal, state, max_rounds,
        deadline_at, created_at, updated_at) VALUES ('e', 'b', 'c', 'local', 't', 'goal', 'running', 1, '1', '1', '1');
      INSERT INTO turn_runs (turn_id, execution_id, session_id, effective_provider, acceptance_state, status, started_at)
        VALUES ('t1','e','sid','test','accepted','failed',1), ('t2','e','sid','test','sent_unknown','running',2),
               ('t3','e','sid','test','not_sent','unknown',3), ('t4','e','sid','test','completed','completed',4);
      PRAGMA query_only = ON;
    `);
    const logger = new BotRuntimeLogger();
    logger.error("writer", "failed", { token: "private-token" });
    const snapshot = exportBotRuntimeDiagnostics(core, logger);
    expect(snapshot.runtimeOwners).toMatchObject([{ profile_key: "main", owner_epoch: 1 }]);
    expect(snapshot.checkoutWriters).toMatchObject([{ writer_pid: 12 }]);
    expect(snapshot.workspaceLeases).toMatchObject([{ lease_id: "l", state: "active" }]);
    expect(snapshot.scheduleBreakers).toMatchObject([{ id: "s", breaker_state: "open", breaker_epoch: 3 }]);
    expect(snapshot.recentTurnRuns.map((run) => run.turn_id)).toEqual(["t3", "t2", "t1"]);
    expect(snapshot.recentLogs).toEqual(logger.recent());
    expect(JSON.stringify(snapshot)).not.toContain("private-");
  });

  it("returns empty sections for missing tables and pre-breaker schedules", () => {
    const core = database();
    core.db.exec(`DROP TABLE runtime_owners; DROP TABLE checkout_writers; DROP TABLE workspace_leases;
      DROP TABLE turn_runs; ALTER TABLE bot_schedules RENAME COLUMN breaker_state TO legacy_state;`);
    expect(exportBotRuntimeDiagnostics(core, new BotRuntimeLogger())).toMatchObject({
      runtimeOwners: [], checkoutWriters: [], workspaceLeases: [], scheduleBreakers: [], recentTurnRuns: [], recentLogs: [],
    });
  });
});

describe("BotRuntimeSwitches", () => {
  it("defaults on for rolled-out switches, persists across reopen and applies live environment overrides without changing the stored value", () => {
    for (const name of ["LEASES", "CHECKOUT_WRITERS", "STRICT_FIFO", "TURN_SECURITY_CONTEXT", "SCHEDULE_BREAKER", "CAPABILITY_SWITCHING"]) {
      vi.stubEnv("MOSHI_BOT_SWITCH_" + name, undefined);
    }
    const path = join(tempDirectory(), "core.sqlite");
    const core = database(path);
    const switches = new BotRuntimeSwitches(core);
    expect(Object.values(switches.snapshot())).toEqual(Array(6).fill(true));
    const key = BotRuntimeSwitchKey.StrictFifo;
    switches.set(key, false);
    core.close();
    const reopened = new BotRuntimeSwitches(database(path));
    expect(reopened.isEnabled(key)).toBe(false);
    vi.stubEnv("MOSHI_BOT_SWITCH_STRICT_FIFO", "1");
    expect(reopened.snapshot()[key]).toBe(true);
    vi.stubEnv("MOSHI_BOT_SWITCH_STRICT_FIFO", "invalid");
    expect(reopened.isEnabled(key)).toBe(false);
    reopened.set(key, true);
    vi.stubEnv("MOSHI_BOT_SWITCH_STRICT_FIFO", "0");
    expect(reopened.isEnabled(key)).toBe(false);
    vi.stubEnv("MOSHI_BOT_SWITCH_STRICT_FIFO", undefined);
    expect(reopened.isEnabled(key)).toBe(true);
  });

  it("also upserts the timestamp when settings has an updated_at column", () => {
    const core = database();
    if (!core.db.prepare("PRAGMA table_info(settings)").all().some((row) => row.name === "updated_at")) {
      core.db.exec("ALTER TABLE settings ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''");
    }
    const switches = new BotRuntimeSwitches(core);
    switches.set("bot.runtime.leases", true);
    switches.set("bot.runtime.leases", false);
    expect(core.db.prepare("SELECT value, updated_at FROM settings WHERE key = 'bot.runtime.leases'").get())
      .toMatchObject({ value: "false", updated_at: expect.stringMatching(/^\d{4}-/) });
  });
});

describe("RuntimeOwnerCoordinator", () => {
  const stale = expect.objectContaining({ code: "STALE_EXECUTION_EPOCH" });
  const conflict = expect.objectContaining({ code: "RUNTIME_OWNER_CONFLICT" });

  it("excludes a second connection until release and retains the epoch across restarts", async () => {
    const dir = tempDirectory();
    const lockPath = join(dir, "owner.lock");
    const path = join(dir, "core.sqlite");
    const first = coordinator(database(path), lockPath);
    const second = coordinator(database(path), lockPath);
    const { instanceId, ownerEpoch } = await first.acquire("main");
    expect(ownerEpoch).toBe(1);
    expect(JSON.parse(readFileSync(lockPath, "utf8"))).toEqual({
      instanceId, engine: "ts-headless", pid: process.pid, host: hostname(), acquiredAt: expect.any(Number),
    });
    if (process.platform !== "win32") expect(statSync(lockPath).mode & 0o777).toBe(0o600);
    await expect(second.acquire("main")).rejects.toBeInstanceOf(RuntimeOwnerConflictError);
    await second.release();
    first.assertOwner(ownerEpoch);
    expect(() => first.assertOwner(2)).toThrow(stale);
    await first.release();
    expect(existsSync(lockPath)).toBe(false);
    expect(() => first.assertOwner(ownerEpoch)).toThrow(stale);
    expect((await second.acquire("main")).ownerEpoch).toBe(2);
    await first.release();
    second.assertOwner(2);
  });

  it("checks both the DB epoch and the instance even with an in-memory lock", async () => {
    const core = database();
    const owner = coordinator(core);
    const other = coordinator(core);
    await owner.acquire("main");
    await expect(other.acquire("main")).rejects.toMatchObject(conflict);
    core.db.exec("UPDATE runtime_owners SET owner_epoch = 2");
    expect(() => owner.assertOwner(1)).toThrow(stale);
    expect(() => owner.assertOwner(2)).toThrow(stale);
    await owner.release();
    expect((await other.acquire("main")).ownerEpoch).toBe(3);
    core.db.exec("UPDATE runtime_owners SET owner_instance_id = 'someone-else'");
    expect(() => other.assertOwner(3)).toThrow(stale);
  });

  it("refuses foreign hosts, unreadable metadata and EPERM without touching the lock", async () => {
    const lockPath = join(tempDirectory(), "owner.lock");
    const owner = coordinator(database(), lockPath);
    const kill = vi.spyOn(process, "kill").mockImplementation(() => { throw Object.assign(new Error(), { code: "EPERM" }); });
    for (const content of ["{", JSON.stringify({ host: "elsewhere", pid: 1 }), JSON.stringify({ host: hostname(), pid: 1 })]) {
      writeFileSync(lockPath, content);
      await expect(owner.acquire("main")).rejects.toMatchObject(conflict);
      expect(readFileSync(lockPath, "utf8")).toBe(content);
    }
    expect(kill).toHaveBeenCalledExactlyOnceWith(1, 0);
  });

  it("cannot apply a dead PID check to a different lock that appeared during the probe", async () => {
    const core = database();
    const dir = tempDirectory();
    const lockPath = join(dir, "owner.lock");
    const replacement = JSON.stringify({ host: hostname(), pid: process.pid, instanceId: "new-owner" });
    writeFileSync(lockPath, JSON.stringify({ host: hostname(), pid: 42, instanceId: "old-owner" }));
    vi.spyOn(process, "kill").mockImplementationOnce(() => {
      writeFileSync(lockPath, replacement);
      throw Object.assign(new Error(), { code: "ESRCH" });
    });
    await expect(coordinator(core, lockPath).acquire("main")).rejects.toMatchObject(conflict);
    expect(readFileSync(lockPath, "utf8")).toBe(replacement);
    expect(readdirSync(dir)).toEqual(["owner.lock"]);
    expect(core.db.prepare("SELECT * FROM runtime_owners").all()).toEqual([]);
  });

  it("fences a revoked file lock and never removes the replacement", async () => {
    const lockPath = join(tempDirectory(), "owner.lock");
    const owner = coordinator(database(), lockPath);
    await owner.acquire("main");
    const original = readFileSync(lockPath, "utf8");
    writeFileSync(lockPath, JSON.stringify({ ...JSON.parse(original), instanceId: "replacement" }));
    expect(() => owner.assertOwner(1)).toThrow(stale);
    renameSync(lockPath, lockPath + ".old");
    writeFileSync(lockPath, original);
    expect(() => owner.assertOwner(1)).toThrow(stale);
    await owner.release();
    expect(readFileSync(lockPath, "utf8")).toBe(original);
  });

  it("cleans up its file if recording the epoch fails", async () => {
    const core = database();
    const lockPath = join(tempDirectory(), "owner.lock");
    core.db.exec("DROP TABLE runtime_owners");
    await expect(coordinator(core, lockPath).acquire("main")).rejects.toThrow(/no such table/);
    expect(existsSync(lockPath)).toBe(false);
  });
});

describe("headless runtime", () => {
  const files = readdirSync(import.meta.dirname).filter((file) => file.endsWith(".ts"));

  it("has no direct desktop imports, including type-only, dynamic and side-effect imports", () => {
    const forbidden = /\b(?:from\s*|import\s*(?:\(\s*)?|require\s*\(\s*)["'`]electron(?:\/|["'`])/u;
    for (const file of files) expect(readFileSync(join(import.meta.dirname, file), "utf8"), file).not.toMatch(forbidden);
  });

  it("bundles all runtime dependencies, runs in plain Node and recovers a dead process's lock", async () => {
    const imports = files.filter((file) => !file.endsWith(".test.ts")).map((file) => `import "./${file}";`).join("\n");
    const entry = normalizePath(join(import.meta.dirname, "headless-probe.mjs"));
    const source = `
      ${imports}
      import assert from "node:assert/strict";
      import { existsSync } from "node:fs";
      import { CoreDatabase } from "../../core/database";
      import { RuntimeOwnerCoordinator } from "./runtime-owner";
      import { BotRuntimeSwitches, BotRuntimeSwitchKey } from "./runtime-switches";
      import { BotRuntimeLogger, exportBotRuntimeDiagnostics } from "./runtime-logger";

      assert.equal(process.versions.electron, undefined);
      const core = new CoreDatabase("core.sqlite");
      const owner = new RuntimeOwnerCoordinator(core, { engine: "ts-headless", lockPath: "owner.lock" });
      const { ownerEpoch } = await owner.acquire("main");
      owner.assertOwner(ownerEpoch);
      if (process.env.CRASH) process.exit(0); // Deliberately skip release and close.
      const flags = new BotRuntimeSwitches(core);
      flags.set(BotRuntimeSwitchKey.Leases, true);
      assert.equal(flags.isEnabled(BotRuntimeSwitchKey.Leases), true);
      const logger = new BotRuntimeLogger();
      logger.info("owner", "acquired", { ownerEpoch });
      const report = exportBotRuntimeDiagnostics(core, logger);
      assert.equal(report.runtimeOwners[0].owner_epoch, ownerEpoch);
      assert.equal(report.recentLogs[0].context.ownerEpoch, ownerEpoch);
      await owner.release();
      core.close();
      assert.equal(core.db.isOpen, false);
      assert.equal(existsSync("owner.lock"), false);
    `;
    // Guard computed imports at runtime too, even when the caller catches the resolution error.
    const banner = `
      import { registerHooks } from "node:module";
      registerHooks({ resolve(name, context, next) {
        if (name === "electron" || name.startsWith("electron/")) {
          process.exitCode = 1;
          throw new Error("Unexpected Electron dependency in " + context.parentURL);
        }
        return next(name, context);
      } });
    `;
    const bundle = await build({
      configFile: false,
      logLevel: "warn",
      plugins: [{
        name: "no-electron",
        enforce: "pre",
        resolveId(id, importer) {
          if (/^electron(?:\/|$)/u.test(id)) throw new Error(`Unexpected Electron dependency in ${importer}`);
          // Give the virtual entry a directory for the runtime's relative imports.
          if (id === "virtual:headless-probe") return entry;
        },
        load(id) {
          if (id === entry) return source;
        },
      }],
      ssr: { target: "node", noExternal: true },
      build: {
        ssr: true,
        target: "node24",
        write: false,
        rolldownOptions: {
          input: "virtual:headless-probe",
          treeshake: false,
          output: { format: "es", codeSplitting: false, banner },
        },
      },
    });
    if (!("output" in bundle)) throw new Error("Expected one headless runtime bundle");
    expect(bundle.output).toHaveLength(1);
    const cwd = tempDirectory();
    const run = (env: NodeJS.ProcessEnv) => {
      const child = spawnSync(process.execPath, ["--input-type=module", "-"], {
        cwd, env, input: bundle.output[0].code, encoding: "utf8", timeout: 5000,
      });
      expect(child.status, child.error?.message ?? child.stderr).toBe(0);
      return child.pid;
    };
    run({});
    const deadPid = run({ CRASH: "1" });
    const lockPath = join(cwd, "owner.lock");
    expect(JSON.parse(readFileSync(lockPath, "utf8")).pid).toBe(deadPid);
    const successor = coordinator(database(join(cwd, "core.sqlite")), lockPath);
    expect((await successor.acquire("main")).ownerEpoch).toBe(3);
    successor.assertOwner(3);
    expect(JSON.parse(readFileSync(lockPath, "utf8")).pid).toBe(process.pid);
    await successor.release();
    expect(existsSync(lockPath)).toBe(false);
  });
});
