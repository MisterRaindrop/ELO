import { lstat, mkdir, open, readdir } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";

// A bounded, uncompressed directory container. Paths and lengths are validated
// before extraction; no shell/archive program interprets incoming filenames.
export const FOLDER_BYTES = 64 * 1024 * 1024;
export const FOLDER_ENTRIES = 1_000;
export const FOLDER_DEPTH = 32;
export const FOLDER_MANIFEST_BYTES = 256 * 1024;
export const FOLDER_WIRE_BYTES = FOLDER_BYTES + FOLDER_MANIFEST_BYTES + 12;
export const FOLDER_CONTENT_TYPE = "application/vnd.moshi.folder";
const MAGIC = Buffer.from("MOSHIF01");
interface Entry { path: string; kind: "file" | "directory"; size: number }
interface Manifest { version: 1; entries: Entry[] }

export function validateFolderManifest(input: unknown): Manifest {
  const source = input as Manifest | undefined;
  if (!source || source.version !== 1 || !Array.isArray(source.entries) || source.entries.length > FOLDER_ENTRIES) throw new Error("文件夹条目无效或超过 1,000 项");
  const paths = new Map<string, Entry>(); const folded = new Set<string>(); let bytes = 0;
  for (const entry of source.entries) {
    if (!entry || typeof entry.path !== "string" || Buffer.byteLength(entry.path) > 1_024 || /[\\\u0000-\u001f\u007f]/u.test(entry.path)) throw new Error("文件夹路径无效");
    const parts = entry.path.split("/");
    if (parts.length > FOLDER_DEPTH || parts.some((part) => !part || part === "." || part === ".." || Buffer.byteLength(part) > 240)) throw new Error("文件夹路径无效或层级过深");
    const key = entry.path.normalize("NFC").toLowerCase().normalize("NFC");
    const parent = parts.slice(0, -1).join("/");
    if (folded.has(key) || parent && paths.get(parent)?.kind !== "directory") throw new Error("文件夹路径重复或缺少父目录");
    if (!["file", "directory"].includes(entry.kind) || !Number.isSafeInteger(entry.size) || entry.size < 0 || entry.kind === "directory" && entry.size !== 0) throw new Error("文件夹条目类型或大小无效");
    bytes += entry.size;
    if (bytes > FOLDER_BYTES) throw new Error("手机文件夹传输上限为 64 MB");
    folded.add(key); paths.set(entry.path, entry);
  }
  return { version: 1, entries: source.entries.map(({ path, kind, size }) => ({ path, kind, size })) };
}

async function exact(handle: FileHandle, length: number): Promise<Buffer> {
  const bytes = Buffer.alloc(length); let offset = 0;
  while (offset < length) {
    const result = await handle.read(bytes, offset, length - offset, null);
    if (!result.bytesRead) throw new Error("文件夹传输内容不完整");
    offset += result.bytesRead;
  }
  return bytes;
}
async function copyBytes(source: FileHandle, target: FileHandle, length: number, signal?: AbortSignal): Promise<void> {
  for (let remaining = length; remaining > 0;) {
    signal?.throwIfAborted();
    const chunk = await exact(source, Math.min(remaining, 64 * 1024));
    await target.writeFile(chunk); remaining -= chunk.length;
  }
}

export async function packFolder(source: string, destination: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const root = await lstat(source);
  if (!root.isDirectory() || root.isSymbolicLink()) throw new Error("请选择普通文件夹");
  const entries: Entry[] = []; let bytes = 0;
  const visit = async (relative: string): Promise<void> => {
    for (const name of (await readdir(join(source, relative))).sort()) {
      signal?.throwIfAborted();
      const path = relative ? `${relative}/${name}` : name;
      const info = await lstat(join(source, path));
      if (info.isSymbolicLink() || !info.isFile() && !info.isDirectory()) throw new Error("文件夹包含符号链接或不支持的文件");
      const entry: Entry = { path, kind: info.isDirectory() ? "directory" : "file", size: info.isFile() ? info.size : 0 };
      entries.push(entry); bytes += entry.size;
      if (entries.length > FOLDER_ENTRIES || bytes > FOLDER_BYTES || path.split("/").length > FOLDER_DEPTH) throw new Error("文件夹超过手机传输限制");
      if (info.isDirectory()) await visit(path);
    }
  };
  await visit("");
  const manifest = Buffer.from(JSON.stringify(validateFolderManifest({ version: 1, entries })));
  if (manifest.length > FOLDER_MANIFEST_BYTES) throw new Error("文件夹目录信息过大");
  const header = Buffer.alloc(12); MAGIC.copy(header); header.writeUInt32BE(manifest.length, 8);
  const output = await open(destination, "wx", 0o600);
  try {
    await output.writeFile(header); await output.writeFile(manifest);
    for (const entry of entries) if (entry.kind === "file") {
      signal?.throwIfAborted();
      const path = join(source, entry.path); const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size !== entry.size) throw new Error("文件夹在传输期间发生变化");
      const file = await open(path, "r");
      try { await copyBytes(file, output, entry.size, signal); if ((await file.stat()).size !== entry.size) throw new Error("文件在传输期间发生变化"); }
      finally { await file.close(); }
    }
  } finally { await output.close(); }
}

export async function unpackFolder(source: string, destination: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const input = await open(source, "r");
  try {
    const size = (await input.stat()).size;
    if (size > FOLDER_WIRE_BYTES) throw new Error("文件夹超过手机传输限制");
    const header = await exact(input, 12); const length = header.readUInt32BE(8);
    if (!header.subarray(0, 8).equals(MAGIC) || !length || length > FOLDER_MANIFEST_BYTES) throw new Error("文件夹传输格式无效");
    const manifest = validateFolderManifest(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await exact(input, length))));
    if (12 + length + manifest.entries.reduce((sum, entry) => sum + entry.size, 0) !== size) throw new Error("文件夹传输长度不匹配");
    await mkdir(destination, { mode: 0o700 }); // Must be new; never merge into existing data.
    for (const entry of manifest.entries) {
      signal?.throwIfAborted();
      const path = join(destination, entry.path);
      if (entry.kind === "directory") await mkdir(path, { mode: 0o700 });
      else {
        const output = await open(path, "wx", 0o600);
        try { await copyBytes(input, output, entry.size, signal); } finally { await output.close(); }
      }
    }
  } finally { await input.close(); }
}
