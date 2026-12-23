import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import { currentLocalUser } from "../local-user";
import { LocalCommandRunner } from "../remote/local-runner";
import { MobileFileEditor } from "./mobile-file-editor";

const roots: string[] = [];
const local = { id: "mac", address: "127.0.0.1", sshPort: 22, username: currentLocalUser() } as HostRecord;
const remote = { id: "remote", address: "ssh.example.test" } as HostRecord;

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function digest(value: string | Buffer) {
  return createHash("sha256").update(value).digest("hex");
}

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "moshi-file-editor-test-")));
  roots.push(root);
  const directory = join(root, "session");
  await mkdir(directory);
  const commandRunner = new LocalCommandRunner();
  // Run the SSH-side code in a local subprocess to exercise the actual script.
  const run = vi.fn(commandRunner.run.bind(commandRunner));
  const hosts = [local, remote];
  let allowedRoots = [directory];
  const editor = new MobileFileEditor({ run }, (id) => hosts.find((host) => host.id === id), () => allowedRoots);
  return { root, directory, editor, run, allow: (paths: string[]) => { allowedRoots = paths; } };
}

async function png(path: string, width: number, height: number) {
  const bmp = path + ".bmp";
  const rowBytes = Math.ceil(width * 3 / 4) * 4;
  const bytes = Buffer.alloc(54 + rowBytes * height, 0xa0);
  bytes.fill(0, 0, 54);
  bytes.write("BM");
  bytes.writeUInt32LE(bytes.length, 2);
  bytes.writeUInt32LE(54, 10);
  bytes.writeUInt32LE(40, 14);
  bytes.writeInt32LE(width, 18);
  bytes.writeInt32LE(height, 22);
  bytes.writeUInt16LE(1, 26);
  bytes.writeUInt16LE(24, 28);
  await writeFile(bmp, bytes);
  execFileSync("/usr/bin/sips", ["-s", "format", "png", bmp, "--out", path], { stdio: "ignore" });
}

describe.skipIf(process.platform === "win32")("mobile quick edit", () => {
  it("writes text atomically, preserves the mode and returns the UTF-8 hash and byte count", async () => {
    const f = await fixture();
    const path = join(f.directory, "quoted ' $(literal).txt");
    await writeFile(path, "previous");
    await chmod(path, 0o751);
    const previous = await stat(path);
    const content = "你好\n";
    const result = await f.editor.write({ hostId: local.id, path, content, expectedSha256: digest("previous").toUpperCase() });
    expect(result).toEqual({ ok: true, path, sha256: digest(content), bytes: 7 });
    expect(await readFile(path, "utf8")).toBe(content);
    const after = await stat(path);
    expect(after.mode & 0o777).toBe(0o751);
    expect(after.ino).not.toBe(previous.ino);
    expect(await readdir(f.directory)).toEqual(["quoted ' $(literal).txt"]);
    expect(f.run).not.toHaveBeenCalled();
  });

  it("reports conflicts and serializes two edits based on the same version", async () => {
    const f = await fixture();
    const path = join(f.directory, "file.txt");
    await writeFile(path, "original");
    await expect(f.editor.write({ hostId: local.id, path, content: "bad", expectedSha256: digest("earlier") }))
      .rejects.toMatchObject({ code: "file_conflict", message: "文件已被外部修改，请重新加载后再保存" });
    expect(await readFile(path, "utf8")).toBe("original");
    const input = { hostId: local.id, path, expectedSha256: digest("original") };
    const results = await Promise.allSettled([f.editor.write({ ...input, content: "first" }), f.editor.write({ ...input, content: "second" })]);
    expect(results).toMatchObject([{ status: "fulfilled" }, { status: "rejected", reason: { code: "file_conflict" } }]);
    expect(await readFile(path, "utf8")).toBe("first");
  });

  it("validates input and accepts exactly 512 KiB and a ~/ path for a new file", async () => {
    const f = await fixture();
    vi.stubEnv("HOME", f.root);
    const input = { hostId: local.id, path: "~/new.txt", content: "" };
    for (const invalid of [
      { path: "relative.txt" }, { path: "/bad\0name" }, { content: "bad\0content" }, { content: 42 },
      { content: "é".repeat(256 * 1024 + 1) }, { expectedSha256: "123" }, { hostId: "missing" },
    ]) await expect(f.editor.write({ ...input, ...invalid })).rejects.toThrow();
    await expect(stat(join(f.root, "new.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    const content = "é".repeat(256 * 1024);
    expect(await f.editor.write({ ...input, content })).toEqual({
      ok: true, path: input.path, bytes: 512 * 1024, sha256: digest(content),
    });
  });

  it("reports deletion as a conflict on either host without recreating the file", async () => {
    const f = await fixture();
    const path = join(f.directory, "deleted.txt");
    for (const hostId of [local.id, remote.id]) {
      await expect(f.editor.write({ hostId, path, content: "draft", expectedSha256: digest("original") }))
        .rejects.toMatchObject({ code: "file_conflict" });
    }
    expect(await readdir(f.directory)).toEqual([]);
  });

  it("uses the SSH runner for remote atomic edits and conflicts", async () => {
    const f = await fixture();
    const path = join(f.directory, "remote ' $(literal).txt");
    await writeFile(path, "before\n", { mode: 0o640 });
    const input = { hostId: remote.id, path, content: "更新\n", expectedSha256: digest("before\n") };
    await expect(f.editor.write(input)).resolves.toEqual({ ok: true, path, bytes: 7, sha256: digest(input.content) });
    expect(await readFile(path, "utf8")).toBe(input.content);
    expect((await stat(path)).mode & 0o777).toBe(0o640);
    await expect(f.editor.write(input)).rejects.toMatchObject({ code: "file_conflict" });
    expect(f.run).toHaveBeenCalledTimes(2);
    expect(f.run.mock.calls[0]?.[0]).toBe(remote);
    expect(await readdir(f.directory)).toEqual(["remote ' $(literal).txt"]);
  });
});

describe.skipIf(process.platform === "win32")("mobile image thumbnails", () => {
  it.skipIf(process.platform !== "darwin")("resizes with sips, caches by size and mtime, and can return a small PNG", async () => {
    const f = await fixture();
    const path = join(f.directory, "image.png");
    await png(path, 500, 250);
    const input = { hostId: local.id, path, maxSize: 1 };
    const resized = await f.editor.imageThumb(input);
    expect(resized).toMatchObject({ mimeType: "image/jpeg", width: 128, height: 64 });
    const bytes = Buffer.from(resized.data, "base64");
    expect([...bytes.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
    expect(resized.sha256).toBe(digest(bytes));
    expect(await f.editor.imageThumb({ ...input, maxSize: 128 })).toBe(resized);
    const raw = await f.editor.imageThumb({ hostId: local.id, path });
    expect(raw).toMatchObject({ mimeType: "image/png", width: 500, height: 250 });
    expect(Buffer.from(raw.data, "base64")).toEqual(await readFile(path));

    const changed = new Date(Date.now() + 10_000);
    await png(path, 256, 256);
    await utimes(path, changed, changed);
    const updated = await f.editor.imageThumb(input);
    expect(updated).toMatchObject({ width: 128, height: 128 });
    expect(updated.sha256).not.toBe(resized.sha256);
    f.allow([]);
    await expect(f.editor.imageThumb(input)).rejects.toThrow(/outside the allowed/u);
  });

  it("rejects traversal, sibling prefixes, unsupported extensions, and symlink escapes", async () => {
    const f = await fixture();
    const outside = join(f.root, "session-extra");
    await mkdir(outside);
    const image = join(outside, "image.png");
    await writeFile(image, "outside");
    const alias = join(f.directory, "link.png");
    await symlink(image, alias);
    for (const hostId of [local.id, remote.id]) {
      for (const path of [image, f.directory + "/../session-extra/image.png", alias]) {
        await expect(f.editor.imageThumb({ hostId, path })).rejects.toThrow(/outside the allowed/u);
      }
      await expect(f.editor.imageThumb({ hostId, path: join(f.directory, "image.svg") })).rejects.toThrow(/unsupported image/iu);
    }
  });

  it.skipIf(process.platform !== "darwin")("uses remote metadata to reuse a thumbnail and rejects an image above the transfer cap", async () => {
    const f = await fixture();
    const path = join(f.directory, "remote.png");
    await png(path, 300, 150);
    const input = { hostId: remote.id, path, maxSize: 160 };
    const first = await f.editor.imageThumb(input);
    expect(first).toMatchObject({ mimeType: "image/jpeg", width: 160, height: 80 });
    expect(await f.editor.imageThumb(input)).toBe(first);
    expect(f.run.mock.calls.map(([, argv]) => argv.at(-3))).toEqual(["image-stat", "image-read", "image-stat"]);
    await writeFile(path, Buffer.alloc(10 * 1024 * 1024 + 1));
    await expect(f.editor.imageThumb(input)).rejects.toThrow(/exceeds 10 MiB/u);
    expect(f.run.mock.calls.at(-1)?.[1].at(-3)).toBe("image-stat");
  });

  it.skipIf(process.platform !== "darwin")("allows the uploads directory without a session", async () => {
    const f = await fixture();
    vi.stubEnv("HOME", f.root);
    f.allow([]);
    const uploads = join(f.root, ".moshi", "uploads");
    await mkdir(uploads, { recursive: true });
    await png(join(uploads, "image.png"), 64, 32);
    expect(await f.editor.imageThumb({ hostId: local.id, path: "~/.moshi/uploads/image.png" }))
      .toMatchObject({ mimeType: "image/png", width: 64, height: 32 });
  });
});
