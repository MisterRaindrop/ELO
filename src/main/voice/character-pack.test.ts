import { mkdtemp, mkdir, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readVoiceCharacter } from "./character-pack";

const directories: string[] = [];
const MIB = 1024 * 1024;
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1]);
const webm = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 1]);
const names = ["poster.png", "idle.webm", "listening.webm", "thinking.webm", "speaking.webm"];

afterEach(async () => { await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

async function fixture(installed = true): Promise<{ directory: string; root: string }> {
  const directory = await mkdtemp(join(tmpdir(), "moshi-character-pack-"));
  directories.push(directory);
  const root = join(directory, "voice-character");
  if (installed) {
    await mkdir(root);
    await Promise.all(names.map((name) => writeFile(join(root, name), name.endsWith(".png") ? png : webm)));
  }
  return { directory, root };
}

describe("local voice character pack", () => {
  it("returns null only when the pack is not installed", async () => {
    const { directory } = await fixture(false);
    await expect(readVoiceCharacter(directory)).resolves.toBeNull();
    await expect(readVoiceCharacter(join(directory, "not-created"))).resolves.toBeNull();
  });

  it("returns the five fixed assets without reading notes or arbitrary files", async () => {
    const { directory, root } = await fixture();
    // Neither source notes nor unrelated entries are part of the IPC payload.
    await symlink(join(directory, "missing-notes"), join(root, "SOURCE.md"));
    await writeFile(join(root, "other.png"), "not a character asset");
    await expect(readVoiceCharacter(directory)).resolves.toEqual({
      id: "codexgf-local", label: "CodexGF 本地角色", poster: png,
      clips: { idle: webm, listening: webm, thinking: webm, speaking: webm },
    });
  });

  it("reports an incomplete installation instead of silently using a partial pack", async () => {
    const { directory, root } = await fixture();
    await rm(join(root, "speaking.webm"));
    await expect(readVoiceCharacter(directory)).rejects.toThrow("缺少 speaking.webm");
  });

  it.each(["poster.png", "speaking.webm"])("validates the format signature of %s", async (name) => {
    const { directory, root } = await fixture();
    await writeFile(join(root, name), "this is not an image or video");
    await expect(readVoiceCharacter(directory)).rejects.toThrow("格式无效");
    await writeFile(join(root, name), Buffer.from([0]));
    await expect(readVoiceCharacter(directory)).rejects.toThrow("文件不完整");
  });

  it.each(["inside", "outside"])("rejects an asset symlink pointing %s the pack", async (target) => {
    const { directory, root } = await fixture();
    const source = target === "inside" ? join(root, "idle.webm") : join(directory, "outside.webm");
    if (target === "outside") await writeFile(source, webm);
    await rm(join(root, "speaking.webm"));
    await symlink(source, join(root, "speaking.webm"));
    await expect(readVoiceCharacter(directory)).rejects.toThrow("符号链接");
  });

  it("rejects a linked pack directory and non-file assets", async () => {
    const first = await fixture(false);
    const second = await fixture();
    await symlink(second.root, first.root);
    await expect(readVoiceCharacter(first.directory)).rejects.toThrow("符号链接");
    await rm(join(second.root, "poster.png"));
    await mkdir(join(second.root, "poster.png"));
    await expect(readVoiceCharacter(second.directory)).rejects.toThrow("普通文件");
  });

  it.each([["poster.png", 4], ["idle.webm", 8]] as const)("rejects %s above its %i MB limit", async (name, limit) => {
    const { directory, root } = await fixture();
    await truncate(join(root, name), limit * MIB + 1);
    await expect(readVoiceCharacter(directory)).rejects.toThrow(`${limit} MB 上限`);
  });

  it("enforces the combined limit before loading large assets", async () => {
    const { directory, root } = await fixture();
    await Promise.all(names.map((name) => truncate(join(root, name), (name === "poster.png" ? 4 : 7) * MIB)));
    await expect(readVoiceCharacter(directory)).rejects.toThrow("总大小超过 30 MB");
  });

  it("accepts the exact image, video, and combined size limits", async () => {
    const { directory, root } = await fixture();
    const sizes = [4, 8, 8, 8, 2];
    await Promise.all(names.map((name, index) => truncate(join(root, name), sizes[index] * MIB)));
    const pack = await readVoiceCharacter(directory);
    expect(pack?.poster.byteLength).toBe(4 * MIB);
    expect(pack?.clips.idle.byteLength).toBe(8 * MIB);
    expect(pack && pack.poster.byteLength + Object.values(pack.clips).reduce((sum, clip) => sum + clip.byteLength, 0)).toBe(30 * MIB);
  });
});
