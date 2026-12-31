import { isUtf8 } from "node:buffer";
import { realpath } from "node:fs/promises";
import { posix } from "node:path";
import type { HostRecord } from "../../shared/contracts";
import type { MarkdownAssetRequest, MarkdownAssetResult } from "../../shared/surface-workbench";
import type { RemoteCommandRunner } from "../providers/ccmux/ssh-runner";
import { assertSafeAbsPath } from "./LiteCodeService";
import { isInsidePreviewRoot } from "./LocalHtmlPreviewServer";
import { markdownPath } from "./MarkdownDocumentService";
import { readHttpsImage } from "./markdown-https";
import { previewAssetContentType, readPinnedLocalAsset, REMOTE_OPEN_PINNED_ASSET } from "./preview-asset";

export const MARKDOWN_ASSET_LIMIT = 16 * 1024 * 1024;
// Each base64 reply must also fit the SSH runner's 16 MiB stdout ceiling.
const CHUNK_BYTES = 8 * 1024 * 1024;
const staticDirectories = new Set([".github", ".assets", ".images", ".media"]);

function validateSegments(path: string): void {
  if (/[\\:\0\r\n]/u.test(path)) throw new Error("Invalid image path");
  for (const name of path.split("/")) {
    if (name.startsWith(".") && name !== "." && name !== ".." && !staticDirectories.has(name.toLowerCase())) {
      throw new Error("Hidden image path is not allowed");
    }
  }
}

function resolveImage(documentPath: string, request: MarkdownAssetRequest) {
  const directory = posix.dirname(documentPath);
  const workspace = request.workspaceRoot === undefined ? undefined : assertSafeAbsPath(request.workspaceRoot, "workspace root");
  const root = workspace && isInsidePreviewRoot(workspace, directory) ? workspace : directory;
  const path = decodeURIComponent(request.src.split(/[?#]/u, 1)[0]);
  if (!path || path.startsWith("//") || path.length > 4096) throw new Error("Invalid image path");
  // ELO stores checkouts under ~/.moshi/worktrees/<name>. Only an ancestor of
  // the grant may match this layout. Never allow .moshi in a relative src.
  validateSegments(root.replace(/\/\.moshi\/worktrees\/(?=[^./])/u, "/worktrees/"));
  validateSegments(posix.relative(root, directory));
  const absolute = path.startsWith("/");
  if (!absolute) validateSegments(path);
  if (absolute && path.split("/").includes("..")) throw new Error("Invalid absolute image path");
  let resolvedPath = absolute ? posix.normalize(path) : directory;
  if (!absolute) {
    for (const segment of path.split("/")) {
      resolvedPath = posix.join(resolvedPath, segment);
      if (!isInsidePreviewRoot(root, resolvedPath)) throw new Error("Image outside authorized root");
    }
  }
  if (!isInsidePreviewRoot(root, resolvedPath)) throw new Error("Image outside authorized root");
  validateSegments(posix.relative(root, resolvedPath));
  const mime = previewAssetContentType(posix.basename(resolvedPath));
  if (!mime?.startsWith("image/")) throw new Error("Unsupported image type");
  return { root, relative: posix.relative(root, resolvedPath), resolvedPath, mime };
}

function svgSignature(bytes: Buffer): boolean {
  if (!isUtf8(bytes) || bytes.includes(0)) return false;
  // This is an image signature check, not a sanitizer. Only consume these bytes
  // through an image/blob URL, never insert them into the document as markup.
  let text = bytes.toString("utf8").trim().replace(/^<\?xml\s[^?]*\?>\s*/iu, "");
  // Skip leading comments in one pass, including on malformed input with many openers.
  while (text.startsWith("<!--")) {
    const end = text.indexOf("-->", 4);
    if (end < 0) return false;
    text = text.slice(end + 3).trimStart();
  }
  return /^<svg(?=[\s/>])/u.test(text) && /(?:<\/svg\s*>|\/>)$/u.test(text)
    && !/<(?:\?|!(?!--))|<\s*(?:[\w.-]+:)?(?:script|foreignObject)\b|\son[\w:-]+\s*=|javascript\s*:/iu.test(text);
}

function hasSignature(bytes: Buffer, mime: string): boolean {
  const at = (value: string, offset = 0) => bytes.subarray(offset, offset + value.length).toString("latin1") === value;
  switch (mime) {
    case "image/png": return at("\x89PNG\r\n\x1a\n");
    case "image/jpeg": return at("\xff\xd8\xff");
    case "image/gif": return at("GIF87a") || at("GIF89a");
    case "image/webp": return at("RIFF") && at("WEBP", 8);
    case "image/bmp": return at("BM");
    case "image/x-icon": return at("\0\0\x01\0") && bytes.length >= 6 && bytes.readUInt16LE(4) > 0;
    case "image/svg+xml": return svgSignature(bytes);
    case "image/avif": {
      if (!at("ftyp", 4)) return false;
      const end = Math.min(bytes.length, bytes.readUInt32BE(0), 4096);
      for (let i = 8; i + 4 <= end; i += 4) {
        if (i !== 12 && (at("avif", i) || at("avis", i))) return true;
      }
      return false;
    }
    default: return false;
  }
}

const REMOTE_IMAGE = String.raw`
import os, stat, sys, json, base64
${REMOTE_OPEN_PINNED_ASSET}
path, limit, offset, count = sys.argv[1:]
limit, offset, count = int(limit), int(offset), int(count)
if sys.platform == "darwin" and path.startswith(("/var/", "/tmp/")):
    path = "/private" + path
def inspect(fd):
    s = os.fstat(fd)
    if not stat.S_ISREG(s.st_mode) or s.st_size > limit:
        raise ValueError("Invalid Markdown image")
    return [s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns]
fd = open_asset(path.split('/')[1:])
with os.fdopen(fd, "rb") as f:
    stamp = inspect(fd)
    f.seek(offset)
    data = f.read(count)
    if inspect(fd) != stamp: raise ValueError("Image changed")
    print(json.dumps(dict(version=str(stamp), size=stamp[2], data=base64.b64encode(data).decode("ascii"))))
`;

export class MarkdownAssetService {
  constructor(private readonly runner: RemoteCommandRunner) {}

  private async readRemote(host: HostRecord, path: string, signal?: AbortSignal): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let version: string | undefined;
    let size = MARKDOWN_ASSET_LIMIT;
    for (let offset = 0; offset < size; offset += CHUNK_BYTES) {
      const result = await this.runner.run(host,
        ["python3", "-I", "-c", REMOTE_IMAGE, path, String(MARKDOWN_ASSET_LIMIT), String(offset), String(CHUNK_BYTES)],
        { timeoutMs: 20_000, signal, retryableRead: true });
      if (result.exitCode !== 0) throw new Error("Remote image not readable");
      const reply = JSON.parse(result.stdout) as { version: string; size: number; data: string };
      if (!Number.isSafeInteger(reply.size) || reply.size <= offset || reply.size > MARKDOWN_ASSET_LIMIT ||
          typeof reply.version !== "string" || !reply.version || typeof reply.data !== "string" ||
          (version !== undefined && (reply.version !== version || reply.size !== size))) {
        throw new Error("Invalid or changed remote image");
      }
      version = reply.version;
      size = reply.size;
      const bytes = Buffer.from(reply.data, "base64");
      if (bytes.length !== Math.min(size - offset, CHUNK_BYTES)) throw new Error("Incomplete remote image");
      chunks.push(bytes);
    }
    return Buffer.concat(chunks, size);
  }

  async readAsset(host: HostRecord, isLocal: boolean, request: MarkdownAssetRequest, signal?: AbortSignal): Promise<MarkdownAssetResult> {
    signal?.throwIfAborted();
    const documentPath = markdownPath(request.documentPath);
    const { src } = request;
    if (host.id !== request.hostId || typeof src !== "string" || !src || src.length > 8192 || src.trim() !== src || /[\\\0\r\n]/u.test(src)) {
      throw new Error("Invalid Markdown image request");
    }

    let image: { bytes: Buffer; mime: string; resolvedPath: string };
    if (/^[a-z][\w+.-]*:/iu.test(src)) {
      if (!/^https:\/\//iu.test(src) || request.allowRemote !== true) throw new Error("Remote image not allowed");
      image = await readHttpsImage(src, MARKDOWN_ASSET_LIMIT, signal);
    } else {
      const { root, relative, resolvedPath, mime } = resolveImage(documentPath, request);
      if (isLocal) {
        const canonical = await realpath(root);
        const systemAlias = process.platform === "darwin" && /^\/(?:var|tmp)(?:\/|$)/u.test(root) && canonical === "/private" + root;
        if (canonical !== root && !systemAlias) throw new Error("Image root contains a symlink");
        const bytes = await readPinnedLocalAsset(canonical, relative, MARKDOWN_ASSET_LIMIT, signal);
        image = { bytes, mime, resolvedPath: posix.join(canonical, relative) };
      } else {
        image = { bytes: await this.readRemote(host, resolvedPath, signal), mime, resolvedPath };
      }
    }
    const { bytes, resolvedPath } = image;
    const mime = image.mime === "image/vnd.microsoft.icon" ? "image/x-icon" : image.mime;
    if (!hasSignature(bytes, mime)) throw new Error("Image signature does not match MIME type");
    return { mime, resolvedPath, sizeBytes: bytes.length, base64: bytes.toString("base64") };
  }
}
