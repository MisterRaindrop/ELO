import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import type { CustomMcpSaveRequest } from "../../shared/settings/agent-hub-channels";
import { serializeRemoteArgv } from "../providers/ccmux/ssh-runner";
import type { RemoteCommandRunner } from "../remote";
import { readCustomServer } from "./config-editor";
import { CustomMcpStore } from "./custom-mcp-store";
import { LocalMcpInstaller } from "./local-mcp-installer";
import { installRemoteMcp } from "./remote-mcp-installer";
import { CustomMcpSync } from "./custom-mcp-sync";

const base: CustomMcpSaveRequest = {
  name: "docs.v1", enabled: true, transport: "stdio", command: "npx", args: ["-y", "doc \"server\""],
  env: { LOCALE: "中文" }, scope: "local", clients: ["claude", "codex", "agy"],
};
const host: HostRecord = {
  id: "dev", displayName: "Dev", address: "example.test", sshPort: 22, username: "dev",
  authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "",
};
const claude = ".claude.json";
const codex = ".codex/config.toml";
const agy = ".gemini/config/mcp_config.json";
const existingToml = '# user preferences\nmodel = "user"\n[mcp_servers.other]\ncommand = "keep" # keep too\n';
const existingJson = '{"large":9876543210987654321,"mcpServers":{"other":{"url":"https://user"}}}';
function prepare(dir: string) {
  for (const name of [".claude", ".codex", ".gemini/config"]) mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, codex), existingToml);
  for (const file of [claude, agy]) writeFileSync(join(dir, file), existingJson);
}
let root: string;
let home: string;
let remote: string;
let store: CustomMcpStore;
let engine: CustomMcpSync;
let online = true;
const values = new Map<string, string>();
const run = vi.fn<RemoteCommandRunner["run"]>(async (_, argv, options) => {
  const cmd = serializeRemoteArgv(argv);
  const result = spawnSync("/bin/sh", ["-c", cmd], {
    env: { HOME: remote, PATH: "/bin:/usr/bin" }, input: options?.stdin, encoding: "utf8", timeout: 5000,
  });
  return { stdout: result.stdout, stderr: result.stderr, exitCode: result.status ?? 1 };
});
const read = (path: string, dir = home) => readFileSync(join(dir, path), "utf8");
function makeEngine() {
  return new CustomMcpSync({
    dataDirectory: root, store, homeDir: home, pathEnv: "", remoteRunner: { run },
    listRemoteHosts: () => [{ host, connected: online }],
  });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "elo-sync-"));
  home = join(root, "local");
  remote = join(root, "remote's HOME");
  prepare(home);
  prepare(remote);
  online = true;
  run.mockClear();
  values.clear();
  store = new CustomMcpStore(root, {
    referenceForCustomMcp: (id, kind, key) => [id, kind, key].join(":"),
    getSecret: async ref => values.get(ref) ?? null,
    setSecret: async (ref, value) => { values.set(ref, value); },
    deleteSecret: async ref => values.delete(ref),
  });
  engine = makeEngine();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("custom MCP sync receipts", () => {
  it.each(["", " \t\r\n"])("syncs custom servers into blank JSON files (%j)", async raw => {
    for (const path of [agy, claude]) writeFileSync(join(home, path), raw);
    const server = await store.save({ ...base, clients: ["agy", "claude"] });
    expect((await engine.inspectCatalog()).targets.map(t => t.state)).toEqual(["not_installed", "not_installed"]);
    expect(await engine.syncCatalog()).toMatchObject({ ok: true, syncedCount: 2 });
    for (const path of [agy, claude]) {
      expect(read(path)).toMatch(/^\{[\s\S]*\}\n$/u);
      expect(JSON.parse(read(path)).mcpServers[base.name]).toMatchObject({ command: base.command, args: base.args });
    }
    expect(await engine.delete({ id: server.id, uninstallTargets: true })).toMatchObject({ ok: true });
    for (const path of [agy, claude]) expect(JSON.parse(read(path))).toEqual({ mcpServers: {} });
  });

  it("round trips all three formats, keeps unrelated content, and detects updates after restart", async () => {
    const server = await store.save({ ...base, secretEnvValues: { TOKEN: "secret-one" } });
    expect((await engine.inspectCatalog()).targets.map(t => t.state)).toEqual(Array(3).fill("not_installed"));
    expect(existsSync(join(root, "agent-hub-custom-mcp-receipts.json"))).toBe(false);
    const first = await engine.syncCatalog();
    expect(first).toMatchObject({ ok: true, syncedCount: 3, failedCount: 0 });
    expect(JSON.stringify(first)).not.toContain("secret-one");
    expect(read("agent-hub-custom-mcp-receipts.json", root)).not.toContain("secret-one");
    for (const path of [claude, codex, agy]) {
      const entry = readCustomServer(read(path), base.name, path === codex);
      expect(entry).toEqual({
        ...(path === claude ? { type: "stdio" } : {}), command: base.command, args: base.args,
        env: { LOCALE: "中文", TOKEN: "secret-one" },
      });
      if (process.platform !== "win32") expect(statSync(join(home, path)).mode & 0o777).toBe(0o600);
    }
    expect(read(codex)).toContain(existingToml);
    expect(read(codex)).toContain('[mcp_servers."docs.v1".env]');
    expect(read(agy)).toContain("9876543210987654321");
    expect(read(claude)).toContain("9876543210987654321");
    engine = makeEngine();
    expect((await engine.inspectCatalog()).targets.every(t => t.state === "installed")).toBe(true);
    await store.save({ ...base, id: server.id, secretEnvValues: { TOKEN: "rotated" } });
    expect((await engine.inspectCatalog()).targets.every(t => t.state === "outdated")).toBe(true);
    expect(await engine.syncCatalog()).toMatchObject({ ok: true, syncedCount: 3 });
    expect(read(agy)).toContain("rotated");
    expect(await engine.delete({ id: server.id, uninstallTargets: true })).toMatchObject({ ok: true });
    expect(values.size).toBe(0);
    expect(read(codex)).toBe(existingToml);
    expect(read(claude)).toBe(existingJson);
    expect(read(agy)).toBe(existingJson);
    expect(run).not.toHaveBeenCalled();
  });

  it("writes native disabled tools for Codex and Antigravity", async () => {
    await store.save({ ...base, clients: ["agy", "codex"], disabledTools: ["write"] });
    expect(await engine.syncCatalog()).toMatchObject({ ok: true, syncedCount: 2 });
    expect(readCustomServer(read(codex), base.name, true)).toMatchObject({ disabled_tools: ["write"] });
    expect(readCustomServer(read(agy), base.name, false)).toMatchObject({ disabledTools: ["write"] });
  });

  it.each([{ toolPolicy: "read_only" }, { toolPolicy: "approve_writes" }, { disabledTools: ["write"] }])(
    "fails closed for unsupported persisted restrictions %o", async patch => {
      const server = await store.save({ ...base, clients: ["claude"] });
      writeFileSync(join(root, "agent-hub-custom-mcps.json"), JSON.stringify({ schemaVersion: 1, servers: [{ ...server, ...patch }] }));
      const result = await engine.syncCatalog();
      expect(result.ok).toBe(false);
      expect(result.catalog.targets[0]).toMatchObject({ state: "error", detail: expect.stringMatching(/cannot enforce|disabledTools/) });
      expect(read(claude)).toBe(existingJson);
    });

  it("requires a scoped force and only overwrites that one client", async () => {
    const { id: serverId } = await store.save({ ...base, name: "other", scope: "global" });
    for (const invalid of [{ force: true }, { serverId, hostId: "local", force: true }, { id: serverId, force: true }]) {
      expect((await engine.syncCatalog(invalid)).ok).toBe(false);
    }
    expect(await engine.syncCatalog({ serverId, hostId: "local", client: "agy", force: true })).toMatchObject({ ok: true, syncedCount: 1 });
    expect(read(agy)).toContain("npx");
    expect(read(claude)).toBe(existingJson);
    expect(read(codex)).toBe(existingToml);
    expect(read(agy, remote)).toBe(existingJson);
  });

  it.each([true, false])("rolls back a failed receipt commit, including prior config (remote %s)", async isRemote => {
    const dir = isRemote ? remote : home;
    const { id } = await store.save({ ...base, clients: ["claude"], scope: "selected", hostIds: [isRemote ? host.id : "local"],
      secretEnvValues: { TOKEN: "never-orphan" } });
    const original = engine["persist"].bind(engine);
    let calls = 0;
    vi.spyOn(engine as unknown as { persist: typeof original }, "persist").mockImplementation(data => {
      if (++calls === 2) {
        expect(read(claude, dir)).toContain("never-orphan");
        throw new Error("disk full");
      }
      original(data);
    });
    expect((await engine.syncCatalog()).ok).toBe(false);
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(read(claude, dir)).toBe(existingJson);
    expect((await makeEngine().delete({ id, uninstallTargets: true })).ok).toBe(true);
    expect(values.size).toBe(0);
  });

  it("restores an earlier managed entry when receipt publication fails on update", async () => {
    const input = { ...base, clients: ["codex"] } as const;
    const { id } = await store.save({ ...input, secretEnvValues: { TOKEN: "prior" } });
    await engine.syncCatalog();
    const prior = read(codex);
    await store.save({ ...input, id, secretEnvValues: { TOKEN: "updated" } });
    const original = engine["persist"].bind(engine);
    vi.spyOn(engine as unknown as { persist: typeof original }, "persist")
      .mockImplementationOnce(original).mockImplementationOnce(() => { throw new Error("full"); });
    expect((await engine.syncCatalog()).ok).toBe(false);
    expect(read(codex)).toBe(prior);
    expect((await makeEngine().delete({ id, uninstallTargets: true })).ok).toBe(true);
    expect(read(codex)).toBe(existingToml);
  });

  it("keeps pending ownership across restart if concurrent edits block rollback and cleanup", async () => {
    const { id } = await store.save({ ...base, clients: ["claude"], secretEnvValues: { TOKEN: "pending" } });
    const original = engine["persist"].bind(engine);
    let committed = "";
    vi.spyOn(engine as unknown as { persist: typeof original }, "persist")
      .mockImplementationOnce(original).mockImplementationOnce(() => {
        committed = read(claude);
        writeFileSync(join(home, claude), committed.replace('"npx"', '"edited"'));
        throw new Error("full");
      });
    expect((await engine.syncCatalog()).ok).toBe(false);
    expect(read(claude)).toContain("edited");
    expect(JSON.parse(read("agent-hub-custom-mcp-receipts.json", root)).receipts[0].pending).toBe(true);
    expect((await makeEngine().delete({ id, uninstallTargets: true })).ok).toBe(false);
    expect(values.size).toBe(1);
    expect(store.list()).toHaveLength(1);
    writeFileSync(join(home, claude), committed);
    expect((await makeEngine().delete({ id, uninstallTargets: true })).ok).toBe(true);
    expect(read(claude)).toBe(existingJson);
    expect(values.size).toBe(0);
  });

  it("retains catalog and secrets when an unreceipted matching name cannot be safely removed", async () => {
    const { id } = await store.save({ ...base, name: "other", secretEnvValues: { TOKEN: "keep" } });
    expect(await engine.delete({ id, uninstallTargets: true })).toMatchObject({ ok: false, failedCount: 3 });
    expect(store.list()[0].id).toBe(id);
    expect(values.size).toBe(1);
  });

  it("does not back up custom credentials during later managed installs locally or over SSH", async () => {
    const { id } = await store.save({ ...base, scope: "global", secretEnvValues: { TOKEN: "sensitive" } });
    expect((await engine.syncCatalog()).syncedCount).toBe(6);
    const managed = new LocalMcpInstaller({ homeDir: home, pathEnv: "", verifyAfterMs: 0,
      expected: { command: "/bin/moshi-mcp-stdio", args: ["--profile", "stable"], profile: "stable" } });
    for (const client of base.clients) {
      expect((await managed.installTarget(client + ":default")).ok).toBe(true);
      expect((await installRemoteMcp(host, client, { runner: { run }, profile: "stable" })).ok).toBe(true);
    }
    expect((await engine.delete({ id, uninstallTargets: true })).ok).toBe(true);
    expect(values.size).toBe(0);
    for (const dir of [home, remote]) for (const path of [claude, codex, agy]) {
      expect(read(path, dir)).not.toContain("sensitive");
      expect(existsSync(join(dir, path + ".moshi-backup"))).toBe(false);
    }
  });

  it("protects unmanaged and user-edited entries even during forced cleanup", async () => {
    const request = { ...base, name: "other", clients: ["codex"] } as const;
    const server = await store.save(request);
    expect((await engine.inspectCatalog()).targets[0].state).toBe("conflict");
    expect(await engine.syncCatalog()).toMatchObject({ ok: false, failedCount: 1 });
    expect(read(codex)).toBe(existingToml);
    expect(await engine.syncCatalog({ serverId: server.id, client: "codex", hostId: "local", force: true })).toMatchObject({ ok: true });
    const edited = read(codex).replace('"npx"', '"user replacement"');
    writeFileSync(join(home, codex), edited);
    expect((await engine.inspectCatalog()).targets[0].state).toBe("conflict");
    expect(await engine.delete({ id: server.id, uninstallTargets: true })).toMatchObject({ ok: false });
    await store.save({ ...request, id: server.id, enabled: false });
    expect(await engine.syncCatalog({ serverId: server.id, client: "codex", hostId: "local", force: true })).toMatchObject({ ok: false });
    expect(await engine.delete({ id: server.id })).toMatchObject({ ok: true });
    expect(read(codex)).toBe(edited);
  });

  it("syncs HTTP headers and removes only obsolete entries after narrowing, renaming and disabling", async () => {
    const http = {
      ...base, transport: "http", url: "https://docs.example/mcp", headers: { "X-Tag": "test" },
      secretHeaderValues: { Authorization: "Bearer secret" },
    } as const;
    const server = await store.save(http);
    await engine.syncCatalog();
    expect(readCustomServer(read(claude), base.name, false)).toMatchObject({ type: "http", url: http.url });
    expect(readCustomServer(read(agy), base.name, false)).toEqual({
      url: http.url, headers: { "X-Tag": "test", Authorization: "Bearer secret" },
    });
    expect(readCustomServer(read(codex), base.name, true)).toMatchObject({ http_headers: { Authorization: "Bearer secret" } });
    expect(await engine.save({ ...http, id: server.id, clients: ["agy"] })).toMatchObject({ ok: true });
    expect(read(codex)).toBe(existingToml);
    expect(read(claude)).toBe(existingJson);
    expect(read(agy)).toContain(base.name);
    const renamed = { ...http, id: server.id, name: "new_name", clients: ["agy"] } as const;
    await engine.save(renamed);
    expect(read(agy)).toBe(existingJson);
    await engine.syncCatalog();
    expect(read(agy)).toContain("new_name");
    await engine.save({ ...renamed, enabled: false });
    expect(read(agy)).toBe(existingJson);
  });

  it("does not overwrite malformed files or write when a credential is missing", async () => {
    writeFileSync(join(home, codex), "[invalid");
    const saved = await store.save({ ...base, secretEnvValues: { SECRET: "gone" } });
    values.clear();
    expect(await engine.syncCatalog({ serverId: saved.id })).toMatchObject({ ok: false, failedCount: 3 });
    expect(read(claude)).toBe(existingJson);
    expect(read(agy)).toBe(existingJson);
    expect(read(codex)).toBe("[invalid");
  });

  it.skipIf(process.platform === "win32")("uses stdin for SSH sync, caches reads and preserves offline receipts for retry", async () => {
    const request = { ...base, scope: "global", secretEnvValues: { KEY: "example-secret" } } as const;
    const server = await store.save(request);
    await engine.inspectCatalog(false);
    expect(run).not.toHaveBeenCalled();
    const result = await engine.syncCatalog({ hostId: host.id, serverId: server.id });
    expect(result).toMatchObject({ ok: true, syncedCount: 3 });
    expect(read(claude)).toBe(existingJson);
    for (const path of [claude, codex, agy]) {
      expect(read(path, remote)).toContain("example-secret");
      expect(statSync(join(remote, path)).mode & 0o777).toBe(0o600);
    }
    expect(run.mock.calls.every(([, args]) => !args.join(" ").includes("example-secret"))).toBe(true);
    expect(run.mock.calls.filter(([, , options]) => options?.stdin?.includes("example-secret"))).toHaveLength(3);
    run.mockClear();
    expect((await engine.inspectCatalog(false)).targets.filter(t => t.state === "installed")).toHaveLength(3);
    expect(run).not.toHaveBeenCalled();
    online = false;
    expect(await engine.syncCatalog()).toMatchObject({ ok: true, syncedCount: 3, failedCount: 3 });
    expect(await engine.delete({ id: server.id, uninstallTargets: true })).toMatchObject({ ok: false });
    expect(store.list()).toHaveLength(1);
    online = true;
    expect(await engine.save({ ...request, id: server.id, scope: "selected", hostIds: ["local"] })).toMatchObject({ ok: true });
    for (const path of [claude, codex, agy]) expect(read(path, remote)).toBe(path === codex ? existingToml : existingJson);
    const remoteOnly = { ...base, id: server.id, scope: "selected", hostIds: [host.id], clients: ["agy"] } as const;
    await engine.save(remoteOnly);
    expect(await engine.syncCatalog({ serverId: server.id, hostId: "local" })).toMatchObject({ ok: true, syncedCount: 0 });
    expect(await engine.syncCatalog()).toMatchObject({ ok: true, syncedCount: 1 });
    expect(read(agy)).toBe(existingJson);
    expect(read(agy, remote)).toContain(base.name);
    expect(await engine.delete({ id: server.id, uninstallTargets: true })).toMatchObject({ ok: true });
    expect(read(agy, remote)).toBe(existingJson);
  });
});
