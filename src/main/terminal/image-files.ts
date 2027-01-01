import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Where images pasted into terminals on this Mac are kept: under the temporary directory (no spaces,
 * unlike userData under "Application Support", so the path pastes as one word), one per profile
 * (`prefix`) and user.
 */
export function localImageDirectory(prefix: string, root = tmpdir(), uid = process.getuid?.()): string {
  return join(root, `${prefix}-images-${uid ?? "user"}`);
}

/**
 * Writes the image as a new 0600 file in `directory` (made 0700 if missing, and tightened if it
 * was looser) and returns its path. The directory must be a real directory of this user, not a
 * link, since it lives under the temporary directory. Files older than a day are removed on the way.
 */
export async function saveLocalImage(directory: string, image: { data: Buffer; ext: "png" | "jpg" | "gif" | "webp" | "tiff" | "bmp" | "heic" }): Promise<string> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  const uid = process.getuid?.();
  if (!info.isDirectory() || (uid !== undefined && info.uid !== uid)) throw new Error("图片暂存目录不属于当前用户，未保存图片");
  await chmod(directory, 0o700);
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  for (const name of await readdir(directory).catch(() => [] as string[])) {
    if (!/^image-[0-9a-f-]+\.(?:png|jpg|gif|webp|tiff|bmp|heic)$/u.test(name)) continue;
    const path = join(directory, name);
    const info = await stat(path).catch(() => undefined);
    if (info && info.mtimeMs < cutoff) await rm(path, { force: true });
  }
  const path = join(directory, `image-${randomUUID()}.${image.ext}`);
  await writeFile(path, image.data, { mode: 0o600, flag: "wx" });
  return path;
}

/** What the bytes really are, whatever the pasteboard called them. */
export function sniffImageType(bytes: Buffer): string | undefined {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && /^GIF8[79]a$/u.test(bytes.subarray(0, 6).toString("latin1"))) return "image/gif";
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  if (bytes.length >= 4 && ["II*\0", "MM\0*"].includes(bytes.subarray(0, 4).toString("latin1"))) return "image/tiff";
  return undefined;
}
