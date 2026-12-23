import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { IpcMain, IpcMainInvokeEvent } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginCapabilityKind } from "../../shared/plugins/plugin-capabilities";
import { pluginInstallChannels, type ThirdPartyPluginSource } from "../../shared/plugins/plugin-install-channels";
import { LocalFileAccess } from "../plugins/plugin-file-access";
import { PluginRemoteService } from "../plugins/plugin-remote-service";
import { ExternalPluginWorkerHost, type ExternalWorkerSpawnContext } from "./external-plugin-worker-host";
import { registerPluginInstallIpc, ThirdPartyPluginInstaller } from "./plugin-installer";

const key = "acme.notes";
const manifest = {
  manifestVersion: 1,
  publisher: "acme",
  id: "notes",
  name: "Notes",
  description: "Reads notes from a configured host",
  version: "1.2.0",
  engines: { moshi: ">=0.20.0" },
  execution: "trusted-worker",
  pluginApi: 1,
  main: "dist/worker.mjs",
  contributes: {},
  capabilities: [{ kind: "remote:read", paths: ["~/notes/**"] }, { kind: "secrets:own" }],
};
const fullConsent: PluginCapabilityKind[] = ["remote:read", "secrets:own"];
let root: string;
let source: Extract<ThirdPartyPluginSource, { kind: "local-dir" }>;
let data: string;
let installer: ThirdPartyPluginInstaller;

function writeManifest(overrides: Record<string, unknown> = {}): Promise<void> {
  return writeFile(join(source.path, "moshi-plugin.json"), JSON.stringify({ ...manifest, ...overrides }));
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "elo-plugin-installer-test-")));
  source = { kind: "local-dir", path: join(root, "source") };
  data = join(root, "profile");
  installer = new ThirdPartyPluginInstaller(data);
  await mkdir(join(source.path, "dist"), { recursive: true });
  await writeFile(join(source.path, "dist/worker.mjs"), "export const worker = true;");
  await writeManifest();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe("ThirdPartyPluginInstaller", () => {
  it("reviews a local plugin, shows remote scopes, and hashes the reviewed files deterministically", async () => {
    const first = await installer.inspectSource(source);
    expect(first).toMatchObject({
      pluginKey: key, name: "Notes", version: "1.2.0", publisher: "acme",
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
      declaredCapabilities: manifest.capabilities, alreadyInstalled: false,
    });
    expect(first.riskSummary).toEqual(expect.arrayContaining([
      expect.stringContaining("~/notes/**"), expect.stringContaining("secrets"),
    ]));
    const worker = join(source.path, "dist/worker.mjs");
    await chmod(worker, 0o755);
    const executable = await installer.inspectSource(source);
    expect(executable.sha256).not.toBe(first.sha256);
    await mkdir(join(source.path, ".git"));
    await writeFile(join(source.path, ".git", "config"), "metadata");
    expect((await installer.inspectSource(source)).sha256).toBe(executable.sha256);
    const installed = await installer.install(source, fullConsent, executable.sha256);
    expect((await stat(join(installed.installDir, "dist/worker.mjs"))).mode & 0o100).toBe(0o100);
    expect(await readdir(installed.installDir)).toEqual(["dist", "moshi-plugin.json"]);
  });

  it.each([["elo", "knowledge"], ["moshi", "knowledge"], ["elo", "skin-studio"], ["moshihub", "knowledge"]])(
    "rejects reserved ID %s.%s", async (publisher, id) => {
      await writeManifest({ publisher, id });
      await expect(installer.inspectSource(source)).rejects.toThrow(/reserved plugin id/iu);
    },
  );

  it("rejects symlink escapes, invalid manifest fields, and traversal paths", async () => {
    await writeFile(join(root, "outside"), "secret");
    const link = join(source.path, "escaped");
    await symlink(join(root, "outside"), link);
    await expect(installer.inspectSource(source)).rejects.toThrow(/symbolic link/u);
    await rm(link);
    await writeManifest({ main: "../outside.js" });
    await expect(installer.inspectSource(source)).rejects.toThrow(/relative path/u);
    await writeManifest({ unexpected: true });
    await expect(installer.inspectSource(source)).rejects.toThrow(/invalid plugin manifest/iu);
  });

  it("rebases links to files inside the package when installing", async () => {
    await symlink(join(source.path, "dist/worker.mjs"), join(source.path, "worker.mjs"));
    await writeManifest({ main: "worker.mjs" });
    const review = await installer.inspectSource(source);
    const installed = await installer.install(source, fullConsent, review.sha256);
    await rm(source.path, { recursive: true });
    expect(await realpath(join(installed.installDir, "worker.mjs"))).toBe(join(installed.installDir, "dist/worker.mjs"));
  });

  it("requires inspection, rejects unreviewed hashes, and detects worker file tampering", async () => {
    await expect(installer.install(source, fullConsent)).rejects.toThrow(/inspect/iu);
    const review = await installer.inspectSource(source);
    await expect(installer.install(source, fullConsent, "0".repeat(64))).rejects.toThrow(/reviewed SHA-256/u);
    await writeFile(join(source.path, "dist/worker.mjs"), "export const worker = false;");
    await expect(installer.install(source, fullConsent, review.sha256)).rejects.toThrow(/SHA-256 changed/u);
    expect(await installer.listInstalled()).toEqual([]);
    expect(await readdir(join(data, "installed-plugins"))).toEqual([]);
  });

  it("fails closed without consent for every declared capability", async () => {
    await installer.inspectSource(source);
    await expect(installer.install(source, ["secrets:own"])).rejects.toThrow(/require consent: remote:read/u);
    expect(await installer.listInstalled()).toEqual([]);
    expect(await readdir(join(data, "installed-plugins"))).toEqual([]);
  });

  it("persists install, enable, disable and consent changes and removes the installation", async () => {
    const review = await installer.inspectSource(source);
    const installed = await installer.install(source, fullConsent, review.sha256);
    expect(installed.installDir).toBe(join(data, "installed-plugins", key));
    const registry = join(data, "installed-plugins", "registry.json");
    expect((await stat(registry)).mode & 0o777).toBe(0o600);
    const reopened = new ThirdPartyPluginInstaller(data);
    expect(await reopened.listInstalled()).toEqual([installed]);
    expect((await reopened.inspectSource(source)).alreadyInstalled).toBe(true);
    await expect(reopened.install(source, fullConsent)).rejects.toThrow(/already installed/u);
    expect((await reopened.setEnabled(key, false)).enabled).toBe(false);
    expect((await reopened.updateConsent(key, ["secrets:own"])).consentedCapabilities).toEqual(["secrets:own"]);
    await expect(reopened.setEnabled(key, true)).rejects.toThrow(/require consent/u);
    await reopened.updateConsent(key, fullConsent);
    expect((await reopened.setEnabled(key, true)).enabled).toBe(true);
    await reopened.uninstall(key);
    await expect(stat(installed.installDir)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await installer.listInstalled()).toEqual([]);
    expect(await readdir(join(data, "installed-plugins"))).toEqual(["registry.json"]);
  });

  it("serializes concurrent installs through separate installers for the same registry", async () => {
    const second = new ThirdPartyPluginInstaller(data);
    const another = { kind: "local-dir" as const, path: join(root, "other") };
    await mkdir(join(another.path, "dist"), { recursive: true });
    await writeFile(join(another.path, "dist/worker.mjs"), "export const worker = true;");
    await writeFile(join(another.path, "moshi-plugin.json"), JSON.stringify({ ...manifest, id: "other" }));
    await Promise.all([installer.inspectSource(source), second.inspectSource(another)]);
    await Promise.all([installer.install(source, fullConsent), second.install(another, fullConsent)]);
    expect((await installer.listInstalled()).map((entry) => entry.pluginKey).sort()).toEqual([key, "acme.other"]);
  });

  it.skipIf(process.platform === "win32")("clones a shallow Git source and installs the reviewed commit", async () => {
    const git = (...args: string[]) => execFileSync("git", ["-C", source.path, ...args], { encoding: "utf8" }).trim();
    git("init", "-b", "main");
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "Package");
    const sha = git("rev-parse", "HEAD");
    const bin = join(root, "bin");
    await mkdir(bin);
    // Route SSH transport to a local Git upload-pack fixture.
    await writeFile(join(bin, "ssh"), '#!/bin/sh\n[ "$1" = "-G" ] && exit 0\nexec git upload-pack "$PLUGIN_TEST_REPO"\n', { mode: 0o700 });
    vi.stubEnv("PATH", bin + delimiter + (process.env.PATH ?? ""));
    vi.stubEnv("PLUGIN_TEST_REPO", source.path);
    const remote = { kind: "git-url" as const, url: "git@example.com:plugin", ref: sha };
    const review = await installer.inspectSource(remote);
    expect(review.sha256).toBe((await installer.inspectSource(source)).sha256);
    await writeFile(join(source.path, "dist/worker.mjs"), "export const worker = false;");
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "New package");
    const installed = await installer.install(remote, fullConsent, review.sha256);
    expect(await readdir(installed.installDir)).toEqual(["dist", "moshi-plugin.json"]);
    expect(await readFile(join(installed.installDir, "dist/worker.mjs"), "utf8")).toContain("worker = true");
  });

  it.each([
    { url: "--upload-pack=echo" },
    { url: "file:///private/tmp/plugin" },
    { url: "ext::echo" },
    { url: "ssh://-oProxyCommand=test@example.com/repo" },
    { url: "https://example.com/repo", ref: "--upload-pack=echo" },
    { url: "git@example.com:repo", ref: "refs/heads/-upload-pack" },
  ])("rejects unsafe Git source %j", async (git) => {
    await expect(installer.inspectSource({ kind: "git-url", ...git })).rejects.toThrow(/invalid git|git source must/iu);
  });
});

function testWorker() {
  return { pid: 123, request: vi.fn(async () => "running"), dispose: vi.fn(async () => undefined), kill: vi.fn(), onExit: vi.fn() };
}

describe("ExternalPluginWorkerHost installed packages", () => {
  it("honors persisted consent and scopes, stops on revocation, and discovers installs alongside registered plugins", async () => {
    await installer.inspectSource(source);
    const installed = await installer.install(source, fullConsent);
    await mkdir(join(root, "notes"));
    await writeFile(join(root, "notes", "approved.txt"), "approved");
    await writeFile(join(root, "outside"), "secret");
    await symlink(join(root, "outside"), join(root, "notes", "escape"));
    const handle = testWorker();
    const spawnWorker = vi.fn(async (_context: ExternalWorkerSpawnContext) => handle);
    const executor = vi.fn(async () => ({ ok: true as const, value: "granted" }));
    const host = new ExternalPluginWorkerHost({
      dataDirectory: data, spawnWorker, executeHostCall: executor,
      remoteFiles: new PluginRemoteService(async () => new LocalFileAccess(root)),
    });
    host.registerPlugin({
      rawManifest: { ...manifest, id: "explicit", capabilities: [] },
      rootDir: source.path, dataDir: data, enabled: true, grantedCapabilities: [],
    });
    expect(spawnWorker).not.toHaveBeenCalled();
    await expect(host.invoke(key, "ping", {})).resolves.toBe("running");
    const context = spawnWorker.mock.calls[0]![0];
    expect(context.rootDir).toBe(installed.installDir);
    const signal = new AbortController().signal;
    await expect(context.executeHostCall("secrets.get", { key: "test" }, signal)).resolves.toMatchObject({ ok: true });
    await expect(context.executeHostCall("hosts.list", {}, signal)).resolves.toMatchObject({ code: "capability_denied" });
    await expect(context.executeHostCall("remote.readFile", { hostId: "test", path: "~/notes/approved.txt" }, signal)).resolves.toMatchObject({
      ok: true, value: { data: "approved" },
    });
    for (const path of ["~/outside", "~/notes/escape"]) {
      await expect(context.executeHostCall("remote.readFile", { hostId: "test", path }, signal)).resolves.toMatchObject({ code: "capability_denied" });
    }
    expect(executor).toHaveBeenCalledTimes(1);
    await host.installer!.updateConsent(key, ["secrets:own"]);
    expect(handle.dispose).toHaveBeenCalledOnce();
    await expect(host.invoke(key, "ping", {})).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    await expect(context.executeHostCall("secrets.get", { key: "test" }, signal)).resolves.toMatchObject({ code: "not_permitted" });
    await host.installer!.updateConsent(key, fullConsent);
    await host.disablePlugin(key);
    await expect(host.invoke(key, "ping", {})).rejects.toMatchObject({ code: "PLUGIN_DISABLED" });
    await host.setPluginEnabled(key, true);
    await host.invoke(key, "ping", {});
    expect(host.listRegisteredPlugins().map((plugin) => plugin.pluginKey)).toEqual(["acme.explicit", key]);
    await installer.uninstall(key);
    expect(handle.dispose).toHaveBeenCalledTimes(2);
    await expect(host.invoke(key, "ping", {})).rejects.toMatchObject({ code: "PLUGIN_NOT_FOUND" });
    await host.disposeAll();
  });

  it("waits for a starting worker to stop before removing its installation", async () => {
    await installer.inspectSource(source);
    const installed = await installer.install(source, fullConsent);
    const handle = testWorker();
    let resolveSpawn!: (worker: ReturnType<typeof testWorker>) => void;
    const spawnWorker = vi.fn(() => new Promise<ReturnType<typeof testWorker>>((resolve) => {
      resolveSpawn = resolve;
    }));
    const executor = vi.fn(async () => ({ ok: true as const, value: null }));
    const host = new ExternalPluginWorkerHost({ dataDirectory: data, spawnWorker, executeHostCall: executor });
    const launch = host.invoke(key, "ping", {});
    const denied = expect(launch).rejects.toMatchObject({ code: "PLUGIN_DISABLED" });
    await vi.waitFor(() => expect(spawnWorker).toHaveBeenCalledOnce());
    const remove = installer.uninstall(key);
    await vi.waitFor(() => expect(host.listRegisteredPlugins()).toEqual([]));
    expect((await stat(installed.installDir)).isDirectory()).toBe(true);
    resolveSpawn(handle);
    await Promise.all([remove, denied]);
    expect(handle.dispose).toHaveBeenCalledWith("disable");
    await expect(stat(installed.installDir)).rejects.toMatchObject({ code: "ENOENT" });
    await host.disposeAll();
  });

  it("refuses to launch an enabled plugin when its installed content changed", async () => {
    await installer.inspectSource(source);
    const installed = await installer.install(source, fullConsent);
    const path = join(installed.installDir, "dist/worker.mjs");
    await writeFile(path, await readFile(path, "utf8") + "\n// changed");
    const spawnWorker = vi.fn(async () => testWorker());
    const host = new ExternalPluginWorkerHost({ dataDirectory: data, spawnWorker });
    await expect(host.invoke(key, "ping", {})).rejects.toMatchObject({
      code: "INVALID_MANIFEST", message: expect.stringContaining("SHA-256 verification failed"),
    });
    expect(spawnWorker).not.toHaveBeenCalled();
    await host.disposeAll();
  });
});

it("binds IPC approval to a review in the trusted window's main frame", async () => {
  const handlers = new Map<string, Parameters<IpcMain["handle"]>[1]>();
  const ipc = {
    handle: (channel: string, handler: Parameters<IpcMain["handle"]>[1]) => { handlers.set(channel, handler); },
    removeHandler: (channel: string) => { handlers.delete(channel); },
  };
  const frame = {};
  const event = { sender: { mainFrame: frame }, senderFrame: frame } as IpcMainInvokeEvent;
  const untrusted = { ...event, senderFrame: {} } as IpcMainInvokeEvent;
  const remove = registerPluginInstallIpc(ipc, installer, () => true);
  const inspect = handlers.get(pluginInstallChannels.inspectSource)!;
  const install = handlers.get(pluginInstallChannels.install)!;
  expect(() => inspect(untrusted, source)).toThrow(/untrusted/iu);
  const review = await inspect(event, source);
  const request = { source, sha256: review.sha256, consentedCapabilities: fullConsent };
  expect(() => install({ ...event, sender: { mainFrame: frame } } as IpcMainInvokeEvent, request)).toThrow(/this window/u);
  await expect(install(event, request)).resolves.toMatchObject({ pluginKey: key, enabled: true });
  remove();
  expect(handlers.size).toBe(0);
});
