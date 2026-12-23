import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { SandboxSettings } from "../../shared/sandbox-contracts";

const settingsSchema = z.strictObject({
  mode: z.enum(["off", "read-only", "workspace-write"]),
  networkAccess: z.enum(["none", "loopback", "full"]),
  autoApplyProjectContract: z.boolean(),
});
const updateSchema = settingsSchema.partial();

const defaults: SandboxSettings = {
  mode: "off",
  networkAccess: "loopback",
  autoApplyProjectContract: true,
};

export class SandboxSettingsStore {
  readonly filePath: string;
  private writes: Promise<unknown> = Promise.resolve();

  constructor({ dataDirectory }: { dataDirectory: string }) {
    this.filePath = join(dataDirectory, "sandbox-settings.json");
  }

  async get(): Promise<SandboxSettings> {
    let contents: string;
    try {
      contents = await readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ...defaults };
      throw error;
    }
    // Fail closed on damaged settings. A complete update can replace them.
    return settingsSchema.parse(JSON.parse(contents));
  }

  async set(value: unknown): Promise<SandboxSettings> {
    const update = updateSchema.parse(value);
    const complete = settingsSchema.safeParse(update);
    const saved = this.writes.then(async () => {
      const settings = complete.success ? complete.data : settingsSchema.parse({ ...await this.get(), ...update });
      const temporaryPath = `${this.filePath}.${randomUUID()}.tmp`;
      await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
      try {
        await writeFile(temporaryPath, `${JSON.stringify(settings, null, 2)}\n`, { flag: "wx", mode: 0o600 });
        await rename(temporaryPath, this.filePath);
      } catch (error) {
        await unlink(temporaryPath).catch(() => undefined);
        throw error;
      }
      return settings;
    });
    // Each partial update reads the last successful save, even after a failed write.
    this.writes = saved.catch(() => undefined);
    return saved;
  }
}
