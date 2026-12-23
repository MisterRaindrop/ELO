import { readdir, realpath } from "node:fs/promises";
import { basename, isAbsolute, join, sep } from "node:path";
import type { SkillMarketplaceRecord, SkillUpstreamInfo } from "../../shared/settings/agent-hub-channels";
import { lstatIfPresent } from "./skill-catalog";
import { claudeMarketplaces, readSkillIndex } from "./skill-marketplace-store";

export type Origin = Pick<SkillUpstreamInfo,
  "originPath" | "originClient" | "pluginId" | "marketplace" | "gitCommitSha" | "lockSource" | "version">;
type Metadata = Omit<Origin, "originPath">;

// These caches belong to the app/runtime, including its remotely provisioned tools and templates.
export const systemCodexMarkets = ["openai-bundled", "openai-primary-runtime", "openai-curated-remote"];
export const codexVersion = /^v?([0-9]+(?:\.[0-9]+)*)(?:-([0-9a-z.-]+))?(?:\+[0-9a-z.-]+)?$/iu;
export const internalDirectories = [
  ".system", ".trash", ".in_use", ".git", ".orca-skill-digests", ".plugin-appserver", ".remote-plugin-install-staging", "node_modules",
];

export function skipSkillDirectory(name: string) {
  return name.startsWith(".") || name === "node_modules";
}

// Also check resolved aliases and explicit install paths, which bypass directory enumeration.
export function internalSkillPath(path: string) {
  const parts = path.split(sep);
  const cli = parts.findIndex(part => [".codex", ".claude", ".gemini", ".agents"].includes(part));
  return parts.some((part, i) => internalDirectories.includes(part) || (cli >= 0 && i > cli && part.startsWith(".")) ||
    (systemCodexMarkets.includes(part) && parts[i - 1] === "cache" && parts[i - 2] === "plugins" && parts[i - 3] === ".codex"));
}

// Prefer the release to a prerelease of the same version. A staging folder must never win
// just because its name sorts after the version directories.
function latestVersion(paths: string[]) {
  const versions = paths.flatMap(path => {
    const match = codexVersion.exec(basename(path));
    return match ? [{ path, version: match[1], prerelease: match[2] }] : [];
  });
  const compare = new Intl.Collator("en", { numeric: true }).compare;
  return versions.sort((a, b) => compare(a.version, b.version) ||
    Number(!a.prerelease) - Number(!b.prerelease) || compare(a.prerelease ?? "", b.prerelease ?? ""))
    .at(-1)?.path ?? paths.find(path => basename(path) === "latest");
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function string(value: unknown) {
  return typeof value === "string" && value.length <= 4096 && value ? value : undefined;
}

async function directories(root: string, links = true): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  return entries.filter(e => !skipSkillDirectory(e.name) && (e.isDirectory() || (links && e.isSymbolicLink())))
    .map(e => join(root, e.name)).sort();
}

export async function hasSkill(path: string) {
  return (await lstatIfPresent(join(path, "SKILL.md")).catch(() => undefined))?.isFile() === true;
}

// A marketplace manifest may only point to real directories inside its checkout.
async function subdirectory(root: string, source: unknown) {
  if (typeof source !== "string" || isAbsolute(source) || /[\\\0]/u.test(source)) return;
  const parts = source.split("/").filter(part => part && part !== ".");
  if (parts.length > 6 || parts.some(skipSkillDirectory)) return;
  for (const part of parts) {
    root = join(root, part);
    if (!(await lstatIfPresent(root).catch(() => undefined))?.isDirectory()) return;
  }
  return root;
}

async function marketplaceOrigins(root: string, market: SkillMarketplaceRecord): Promise<Origin[]> {
  const origins: Origin[] = [];
  const manifest = await readSkillIndex(join(root, ".claude-plugin/marketplace.json"));
  const base = { originClient: "claude-plugin", marketplace: market.name } as const;
  async function addSkills(plugin: string, meta: Metadata) {
    const skills = await subdirectory(plugin, "skills");
    if (skills) {
      for (const originPath of await directories(skills, false)) origins.push({ ...meta, originPath });
    }
  }
  if (Array.isArray(manifest.plugins) && manifest.plugins.length) {
    for (const entry of manifest.plugins) {
      const { name, source, version, skills } = object(entry);
      // Remote plugin sources are not locally available. Never run a CLI or fetch a checkout here.
      const plugin = await subdirectory(root, source);
      if (!plugin || !string(name)) continue;
      const meta = { ...base, pluginId: name + "@" + market.name, version: string(version) };
      await addSkills(plugin, meta);
      for (const path of Array.isArray(skills) ? skills : [skills]) {
        const originPath = await subdirectory(plugin, path);
        if (originPath) origins.push({ ...meta, originPath });
      }
    }
  } else {
    const plugins = await subdirectory(root, "plugins");
    if (plugins) {
      for (const plugin of await directories(plugins, false)) {
        await addSkills(plugin, { ...base, pluginId: basename(plugin) + "@" + market.name });
      }
    }
  }
  await addSkills(root, base);
  return origins;
}

/** Installed plugins win over marketplace previews, then direct CLI skills, then shared aliases. */
export async function localOrigins(home: string, marketplaces?: readonly SkillMarketplaceRecord[]) {
  const origins: Origin[] = [];
  const add = async (root: string, meta: Metadata) => {
    for (const originPath of await directories(root)) origins.push({ originPath, ...meta });
  };
  const plugins = join(home, ".claude/plugins");
  const [installed, known, lock, codex] = await Promise.all([
    readSkillIndex(join(plugins, "installed_plugins.json")), readSkillIndex(join(plugins, "known_marketplaces.json")),
    readSkillIndex(join(home, ".agents/.skill-lock.json")), readSkillIndex(join(home, ".codex/plugins/installed_plugins.json")),
  ]);
  async function indexedPlugins(index: unknown, originClient: "claude-plugin" | "codex-plugin") {
    for (const [pluginId, entries] of Object.entries(object(index))) {
      for (const entry of Array.isArray(entries) ? entries : [entries]) {
        const { installPath, version, gitCommitSha, enabled } = object(entry);
        if (enabled === false || typeof installPath !== "string" || !isAbsolute(installPath) || internalSkillPath(installPath)) continue;
        const marketplace = pluginId.split("@")[1] || (originClient === "claude-plugin" ? Object.keys(known).find(key => {
          const base = string(object(known[key]).installLocation);
          return base && installPath.startsWith(base + "/");
        }) : undefined);
        if (originClient === "codex-plugin" && marketplace && systemCodexMarkets.includes(marketplace)) continue;
        await add(join(installPath, "skills"), {
          originClient, marketplace, pluginId, version: string(version), gitCommitSha: string(gitCommitSha),
        });
      }
    }
  }
  await indexedPlugins(installed.plugins, "claude-plugin");
  if (codex.plugins && typeof codex.plugins === "object" && !Array.isArray(codex.plugins)) {
    await indexedPlugins(codex.plugins, "codex-plugin");
  } else {
    for (const vendor of await directories(join(home, ".codex/plugins/cache"), false)) {
      const marketplace = basename(vendor);
      if (systemCodexMarkets.includes(marketplace)) continue;
      for (const plugin of await directories(vendor, false)) {
        const latest = latestVersion(await directories(plugin, false));
        if (latest) await add(join(latest, "skills"), {
          originClient: "codex-plugin", marketplace, pluginId: basename(plugin) + "@" + marketplace, version: basename(latest),
        });
      }
    }
  }
  for (const plugin of await directories(join(home, ".gemini/config/plugins"))) {
    await add(join(plugin, "skills"), { originClient: "agy-plugin", pluginId: basename(plugin) });
  }
  for (const market of marketplaces ?? claudeMarketplaces(known)) {
    if (!market.enabled) continue;
    const location = market.discovered ? string(object(known[market.id]).installLocation) : undefined;
    const checkout = location ?? (market.discovered ? join(plugins, "marketplaces", market.id) : undefined);
    const sources = market.kind === "directory" ? [market.source, checkout] : [checkout];
    for (const source of new Set(sources)) {
      if (!source) continue;
      const path = source.startsWith("~/") ? join(home, source.slice(2)) : source;
      if (!isAbsolute(path) || internalSkillPath(path)) continue;
      const root = await realpath(path).catch(() => undefined);
      if (!root || internalSkillPath(root)) continue;
      origins.push(...await marketplaceOrigins(root, market));
      break;
    }
  }
  for (const dir of await directories(join(home, ".claude/skills"))) {
    if (basename(dir) !== "synced" && await hasSkill(dir)) origins.push({ originPath: dir, originClient: "claude" });
    else await add(dir, { originClient: "claude" });
  }
  await add(join(home, ".codex/skills"), { originClient: "codex" });
  for (const root of [".gemini/config/skills", ".gemini/antigravity-cli/skills", ".gemini/skills"]) {
    for (const originPath of await directories(join(home, root))) {
      if (await hasSkill(originPath)) origins.push({ originPath, originClient: "agy" });
      else {
        const latest = latestVersion(await directories(originPath, false));
        if (latest && await hasSkill(latest)) origins.push({ originPath: latest, originClient: "agy", version: basename(latest) });
      }
    }
  }
  for (const originPath of await directories(join(home, ".agents/skills"))) {
    const lockSource = string(object(object(lock.skills)[basename(originPath)]).source);
    origins.push({ originPath, originClient: "agents", lockSource });
  }
  return origins;
}
