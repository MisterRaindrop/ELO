import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SpeakerProfileStore } from "./speaker-profile";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

describe("speaker profile outside a call", () => {
  it("reads and changes the saved switch state without changing the embedding", async () => {
    const root = await mkdtemp(join(tmpdir(), "moshi-speaker-profile-")); roots.push(root);
    const directory = join(root, "speaker-data");
    await mkdir(directory, { recursive: true });
    const file = join(directory, "profile.json");
    const modelDirectory = join(root, "models");
    await mkdir(modelDirectory);
    await writeFile(join(modelDirectory, "wespeaker_zh_cnceleb_resnet34.onnx"), "model");
    const embedding = Array.from({ length: 64 }, (_, index) => index / 64);
    await writeFile(file, JSON.stringify({ version: 1, enabled: true, embedding }));
    const store = new SpeakerProfileStore(root, file);
    expect(await store.status()).toMatchObject({ available: true, enrolled: true, enabled: true });
    expect(await store.control("disable")).toMatchObject({ enrolled: true, enabled: false });
    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ enabled: false, embedding });
    expect(await store.control("enable")).toMatchObject({ enrolled: true, enabled: true });
    expect(await store.control("delete")).toMatchObject({ enrolled: false, enabled: false });
    await expect(store.control("enable")).rejects.toThrow("请先录制你的声纹");
  });
});
