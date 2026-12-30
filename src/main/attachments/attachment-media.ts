import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { mkdtemp, open, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { nativeImage, type NativeImage } from "electron";
import {
  ATTACHMENT_MAX_INLINE_IMAGE_BYTES, ATTACHMENT_MAX_PREVIEW_BYTES, isNativeModelImageMimeType,
  type InlineAttachmentImage, type InspectedLocalAttachment, type ReadAttachmentPreviewResult,
} from "../../shared/attachments";
import { fitImage, sniffImageType } from "../terminal/paste-image";

const exec = promisify(execFile);
const thumbnailBytes = 48 * 1024;
const limit = ATTACHMENT_MAX_PREVIEW_BYTES;
const formats = {
  "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif",
  "image/tiff": "tiff", "image/bmp": "bmp", "image/heic": "heic",
} as const;

export function decodeMemoryImage(value: InlineAttachmentImage) {
  if (typeof value?.data !== "string" || value.data.length > Math.ceil(limit / 3) * 4 ||
      !/^[a-zA-Z0-9+/]+={0,2}$/u.test(value.data)) throw new Error("图片数据无效或过大");
  const data = Buffer.from(value.data, "base64");
  const mime = sniffImageType(data) ?? (data.toString("ascii", 0, 2) === "BM" ? "image/bmp"
    : /^ftyp(?:heic|heix|mif1)$/u.test(data.toString("ascii", 4, 12)) ? "image/heic" : "");
  if (!(mime in formats)) throw new Error("无法识别粘贴的图片格式");
  return { data, ext: formats[mime as keyof typeof formats] };
}

async function readBytes(path: string, signal?: AbortSignal): Promise<Buffer> {
  signal?.throwIfAborted();
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > limit) throw new Error("文件过大或已变更");
    const data = Buffer.allocUnsafe(info.size);
    for (let offset = 0; offset < info.size;) {
      signal?.throwIfAborted();
      const { bytesRead } = await file.read(data, offset, Math.min(1024 * 1024, info.size - offset));
      if (!bytesRead) throw new Error("文件已变更");
      offset += bytesRead;
    }
    return data;
  } finally {
    await file.close();
  }
}

async function convertOnMac(path: string, edge?: number, signal?: AbortSignal) {
  if (process.platform !== "darwin") throw new Error("无法解码此图片格式");
  const directory = await mkdtemp(join(tmpdir(), "elo-convert-"));
  try {
    const output = join(directory, "preview.png");
    await exec("/usr/bin/sips", [
      ...(edge ? ["-Z", String(edge)] : []), "-s", "format", "png", path, "--out", output,
    ], { timeout: 10_000, signal });
    return (await stat(output)).size <= limit ? await readBytes(output, signal) : undefined;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function thumbnail(image: NativeImage): Promise<Partial<InspectedLocalAttachment>> {
  if (image.isEmpty()) return {};
  const { width, height } = image.getSize();
  const scale = Math.min(1, 240 / Math.max(width, height));
  const small = scale === 1 ? image : image.resize({
    width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), quality: "best",
  });
  // Bound the entire data URL, including the base64 expansion.
  const fitted = await fitImage(small, Math.floor((thumbnailBytes - 32) * 3 / 4));
  if (!fitted) return { width, height };
  const mime = fitted.ext === "jpg" ? "image/jpeg" : "image/png";
  return { width, height, thumbnailDataUrl: `data:${mime};base64,${fitted.data.toString("base64")}` };
}

export async function inspectImage(path: string, size: number): Promise<Partial<InspectedLocalAttachment>> {
  if (size <= limit) {
    const image = nativeImage.createFromBuffer(await readBytes(path));
    if (!image.isEmpty()) return thumbnail(image);
  }
  const data = await convertOnMac(path, 240);
  // sips rejects property queries and conversions in the same invocation.
  const { stdout } = await exec("/usr/bin/sips", ["-g", "pixelWidth", "-g", "pixelHeight", path],
    { timeout: 3000 }).catch(() => ({ stdout: "" }));
  const width = Number(/pixelWidth: (\d+)/u.exec(stdout)?.[1]);
  const height = Number(/pixelHeight: (\d+)/u.exec(stdout)?.[1]);
  const small = data ? await thumbnail(nativeImage.createFromBuffer(data)) : {};
  return width && height ? { ...small, width, height } : small;
}

export async function videoPoster(path: string): Promise<string | undefined> {
  if (process.platform !== "darwin") return;
  const directory = await mkdtemp(join(tmpdir(), "elo-video-"));
  try {
    await exec("/usr/bin/qlmanage", ["-t", "-s", "240", "-o", directory, path], { timeout: 1500, killSignal: "SIGKILL" });
    const poster = (await readdir(directory)).find((name) => name.endsWith(".png"));
    if (poster) return (await thumbnail(nativeImage.createFromBuffer(await readFile(join(directory, poster))))).thumbnailDataUrl;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function inlineImage(path: string, size: number, signal: AbortSignal): Promise<InlineAttachmentImage> {
  const name = basename(path);
  let bytes = size <= limit ? await readBytes(path, signal) : undefined;
  const mime = bytes && sniffImageType(bytes);
  if (bytes && mime && isNativeModelImageMimeType(mime) && bytes.length <= ATTACHMENT_MAX_INLINE_IMAGE_BYTES) {
    return { name, mimeType: mime, data: bytes.toString("base64") };
  }
  let image = bytes ? nativeImage.createFromBuffer(bytes) : undefined;
  if (!image || image.isEmpty()) {
    bytes = await convertOnMac(path, 2400, signal);
    if (!bytes) throw new Error("图片转换后过大");
    image = nativeImage.createFromBuffer(bytes);
  }
  signal.throwIfAborted();
  if (image.isEmpty()) throw new Error("无法解码附件图片");
  const fitted = await fitImage(image, ATTACHMENT_MAX_INLINE_IMAGE_BYTES,
    bytes && sniffImageType(bytes) === "image/png" ? bytes.length : undefined, signal);
  if (!fitted) throw new Error("图片压缩后仍超过 5 MB");
  return { name, mimeType: fitted.ext === "jpg" ? "image/jpeg" : "image/png", data: fitted.data.toString("base64") };
}

export async function preview(path: string, size: number, mimeType: string): Promise<ReadAttachmentPreviewResult> {
  if (size > limit) return { tooLarge: true, mimeType };
  let data = await readBytes(path);
  if (["image/heic", "image/heif", "image/tiff"].includes(mimeType)) {
    const image = nativeImage.createFromBuffer(data);
    const png = image.isEmpty() ? await convertOnMac(path) : image.toPNG();
    if (!png || png.length > limit) return { tooLarge: true, mimeType: "image/png" };
    data = png;
    mimeType = "image/png";
  }
  return { mimeType, dataUrl: `data:${mimeType};base64,${data.toString("base64")}` };
}
