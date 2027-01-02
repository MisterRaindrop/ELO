import { execFile } from "node:child_process";
import { posix } from "node:path";

const mimeTypes = new Map([
  [".html", "text/html; charset=utf-8"], [".htm", "text/html; charset=utf-8"],
  [".css", "text/css; charset=utf-8"], [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"], [".cjs", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"], [".map", "application/json"],
  [".svg", "image/svg+xml"], [".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"],
  [".gif", "image/gif"], [".webp", "image/webp"], [".avif", "image/avif"], [".ico", "image/x-icon"], [".bmp", "image/bmp"],
  [".woff", "font/woff"], [".woff2", "font/woff2"], [".ttf", "font/ttf"], [".otf", "font/otf"],
  [".mp4", "video/mp4"], [".webm", "video/webm"], [".mp3", "audio/mpeg"], [".wav", "audio/wav"],
  [".ogg", "audio/ogg"], [".pdf", "application/pdf"], [".txt", "text/plain; charset=utf-8"], [".md", "text/plain; charset=utf-8"],
]);

export function hasHiddenPreviewPathSegment(path: string): boolean {
  return path.split(/[/\\]/u).some((part) => part.startsWith("."));
}

export function previewAssetContentType(path: string): string | undefined {
  if (hasHiddenPreviewPathSegment(path) || /[\\:\0\r\n]/u.test(path) || path.split("/").some((part) => !part)) return;
  return mimeTypes.get(posix.extname(path).toLowerCase());
}

// A child owns its cwd: pin each directory before opening the next component. Node does not
// expose openat/fchdir in the desktop process. No shell or optional runtime is needed locally.
const LOCAL_READ = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const [root, relative, textLimit] = process.argv.slice(1);
const limit = Number(textLimit);
process.chdir(root);
if (fs.realpathSync('.') !== root) throw Error('Preview root changed');
const parts = relative.split('/');
const file = parts.pop();
let expected = root;
for (const part of parts) {
  if (fs.lstatSync(part).isSymbolicLink()) throw Error('Preview symlink');
  process.chdir(part);
  expected = path.join(expected, part);
  if (fs.realpathSync('.') !== expected) throw Error('Preview escape');
}
if (fs.lstatSync(file).isSymbolicLink()) throw Error('Preview symlink');
const realFile = fs.realpathSync(file);
const relFile = path.relative(root, realFile);
if (relFile === '..' || relFile.startsWith('..' + path.sep) || path.isAbsolute(relFile)) throw Error('Preview escape');
const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
try {
  const stat = fs.fstatSync(fd);
  if (!stat.isFile() || stat.size > limit) throw Error('Invalid preview asset');
  const bytes = Buffer.alloc(stat.size + 1);
  let size = 0, count;
  while (size < bytes.length && (count = fs.readSync(fd, bytes, size, bytes.length - size, null))) size += count;
  if (size !== stat.size) throw Error('Preview asset changed');
  process.stdout.write(bytes.subarray(0, size));
} finally { fs.closeSync(fd); }
`;

export function readLocalPreviewAsset(root: string, relativePath: string, limit: number): Promise<Buffer> {
  if (hasHiddenPreviewPathSegment(root) || !previewAssetContentType(relativePath)) {
    return Promise.reject(new Error("Preview asset not readable"));
  }
  return readPinnedLocalAsset(root, relativePath, limit);
}

/** The caller applies its own hidden-directory and file-type policy before opening. */
export function readPinnedLocalAsset(root: string, relativePath: string, limit: number, signal?: AbortSignal): Promise<Buffer> {
  if (relativePath.split(/[/\\]/u).some(part => !part || part === "." || part === "..")) {
    return Promise.reject(new Error("Invalid asset path"));
  }
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ["-e", LOCAL_READ, root, relativePath, String(limit)], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, encoding: "buffer",
      maxBuffer: limit + 1024, timeout: 20_000, signal,
    }, (error, stdout) => error ? reject(new Error("Preview asset not readable")) : resolve(stdout));
  });
}

// Remote Unix hosts use openat through Python. Every directory and the final file are opened
// with NOFOLLOW; descriptors remain pinned even if a path is replaced during the read.
export const REMOTE_OPEN_PINNED_ASSET = String.raw`
def open_asset(parts):
    if not parts or any(part in ('', '.', '..') for part in parts):
        raise ValueError('Invalid asset path')
    fd = os.open('/', os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in parts[:-1]:
            next_fd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = next_fd
        return os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
    finally:
        os.close(fd)
`;

export const REMOTE_PREVIEW_READ = String.raw`
import os, stat, sys, base64
root, relative, text_limit = sys.argv[1:]
limit = int(text_limit)
root_parts = [part for part in root.split('/') if part]
parts = relative.split('/')
if not root.startswith('/') or any(part.startswith('.') for part in root_parts + parts):
    raise ValueError('Invalid preview path')
if any(not part or any(char in part for char in '\\:\r\n') for part in parts):
    raise ValueError('Invalid preview path')
if os.path.splitext(parts[-1])[1].lower() not in ${JSON.stringify([...mimeTypes.keys()])}:
    raise ValueError('Unsupported preview asset')
${REMOTE_OPEN_PINNED_ASSET}
asset = open_asset(root_parts + parts)
try:
    info = os.fstat(asset)
    if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
        raise ValueError('Invalid preview asset')
    chunks, size = [], 0
    while size <= limit:
        chunk = os.read(asset, min(65536, limit + 1 - size))
        if not chunk: break
        chunks.append(chunk)
        size += len(chunk)
    if size > limit: raise ValueError('Preview asset too large')
    sys.stdout.write(base64.b64encode(b''.join(chunks)).decode('ascii'))
finally:
    os.close(asset)
`;
