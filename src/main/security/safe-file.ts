import { constants, type Stats } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";

export const DEFAULT_SAFE_FILE_MAX_BYTES = 16 * 1024 * 1024;

export interface SafeFileMessages {
  escape?: (root: string, path: string) => Error;
  expectedFile?: (path: string) => Error;
  changed?: (path: string) => Error;
  tooLarge?: Error | (() => Error);
}

export interface ReadContainedFileOptions extends SafeFileMessages {
  expected?: Stats;
  maxBytes?: number;
}

/** Returns true when path is root itself or a descendant without traversal outside root. */
export function isWithin(root: string, path: string): boolean {
  const name = relative(root, path);
  return name === "" || (!isAbsolute(name) && name !== ".." && !name.startsWith(`..${sep}`));
}

/** Resolves a path and rejects symlink or traversal escapes from root. */
export async function resolveContainedPath(root: string, path: string, messages: SafeFileMessages = {}): Promise<string> {
  const containmentRoot = await realpath(root);
  const actual = await realpath(path);
  if (!isWithin(containmentRoot, actual)) {
    throw messages.escape?.(root, path) ?? new Error(`Path escapes its containment root: ${relative(root, path)}`);
  }
  return actual;
}

/** Opens an already-lstat'ed regular file without following a replacement symlink. */
export async function openContainedFile(
  root: string,
  path: string,
  expected: Stats,
  messages: SafeFileMessages = {},
): Promise<FileHandle> {
  if (!expected.isFile()) {
    throw messages.expectedFile?.(path) ?? new Error(`Expected a regular file: ${relative(root, path)}`);
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const actual = await file.stat();
    if (!actual.isFile() || actual.dev !== expected.dev || actual.ino !== expected.ino) {
      throw messages.changed?.(path) ?? new Error(`File changed while reading: ${relative(root, path)}`);
    }
    await resolveContainedPath(root, path, messages);
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

/** Reads a file handle with an explicit byte cap, preserving the open-file identity checks. */
export async function readFileHandleCapped(
  file: FileHandle,
  maxBytes: number,
  tooLarge: Error | (() => Error) = new Error("File is too large"),
): Promise<Buffer> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error("Invalid file size cap");
  const buffer = Buffer.alloc(maxBytes + 1);
  let size = 0;
  while (size < buffer.length) {
    const { bytesRead } = await file.read(buffer, size, buffer.length - size, null);
    if (!bytesRead) break;
    size += bytesRead;
  }
  if (size > maxBytes) throw typeof tooLarge === "function" ? tooLarge() : tooLarge;
  return buffer.subarray(0, size);
}

/** Resolves, opens, verifies and reads a contained regular file. */
export async function readContainedFile(
  root: string,
  path: string,
  options: ReadContainedFileOptions = {},
): Promise<Buffer> {
  const actual = await resolveContainedPath(root, path, options);
  const expected = options.expected ?? await lstat(actual);
  const file = await openContainedFile(root, actual, expected, options);
  try {
    return await readFileHandleCapped(
      file,
      options.maxBytes ?? DEFAULT_SAFE_FILE_MAX_BYTES,
      options.tooLarge,
    );
  } finally {
    await file.close();
  }
}
