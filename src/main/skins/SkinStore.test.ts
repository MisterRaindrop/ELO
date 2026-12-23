import { mkdtemp, readFile, readdir, rm, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { builtinSkins, defaultSkinSettings, MAX_SKINS, packSkin, seasonalSkins } from "../../shared/skins";
import { SkinStore } from "./SkinStore";
import { animatedPack } from "../../shared/__fixtures__/animation-fixture";

const directories: string[] = [];
async function setup() {
  const directory = await mkdtemp(join(tmpdir(), "moshi-skins-test-")); directories.push(directory);
  const file = join(directory, "skins.json"); return { directory, file, store: new SkinStore(file) };
}
afterEach(async () => { await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });
const resource = () => packSkin(builtinSkins[4], builtinSkins[4].tuning);
describe("SkinStore", () => {
  it("persists animated bytes and independent playback settings across reopening and removal", async () => {
    const { file, store } = await setup(), pack = animatedPack();
    const library = await store.import(pack), id = library.custom[0].id;
    const settings = { ...pack.tuning, id, backgroundPlaying: false, playing: true };
    await store.apply(settings);
    const reopened = await new SkinStore(file).read();
    expect(reopened.custom[0].source).toEqual(pack.source);
    expect(reopened.settings).toEqual(settings);
    const { id: _id, ...tuning } = settings;
    expect(packSkin(reopened.custom[0], tuning).version).toBe(2);
    const removed = await store.remove(id);
    expect(removed.custom).toHaveLength(0); expect(removed.settings).toEqual(defaultSkinSettings);
  });
  it.each(seasonalSkins)("persists $id and imports its package without replacing the active skin", async (skin) => {
    const { file, store } = await setup();
    const settings = { id: skin.id, ...skin.tuning, wind: -38, playing: false };
    await store.apply(settings);
    const imported = await store.import(packSkin(skin, skin.tuning));
    expect(imported.settings).toEqual(settings);
    const restored = await new SkinStore(file).read();
    expect(restored.settings).toEqual(settings);
    expect(restored.custom[0].source).toEqual(skin.source);
    expect(restored.custom[0].tuning.effect).toBe(skin.tuning.effect);
  });
  it("does not write on first read; import does not apply, and applying survives restart", async () => {
    const { file, directory, store } = await setup();
    expect((await store.read()).settings).toEqual(defaultSkinSettings);
    expect(await readdir(directory)).toEqual([]);
    const imported = await store.import(resource());
    expect(imported.settings.id).toBe("classic");
    const settings = { ...resource().tuning, id: imported.custom[0].id, wind: -65, playing: false };
    await store.apply(settings);
    expect((await new SkinStore(file).read()).settings).toEqual(settings);
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readdir(directory)).toEqual(["skins.json"]);
  });
  it("serializes concurrent imports without losing any resources", async () => {
    const { store } = await setup();
    await Promise.all([store.import({ ...resource(), name: "One" }), store.import({ ...resource(), name: "Two" }), store.apply({ ...defaultSkinSettings, id: "rose" })]);
    const library = await store.read();
    expect(library.custom.map((item) => item.name)).toEqual(["One", "Two"]);
    expect(library.settings.id).toBe("rose");
  });
  it("preserves damaged or future libraries, refusing all mutations", async () => {
    const { file, store } = await setup();
    await writeFile(file, '{"version":99}');
    await expect(store.read()).rejects.toThrow("preserved");
    await expect(store.apply(defaultSkinSettings)).rejects.toThrow("preserved");
    expect(await readFile(file, "utf8")).toBe('{"version":99}');
  });
  it("rejects missing active ids without damaging the last state; resets only when deleting the active custom theme", async () => {
    const { store } = await setup();
    const first = await store.import(resource());
    const id = first.custom[0].id;
    await store.apply({ ...defaultSkinSettings, id });
    await expect(store.apply({ ...defaultSkinSettings, id: "missing" })).rejects.toThrow();
    expect((await store.read()).settings.id).toBe(id);
    const second = await store.import(resource());
    expect((await store.remove(second.custom[1].id)).settings.id).toBe(id);
    expect((await store.remove(id)).settings.id).toBe("classic");
    expect(() => store.remove("rose")).toThrow();
  });
  it("enforces the library budget while allowing a later removal and import", async () => {
    const { store } = await setup();
    for (let i = 0; i < MAX_SKINS; i++) await store.import(resource());
    await expect(store.import(resource())).rejects.toThrow("full");
    await store.remove((await store.read()).custom[0].id);
    expect((await store.import(resource())).custom).toHaveLength(MAX_SKINS);
  });
});
