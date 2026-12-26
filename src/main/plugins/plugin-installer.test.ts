import { mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ipcMain, type IpcMainInvokeEvent } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pluginInstallChannels } from "../../shared/custom-agents";
import { pluginChannels } from "../../shared/plugins/plugin-ipc";
import { parsePluginManifest, PLUGIN_MANIFEST_FILE } from "../../shared/plugins/plugin-manifest";
import { wrapCommandAsync } from "../sandbox";
import type { PluginFrameHost } from "./plugin-frame-host";
import { installThirdPartyPlugin, previewPluginInstall, uninstallThirdPartyPlugin } from "./plugin-installer";
import { PluginService } from "./plugin-service";
import { registerPluginIpc } from "./register-plugin-ipc";

vi.mock("electron", () => ({ ipcMain: { handle: vi.fn(), removeHandler: vi.fn() } }));
vi.mock("../sandbox", () => ({ wrapCommandAsync: vi.fn() }));

const manifest = {
  manifestVersion: 1, id: "tools", publisher: "example", name: "Example tools", version: "1.2.3",
  description: "Example plugin", engines: { moshi: ">=0.9.0" }, execution: "trusted-worker", pluginApi: 1,
  main: "dist/worker.mjs", contributes: { panels: [{ id: "panel", title: "Panel", entry: "dist/index.html", ui: "html", placement: "global-sidebar" }] },
  capabilities: [{ kind: "storage:own" }, { kind: "remote:read", paths: ["~/logs/**", "/var/log/example"] }],
};
const pluginId = "example.tools";
const approvedCapabilities = ["storage:own", "remote:read"];

let root: string;
let sourcePath: string;
let targetRoot: string;

async function writeManifest(contents: unknown, name = PLUGIN_MANIFEST_FILE) {
  await writeFile(join(sourcePath, name), JSON.stringify(contents));
}

beforeEach(async () => {
  vi.clearAllMocks();
  root = await realpath(await mkdtemp(join(tmpdir(), "elo-plugin-install-")));
  sourcePath = join(root, "source");
  targetRoot = join(root, "installed");
  await mkdir(join(sourcePath, "dist"), { recursive: true });
  await writeManifest(manifest);
  await writeFile(join(sourcePath, "dist", "worker.mjs"), 'throw new Error("installer must never run me");');
  await writeFile(join(sourcePath, "dist", "index.html"), "<p>Panel</p>");
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe("third-party plugin installer", () => {
  it("previews a qualified ID and scoped capabilities without changing the filesystem", async () => {
    expect(parsePluginManifest(manifest).ok).toBe(true);
    await expect(previewPluginInstall(sourcePath)).resolves.toEqual({ ok: true, manifest: {
      id: pluginId, name: manifest.name, version: manifest.version, description: manifest.description,
      capabilities: [{ kind: "storage:own" }, { kind: "remote:read", detail: "~/logs/**\n/var/log/example" }],
    } });
    expect(await readdir(root)).toEqual(["source"]);
  });

  it.each([PLUGIN_MANIFEST_FILE, "elo-plugin.json"])("installs and uninstalls a package with %s", async (manifestName) => {
    await rm(join(sourcePath, PLUGIN_MANIFEST_FILE));
    await writeManifest(manifest, manifestName);
    const installDir = join(targetRoot, pluginId);
    await expect(installThirdPartyPlugin({ sourcePath, targetRoot, approvedCapabilities })).resolves.toEqual({ ok: true, pluginId, installDir });
    await expect(readdir(targetRoot)).resolves.toEqual([pluginId]);
    expect(await readFile(join(installDir, "dist", "index.html"), "utf8")).toBe("<p>Panel</p>");
    expect(JSON.parse(await readFile(join(installDir, manifestName), "utf8"))).toEqual(manifest);
    const consent = JSON.parse(await readFile(join(installDir, ".install-consent.json"), "utf8"));
    expect(consent).toEqual({ pluginId, approvedCapabilities, capabilities: manifest.capabilities, installedAt: expect.any(String) });
    expect(new Date(consent.installedAt).toISOString()).toBe(consent.installedAt);

    await expect(uninstallThirdPartyPlugin({ pluginId, targetRoot })).resolves.toEqual({ ok: true, pluginId });
    await expect(readdir(targetRoot)).resolves.toEqual([]);
    await expect(previewPluginInstall(sourcePath)).resolves.toMatchObject({ ok: true });
  });

  it("fails closed when approvals omit a declared capability", async () => {
    await expect(previewPluginInstall(sourcePath)).resolves.toMatchObject({ ok: true });
    for (const approvals of [[], ["storage:own"], ["Storage:Own", "remote:read"]]) {
      await expect(installThirdPartyPlugin({ sourcePath, targetRoot, approvedCapabilities: approvals })).resolves.toMatchObject({ ok: false });
    }
    await writeManifest({ ...manifest, capabilities: [...manifest.capabilities, { kind: "hosts:read" }] });
    await expect(installThirdPartyPlugin({ sourcePath, targetRoot, approvedCapabilities })).resolves.toMatchObject({
      ok: false, error: expect.stringContaining("hosts:read"),
    });
    expect(await readdir(root)).toEqual(["source"]);
  });

  it.each([
    { publisher: "moshi", id: "knowledge" }, { publisher: "moshi", id: "skin-studio" }, { publisher: "elo" },
    { main: "../outside.mjs" }, { main: "/opt/worker.mjs" }, { main: "dist/missing.mjs" }, { id: "../tools" },
    { capabilities: [{ kind: "system:exec" }] }, { extra: true },
  ])("rejects invalid or reserved manifests (%j)", async (invalid) => {
    await writeManifest({ ...manifest, ...invalid });
    await expect(previewPluginInstall(sourcePath)).resolves.toMatchObject({ ok: false, error: expect.any(String) });
    await expect(installThirdPartyPlugin({ sourcePath, targetRoot, approvedCapabilities })).resolves.toMatchObject({ ok: false });
    if (await readdir(root).then((names) => names.includes("installed"))) expect(await readdir(targetRoot)).toEqual([]);
  });

  it("requires an unambiguous manifest and an existing source directory", async () => {
    for (const path of ["source", join(root, "missing"), join(sourcePath, PLUGIN_MANIFEST_FILE), `${root}/source/../source`]) {
      await expect(previewPluginInstall(path)).resolves.toMatchObject({ ok: false });
    }
    await writeManifest(manifest, "elo-plugin.json");
    await expect(previewPluginInstall(sourcePath)).resolves.toMatchObject({ ok: false, error: expect.stringContaining("both") });
    await rm(join(sourcePath, "elo-plugin.json"));
    await writeFile(join(sourcePath, PLUGIN_MANIFEST_FILE), "{");
    await expect(previewPluginInstall(sourcePath)).resolves.toMatchObject({ ok: false, error: expect.stringContaining("JSON") });
    await rm(join(sourcePath, PLUGIN_MANIFEST_FILE));
    await expect(previewPluginInstall(sourcePath)).resolves.toMatchObject({ ok: false, error: expect.stringContaining(PLUGIN_MANIFEST_FILE) });
  });

  it.skipIf(process.platform === "win32")("rejects escaping symlinks anywhere in the tree and cleans up failed staging", async () => {
    const outside = join(root, "outside.txt");
    await writeFile(outside, "external file");
    await symlink(outside, join(sourcePath, "dist", "outside.txt"));
    const escaped = { ok: false, error: expect.stringContaining("escapes") };
    await expect(previewPluginInstall(sourcePath)).resolves.toMatchObject(escaped);
    await expect(installThirdPartyPlugin({ sourcePath, targetRoot, approvedCapabilities })).resolves.toMatchObject(escaped);
    await expect(readdir(targetRoot)).resolves.toEqual([]);
    await expect(readFile(outside, "utf8")).resolves.toBe("external file");
    await rm(join(sourcePath, PLUGIN_MANIFEST_FILE));
    await symlink(outside, join(sourcePath, PLUGIN_MANIFEST_FILE));
    await expect(previewPluginInstall(sourcePath)).resolves.toMatchObject(escaped);
  });

  it.skipIf(process.platform === "win32")("rebases internal links to the installed copy", async () => {
    await symlink(join(sourcePath, "dist"), join(sourcePath, "linked"));
    await writeManifest({ ...manifest, main: "linked/worker.mjs" });
    const installDir = join(targetRoot, pluginId);
    await expect(installThirdPartyPlugin({ sourcePath, targetRoot, approvedCapabilities })).resolves.toMatchObject({ ok: true });
    await rm(sourcePath, { recursive: true });
    await expect(readlink(join(installDir, "linked"))).resolves.toBe("dist");
    await expect(readFile(join(installDir, "linked", "worker.mjs"), "utf8")).resolves.toContain("installer must never run me");
  });

  it("will not copy a forged consent record or install inside the source directory", async () => {
    await writeFile(join(sourcePath, ".install-consent.json"), "{}");
    await expect(previewPluginInstall(sourcePath)).resolves.toMatchObject({ ok: false, error: expect.stringContaining("reserved file") });
    await expect(installThirdPartyPlugin({ sourcePath, targetRoot, approvedCapabilities })).resolves.toMatchObject({ ok: false });
    await expect(readdir(targetRoot)).resolves.toEqual([]);
    await rm(join(sourcePath, ".install-consent.json"));
    await expect(installThirdPartyPlugin({ sourcePath, targetRoot: join(sourcePath, "installed"), approvedCapabilities })).resolves.toMatchObject({ ok: false });
    await expect(readdir(sourcePath)).resolves.toEqual(["dist", PLUGIN_MANIFEST_FILE]);
  });

  it("publishes one copy during concurrent installation and preserves it on duplicate requests", async () => {
    const install = () => installThirdPartyPlugin({ sourcePath, targetRoot, approvedCapabilities });
    const results = await Promise.all([install(), install()]);
    expect(results.filter(({ ok }) => ok)).toHaveLength(1);
    await writeFile(join(sourcePath, "dist", "index.html"), "modified");
    await expect(install()).resolves.toMatchObject({ ok: false, error: expect.stringContaining("already installed") });
    await expect(readFile(join(targetRoot, pluginId, "dist", "index.html"), "utf8")).resolves.toBe("<p>Panel</p>");
    await expect(readdir(targetRoot)).resolves.toEqual([pluginId]);
  });

  it.skipIf(process.platform === "win32")("rejects uninstall traversal, reserved IDs and destination symlinks", async () => {
    await mkdir(targetRoot);
    await symlink(sourcePath, join(targetRoot, pluginId));
    for (const id of ["../source", "example/tools", "moshi.knowledge", pluginId]) {
      await expect(uninstallThirdPartyPlugin({ pluginId: id, targetRoot })).resolves.toMatchObject({ ok: false });
    }
    await expect(readdir(sourcePath)).resolves.toContain(PLUGIN_MANIFEST_FILE);
    await expect(readlink(join(targetRoot, pluginId))).resolves.toBe(sourcePath);
  });

  it("preserves an unregistered directory with a valid plugin ID", async () => {
    const foreignDirectory = join(targetRoot, pluginId);
    await mkdir(foreignDirectory, { recursive: true });
    await writeFile(join(foreignDirectory, "keep.txt"), "user data");
    await expect(uninstallThirdPartyPlugin({ pluginId, targetRoot })).resolves.toMatchObject({ ok: false });
    await expect(readFile(join(foreignDirectory, "keep.txt"), "utf8")).resolves.toBe("user data");
  });
});

describe("plugin installer IPC", () => {
  const frame = {};
  const event = { sender: { mainFrame: frame }, senderFrame: frame } as IpcMainInvokeEvent;
  const frames = {} as PluginFrameHost;
  const service = { list: vi.fn(() => []), refreshThirdPartyPlugins: vi.fn() } as unknown as PluginService;
  const handlers = () => new Map(vi.mocked(ipcMain.handle).mock.calls);

  it("keeps existing registration and disposal compatible without installer options", () => {
    const dispose = registerPluginIpc(service, frames, () => true);
    expect([...handlers().keys()]).toEqual(Object.values(pluginChannels));
    expect(handlers().get(pluginChannels.list)?.(event)).toEqual([]);
    vi.mocked(ipcMain.removeHandler).mockClear();
    dispose();
    expect(vi.mocked(ipcMain.removeHandler).mock.calls.flat()).toEqual(Object.values(pluginChannels));
  });

  it("uses main's install directory, rejects untrusted callers and disposes the new channels", async () => {
    const trusted = vi.fn(() => true);
    const dispose = registerPluginIpc(service, frames, trusted, { targetRoot });
    const registered = handlers();
    const preview = registered.get(pluginInstallChannels.preview)!;
    const install = registered.get(pluginInstallChannels.install)!;
    const uninstall = registered.get(pluginInstallChannels.uninstall)!;
    trusted.mockReturnValueOnce(false);
    expect(() => preview(event, sourcePath)).toThrow("Untrusted IPC request");
    const child = { ...event, senderFrame: {} } as IpcMainInvokeEvent;
    for (const handler of [preview, install, uninstall]) expect(() => handler(child)).toThrow("Untrusted IPC request");
    expect(install(event, { sourcePath, approvedCapabilities, targetRoot: sourcePath })).toMatchObject({ ok: false });
    expect(install(event, { sourcePath, approvedCapabilities }, "extra")).toMatchObject({ ok: false });
    expect(install(event, { sourcePath, approvedCapabilities })).toMatchObject({ ok: false, error: expect.stringContaining("Preview") });
    await expect(preview(event, { sourcePath })).resolves.toMatchObject({ ok: true, manifest: { id: pluginId } });
    await expect(install(event, { sourcePath, approvedCapabilities })).resolves.toMatchObject({ ok: true, installDir: join(targetRoot, pluginId) });
    await expect(uninstall(event, pluginId)).resolves.toEqual({ ok: true, pluginId });
    vi.mocked(ipcMain.removeHandler).mockClear();
    dispose();
    expect(vi.mocked(ipcMain.removeHandler).mock.calls.flat()).toEqual([...Object.values(pluginChannels), ...Object.values(pluginInstallChannels)]);
  });

  it("binds consent to the previewed manifest and the renderer that requested it", async () => {
    registerPluginIpc(service, frames, () => true, { targetRoot });
    const registered = handlers();
    const preview = registered.get(pluginInstallChannels.preview)!;
    const install = registered.get(pluginInstallChannels.install)!;
    const request = { sourcePath, approvedCapabilities };
    const otherWindow = { ...event, sender: { mainFrame: frame } } as IpcMainInvokeEvent;
    await expect(preview(event, { sourcePath })).resolves.toMatchObject({ ok: true });
    expect(install(otherWindow, request)).toMatchObject({ ok: false, error: expect.stringContaining("Preview") });

    await writeManifest({ ...manifest, capabilities: [{ kind: "storage:own" }, { kind: "remote:read", paths: ["~/**"] }] });
    await expect(install(event, request)).resolves.toMatchObject({ ok: false, error: expect.stringContaining("changed since preview") });
    await expect(readdir(root)).resolves.toEqual(["source"]);
    await expect(preview(event, { sourcePath })).resolves.toMatchObject({ ok: true });
    await expect(install(event, request)).resolves.toMatchObject({ ok: true, pluginId });
  });

  it("refreshes after successful IPC mutations only", async () => {
    const onPluginsChanged = vi.fn(async () => undefined);
    registerPluginIpc(service, frames, () => true, { targetRoot, onPluginsChanged });
    const registered = handlers();
    const install = registered.get(pluginInstallChannels.install)!;
    const uninstall = registered.get(pluginInstallChannels.uninstall)!;
    await registered.get(pluginInstallChannels.preview)!(event, sourcePath);
    await expect(install(event, { sourcePath, approvedCapabilities: [] })).resolves.toMatchObject({ ok: false });
    expect(onPluginsChanged).not.toHaveBeenCalled();
    await expect(install(event, { sourcePath, approvedCapabilities })).resolves.toMatchObject({ ok: true });
    await expect(uninstall(event, pluginId)).resolves.toMatchObject({ ok: true });
    await expect(uninstall(event, pluginId)).resolves.toMatchObject({ ok: false });
    expect(onPluginsChanged).toHaveBeenCalledTimes(2);
  });

  it("discovers installed consent, launches a worker, and removes it when consent or installation disappears", async () => {
    const runtimeManifest = { ...manifest, contributes: { ...manifest.contributes, commands: [{ id: "pid", title: "PID" }] } };
    await rm(join(sourcePath, PLUGIN_MANIFEST_FILE));
    await writeManifest(runtimeManifest, "elo-plugin.json");
    await writeFile(join(sourcePath, "dist", "worker.mjs"), `
      process.on("message", (message) => {
        if (message.event === "init") process.send({ moshi: 1, kind: "evt", event: "ready", payload: {} });
        if (message.kind === "req") process.send({ moshi: 1, kind: "res", id: message.id, result: process.pid });
        if (message.event === "shutdown") process.exit(0);
      });
    `);
    // Exercise real worker IPC in environments where a parent sandbox prevents OS sandbox creation.
    vi.mocked(wrapCommandAsync).mockImplementation(async (command, args, policy, options) => ({
      command, args: [...args], cwd: policy.workspaceRoot, env: options?.env ?? {}, backend: "seatbelt",
    }));
    const log = vi.fn();
    const plugins = new PluginService({
      discover: async () => [],
      thirdPartyPluginsDir: targetRoot,
      stateFile: join(root, "plugins.json"),
      stateDirectory: join(root, "state"),
      dataDirectory: () => join(root, "bundled-data"),
      scheduleFile: join(root, "schedules.json"),
      services: {
        hosts: async () => [],
        fileAccess: vi.fn(),
        agentSessions: async () => [],
        secrets: { get: vi.fn(), set: vi.fn(), delete: vi.fn() },
        complete: vi.fn(),
        notify: vi.fn(),
        openExternal: vi.fn(),
      },
      log,
    });
    const dispose = registerPluginIpc(plugins, frames, () => true, { targetRoot });
    try {
      await plugins.start();
      expect(plugins.list()).toEqual([]);
      const registered = handlers();
      await registered.get(pluginInstallChannels.preview)!(event, sourcePath);
      await expect(registered.get(pluginInstallChannels.install)!(event, { sourcePath, approvedCapabilities })).resolves.toMatchObject({ ok: true });
      expect(plugins.list()).toMatchObject([{ key: pluginId, enabled: true }]);
      const installed = join(targetRoot, pluginId);
      const pid = await plugins.invokeCommand(pluginId, "pid") as number;
      expect(pid).not.toBe(process.pid);
      expect(wrapCommandAsync).toHaveBeenCalledWith(expect.any(String), [join(installed, "dist", "worker.mjs")], {
        workspaceRoot: join(root, "state", "third-party-data", pluginId),
        mode: "workspace-write", required: true, networkAccess: "none", additionalReadPaths: [installed, expect.any(String)],
      }, expect.anything());
      expect(await plugins.executeHostCall(pluginId, "worker", "hosts.list", {}, new AbortController().signal))
        .toMatchObject({ ok: false, code: "capability_denied" });

      const installedManifest = join(installed, "elo-plugin.json");
      const consentPath = join(installed, ".install-consent.json");
      const consent = JSON.parse(await readFile(consentPath, "utf8"));
      await writeFile(installedManifest, JSON.stringify({
        ...runtimeManifest, capabilities: [...runtimeManifest.capabilities, { kind: "hosts:read" }],
      }));
      await plugins.refreshThirdPartyPlugins();
      expect(plugins.list()).toEqual([]);
      expect(log).toHaveBeenCalledWith(pluginId, "warn", expect.stringContaining("hosts:read"));
      expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
      await expect(plugins.invokeCommand(pluginId, "pid")).rejects.toMatchObject({ code: "unavailable" });

      await writeFile(installedManifest, JSON.stringify({
        ...runtimeManifest, capabilities: [{ kind: "remote:read", paths: ["~/**"] }],
      }));
      await plugins.refreshThirdPartyPlugins();
      expect(plugins.list()).toEqual([]);
      expect(log).toHaveBeenLastCalledWith(pluginId, "warn", expect.stringContaining("remote:read"));

      await writeFile(installedManifest, JSON.stringify(runtimeManifest));
      await writeFile(consentPath, JSON.stringify({ ...consent, pluginId: "other.tools" }));
      await plugins.refreshThirdPartyPlugins();
      expect(plugins.list()).toEqual([]);
      expect(log).toHaveBeenLastCalledWith(pluginId, "warn", expect.stringContaining("ID"));

      await rm(consentPath);
      await plugins.refreshThirdPartyPlugins();
      expect(plugins.list()).toEqual([]);
      expect(log).toHaveBeenLastCalledWith(pluginId, "warn", expect.stringContaining(".install-consent.json"));
      await writeFile(consentPath, JSON.stringify(consent));
      await plugins.refreshThirdPartyPlugins();
      const restoredPid = await plugins.invokeCommand(pluginId, "pid") as number;
      await expect(registered.get(pluginInstallChannels.uninstall)!(event, pluginId)).resolves.toMatchObject({ ok: true });
      expect(plugins.list()).toEqual([]);
      expect(() => process.kill(restoredPid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
    } finally {
      dispose();
      await plugins.stop();
    }
  });
});
