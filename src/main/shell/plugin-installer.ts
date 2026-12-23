import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createWriteStream, type Stats } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, readlink, realpath, rename, rm, symlink } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import type { IpcMain, IpcMainInvokeEvent, WebContents } from "electron";
import { z } from "zod";
import { PLUGIN_CAPABILITY_KINDS, type PluginCapabilityKind } from "../../shared/plugins/plugin-capabilities";
import {
  pluginInstallChannels,
  type InstalledThirdPartyPlugin,
  type PluginPermissionReview,
  type ThirdPartyPluginSource,
} from "../../shared/plugins/plugin-install-channels";
import {
  parsePluginManifest, PLUGIN_MANIFEST_FILE, pluginKey, type PluginManifest,
} from "../../shared/plugins/plugin-manifest";
import { assertThirdPartyId, PLUGIN_MANIFEST_MAX_BYTES, readInstalledPluginJson } from "../plugins/plugin-package";

const execGit = promisify(execFile);
const sourceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("local-dir"), path: z.string().min(1).max(4096) }).strict(),
  z.object({ kind: z.literal("git-url"), url: z.string().min(1).max(4096), ref: z.string().min(1).max(256).optional() }).strict(),
]);
const capabilityList = z.array(z.enum(PLUGIN_CAPABILITY_KINDS)).max(PLUGIN_CAPABILITY_KINDS.length);
const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u);
const keySchema = z.string().max(129);
const installedSchema = z.object({
  pluginKey: keySchema,
  name: z.string(),
  version: z.string(),
  publisher: z.string(),
  installDir: z.string(),
  source: sourceSchema,
  sha256: sha256Schema,
  enabled: z.boolean(),
  consentedCapabilities: capabilityList,
  installedAt: z.string(),
  updatedAt: z.string(),
}).strict();
const registrySchema = z.object({ version: z.literal(1), plugins: z.array(installedSchema) }).strict();

const capabilityRisks: Record<PluginCapabilityKind, string> = {
  "hosts:read": "Read the list of local and SSH hosts.",
  "remote:read": "Read files on local or SSH hosts in the declared paths.",
  "agent:read": "Read agent session metadata.",
  "storage:own": "Read and write the plugin’s own data.",
  "secrets:own": "Read and write the plugin’s own stored secrets.",
  "settings:own": "Read the plugin’s own settings.",
  "model:complete": "Send prompts to the configured model provider over the network.",
  "notifications:show": "Show system notifications.",
  "mcp:provide": "Expose MCP tools that agents can call.",
};

function validatePluginKey(key: string): void {
  assertThirdPartyId(key);
  if (key === "moshihub.knowledge") throw new Error(`Reserved plugin ID: ${key}`);
}

async function statIfPresent(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function contains(root: string, path: string): boolean {
  const name = relative(root, path);
  return name === "" || (!isAbsolute(name) && name !== ".." && !name.startsWith(`..${sep}`));
}

async function requireDirectory(path: string): Promise<string> {
  if (!(await lstat(path)).isDirectory()) throw new Error(`Expected a directory without symbolic links: ${path}`);
  return realpath(path);
}

function validateGitSource({ url, ref }: Extract<ThirdPartyPluginSource, { kind: "git-url" }>): void {
  if (!/^[^\s\\\u0000-\u001f\u007f]+$/u.test(url)) throw new Error("Invalid Git URL");
  if (!/^git@[a-z0-9][a-z0-9.-]*:[^:]+$/iu.test(url)) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error("Git source must use https://, ssh://, or git@");
    }
    if ((!url.startsWith("https://") && !url.startsWith("ssh://"))
      || !/^(?:[a-z0-9][a-z0-9.-]*|\[[a-f0-9:]+\])$/iu.test(parsed.hostname)
      || !parsed.pathname || parsed.pathname === "/" || parsed.password
      || (parsed.username !== "" && !/^[a-z0-9_][a-z0-9_.-]*$/iu.test(parsed.username))) {
      throw new Error("Git source must use a valid https://, ssh://, or git@ URL");
    }
  }
  if (ref !== undefined && (!/^[a-z0-9_][a-z0-9_./-]*$/iu.test(ref)
    || ref.includes("..") || ref.includes("//") || ref.endsWith("/") || ref.endsWith("."))) {
    throw new Error("Invalid Git ref");
  }
}

async function cloneSource(source: Extract<ThirdPartyPluginSource, { kind: "git-url" }>, destination: string): Promise<void> {
  validateGitSource(source);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/iu.test(name)));
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: devNull, GIT_TERMINAL_PROMPT: "0" });
  const run = (args: string[], cwd?: string) => execGit("git", [
    "-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "protocol.ssh.allow=always",
    ...args,
  ], { cwd, env, timeout: 60_000, maxBuffer: 1024 * 1024 });
  const ref = source.ref;
  const pinnedCommit = ref !== undefined && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/iu.test(ref);
  const branch = ref?.replace(/^refs\/(?:heads|tags)\//u, "");
  if (branch?.startsWith("-")) throw new Error("Invalid Git ref");
  try {
    await run(["clone", "--depth", "1", "--template=",
      ...(pinnedCommit ? ["--no-checkout"] : branch ? ["--branch", branch] : []),
      "--", source.url, destination]);
    if (pinnedCommit) {
      await run(["fetch", "--depth", "1", "--", "origin", ref!], destination);
      await run(["checkout", "--detach", ref!], destination);
    }
  } catch {
    throw new Error("Could not clone plugin source or resolve its Git ref");
  }
  await rm(join(destination, ".git"), { recursive: true, force: true });
}

async function scanTree(root: string, destination?: string): Promise<string> {
  const digest = createHash("sha256");

  async function walk(directory: string, prefix: string): Promise<void> {
    if (await realpath(directory) !== directory) throw new Error(`Plugin directory contains a symbolic link: ${prefix}`);
    for (const name of (await readdir(directory)).sort()) {
      if (name.includes("\\") || name.includes(":") || name === "." || name === "..") {
        throw new Error(`Unsafe plugin path: ${name}`);
      }
      const entry = prefix + name;
      const path = join(directory, name);
      const info = await lstat(path);
      if (name.toLowerCase() === ".git" && destination && !info.isSymbolicLink()) continue;
      const target = destination === undefined ? undefined : join(destination, entry);
      if (info.isSymbolicLink()) {
        const linked = await realpath(path);
        if (!contains(root, linked) || relative(root, linked).split(sep).some((part) => part.toLowerCase() === ".git")) {
          throw new Error(`Plugin symbolic link escapes its package: ${entry}`);
        }
        const linkInfo = await lstat(linked);
        if (!linkInfo.isDirectory() && !linkInfo.isFile()) throw new Error(`Invalid plugin link target: ${entry}`);
        if (target) await symlink(relative(dirname(path), linked) || ".", target, linkInfo.isDirectory() ? "dir" : "file");
        digest.update(JSON.stringify(["link", entry, await readlink(target ?? path)]) + "\n");
        continue;
      }
      if (info.isDirectory()) {
        digest.update(JSON.stringify(["directory", entry]) + "\n");
        if (target) await mkdir(target, { mode: 0o700 });
        await walk(path, entry + "/");
        continue;
      }
      if (!info.isFile()) throw new Error(`Plugin directory contains a non-regular file: ${entry}`);
      const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
      try {
        const actual = await file.stat();
        if (!actual.isFile() || actual.ino !== info.ino || actual.dev !== info.dev || await realpath(path) !== path) {
          throw new Error(`Plugin file changed while reading: ${entry}`);
        }
        const executable = info.mode & 0o100;
        const hash = createHash("sha256");
        const stream = file.createReadStream({ autoClose: false });
        if (target) {
          await pipeline(stream, async function* (chunks) {
            for await (const chunk of chunks) {
              hash.update(chunk);
              yield chunk;
            }
          }, createWriteStream(target, { flags: "wx", mode: 0o600 | executable }));
        } else {
          for await (const chunk of stream) hash.update(chunk);
        }
        digest.update(JSON.stringify(["file", entry, executable, hash.digest("hex")]) + "\n");
      } finally {
        await file.close();
      }
    }
  }

  await walk(root, "");
  return digest.digest("hex");
}

async function readManifest(root: string): Promise<PluginManifest> {
  const manifestPath = await realpath(join(root, PLUGIN_MANIFEST_FILE));
  if (!contains(root, manifestPath)) throw new Error("Plugin manifest escapes its package");
  const parsed = parsePluginManifest(await readInstalledPluginJson(manifestPath));
  if (!parsed.ok) throw new Error(`Invalid plugin manifest: ${parsed.error}`);
  const { manifest } = parsed;
  validatePluginKey(pluginKey(manifest));
  for (const entry of [manifest.main, ...manifest.contributes.panels.map((panel) => panel.entry)]) {
    const target = await realpath(resolve(root, entry));
    if (!contains(root, target) || !(await lstat(target)).isFile()) {
      throw new Error(`Unsafe or missing plugin entry file: ${entry}`);
    }
  }
  return manifest;
}

function requireConsent(manifest: PluginManifest, capabilities: readonly PluginCapabilityKind[]): void {
  const missing = manifest.capabilities.filter(({ kind }) => !capabilities.includes(kind));
  if (missing.length) throw new Error(`Plugin capabilities require consent: ${missing.map(({ kind }) => kind).join(", ")}`);
}

type StopInstalledWorker = (pluginKey: string) => Promise<void>;
const registryOperations = new Map<string, Promise<unknown>>();
const workerStops = new Map<string, Set<StopInstalledWorker>>();

export class ThirdPartyPluginInstaller {
  private readonly root: string;
  private readonly dataRoot: string;
  private readonly reviews = new Map<string, string>();

  constructor(dataDirectory: string) {
    this.root = resolve(dataDirectory, "installed-plugins");
    this.dataRoot = resolve(dataDirectory, "installed-plugin-data");
  }

  onBeforePluginChange(stopWorker: StopInstalledWorker): () => void {
    const stops = workerStops.get(this.root) ?? new Set<StopInstalledWorker>();
    stops.add(stopWorker);
    workerStops.set(this.root, stops);
    return () => {
      stops.delete(stopWorker);
      if (!stops.size && workerStops.get(this.root) === stops) workerStops.delete(this.root);
    };
  }

  async inspectSource(input: ThirdPartyPluginSource): Promise<PluginPermissionReview> {
    const source = sourceSchema.parse(input);
    return this.exclusive(async () => {
      const sourceId = JSON.stringify(source);
      this.reviews.delete(sourceId);
      return this.withStagedPlugin(source, await realpath(tmpdir()), async ({ manifest, sha256 }) => {
        const key = pluginKey(manifest);
        const registry = await this.readRegistry();
        this.reviews.set(sourceId, sha256);
        return {
          pluginKey: key, name: manifest.name, version: manifest.version, publisher: manifest.publisher,
          description: manifest.description,
          sha256, declaredCapabilities: manifest.capabilities,
          riskSummary: [
            "Run plugin code as your desktop user with filesystem and network access.",
            ...manifest.capabilities.map((capability) => capability.kind === "remote:read"
              ? `${capabilityRisks[capability.kind]} Paths: ${capability.paths.join(", ")}`
              : capabilityRisks[capability.kind]),
          ],
          alreadyInstalled: registry.some((plugin) => plugin.pluginKey === key),
        };
      });
    });
  }

  async install(
    input: ThirdPartyPluginSource,
    capabilities: readonly PluginCapabilityKind[],
    expectedSha256?: string,
  ): Promise<InstalledThirdPartyPlugin> {
    const source = sourceSchema.parse(input);
    const consented = capabilityList.parse(capabilities);
    return this.exclusive(async () => {
      const sourceId = JSON.stringify(source);
      const hash = this.reviews.get(sourceId);
      if (!hash || (expectedSha256 !== undefined && sha256Schema.parse(expectedSha256) !== hash)) {
        throw new Error("Inspect the plugin source and approve the reviewed SHA-256 before installing");
      }
      await mkdir(this.root, { recursive: true, mode: 0o700 });
      const root = await requireDirectory(this.root);
      const registry = await this.readRegistry();
      return this.withStagedPlugin(source, root, async ({ directory, manifest, sha256 }) => {
        if (sha256 !== hash) throw new Error("Plugin SHA-256 changed since inspection");
        requireConsent(manifest, consented);
        const key = pluginKey(manifest);
        const installDir = join(root, key);
        if (registry.some((plugin) => plugin.pluginKey === key) || await statIfPresent(installDir)) {
          throw new Error(`Plugin already installed: ${key}`);
        }
        const now = new Date().toISOString();
        const installed: InstalledThirdPartyPlugin = {
          pluginKey: key, name: manifest.name, version: manifest.version, publisher: manifest.publisher,
          installDir, source, sha256, enabled: true,
          consentedCapabilities: manifest.capabilities.map(({ kind }) => kind), installedAt: now, updatedAt: now,
        };
        await rename(directory, installDir);
        try {
          await this.writeRegistry(root, [...registry, installed]);
        } catch (error) {
          await rm(installDir, { recursive: true, force: true });
          throw error;
        }
        this.reviews.delete(sourceId);
        return installed;
      });
    });
  }

  listInstalled(): Promise<InstalledThirdPartyPlugin[]> {
    return this.exclusive(() => this.readRegistry());
  }

  async setEnabled(key: string, enabled: boolean): Promise<InstalledThirdPartyPlugin> {
    z.boolean().parse(enabled);
    return this.update(key, async (plugin) => {
      if (enabled) requireConsent(await this.verifiedManifest(plugin), plugin.consentedCapabilities);
      return { ...plugin, enabled };
    });
  }

  async updateConsent(key: string, capabilities: readonly PluginCapabilityKind[]): Promise<InstalledThirdPartyPlugin> {
    const kinds = capabilityList.parse(capabilities);
    return this.update(key, async (plugin) => {
      const manifest = await this.verifiedManifest(plugin);
      return {
        ...plugin,
        consentedCapabilities: manifest.capabilities.map(({ kind }) => kind).filter((kind) => kinds.includes(kind)),
      };
    });
  }

  async uninstall(key: string): Promise<void> {
    validatePluginKey(key);
    await this.exclusive(async () => {
      const registry = await this.readRegistry();
      const plugin = registry.find((entry) => entry.pluginKey === key);
      if (!plugin) throw new Error(`Plugin is not installed: ${key}`);
      await this.stopWorkers(key);
      const root = await requireDirectory(this.root);
      const staging = await mkdtemp(join(root, ".uninstall-"));
      const removed = join(staging, key);
      let moved = false;
      try {
        if (await statIfPresent(plugin.installDir)) {
          await rename(plugin.installDir, removed);
          moved = true;
        }
        try {
          await this.writeRegistry(root, registry.filter((entry) => entry.pluginKey !== key));
        } catch (error) {
          if (moved) {
            await rename(removed, plugin.installDir);
            moved = false;
          }
          throw error;
        }
        moved = false;
      } finally {
        // Keep the original files available if restoring the directory fails.
        if (!moved) await rm(staging, { recursive: true, force: true });
      }
    });
  }

  /** Loads the registry and starts dispatch under the same lock used for revocation and removal. */
  withInstalledPlugin<T>(key: string, use: (plugin: InstalledThirdPartyPlugin | undefined, load: () => Promise<{
    manifest: PluginManifest; dataDir: string;
  }>) => Promise<T>): Promise<T> {
    return this.exclusive(async () => {
      const plugin = (await this.readRegistry()).find((entry) => entry.pluginKey === key);
      return use(plugin, async () => {
        if (!plugin) throw new Error(`Plugin is not installed: ${key}`);
        const manifest = await this.verifiedManifest(plugin);
        const dataDir = join(this.dataRoot, key);
        if (plugin.enabled && manifest.capabilities.every(({ kind }) => plugin.consentedCapabilities.includes(kind))) {
          await mkdir(this.dataRoot, { recursive: true, mode: 0o700 });
          await requireDirectory(this.dataRoot);
          await mkdir(dataDir, { recursive: true, mode: 0o700 });
          await requireDirectory(dataDir);
        }
        return { manifest, dataDir };
      });
    });
  }

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const next = (registryOperations.get(this.root) ?? Promise.resolve()).then(operation);
    const settled = next.catch(() => undefined);
    registryOperations.set(this.root, settled);
    void settled.then(() => {
      if (registryOperations.get(this.root) === settled) registryOperations.delete(this.root);
    });
    return next;
  }

  private async stopWorkers(key: string): Promise<void> {
    const stops = workerStops.get(this.root);
    if (stops) await Promise.all([...stops].map((stop) => stop(key)));
  }

  private async update(key: string, change: (plugin: InstalledThirdPartyPlugin) => Promise<InstalledThirdPartyPlugin>): Promise<InstalledThirdPartyPlugin> {
    validatePluginKey(key);
    return this.exclusive(async () => {
      const registry = await this.readRegistry();
      const plugin = registry.find((entry) => entry.pluginKey === key);
      if (!plugin) throw new Error(`Plugin is not installed: ${key}`);
      const updated = { ...await change(plugin), updatedAt: new Date().toISOString() };
      await this.stopWorkers(key);
      await this.writeRegistry(await requireDirectory(this.root), registry.map((entry) => entry === plugin ? updated : entry));
      return updated;
    });
  }

  private async readRegistry(): Promise<InstalledThirdPartyPlugin[]> {
    if (!(await statIfPresent(this.root))) return [];
    const root = await requireDirectory(this.root);
    const file = join(root, "registry.json");
    if (!(await statIfPresent(file))) return [];
    const { plugins } = registrySchema.parse(await readInstalledPluginJson(file));
    const keys = new Set<string>();
    for (const plugin of plugins) {
      validatePluginKey(plugin.pluginKey);
      if (keys.has(plugin.pluginKey) || plugin.installDir !== join(root, plugin.pluginKey)) {
        throw new Error("Invalid installed plugin registry");
      }
      keys.add(plugin.pluginKey);
    }
    return plugins;
  }

  private async writeRegistry(root: string, plugins: InstalledThirdPartyPlugin[]): Promise<void> {
    const content = JSON.stringify({ version: 1, plugins }) + "\n";
    if (Buffer.byteLength(content) > PLUGIN_MANIFEST_MAX_BYTES) throw new Error("Installed plugin registry is too large");
    const transaction = await mkdtemp(join(root, ".registry-"));
    try {
      const path = join(transaction, "registry.json");
      const file = await open(path, "wx", 0o600);
      try {
        await file.chmod(0o600);
        await file.writeFile(content);
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(path, join(root, "registry.json"));
    } finally {
      await rm(transaction, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async verifiedManifest(plugin: InstalledThirdPartyPlugin): Promise<PluginManifest> {
    const directory = await requireDirectory(plugin.installDir);
    if (directory !== plugin.installDir || await scanTree(directory) !== plugin.sha256) {
      throw new Error(`Installed plugin SHA-256 verification failed: ${plugin.pluginKey}`);
    }
    const manifest = await readManifest(directory);
    if (pluginKey(manifest) !== plugin.pluginKey) throw new Error("Installed plugin identity changed");
    return manifest;
  }

  private async withStagedPlugin<T>(source: ThirdPartyPluginSource, destination: string, use: (staged: {
    directory: string; manifest: PluginManifest; sha256: string;
  }) => Promise<T>): Promise<T> {
    let local: string | undefined;
    if (source.kind === "local-dir") {
      if (!isAbsolute(source.path) || source.path.split(/[\\/]/u).includes("..") || /[\u0000-\u001f\u007f]/u.test(source.path)) {
        throw new Error("Invalid local plugin source path");
      }
      local = await requireDirectory(resolve(source.path));
      if (contains(local, destination)) throw new Error("Plugin staging directory cannot be inside its source");
    } else {
      validateGitSource(source);
    }
    const staging = await mkdtemp(join(destination, ".plugin-"));
    try {
      if (source.kind === "git-url") await cloneSource(source, join(staging, "source"));
      const sourceDir = local ?? join(staging, "source");
      await readManifest(sourceDir);
      const directory = join(staging, "package");
      await mkdir(directory, { mode: 0o700 });
      await scanTree(sourceDir, directory);
      const manifest = await readManifest(directory);
      const sha256 = await scanTree(directory);
      return await use({ directory, manifest, sha256 });
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

/** Registers the install channels for the trusted desktop main frame. */
export function registerPluginInstallIpc(
  ipc: Pick<IpcMain, "handle" | "removeHandler">,
  installer: ThirdPartyPluginInstaller,
  trustedSender: (event: IpcMainInvokeEvent) => boolean,
): () => void {
  const inspect = new WeakMap<WebContents, { sha256?: string }>();
  const handlers: Record<string, (event: IpcMainInvokeEvent, input: unknown) => unknown> = {
    [pluginInstallChannels.inspectSource]: async (event, input) => {
      const review: { sha256?: string } = {};
      inspect.set(event.sender, review);
      const result = await installer.inspectSource(sourceSchema.parse(input));
      review.sha256 = result.sha256;
      return result;
    },
    [pluginInstallChannels.install]: (event, input) => {
      const request = z.object({ source: sourceSchema, sha256: sha256Schema, consentedCapabilities: capabilityList }).strict().parse(input);
      if (inspect.get(event.sender)?.sha256 !== request.sha256) throw new Error("Inspect the plugin in this window before installing");
      return installer.install(request.source, request.consentedCapabilities, request.sha256);
    },
    [pluginInstallChannels.listInstalled]: () => installer.listInstalled(),
    [pluginInstallChannels.setEnabled]: (_event, input) => {
      const request = z.object({ pluginKey: keySchema, enabled: z.boolean() }).strict().parse(input);
      return installer.setEnabled(request.pluginKey, request.enabled);
    },
    [pluginInstallChannels.updateConsent]: (_event, input) => {
      const request = z.object({ pluginKey: keySchema, capabilities: capabilityList }).strict().parse(input);
      return installer.updateConsent(request.pluginKey, request.capabilities);
    },
    [pluginInstallChannels.uninstall]: (_event, input) => {
      const request = z.object({ pluginKey: keySchema }).strict().parse(input);
      return installer.uninstall(request.pluginKey);
    },
  };
  for (const [channel, handler] of Object.entries(handlers)) {
    ipc.handle(channel, (event, input, ...extra: unknown[]) => {
      if (!trustedSender(event) || !event.senderFrame || event.senderFrame !== event.sender.mainFrame || extra.length) {
        throw new Error("Untrusted plugin installation request");
      }
      return handler(event, input);
    });
  }
  return () => Object.keys(handlers).forEach((channel) => ipc.removeHandler(channel));
}
