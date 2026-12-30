import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join, normalize, parse, sep } from "node:path";
import { z } from "zod";
import { type CloudExecutionPolicy, DEFAULT_CLOUD_EXECUTION_POLICY } from "../../shared/cloud-sessions";

const projectKey = z.string().max(4_096).refine((key) => key.trim().length > 0 && !/\p{Cc}/u.test(key));
const policySchema = z.strictObject({
  allowCloudExecution: z.boolean(),
  projectOverrides: z.record(projectKey, z.boolean()).optional(),
});
const updateSchema = policySchema.partial().refine((update) => Object.values(update).every((value) => value !== undefined));

function normalizeProjectPath(value: string): string {
  const normalized = normalize(value.trim());
  return normalized.endsWith(sep) && normalized !== parse(normalized).root ? normalized.slice(0, -1) : normalized;
}

export function isCloudAllowedForProject(policy: CloudExecutionPolicy, projectPath?: string): boolean {
  if (!projectPath?.trim() || !policy.projectOverrides) return policy.allowCloudExecution;
  const target = normalizeProjectPath(projectPath);
  let allowed = policy.allowCloudExecution;
  for (const [key, override] of Object.entries(policy.projectOverrides)) {
    if (normalizeProjectPath(key) !== target) continue;
    // A denial wins if two spellings of the same path disagree.
    if (!override) return false;
    allowed = true;
  }
  return allowed;
}

export class CloudExecutionPolicyStore {
  readonly filePath: string;
  private writes: Promise<unknown> = Promise.resolve();

  constructor({ dataDirectory }: { dataDirectory: string }) {
    this.filePath = join(dataDirectory, "cloud-execution-policy.json");
  }

  async get(): Promise<CloudExecutionPolicy> {
    let contents: string;
    try {
      contents = await readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ...DEFAULT_CLOUD_EXECUTION_POLICY };
      throw error;
    }
    return policySchema.parse(JSON.parse(contents));
  }

  async set(value: unknown): Promise<CloudExecutionPolicy> {
    const update = updateSchema.parse(value);
    const saved = this.writes.then(async () => {
      // Only an explicit replacement of both fields can discard unreadable project denials.
      const complete = update.allowCloudExecution !== undefined && update.projectOverrides !== undefined;
      const policy = policySchema.parse(complete ? update : { ...await this.get(), ...update });
      const temporaryPath = `${this.filePath}.${randomUUID()}.tmp`;
      await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
      try {
        await writeFile(temporaryPath, `${JSON.stringify(policy, null, 2)}\n`, { flag: "wx", mode: 0o600 });
        await rename(temporaryPath, this.filePath);
      } catch (error) {
        await unlink(temporaryPath).catch(() => undefined);
        throw error;
      }
      return policy;
    });
    this.writes = saved.catch(() => undefined);
    return saved;
  }
}
