import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, readFile, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isSafeEntryId, parseFrontMatter } from "../../../plugins/knowledge/src/knowledge/entries";
import { GitError, runGit } from "../../../plugins/knowledge/src/knowledge/git";
import { parsePluginManifest, PLUGIN_MANIFEST_FILE, pluginRelativePathSchema } from "../../shared/plugins/plugin-manifest";
import type { LocalSkillAssetStatus } from "../../shared/settings/agent-hub-channels";
import type { PluginService } from "../plugins/plugin-service";

import { isIgnoredSkillPath } from "./skill-tree-filter";

export { isIgnoredSkillPath } from "./skill-tree-filter";
export type SkillTree = Readonly<Record<string, Uint8Array>>;
export const managedSkillLimits = { bytes: 10 * 1024 * 1024, files: 200 };

export interface LocalSkillAsset extends Pick<LocalSkillAssetStatus,
  "slug" | "name" | "nameEn" | "description" | "descriptionEn" | "source" | "requiresTools" | "remoteSupported" | "previewSnippet" | "proposedBy"
  | "scope" | "hostIds" | "upstream"> {
  files: SkillTree;
  digest: string;
  requiresWrite?: boolean;
}

export interface SkillCatalogOptions {
  signal?: AbortSignal;
  managedSkills?: readonly LocalSkillAsset[];
  plugins?: Pick<PluginService, "enabledKeys" | "enabledRoot">;
  /** The approved repository's skills directory. For the bundled worker this is <dataDir>/knowledge/skills. */
  knowledgeSkillsDir?: string;
  onWarning?: (message: string) => void;
}

const windowsDeviceName = /^(?:con|conin\$|conout\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu;

export function isSkillSlug(slug: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,63}$/u.test(slug) && !windowsDeviceName.test(slug);
}

export function isManagedSkillSlug(slug: string): boolean {
  return isSkillSlug(slug) && !slug.startsWith("kb-");
}

export function skillInScope(asset: Pick<LocalSkillAsset, "scope" | "hostIds">, hostId: string): boolean {
  if (asset.scope === "selected") return asset.hostIds?.includes(hostId) === true;
  return asset.scope !== "local" || hostId === "local";
}

export function skillMetadata(slug: string, text: string) {
  const { meta, body } = parseFrontMatter(text.replace(/^\uFEFF/u, ""));
  let description = nonempty(meta.description) ?? "";
  if (/^[>|][-+]?$/u.test(description)) {
    const block = /^description:\s*[>|][-+]?\s*\r?\n((?:[ \t]+[^\n]*\n?)+)/mu.exec(text);
    description = block?.[1].trim() ?? "";
  }
  return {
    name: (nonempty(meta.name) ?? slug).slice(0, 256),
    description: description.replace(/\s+/gu, " ").slice(0, 1024),
    previewSnippet: body.trim().slice(0, 600),
  };
}

export function isSkillTreePath(path: string): boolean {
  return path.split("/").every((part) => part && part !== "." && part !== ".." &&
    !/[:\\\0-\x1f]/u.test(part) && (process.platform !== "win32" ||
      (!/[<>"|?*]|[. ]$/u.test(part) && !windowsDeviceName.test(part))));
}


export async function lstatIfPresent(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export function computeSkillTreeDigest(files: SkillTree): string {
  const hash = createHash("sha256");
  for (const path of Object.keys(files).sort()) {
    if (!isIgnoredSkillPath(path)) hash.update(path).update("\0").update(sha256(files[path]));
  }
  return hash.digest("hex");
}

/** Both the packager and the catalog require a real directory under the plugin root. */
export async function resolveBundledSkillDirectory(root: string, declaredPath: string): Promise<string> {
  if (!pluginRelativePathSchema.safeParse(declaredPath).success || !isSkillTreePath(declaredPath)) {
    throw new Error(`Invalid skill directory ${declaredPath}`);
  }
  const pluginRoot = await realpath(root);
  let directory = pluginRoot;
  for (const part of declaredPath.split("/")) {
    directory = join(directory, part);
    if (!(await lstat(directory)).isDirectory()) {
      throw new Error(`Expected a regular skill directory at ${directory}`);
    }
  }
  const resolved = await realpath(directory);
  const fromRoot = relative(pluginRoot, resolved);
  if (!fromRoot || fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
    throw new Error(`Skill directory ${declaredPath} escapes the plugin root`);
  }
  if (!(await lstatIfPresent(join(resolved, "SKILL.md")))?.isFile()) {
    throw new Error(`Skill directory ${declaredPath} must contain a regular SKILL.md`);
  }
  return resolved;
}

/** Reads only regular files and directories. A link inside an installed tree counts as a local edit. */
export async function readSkillTree(
  directory: string, limits?: typeof managedSkillLimits, excluded?: string[], signal?: AbortSignal,
): Promise<SkillTree> {
  signal?.throwIfAborted();
  if (!(await lstat(directory)).isDirectory()) throw new Error(`Expected a regular skill directory at ${directory}`);
  if (limits && !(await lstatIfPresent(join(directory, "SKILL.md")))?.isFile()) throw new Error("Skill must contain SKILL.md");
  const files: Record<string, Uint8Array> = Object.create(null);
  let count = 0, total = 0, entries = 0;
  async function visit(folder: string, prefix = ""): Promise<void> {
    for (const name of await readdir(folder)) {
      signal?.throwIfAborted();
      const relativePath = `${prefix}${name}`;
      if (limits && ++entries > limits.files * 10) throw new Error("Too many skill tree entries");
      if (!isSkillTreePath(relativePath)) throw new Error(`Invalid skill tree path ${relativePath}`);
      if (isIgnoredSkillPath(relativePath)) {
        excluded?.push(relativePath);
        continue;
      }
      const path = join(folder, name);
      const info = await lstat(path);
      if (info.isSymbolicLink()) throw new Error(`Expected a regular skill file or directory at ${path}`);
      if (info.isDirectory()) {
        await visit(path, `${relativePath}/`);
      } else if (info.isFile()) {
        if (!limits) {
          files[relativePath] = await readFile(path, { signal });
          continue;
        }
        if (++count > limits.files || total + info.size > limits.bytes) throw new Error("Skill exceeds size limit");
        const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        try {
          const current = await file.stat();
          if (!current.isFile() || info.ino !== current.ino || info.dev !== current.dev || current.size !== info.size) {
            throw new Error("Skill file changed during read");
          }
          // A growing file must not bypass the byte budget after stat().
          const data = Buffer.alloc(info.size);
          for (let offset = 0; offset < data.length;) {
            signal?.throwIfAborted();
            const { bytesRead } = await file.read(data, offset, data.length - offset);
            if (!bytesRead) throw new Error("Skill file changed during read");
            offset += bytesRead;
          }
          if ((await file.stat()).size !== info.size) throw new Error("Skill file changed during read");
          total += data.length;
          files[relativePath] = data;
        } finally {
          await file.close();
        }
      } else throw new Error(`Expected a regular skill file or directory at ${path}`);
    }
  }
  await visit(directory);
  if (limits && !files["SKILL.md"]) throw new Error("Skill must contain SKILL.md");
  return files;
}

export async function buildSkillCatalog(options: SkillCatalogOptions = {}): Promise<LocalSkillAsset[]> {
  const { signal } = options;
  signal?.throwIfAborted();
  const assets = new Map<string, LocalSkillAsset>();
  const builtinSlugs = new Set<string>();
  for (const key of [...(options.plugins?.enabledKeys() ?? [])].sort()) {
    const root = options.plugins?.enabledRoot(key);
    if (!root) continue;
    try {
      const parsed = parsePluginManifest(JSON.parse(await readFile(join(root, PLUGIN_MANIFEST_FILE), { encoding: "utf8", signal })));
      if (!parsed.ok) throw new Error(parsed.error);
      const { mcpTools, skills } = parsed.manifest.contributes;
      const writeTools = new Set(mcpTools.filter((tool) => !tool.readOnly).map((tool) => tool.name));
      for (const skill of skills) {
        builtinSlugs.add(skill.slug);
        try {
          if (!isSkillSlug(skill.slug)) throw new Error("Invalid skill slug");
          if (assets.has(skill.slug)) throw new Error("Duplicate bundled skill slug");
          const files = await readSkillTree(await resolveBundledSkillDirectory(root, skill.path), undefined, undefined, signal);
          const { slug, name, nameEn, description, descriptionEn, requiresTools, remoteSupported } = skill;
          assets.set(slug, {
            slug, name, nameEn: nameEn ?? name, description, descriptionEn: descriptionEn ?? description,
            requiresTools, remoteSupported, requiresWrite: requiresTools.some((tool) => writeTools.has(tool)),
            source: { kind: "builtin", pluginKey: key }, files, digest: computeSkillTreeDigest(files),
          });
        } catch (error) {
          signal?.throwIfAborted();
          options.onWarning?.(`${key}/${skill.slug}: ${String(error)}`);
        }
      }
    } catch (error) {
      signal?.throwIfAborted();
      options.onWarning?.(`${key}: ${String(error)}`);
    }
  }

  if (options.knowledgeSkillsDir) {
    const entries = await readApprovedSkills(options.knowledgeSkillsDir, options.onWarning, signal);
    for (const entry of entries) {
      const { id, name, description, body } = entry;
      let base = basename(id).normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
        .replace(/[^a-z0-9]+/gu, "-").slice(0, 64).replace(/^-+|-+$/gu, "");
      if (!base) base = `skill-${sha256(id).slice(0, 12)}`;
      // Keep the built-in knowledge namespace reserved when the knowledge plugin is disabled.
      if (base.startsWith("kb-") || !isSkillSlug(base)) base = `custom-${base}`.slice(0, 64).replace(/-+$/u, "");
      let slug = base;
      for (let suffix = 0; builtinSlugs.has(slug) || assets.has(slug); suffix += 1) {
        slug = `${base.slice(0, 51).replace(/-+$/u, "")}-${sha256(`${id}\0${suffix}`).slice(0, 12)}`;
      }
      const files = { "SKILL.md": Buffer.from(`---\nname: ${slug}\ndescription: ${JSON.stringify(description)}\n---\n\n${body}\n`) };
      assets.set(slug, {
        slug, name, nameEn: name, description, descriptionEn: description,
        source: { kind: "kb-entry", entryId: id }, requiresTools: [], remoteSupported: true,
        previewSnippet: body.slice(0, 600),
        ...(entry.proposedBy ? { proposedBy: entry.proposedBy } : {}),
        files, digest: computeSkillTreeDigest(files),
      });
    }
  }

  for (const asset of options.managedSkills ?? []) {
    if (asset.source.kind === "managed" && isManagedSkillSlug(asset.slug) && !assets.has(asset.slug) && !builtinSlugs.has(asset.slug)) {
      assets.set(asset.slug, asset);
    }
  }
  return [...assets.values()].sort((a, b) => a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0);
}

interface ApprovedSkill {
  id: string;
  name: string;
  description: string;
  body: string;
  proposedBy?: string;
}

async function readApprovedSkills(directory: string, warn?: SkillCatalogOptions["onWarning"], signal?: AbortSignal): Promise<ApprovedSkill[]> {
  const entries = new Map<string, ApprovedSkill>();
  const admit = (name: string, nested: boolean, content: string) => {
    const skill = parseApprovedSkill(name, nested, content);
    if (skill && !entries.has(skill.id)) entries.set(skill.id, skill);
  };
  try {
    const repo = dirname(resolve(directory));
    if (await lstatIfPresent(join(repo, ".git"))) {
      // The worker commits the file and its review receipt together. Read the pinned tree so
      // staged and untracked files never become available during a failed or in-flight approval.
      const head = await runGit(repo, ["rev-parse", "--verify", "--quiet", "HEAD"], { signal }).catch((error: unknown) => {
        if (!(error instanceof GitError) || error.stderr) throw error;
      });
      signal?.throwIfAborted();
      if (!head) return [];
      const folder = basename(directory);
      const tree = await runGit(repo, ["ls-tree", "-rlz", head.stdout.trim(), "--", `${folder}/`], { signal });
      for (const line of tree.stdout.split("\0")) {
        const file = /^100\d{3} blob ([a-f0-9]+) +(\d+)\t(.+)$/su.exec(line);
        if (!file || Number(file[2]) > 2 * 1024 * 1024 || !file[3].startsWith(`${folder}/`)) continue;
        const path = file[3].slice(folder.length + 1);
        const nested = /^[^/]+\/SKILL\.md$/u.test(path);
        if (!nested && !/^[^/]+\.md$/u.test(path)) continue;
        const { stdout } = await runGit(repo, ["cat-file", "blob", file[1]], { signal });
        admit(nested ? path.slice(0, -"/SKILL.md".length) : path, nested, stdout);
      }
      return [...entries.values()];
    }
    if (!(await lstatIfPresent(directory))?.isDirectory()) return [];
    for (const name of (await readdir(directory)).sort()) {
      if (name.startsWith(".")) continue;
      try {
        const path = join(directory, name);
        const info = await lstat(path);
        const file = info.isDirectory() ? join(path, "SKILL.md") : path;
        if (info.isDirectory()) {
          if (!(await lstatIfPresent(file))?.isFile()) continue;
        } else if (!info.isFile() || !name.endsWith(".md")) {
          continue;
        }
        admit(name, info.isDirectory(), await readFile(file, { encoding: "utf8", signal }));
      } catch (error) {
        signal?.throwIfAborted();
        warn?.(`${directory}/${name}: ${String(error)}`);
      }
    }
  } catch (error) {
    signal?.throwIfAborted();
    warn?.(`${directory}: ${String(error)}`);
  }
  return [...entries.values()];
}

function parseApprovedSkill(name: string, nested: boolean, content: string): ApprovedSkill | undefined {
  const { meta, body } = parseFrontMatter(content);
  const status = meta.status ?? (nested ? "active" : undefined);
  if (status !== "active" && status !== "approved") return;
  if ((meta.kind !== undefined && meta.kind !== "skill") || !body.trim()) return;

  const stem = nested ? name : name.slice(0, -3);
  const declaredId = nonempty(meta.id);
  const id = nested || !declaredId ? `skills/${stem}` : declaredId;
  const repoId = id.includes("/") ? id : `skills/${id}`;
  if (!repoId.startsWith("skills/") || !isSafeEntryId(repoId)) return;
  const title = nonempty(meta.title) ?? stem;
  const proposedBy = nonempty(meta.proposed_by) ?? nonempty(meta.proposedBy);
  return {
    id, name: nonempty(meta.name) ?? title,
    description: (nonempty(meta.description) ?? title).replace(/\s+/gu, " ").slice(0, 1024),
    body: body.trim(),
    ...(proposedBy ? { proposedBy } : {}),
  };
}

function nonempty(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}
