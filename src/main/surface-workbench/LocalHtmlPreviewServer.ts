import { randomBytes, randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { basename, dirname, isAbsolute, relative, resolve, sep, posix } from "node:path";
import { hasHiddenPreviewPathSegment, previewAssetContentType, readLocalPreviewAsset } from "./preview-asset";
import type { SurfaceHtmlPreviewResult } from "../../shared/surface-workbench";

export const HTML_PREVIEW_ASSET_LIMIT = 8 * 1024 * 1024;

type PreviewRoot = { root: string; read(relativePath: string): Promise<Buffer> };

export function isInsidePreviewRoot(root: string, path: string): boolean {
  const child = relative(root, path);
  return child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

/** No file:// privileges: guests receive only a token-protected HTTP directory. */
export class LocalHtmlPreviewServer {
  private readonly token = randomBytes(32).toString("hex");
  private readonly previews = new Map<string, PreviewRoot>();
  private server?: Server;
  private listening?: Promise<number>;
  private disposed = false;
  private generation = 0;
  private activeReads = 0;
  private closing?: Promise<void>;

  async register(filePath: string, remoteRead?: (root: string, relativePath: string) => Promise<Buffer>, remoteRoot?: string): Promise<SurfaceHtmlPreviewResult> {
    if (this.disposed) throw new Error("HTML preview server is closed");
    if (typeof filePath !== "string") throw new Error("Expected an absolute HTML file path");
    const validPath = remoteRead
      ? posix.isAbsolute(filePath) && !/[\0\r\n\\]/u.test(filePath)
      : (isAbsolute(filePath) || posix.isAbsolute(filePath)) && !/[\0\r\n]/u.test(filePath);
    const filename = remoteRead ? posix.basename(filePath) : basename(filePath);
    if (!validPath || !/\.html?$/iu.test(filename)) {
      throw new Error("Expected an absolute HTML file path");
    }
    if (hasHiddenPreviewPathSegment(filePath) || !previewAssetContentType(filename)) {
      throw new Error("Preview asset not readable");
    }
    const generation = this.generation;
    const root = remoteRead ? remoteRoot ?? posix.dirname(filePath) : await realpath(dirname(filePath));
    if (hasHiddenPreviewPathSegment(root)) throw new Error("Preview asset not readable");
    const reader = remoteRead ? (path: string) => remoteRead(root, path)
      : (path: string) => readLocalPreviewAsset(root, path, HTML_PREVIEW_ASSET_LIMIT);
    const read = async (path: string): Promise<Buffer> => {
      if (this.activeReads >= 8) throw new Error("Too many preview requests");
      this.activeReads += 1;
      try {
        const bytes = await reader(path);
        if (bytes.length > HTML_PREVIEW_ASSET_LIMIT) throw new Error("Preview asset too large");
        return bytes;
      } finally { this.activeReads -= 1; }
    };
    // Validate the entry point before opening a tab, including symlink containment.
    await read(filename);
    const port = await this.listen();
    if (this.disposed || this.generation !== generation) throw new Error("HTML preview server is closed");
    const id = randomUUID();
    this.previews.set(id, { root, read });
    return { url: `http://127.0.0.1:${port}/${this.token}/${id}/${encodeURIComponent(filename)}`, title: filename, filePath };
  }

  release(url: string): void {
    try {
      const path = new URL(url).pathname.split("/");
      if (path[1] === this.token) this.previews.delete(path[2]);
    } catch { /* Invalid/stale URLs hold no lease. */ }
  }

  clear(): void {
    this.generation += 1;
    this.previews.clear();
  }

  private listen(): Promise<number> {
    if (this.disposed) return Promise.reject(new Error("HTML preview server is closed"));
    if (this.listening) return this.listening;
    const server = createServer((request, response) => {
      void (async () => {
        response.setHeader("Cache-Control", "no-store");
        response.setHeader("X-Content-Type-Options", "nosniff");
        response.setHeader("Referrer-Policy", "no-referrer");
        response.setHeader("X-DNS-Prefetch-Control", "off");
        const address = server.address();
        if (!address || typeof address === "string" || request.headers.host !== `127.0.0.1:${address.port}`) {
          response.writeHead(403).end(); return;
        }
        if (request.method !== "GET" && request.method !== "HEAD") { response.writeHead(405).end(); return; }
        if ((request.url?.length ?? 0) > 8192) { response.writeHead(414).end(); return; }
        // Parse the raw path: URL normalizes '..' before we can reject it.
        const parts = (request.url ?? "").split("?")[0].split("/");
        const preview = parts[1] === this.token ? this.previews.get(parts[2]) : undefined;
        if (!preview) { response.writeHead(404).end(); return; }
        let segments: string[];
        try { segments = parts.slice(3).map(decodeURIComponent); }
        catch { response.writeHead(400).end(); return; }
        if (segments.some((part) => part.includes("/"))) {
          response.writeHead(403).end(); return;
        }
        const path = segments.join("/");
        const contentType = previewAssetContentType(path);
        if (!contentType || !isInsidePreviewRoot(preview.root, resolve(preview.root, path))) {
          response.writeHead(403).end(); return;
        }
        try {
          const bytes = await preview.read(path);
          response.setHeader("Content-Type", contentType);
          response.setHeader("Content-Length", bytes.length);
          response.writeHead(200).end(request.method === "HEAD" ? undefined : bytes);
        } catch { response.writeHead(404).end(); }
      })().catch(() => { if (!response.headersSent) response.writeHead(500); response.end(); });
    });
    server.requestTimeout = 20_000;
    server.headersTimeout = 10_000;
    server.maxRequestsPerSocket = 100;
    this.server = server;
    this.listening = new Promise<number>((accept, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.removeListener("error", reject);
        server.unref();
        const address = server.address();
        if (!address || typeof address === "string") reject(new Error("No preview listener"));
        else accept(address.port);
      });
    });
    return this.listening;
  }

  dispose(): Promise<void> {
    if (this.closing) return this.closing;
    this.disposed = true;
    this.clear();
    return this.closing = (async () => {
      await this.listening?.catch(() => undefined);
      if (!this.server?.listening) return;
      const server = this.server;
      server.closeAllConnections();
      await new Promise<void>((accept, reject) => server.close((error) => error ? reject(error) : accept()));
    })();
  }
}
