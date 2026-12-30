import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { clipboard, nativeImage, type NativeImage } from "electron";
import type { ClipboardImageData, HostRecord } from "../../shared/contracts";
import type { RemoteFileTransferService } from "../workbench";

const execFileAsync = promisify(execFile);
const maxClipboardImageBytes = 20 * 1024 * 1024;
const tiffConvertTimeoutMs = 10_000;

export type StagedClipboardImage = { data: Buffer; ext: "png" | "jpg" };

export async function readClipboardImageFile(snapshot?: Electron.ClipboardItem[]): Promise<StagedClipboardImage | null> {
  // Older Electron releases expose only per-format reads. They can carry the
  // same mislabelled JPEG or raw TIFF bytes as ClipboardItem.getType().
  const legacy = clipboard as unknown as { readBuffer?(type: string): Buffer };
  if (!snapshot && typeof legacy.readBuffer === "function") {
    for (const format of Object.keys(rawImageFormats)) {
      let bytes: Buffer;
      try { bytes = legacy.readBuffer(format); } catch { continue; }
      const type = bytes?.length && sniffImageType(bytes);
      if (type) return clipboardImageFile(bytes, type);
    }
    return null;
  }
  const items = snapshot ?? await clipboard.read();
  const candidates = items.flatMap((entry) => imageTypes(entry.types).map((type) => ({ entry, type })));
  if (!candidates.length) return null;
  let bytes: Buffer | undefined;
  let type = "";
  // The first that has bytes: a type Electron decodes can come back empty when the app that copied
  // mislabels it (WeChat puts a JPEG under PNG), and then the raw pasteboard bytes still hold it.
  for (const candidate of candidates) {
    // One format that cannot be read must not stop the ones after it.
    const blob = await candidate.entry.getType(candidate.type).catch(() => undefined);
    if (!(blob instanceof Blob) || blob.size === 0) continue;
    bytes = Buffer.from(await blob.arrayBuffer());
    type = sniffImageType(bytes) ?? rawImageType(candidate.type) ?? candidate.type;
    break;
  }
  if (!bytes) throw new Error("剪贴板里的图片是空的");
  return clipboardImageFile(bytes, type);
}

/**
 * Reads a clipboard image from the native pasteboard as base64 PNG/JPEG so renderer composers can
 * preview and stage images Chromium does not expose in `clipboardData.files` (TIFF, WeChat JPEG).
 */
export async function readClipboardImage(): Promise<ClipboardImageData | null> {
  const file = await readClipboardImageFile();
  if (!file) return null;
  return {
    mimeType: file.ext === "jpg" ? "image/jpeg" : "image/png",
    data: file.data.toString("base64"),
  };
}

/**
 * Stage a Mac clipboard image where the terminal program can read it: uploaded to the host's /tmp,
 * or, for a terminal running on this Mac (a daemon session), kept in `local.directory`.
 */
export async function pasteTerminalImage(
  host: HostRecord,
  fileTransfers: Pick<RemoteFileTransferService, "upload">,
  local?: { directory: string },
): Promise<string | null> {
  const file = await readClipboardImageFile();
  if (!file) return null;
  return stageClipboardImage(host, fileTransfers, file, local);
}

/**
 * Stages a clipboard image that was already read at paste time.
 */
export async function stageClipboardImage(
  host: HostRecord,
  fileTransfers: Pick<RemoteFileTransferService, "upload">,
  staged: StagedClipboardImage,
  local?: { directory: string },
): Promise<string> {
  return stageImage(host, fileTransfers, staged, local);
}

/**
 * An image pasted into a chat view's message box, staged the way a terminal paste stages one, so
 * the Agent reads it by its path. The bytes must be an image (PNG, JPEG, GIF, WebP or TIFF).
 */
export async function stageImageBytes(
  host: HostRecord,
  fileTransfers: Pick<RemoteFileTransferService, "upload">,
  bytes: Buffer,
  local?: { directory: string },
): Promise<string> {
  const type = sniffImageType(bytes);
  if (!type) throw new Error("粘贴的不是图片");
  return stageImage(host, fileTransfers, await clipboardImageFile(bytes, type), local);
}

async function stageImage(
  host: HostRecord,
  fileTransfers: Pick<RemoteFileTransferService, "upload">,
  staged: { data: Buffer; ext: "png" | "jpg" },
  local?: { directory: string },
): Promise<string> {
  if (local) return saveLocalImage(local.directory, staged);

  const directory = await mkdtemp(join(tmpdir(), "moshi-hub-clipboard-"));
  const localPath = join(directory, `image-${randomUUID()}.${staged.ext}`);
  try {
    await writeFile(localPath, staged.data, { mode: 0o600 });
    const uploaded = await fileTransfers.upload(host, localPath, "/tmp");
    return uploaded.remotePath;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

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

/** Raw macOS pasteboard formats that hold an image, sharpest and smallest first. */
const rawImageFormats: Record<string, string> = {
  "public.png": "image/png",
  "Apple PNG pasteboard type": "image/png",
  "public.jpeg": "image/jpeg",
  "public.tiff": "image/tiff",
  "NeXT TIFF v4.0 pasteboard type": "image/tiff",
};

function rawImageType(type: string): string | undefined {
  const format = /^electron application\/osclipboard;format="(.+)"$/u.exec(type)?.[1];
  return format ? rawImageFormats[format] : undefined;
}

/** The image types of one clipboard item to try in turn: the decoded ones, then the raw pasteboard ones. */
function imageTypes(types: string[]): string[] {
  const decoded = types.filter((type) => type.startsWith("image/"))
    .sort((a, b) => Number(b === "image/png") - Number(a === "image/png"));
  const order = Object.keys(rawImageFormats);
  const raw = types.filter((type) => rawImageType(type))
    .sort((a, b) => order.indexOf(/format="(.+)"/u.exec(a)![1]) - order.indexOf(/format="(.+)"/u.exec(b)![1]));
  return [...decoded, ...raw];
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

/**
 * Decodes raw TIFF bytes via macOS `sips` when Electron's `nativeImage.createFromBuffer`
 * (which only supports PNG/JPEG in Chromium/Skia) returns an empty image.
 */
async function convertTiffToPng(bytes: Buffer): Promise<Buffer | undefined> {
  if (process.platform !== "darwin") return undefined;
  const directory = await mkdtemp(join(tmpdir(), "moshi-hub-tiff-"));
  const inputPath = join(directory, "clipboard.tiff");
  const outputPath = join(directory, "clipboard.png");
  try {
    await writeFile(inputPath, bytes, { mode: 0o600 });
    await execFileAsync("/usr/bin/sips", ["-s", "format", "png", inputPath, "--out", outputPath], {
      timeout: tiffConvertTimeoutMs,
      maxBuffer: 1024 * 1024,
    });
    const png = await readFile(outputPath);
    return png.length > 0 && sniffImageType(png) === "image/png" ? png : undefined;
  } catch {
    return undefined;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/**
 * The file to upload for clipboard bytes of `type`: PNG and JPEG that fit go as they are (a JPEG
 * turned into PNG only grows); anything else, or anything too big, is re-encoded to fit.
 */
async function clipboardImageFile(bytes: Buffer, type: string): Promise<StagedClipboardImage> {
  if (bytes.length <= maxClipboardImageBytes) {
    if (type === "image/png") return { data: bytes, ext: "png" };
    if (type === "image/jpeg") return { data: bytes, ext: "jpg" };
  }
  let image = nativeImage.createFromBuffer(bytes);
  let pngBytes = type === "image/png" ? bytes.length : undefined;
  if (image.isEmpty() && type === "image/tiff") {
    const converted = await convertTiffToPng(bytes);
    if (converted) {
      if (converted.length <= maxClipboardImageBytes) return { data: converted, ext: "png" };
      image = nativeImage.createFromBuffer(converted);
      pngBytes = converted.length;
    }
  }
  if (image.isEmpty()) throw new Error("剪贴板里的图片读不出来");
  const fitted = await fitImage(image, maxClipboardImageBytes, pngBytes);
  if (!fitted) throw new Error("剪贴板里的图片太大，压缩后仍超过 20 MB");
  return fitted;
}

/**
 * Re-encodes an image to at most `limit` bytes, keeping it as sharp as it can: PNG at full size
 * first (screenshots of text stay crisp), then JPEG, then both again at smaller sizes.
 * Encoding runs on the main process, so a PNG that cannot fit is not made at all: `pngBytes` (the
 * source PNG's size, when known) and each PNG made predict the next by area. Other work gets a
 * turn between attempts.
 */
export async function fitImage(image: NativeImage, limit: number, pngBytes?: number, signal?: AbortSignal): Promise<{ data: Buffer; ext: "png" | "jpg" } | undefined> {
  const { width, height } = image.getSize();
  let scale = 1;
  // PNG bytes at full size, from the last PNG known.
  let fullPng = pngBytes;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => setImmediate(resolve));
    signal?.throwIfAborted();
    const sized = scale === 1 ? image : image.resize({
      width: Math.max(1, Math.round(width * scale)),
      height: Math.max(1, Math.round(height * scale)),
      quality: "best",
    });
    // A little slack: PNG size follows the area only roughly.
    if (fullPng === undefined || fullPng * scale * scale <= limit * 1.15) {
      const png = sized.toPNG();
      if (png.length > 0 && png.length <= limit) return { data: png, ext: "png" };
      if (png.length > 0) fullPng = png.length / (scale * scale);
    }
    const jpeg = sized.toJPEG(90);
    if (jpeg.length > 0 && jpeg.length <= limit) return { data: jpeg, ext: "jpg" };
    // Bytes go with the area, so the side shrinks by the square root of the excess, a little more to be sure.
    scale *= Math.min(0.85, Math.sqrt(limit / Math.max(jpeg.length, 1)) * 0.95);
  }
  return undefined;
}
