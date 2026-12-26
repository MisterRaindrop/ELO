import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { readPrivateFile, writePrivateFile } from "../../daemon/agent/private-files";
import type { CustomMcpScope, SkillUpstreamInfo } from "../../shared/settings/agent-hub-channels";
import { withFileLock } from "./file-mutex";
import {
  computeSkillTreeDigest, isManagedSkillSlug, isSkillTreePath, lstatIfPresent,
  managedSkillLimits, readSkillTree, skillMetadata, type LocalSkillAsset, type SkillTree,
} from "./skill-catalog";
import { isIgnoredSkillPath } from "./skill-tree-filter";
import { skillDigest, skillHostId, upstreamSchema } from "./skill-receipt";

export const skillScope = z.enum(["global", "local", "selected"]);
export const skillHostIds = z.array(skillHostId).max(500).transform(ids => [...new Set(ids)]);
export function validSkillScope(config: { scope?: CustomMcpScope; hostIds?: readonly string[] }) {
  return config.scope !== "selected" || !!config.hostIds?.length;
}
const recordSchema = z.object({
  slug: z.string().refine(isManagedSkillSlug), name: z.string(), description: z.string(), digest: skillDigest,
  previewSnippet: z.string().max(600), scope: skillScope, hostIds: skillHostIds.optional(),
  upstream: upstreamSchema, updatedAt: z.iso.datetime(),
}).refine(validSkillScope);
const catalog = z.object({ schemaVersion: z.literal(1), skills: z.array(recordSchema) })
  .refine(data => new Set(data.skills.map(record => record.slug)).size === data.skills.length);
const metadataLimit = 16 * 1024 * 1024;
export type ManagedSkillRecord = z.infer<typeof recordSchema>;
type Config = { scope: CustomMcpScope; hostIds?: readonly string[] };
type Adoption = Partial<Config> & { upstream: SkillUpstreamInfo; name?: string; description?: string; previewSnippet?: string };
type UpstreamStatus = Pick<SkillUpstreamInfo, "upstreamUpdateAvailable" | "latestUpstreamVersion" | "latestUpstreamDigest">;

export function validateManagedTree(files: SkillTree): void {
  if (!Object.hasOwn(files, "SKILL.md")) throw new Error("Skill must contain SKILL.md");
  if (Object.keys(files).length > managedSkillLimits.files) throw new Error("Skill exceeds file limit");
  let bytes = 0;
  for (const [path, data] of Object.entries(files)) {
    if (!isSkillTreePath(path) || isIgnoredSkillPath(path) || Buffer.from(path).toString() !== path) {
      throw new Error(`Invalid skill path: ${path}`);
    }
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) {
      if (Object.hasOwn(files, path.slice(0, i))) throw new Error("Skill file and directory collide");
    }
    if (!(data instanceof Uint8Array) || (bytes += data.byteLength) > managedSkillLimits.bytes) {
      throw new Error("Skill exceeds byte limit or contains invalid data");
    }
  }
}

export class ManagedSkillStore {
  private readonly path: string;
  private readonly root: string;

  constructor(dataDirectory: string) {
    this.path = resolve(dataDirectory, "agent-hub-managed-skills.json");
    this.root = resolve(dataDirectory, "managed-skills");
  }

  list(): ManagedSkillRecord[] {
    const info = lstatSync(this.path, { throwIfNoEntry: false });
    if (!info) return [];
    if (!info.isFile()) throw new Error("Unsafe managed skills metadata path");
    const raw = readPrivateFile(this.path, metadataLimit);
    if (!raw) throw new Error("Cannot safely read managed skills metadata");
    return catalog.parse(JSON.parse(raw)).skills;
  }

  get(slug: string) {
    return this.list().find(item => item.slug === slug);
  }

  async loadAssets(signal?: AbortSignal): Promise<LocalSkillAsset[]> {
    return withFileLock(this.path, async () => {
      signal?.throwIfAborted();
      const assets: LocalSkillAsset[] = [];
      const records = this.list();
      if (!records.length) return assets;
      if (!(await lstatIfPresent(this.root))?.isDirectory()) throw new Error("Unsafe managed skills directory");
      for (const record of records) {
        const { slug, name, description, digest, upstream, scope, hostIds, previewSnippet } = record;
        try {
          const files = await readSkillTree(join(this.root, slug), managedSkillLimits, undefined, signal);
          if (computeSkillTreeDigest(files) !== digest) throw new Error("Skill digest mismatch");
          assets.push({
            slug, name, nameEn: name, description, descriptionEn: description, files, digest, previewSnippet,
            scope, hostIds, upstream, source: { kind: "managed", upstream }, requiresTools: [], remoteSupported: true,
          });
        } catch (error) {
          signal?.throwIfAborted();
          // A damaged tree must neither be distributed nor hide unrelated skills.
          console.warn("[agent-hub] unreadable managed skill", slug, String(error));
        }
      }
      return assets;
    });
  }

  async adoptFromTree(slug: string, files: SkillTree, meta: Adoption) {
    return this.replace(slug, files, previous => {
      if (previous) throw new Error("Managed skill already exists");
      return { ...meta, scope: meta.scope ?? "local" };
    });
  }

  async updateTree(slug: string, files: SkillTree, upstreamPatch?: Partial<SkillUpstreamInfo>, expectedRevision?: string) {
    return this.replace(slug, files, previous => {
      if (!previous) throw new Error("Unknown managed skill");
      if (expectedRevision && expectedRevision !== previous.updatedAt) throw new Error("Managed skill changed during pull");
      return { scope: previous.scope, hostIds: previous.hostIds, upstream: { ...previous.upstream, ...upstreamPatch } };
    });
  }

  async updateConfig(slug: string, config: Config) {
    return this.change(slug, () => ({ scope: config.scope, hostIds: config.scope === "selected" ? config.hostIds : undefined }));
  }

  async updateUpstreamStatus(slug: string, patch: UpstreamStatus, expectedRevision?: string) {
    return this.change(slug, previous => {
      if (expectedRevision && previous.updatedAt !== expectedRevision) return;
      const upstream = { ...previous.upstream, ...patch };
      if (patch.upstreamUpdateAvailable === false) {
        delete upstream.latestUpstreamDigest;
        delete upstream.latestUpstreamVersion;
      }
      return { upstream };
    });
  }

  async delete(slug: string) {
    await withFileLock(this.path, async () => {
      const records = this.list();
      if (!records.some(item => item.slug === slug)) throw new Error("Unknown managed skill");
      await this.publish(slug, records.filter(item => item.slug !== slug), true);
    });
  }

  private async change(slug: string, patch: (record: ManagedSkillRecord) => object | undefined) {
    return withFileLock(this.path, () => {
      const records = this.list();
      const index = records.findIndex(record => record.slug === slug);
      if (index < 0) throw new Error("Unknown managed skill");
      const previous = records[index];
      const fields = patch(previous);
      if (!fields) return previous;
      const updatedAt = new Date(Math.max(Date.now(), Date.parse(previous.updatedAt) + 1)).toISOString();
      const next = recordSchema.parse({ ...previous, ...fields, updatedAt });
      records[index] = next;
      this.save(records);
      return next;
    });
  }

  private async replace(slug: string, input: SkillTree, metadata: (previous?: ManagedSkillRecord) => Adoption) {
    if (!isManagedSkillSlug(slug)) throw new Error("Invalid or reserved skill slug");
    const included = Object.fromEntries(Object.entries(input).filter(([path]) => {
      if (!isSkillTreePath(path)) throw new Error("Invalid skill path");
      return !isIgnoredSkillPath(path);
    }));
    validateManagedTree(included);
    const files = Object.fromEntries(Object.entries(included).map(([path, bytes]) => [path, Buffer.from(bytes)]));
    return withFileLock(this.path, async () => {
      const records = this.list();
      const previous = records.find(item => item.slug === slug);
      const meta = metadata(previous);
      const info = skillMetadata(slug, files["SKILL.md"].toString());
      const record = recordSchema.parse({
        slug, ...info, name: meta.name ?? info.name, description: meta.description ?? info.description,
        digest: computeSkillTreeDigest(files), scope: meta.scope, hostIds: meta.scope === "selected" ? meta.hostIds : undefined,
        upstream: { ...meta.upstream, upstreamUpdateAvailable: false, latestUpstreamDigest: undefined, latestUpstreamVersion: undefined },
        updatedAt: new Date(Math.max(Date.now(), previous ? Date.parse(previous.updatedAt) + 1 : 0)).toISOString(),
      });
      await this.publish(slug, [...records.filter(item => item.slug !== slug), record], !!previous, files);
      return record;
    });
  }

  private save(skills: ManagedSkillRecord[]) {
    const json = JSON.stringify({ schemaVersion: 1, skills }) + "\n";
    if (Buffer.byteLength(json) > metadataLimit) throw new Error("Managed skills metadata too large");
    writePrivateFile(this.path, json);
  }

  /** Publish under the metadata lock. Keep the old tree until the metadata rename has succeeded. */
  private async publish(slug: string, records: ManagedSkillRecord[], owned: boolean, files?: SkillTree) {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    if (!(await lstatIfPresent(this.root))?.isDirectory()) throw new Error("Unsafe managed skills directory");
    const destination = join(this.root, slug);
    const current = await lstatIfPresent(destination);
    if (current && (!owned || !current.isDirectory())) throw new Error("Unsafe or unregistered managed skill directory");
    const backup = join(this.root, `.previous-${randomUUID()}`);
    const stage = files && await mkdtemp(join(this.root, ".staging-"));
    let moved = false, published = false;
    try {
      if (stage && files) {
        for (const [path, bytes] of Object.entries(files)) {
          const file = join(stage, path);
          await mkdir(dirname(file), { recursive: true, mode: 0o700 });
          await writeFile(file, bytes, { mode: 0o600, flag: "wx" });
        }
        if (computeSkillTreeDigest(await readSkillTree(stage, managedSkillLimits)) !== computeSkillTreeDigest(files)) {
          throw new Error("Staged skill differs from input");
        }
      }
      if (current) {
        await rename(destination, backup);
        moved = true;
      }
      if (stage) {
        await rename(stage, destination);
        published = true;
      }
      this.save(records);
    } catch (error) {
      if (published) await rm(destination, { recursive: true, force: true });
      if (moved) await rename(backup, destination);
      throw error;
    } finally {
      if (stage && !published) await rm(stage, { recursive: true, force: true });
    }
    if (moved) await rm(backup, { recursive: true, force: true });
  }
}
