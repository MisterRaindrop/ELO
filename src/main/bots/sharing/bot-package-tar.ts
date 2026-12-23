// A Bot package's container: a gzip-compressed POSIX ustar archive of regular files, written and read
// in memory. Only what a package needs: no links, devices, folders or long names. The reader refuses
// anything else, checks every header's checksum, and caps what it unpacks, so a crafted file can't
// name a path outside the package or grow without bound.
import { gunzipSync, gzipSync } from "node:zlib";

const BLOCK = 512;
const NAME_MAX = 100;

export interface TarEntry {
  path: string;
  bytes: Buffer;
}

function writeString(header: Buffer, offset: number, length: number, value: string): void {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length > length) throw new Error("bot-package-path-too-long");
  bytes.copy(header, offset);
}

function writeOctal(header: Buffer, offset: number, length: number, value: number): void {
  header.write(`${value.toString(8).padStart(length - 1, "0")}\0`, offset, length, "latin1");
}

function headerFor(entry: TarEntry, mtime: number): Buffer {
  const header = Buffer.alloc(BLOCK, 0);
  writeString(header, 0, NAME_MAX, entry.path);
  writeOctal(header, 100, 8, 0o644);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, entry.bytes.length);
  writeOctal(header, 136, 12, mtime);
  header.fill(0x20, 148, 156);
  header.write("0", 156, 1, "latin1");
  header.write("ustar\0", 257, 6, "latin1");
  header.write("00", 263, 2, "latin1");
  const sum = header.reduce((total, byte) => total + byte, 0);
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "latin1");
  return header;
}

/** The entries, in order, as a .tar.gz. Paths are relative, forward-slashed and at most 100 bytes. */
export function writeTarGzip(entries: readonly TarEntry[], mtimeSeconds = 0): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    if (!isPackagePathShape(entry.path)) throw new Error("bot-package-path-not-allowed");
    parts.push(headerFor(entry, mtimeSeconds), entry.bytes);
    const pad = (BLOCK - (entry.bytes.length % BLOCK)) % BLOCK;
    if (pad) parts.push(Buffer.alloc(pad, 0));
  }
  parts.push(Buffer.alloc(BLOCK * 2, 0));
  return gzipSync(Buffer.concat(parts), { level: 9 });
}

/** A relative path of plain segments: no `..`, `.`, empty or hidden segment, no backslash or control character. */
export function isPackagePathShape(path: string): boolean {
  if (!path || Buffer.byteLength(path) > NAME_MAX || path.startsWith("/") || /[\\\u0000-\u001f\u007f]/u.test(path)) return false;
  return path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== ".." && !segment.startsWith("."));
}

function readOctal(header: Buffer, offset: number, length: number): number {
  const text = header.toString("latin1", offset, offset + length).replace(/[\0 ]+$/u, "").replace(/^ +/u, "");
  if (!/^[0-7]{1,11}$/u.test(text)) throw new Error("bot-package-invalid");
  return Number.parseInt(text, 8);
}

function readName(header: Buffer, offset: number, length: number): string {
  const end = header.indexOf(0, offset);
  return header.toString("utf8", offset, end === -1 || end > offset + length ? offset + length : end);
}

/**
 * The archive's files in order. Refuses a file that isn't gzip, a header with a bad checksum, any entry
 * that isn't a regular file, a path that isn't plain, a repeated path, and more than `maxBytes` unpacked.
 */
export function readTarGzip(archive: Uint8Array, maxBytes: number): TarEntry[] {
  let tar: Buffer;
  try {
    tar = gunzipSync(archive, { maxOutputLength: maxBytes });
  } catch {
    throw new Error("bot-package-invalid");
  }
  const entries: TarEntry[] = [];
  const seen = new Set<string>();
  let offset = 0;
  while (offset + BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + BLOCK);
    if (header.every((byte) => byte === 0)) return entries;
    const stored = readOctal(header, 148, 8);
    const sum = header.reduce((total, byte, index) => total + (index >= 148 && index < 156 ? 0x20 : byte), 0);
    if (stored !== sum) throw new Error("bot-package-invalid");
    const type = header.toString("latin1", 156, 157);
    if (type !== "0" && type !== "\0") throw new Error("bot-package-entry-not-file");
    const prefix = readName(header, 345, 155);
    const name = readName(header, 0, NAME_MAX);
    const path = prefix ? `${prefix}/${name}` : name;
    if (!isPackagePathShape(path) || seen.has(path)) throw new Error("bot-package-path-not-allowed");
    seen.add(path);
    const size = readOctal(header, 124, 12);
    const start = offset + BLOCK;
    if (start + size > tar.length) throw new Error("bot-package-invalid");
    entries.push({ path, bytes: Buffer.from(tar.subarray(start, start + size)) });
    offset = start + Math.ceil(size / BLOCK) * BLOCK;
  }
  throw new Error("bot-package-invalid");
}
