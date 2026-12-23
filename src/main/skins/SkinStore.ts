import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  builtinSkins, defaultSkinSettings, emptySkinLibrary, MAX_SKINS,
  parseSkinLibrary, parseSkinPack, parseSkinSettings,
  type SkinLibrary,
} from "../../shared/skins";

export class SkinStore {
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly path: string) {}

  async read(): Promise<SkinLibrary> {
    try {
      return parseSkinLibrary(JSON.parse(await readFile(this.path, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptySkinLibrary();
      // Never replace a corrupt or newer-format library with an empty one.
      throw new Error("Cannot read theme library; the original file has been preserved", { cause: error });
    }
  }

  private mutate(change: (library: SkinLibrary) => SkinLibrary): Promise<SkinLibrary> {
    const operation = this.queue.then(async () => {
      const next = parseSkinLibrary(change(await this.read()));
      await mkdir(dirname(this.path), { recursive: true });
      const temporary = `${this.path}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, `${JSON.stringify(next)}\n`, { mode: 0o600, flag: "wx" });
        await rename(temporary, this.path);
      } finally {
        await unlink(temporary).catch(() => undefined);
      }
      return next;
    });
    this.queue = operation.catch(() => undefined);
    return operation;
  }

  apply(input: unknown): Promise<SkinLibrary> {
    const settings = parseSkinSettings(input);
    return this.mutate((library) => {
      if (![...builtinSkins, ...library.custom].some((skin) => skin.id === settings.id)) throw new Error("Theme not found");
      return { ...library, settings };
    });
  }

  import(input: unknown): Promise<SkinLibrary> {
    const pack = parseSkinPack(input);
    return this.mutate((library) => {
      if (library.custom.length >= MAX_SKINS) throw new Error("Theme library is full (12 custom themes)");
      return { ...library, custom: [...library.custom, { ...pack, id: `custom-${randomUUID()}` }] };
    });
  }

  remove(id: unknown): Promise<SkinLibrary> {
    if (typeof id !== "string" || !id.startsWith("custom-")) throw new Error("Built-in themes cannot be removed");
    return this.mutate((library) => ({
      ...library,
      custom: library.custom.filter((skin) => skin.id !== id),
      settings: library.settings.id === id ? { ...defaultSkinSettings } : library.settings,
    }));
  }
}
