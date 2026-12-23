import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rmdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { readPrivateFile, writePrivateFile } from "../../daemon/agent/private-files";
import type {
  SkillMarketplaceDeleteRequest, SkillMarketplaceRecord, SkillMarketplaceSaveRequest,
} from "../../shared/settings/agent-hub-channels";
import { withFileLock } from "./file-mutex";

const indexLimit = 4 * 1024 * 1024;
const id = z.string().trim().min(1).max(80).regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/u);
const fields = {
  name: z.string().trim().min(1).max(80).regex(/^[^\x00-\x1f\x7f]+$/u),
  kind: z.enum(["github", "directory", "skills.sh"]),
  source: z.string().trim().min(1).max(500).regex(/^[^\x00-\x1f\x7f]+$/u),
  enabled: z.boolean(),
};
function validSource({ kind, source }: SkillMarketplaceSaveRequest) {
  return kind !== "github" || /^(?:https:\/\/github\.com\/)?[a-z0-9][a-z0-9-]*\/(?!\.{1,2}\/?$)[a-z0-9_.-]+\/?$/iu.test(source);
}

export const skillMarketplaceSaveSchema = z.strictObject({ id: id.optional(), ...fields }).refine(validSource);
export const skillMarketplaceDeleteSchema = z.strictObject({ id });
const customMarket = z.strictObject({
  id: z.uuid(), ...fields, discovered: z.literal(false), lastUpdated: z.iso.datetime(),
}).refine(validSource);
const registry = z.strictObject({
  schemaVersion: z.literal(1), marketplaces: z.array(customMarket), disabledIds: z.array(id),
});
type Registry = z.infer<typeof registry>;

const claudeEntry = z.object({
  source: z.discriminatedUnion("source", [
    z.object({ source: z.literal("github"), repo: z.string() }),
    z.object({ source: z.literal("directory"), path: z.string() }),
  ]),
  lastUpdated: z.string().optional(),
});

/** CLI indexes are optional. Never let one missing, corrupt or oversized index hide other sources. */
export async function readSkillIndex(path: string): Promise<Record<string, unknown>> {
  try {
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > indexLimit) return {};
      const bytes = Buffer.alloc(info.size);
      for (let offset = 0; offset < bytes.length;) {
        const read = await file.read(bytes, offset, bytes.length - offset);
        if (!read.bytesRead) return {};
        offset += read.bytesRead;
      }
      if ((await file.stat()).size !== info.size) return {};
      const data = JSON.parse(bytes.toString("utf8"));
      if (data && typeof data === "object" && !Array.isArray(data)) return data;
    } finally {
      await file.close();
    }
  } catch { /* Fall back to the other sources. */ }
  return {};
}

export function claudeMarketplaces(known: Record<string, unknown>, disabledIds: readonly string[] = []) {
  const markets: SkillMarketplaceRecord[] = [];
  for (const [name, entry] of Object.entries(known)) {
    const parsed = claudeEntry.safeParse(entry);
    if (!parsed.success || !id.safeParse(name).success) continue;
    const { source, lastUpdated } = parsed.data;
    const result = skillMarketplaceSaveSchema.safeParse({
      id: name, name, kind: source.source, source: source.source === "github" ? source.repo : source.path,
      enabled: !disabledIds.includes(name),
    });
    if (result.success) markets.push({ ...result.data, id: name, discovered: true, lastUpdated });
  }
  return markets;
}

export class SkillMarketplaceStore {
  private readonly path: string;
  private readonly knownPath: string;

  constructor(dataDirectory: string, homeDir = homedir()) {
    this.path = resolve(dataDirectory, "agent-hub-skill-marketplaces.json");
    this.knownPath = join(homeDir, ".claude/plugins/known_marketplaces.json");
  }

  private async read(): Promise<Registry> {
    const info = await lstat(this.path).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!info) return { schemaVersion: 1, marketplaces: [], disabledIds: [] };
    const raw = info.isFile() && readPrivateFile(this.path, indexLimit);
    if (!raw) throw new Error("无法安全读取 Skill 市场配置。");
    return registry.parse(JSON.parse(raw));
  }

  async list(): Promise<SkillMarketplaceRecord[]> {
    const [data, known] = await Promise.all([this.read(), readSkillIndex(this.knownPath)]);
    return [...claudeMarketplaces(known, data.disabledIds), ...data.marketplaces];
  }

  private async change<T>(update: (data: Registry) => Promise<T> | T): Promise<T> {
    return withFileLock(this.path, async () => {
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      // The in-process queue serializes callers. An exclusive directory also guards other app instances.
      const lock = this.path + ".lock";
      await mkdir(lock, { mode: 0o700 });
      try {
        const data = await this.read();
        const result = await update(data);
        const text = JSON.stringify(data) + "\n";
        if (Buffer.byteLength(text) > indexLimit) throw new Error("Skill 市场配置过大。");
        writePrivateFile(this.path, text);
        return result;
      } finally {
        await rmdir(lock);
      }
    });
  }

  async save(input: SkillMarketplaceSaveRequest): Promise<SkillMarketplaceRecord> {
    const { id, ...settings } = skillMarketplaceSaveSchema.parse(input);
    return this.change(async data => {
      const index = data.marketplaces.findIndex(item => item.id === id);
      if (id && index < 0) {
        const discovered = claudeMarketplaces(await readSkillIndex(this.knownPath)).find(item => item.id === id);
        if (!discovered) throw new Error("找不到该 Skill 市场。");
        if (settings.kind !== discovered.kind || settings.source !== discovered.source || settings.name !== discovered.name) {
          throw new Error("Claude 自动发现的市场仅可启用或停用。");
        }
        data.disabledIds = data.disabledIds.filter(key => key !== id);
        if (!settings.enabled) data.disabledIds.push(id);
        return { ...discovered, enabled: settings.enabled };
      }
      if (settings.kind !== "directory") {
        throw new Error("Only local directory marketplaces can be scanned directly. Check out the marketplace first with claude plugin marketplace add.");
      }
      const record = { ...settings, id: id ?? randomUUID(), discovered: false as const, lastUpdated: new Date().toISOString() };
      if (index < 0) data.marketplaces.push(record);
      else data.marketplaces[index] = record;
      return record;
    });
  }

  async delete(input: SkillMarketplaceDeleteRequest): Promise<void> {
    const { id } = skillMarketplaceDeleteSchema.parse(input);
    return this.change(data => {
      const index = data.marketplaces.findIndex(item => item.id === id);
      if (index < 0) throw new Error("仅可删除手动添加的市场。Claude 自动发现的市场可停用。");
      data.marketplaces.splice(index, 1);
    });
  }
}
