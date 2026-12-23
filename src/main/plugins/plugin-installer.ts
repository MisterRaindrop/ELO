import { createHash } from "node:crypto";
import { createWriteStream, type Stats } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import type { PluginInstallPreview, PluginInstallRequest, PluginInstallResult } from "../../shared/custom-agents";
import { PLUGIN_CAPABILITY_KINDS } from "../../shared/plugins/plugin-capabilities";
import { parsePluginManifest, pluginKey, type PluginManifest } from "../../shared/plugins/plugin-manifest";
import { containedFile } from "./plugin-discovery";
import {
  assertThirdPartyId, PLUGIN_CONSENT_FILE, PLUGIN_MANIFEST_FILES, PLUGIN_MANIFEST_MAX_BYTES,
} from "./plugin-package";
import { isWithin, openContainedFile, readFileHandleCapped, resolveContainedPath } from "../security/safe-file";

async function statIfPresent(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function sourceDirectory(sourcePath: string): Promise<string> {
  if (typeof sourcePath !== "string" || sourcePath.length > 4096 || !isAbsolute(sourcePath) || /[\u0000-\u001f\u007f]/u.test(sourcePath)
    || sourcePath.split(/[\\/]/u).includes("..")) throw new Error("Invalid plugin source path");
  const path = resolve(sourcePath);
  if (!(await statIfPresent(path))?.isDirectory()) throw new Error("Plugin source must be an existing directory, without a symbolic link");
  return realpath(path);
}

async function containedPath(root: string, path: string): Promise<string> {
  return resolveContainedPath(root, path, {
    escape: (_root, candidate) => new Error(`Plugin path escapes its directory: ${relative(root, candidate)}`),
  });
}

async function openPluginFile(root: string, path: string, expected: Stats) {
  return openContainedFile(root, path, expected, {
    expectedFile: (candidate) => new Error(`Expected a regular plugin file: ${relative(root, candidate)}`),
    changed: (candidate) => new Error(`Plugin source changed while reading: ${relative(root, candidate)}`),
    escape: (_root, candidate) => new Error(`Plugin path escapes its directory: ${relative(root, candidate)}`),
  });
}

async function loadManifest(root: string): Promise<{ manifest: PluginManifest; source: Buffer }> {
  const candidates = await Promise.all(PLUGIN_MANIFEST_FILES.map(async (name) => ({ path: join(root, name), info: await statIfPresent(join(root, name)) })));
  const [candidate, extra] = candidates.filter((item) => item.info !== undefined);
  if (!candidate?.info) throw new Error(`Plugin directory must contain ${PLUGIN_MANIFEST_FILES.join(" or ")}`);
  if (extra) throw new Error("Plugin directory contains both supported manifest filenames");
  const manifestPath = await containedPath(root, candidate.path);
  const file = await openPluginFile(root, manifestPath, await lstat(manifestPath));
  let source: Buffer;
  try {
    source = await readFileHandleCapped(
      file,
      PLUGIN_MANIFEST_MAX_BYTES,
      new Error("Plugin metadata is too large"),
    );
  } finally {
    await file.close();
  }
  let value: unknown;
  try {
    value = JSON.parse(source.toString("utf8"));
  } catch {
    throw new Error("Plugin manifest is not valid JSON");
  }
  const result = parsePluginManifest(value);
  if (!result.ok) throw new Error(`Invalid plugin manifest: ${result.error}`);
  assertThirdPartyId(pluginKey(result.manifest));
  return { manifest: result.manifest, source };
}

async function inspectTree(root: string, staging?: string): Promise<void> {
  async function visit(directory: string, prefix: string): Promise<void> {
    await containedPath(root, directory);
    for (const name of await readdir(directory)) {
      const entry = prefix + name;
      if (entry.toLowerCase() === PLUGIN_CONSENT_FILE) throw new Error(`Plugin source contains the reserved file ${PLUGIN_CONSENT_FILE}`);
      const path = join(directory, name);
      const info = await lstat(path);
      const destination = staging ? join(staging, ...entry.split("/")) : undefined;
      if (info.isSymbolicLink()) {
        const target = await containedPath(root, path);
        const targetInfo = await lstat(target);
        if (!targetInfo.isFile() && !targetInfo.isDirectory()) throw new Error(`Invalid plugin link target: ${entry}`);
        // Rebase even absolute links so the installation only refers to its own files.
        if (destination) await symlink(relative(dirname(path), target) || ".", destination, targetInfo.isDirectory() ? "dir" : "file");
        continue;
      }
      if (info.isDirectory()) {
        if (destination) await mkdir(destination, { mode: 0o700 });
        await visit(path, `${entry}/`);
        continue;
      }
      if (!info.isFile()) throw new Error(`Plugin source contains a non-regular file: ${entry}`);
      if (destination) {
        const file = await openPluginFile(root, path, info);
        try {
          await pipeline(file.createReadStream({ autoClose: false }), createWriteStream(destination, {
            flags: "wx", mode: 0o600 | (info.mode & 0o100),
          }));
        } finally {
          await file.close();
        }
      }
    }
  }
  await visit(root, "");
}

async function validateArtifacts(root: string, manifest: PluginManifest): Promise<void> {
  const entries = [manifest.main, ...manifest.contributes.panels.map(({ entry }) => entry)];
  for (const path of entries) {
    if (!await containedFile(root, path)) throw new Error(`Missing or escaped plugin entry file: ${path}`);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Plugin installation operation failed";
}

function manifestDigest(source: Buffer): string {
  return createHash("sha256").update(source).digest("hex");
}

export async function previewPluginInstall(sourcePath: string, onValidated?: (digest: string) => void): Promise<PluginInstallPreview> {
  try {
    const root = await sourceDirectory(sourcePath);
    const { manifest, source } = await loadManifest(root);
    await inspectTree(root);
    await validateArtifacts(root, manifest);
    onValidated?.(manifestDigest(source));
    return { ok: true, manifest: {
      id: pluginKey(manifest), name: manifest.name, version: manifest.version,
      ...(manifest.description === undefined ? {} : { description: manifest.description }),
      capabilities: manifest.capabilities.map((capability) => capability.kind === "remote:read"
        ? { kind: capability.kind, detail: capability.paths.join("\n") }
        : { kind: capability.kind }),
    } };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

export async function installThirdPartyPlugin({
  sourcePath, approvedCapabilities, targetRoot, expectedManifestDigest,
}: PluginInstallRequest & { targetRoot: string; expectedManifestDigest?: string }): Promise<PluginInstallResult> {
  let staging: string | undefined;
  try {
    const sourceRoot = await sourceDirectory(sourcePath);
    const { manifest, source } = await loadManifest(sourceRoot);
    if (expectedManifestDigest !== undefined && manifestDigest(source) !== expectedManifestDigest) {
      throw new Error("Plugin manifest changed since preview. Preview it again.");
    }
    const pluginId = pluginKey(manifest);
    const knownCapabilities: readonly string[] = PLUGIN_CAPABILITY_KINDS;
    if (!Array.isArray(approvedCapabilities) || approvedCapabilities.length > knownCapabilities.length
      || !Array.from(approvedCapabilities).every((kind) => knownCapabilities.includes(kind))) {
      throw new Error("Invalid plugin capability approvals");
    }
    const capabilities = manifest.capabilities.map(({ kind }) => kind);
    const approvals = new Set(approvedCapabilities);
    const missing = capabilities.filter((kind) => !approvals.has(kind));
    if (missing.length) throw new Error(`Plugin capabilities require approval: ${missing.join(", ")}`);

    if (isWithin(sourceRoot, resolve(targetRoot)) || isWithin(resolve(sourcePath), resolve(targetRoot))) {
      throw new Error("Plugin install directory cannot be within its source");
    }
    const target = resolve(targetRoot);
    await mkdir(target, { recursive: true, mode: 0o700 });
    if (!(await lstat(target)).isDirectory()) throw new Error("Plugin install root must be a directory");
    const root = await realpath(target);
    if (isWithin(sourceRoot, root)) throw new Error("Plugin install directory cannot be within its source");
    const installDir = join(root, pluginId);
    if (await statIfPresent(installDir)) throw new Error(`Plugin already installed: ${pluginId}`);

    staging = await mkdtemp(join(root, ".install-"));
    await inspectTree(sourceRoot, staging);
    await inspectTree(staging);
    const staged = await loadManifest(staging);
    if (!staged.source.equals(source)) throw new Error("Plugin manifest changed during installation. Preview it again.");
    await validateArtifacts(staging, staged.manifest);
    await writeFile(join(staging, PLUGIN_CONSENT_FILE), JSON.stringify({
      pluginId, approvedCapabilities: capabilities, capabilities: staged.manifest.capabilities, installedAt: new Date().toISOString(),
    }, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    await rename(staging, installDir);
    staging = undefined;
    return { ok: true, pluginId, installDir };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  } finally {
    if (staging) await rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function uninstallThirdPartyPlugin({ pluginId, targetRoot }: {
  pluginId: string; targetRoot: string;
}): Promise<PluginInstallResult> {
  try {
    assertThirdPartyId(pluginId);
    const target = resolve(targetRoot);
    if (!(await statIfPresent(target))?.isDirectory()) throw new Error("Plugin install root must be a directory");
    const root = await realpath(target);
    const installDir = join(root, pluginId);
    if (!(await statIfPresent(installDir))?.isDirectory() || !(await statIfPresent(join(installDir, PLUGIN_CONSENT_FILE)))?.isFile()) {
      throw new Error(`Plugin is not installed: ${pluginId}`);
    }

    const staging = await mkdtemp(join(root, ".uninstall-"));
    try {
      await rename(installDir, join(staging, pluginId));
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
    return { ok: true, pluginId };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}
