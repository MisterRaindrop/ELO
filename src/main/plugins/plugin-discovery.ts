/*
 * Discovery follows Orca (https://github.com/stablyai/orca) 0f25432f,
 * src/main/plugins/discovery/plugin-discovery.ts and artifacts/plugin-contained-artifact.ts: read
 * each manifest, validate it, and check that every file it names really is inside the plugin's
 * folder. Third-party packages also require an installer-owned consent record.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { join, sep } from "node:path";
import { z } from "zod";
import { PLUGIN_CAPABILITY_KINDS, type PluginCapabilityKind } from "../../shared/plugins/plugin-capabilities";
import {
  parsePluginManifest,
  pluginCapabilitySchema,
  pluginKey,
  PLUGIN_MANIFEST_FILE,
  type PluginManifest,
} from "../../shared/plugins/plugin-manifest";
import { assertThirdPartyId, PLUGIN_CONSENT_FILE, PLUGIN_MANIFEST_FILES, PLUGIN_MANIFEST_MAX_BYTES, readInstalledPluginJson } from "./plugin-package";

export interface DiscoveredPlugin {
  /** `<publisher>.<id>`, or the folder name when the manifest is unreadable. */
  key: string;
  root: string;
  manifest?: PluginManifest;
  /** The worker's entry file (real path, inside root). */
  entryPath?: string;
  /** A verified installation. Its worker must run in the OS sandbox. */
  thirdParty?: { approvedCapabilities: PluginCapabilityKind[]; directoryIdentity: string };
  /** Why the plugin cannot run; shown on the settings page. */
  error?: string;
}

/** Only Moshi publishes bundled plugins. */
const FIRST_PARTY_PUBLISHER = "moshi";
const consentSchema = z.object({
  pluginId: z.string(),
  approvedCapabilities: z.array(z.enum(PLUGIN_CAPABILITY_KINDS)).max(PLUGIN_CAPABILITY_KINDS.length),
  capabilities: z.array(pluginCapabilitySchema).max(32).optional(),
});

/** Where the bundled plugins are: next to the daemon, outside app.asar (Node cannot run files inside it). */
export function bundledPluginsDirectory(app: { getAppPath(): string; isPackaged: boolean }): string {
  const directory = join(app.getAppPath(), "out", "plugins");
  return app.isPackaged ? directory.replace(/app\.asar([/\\])/u, "app.asar.unpacked$1") : directory;
}

export async function discoverBundledPlugins(directory: string): Promise<DiscoveredPlugin[]> {
  const names = await readdir(directory).catch(() => [] as string[]);
  const plugins: DiscoveredPlugin[] = [];
  for (const name of names.sort()) {
    if (name.startsWith(".")) continue;
    const root = join(directory, name);
    if (!(await stat(root).catch(() => undefined))?.isDirectory()) continue;
    plugins.push(await readPlugin(root, name));
  }
  const seen = new Set<string>();
  return plugins.map((plugin) => {
    if (seen.has(plugin.key)) return { key: plugin.key, root: plugin.root, error: "另一个插件已经使用这个标识" };
    seen.add(plugin.key);
    return plugin;
  });
}

async function readPlugin(folder: string, name: string): Promise<DiscoveredPlugin> {
  const fail = (error: string, key = name): DiscoveredPlugin => ({ key, root: folder, error });
  let root: string;
  try { root = await realpath(folder); } catch { return fail("插件目录无法读取"); }
  let raw: unknown;
  try {
    const path = join(root, PLUGIN_MANIFEST_FILE);
    const info = await stat(path);
    if (info.size > PLUGIN_MANIFEST_MAX_BYTES) return fail("说明文件太大");
    raw = JSON.parse(await readFile(path, "utf8"));
  } catch {
    return fail(`缺少或无法解析 ${PLUGIN_MANIFEST_FILE}`);
  }
  const parsed = parsePluginManifest(raw);
  if (!parsed.ok) return fail(`说明文件无效：${parsed.error}`);
  const manifest = parsed.manifest;
  const key = pluginKey(manifest);
  if (manifest.publisher !== FIRST_PARTY_PUBLISHER) return { key, root, manifest, error: "只能加载 Moshi 自带的插件" };
  return resolveEntries({ key, root, manifest });
}

/** Diagnostic entries are returned without an entry point so they can be reported and skipped. */
export async function discoverThirdPartyPlugins(directory: string): Promise<DiscoveredPlugin[]> {
  try {
    if (!(await lstat(directory)).isDirectory()) throw new Error("Expected an installation directory");
    const root = await realpath(directory);
    const entries = await readdir(root, { withFileTypes: true });
    const plugins: DiscoveredPlugin[] = [];
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith(".") || (!entry.isDirectory() && !entry.isSymbolicLink())) continue;
      const folder = join(root, entry.name);
      plugins.push(await readThirdPartyPlugin(folder, entry.name));
    }
    return plugins;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    return [{ key: "third-party-plugins", root: directory, error: "无法读取第三方插件安装目录" }];
  }
}

async function readThirdPartyPlugin(root: string, folderName: string): Promise<DiscoveredPlugin> {
  const fail = (error: string): DiscoveredPlugin => ({ key: folderName, root, error });
  try {
    const info = await lstat(root);
    if (!info.isDirectory() || await realpath(root) !== root) return fail("第三方插件必须安装在独立目录中");
    const entries = await readdir(root);
    const names = PLUGIN_MANIFEST_FILES.filter((name) => entries.includes(name));
    const path = names.length === 1 ? await containedFile(root, names[0]) : undefined;
    if (!path) return fail("第三方插件必须包含一个有效的说明文件");
    const parsed = parsePluginManifest(await readInstalledPluginJson(path));
    if (!parsed.ok) return fail(`说明文件无效：${parsed.error}`);
    const manifest = parsed.manifest;
    const key = pluginKey(manifest);
    assertThirdPartyId(key);
    if (folderName !== key) return fail(`安装目录与插件 ID 不匹配：${key}`);

    let rawConsent: unknown;
    try {
      rawConsent = await readInstalledPluginJson(join(root, PLUGIN_CONSENT_FILE));
    } catch (error) {
      return fail((error as NodeJS.ErrnoException).code === "ENOENT"
        ? `缺少 ${PLUGIN_CONSENT_FILE}` : `无法读取或解析 ${PLUGIN_CONSENT_FILE}`);
    }
    const consent = consentSchema.safeParse(rawConsent);
    if (!consent.success) return fail(`审批记录无效：${PLUGIN_CONSENT_FILE}`);
    if (consent.data.pluginId !== key) return fail(`审批记录中的插件 ID 不匹配：${key}`);
    const { approvedCapabilities, capabilities } = consent.data;
    const missing = manifest.capabilities.filter(({ kind }) => !approvedCapabilities.includes(kind));
    if (missing.length) return fail(`未批准的插件权限：${missing.map(({ kind }) => kind).join(", ")}`);
    const approvedRemotePaths = capabilities?.flatMap((capability) => capability.kind === "remote:read" ? capability.paths : []) ?? [];
    const remote = manifest.capabilities.find((capability) => capability.kind === "remote:read");
    if (remote?.paths.some((path) => !approvedRemotePaths.includes(path))) return fail("remote:read 包含未批准的路径");

    return resolveEntries({
      key, root, manifest,
      thirdParty: { approvedCapabilities, directoryIdentity: `${info.dev}:${info.ino}:${info.birthtimeMs}` },
    });
  } catch (error) {
    return fail(`无法读取第三方插件：${error instanceof Error ? error.message : String(error)}`);
  }
}

async function resolveEntries(plugin: DiscoveredPlugin & { manifest: PluginManifest }): Promise<DiscoveredPlugin> {
  const { root, manifest } = plugin;
  const entryPath = await containedFile(root, manifest.main);
  if (!entryPath) return { ...plugin, error: `找不到后台程序 ${manifest.main}（插件还没有构建？）` };
  for (const panel of manifest.contributes.panels) {
    if (!(await containedFile(root, panel.entry))) return { ...plugin, error: `找不到面板 ${panel.entry}` };
  }
  return { ...plugin, entryPath };
}

/** The real path of `relative` when it is a regular file inside `root` (no link leads out). */
export async function containedFile(root: string, relative: string): Promise<string | undefined> {
  try {
    const path = await realpath(join(root, ...relative.split("/")));
    if (!path.startsWith(root + sep)) return undefined;
    return (await stat(path)).isFile() ? path : undefined;
  } catch {
    return undefined;
  }
}
