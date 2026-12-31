import type { MarkdownDocumentRequest } from "../../../shared/surface-workbench";
import type { MarkdownDocumentClient } from "./document-controller";

const permissionPrefix = "elo.markdown.https-image.";
export function remoteDomain(src: string): string | undefined {
  if (!/^https:\/\//iu.test(src)) return;
  try { return new URL(src).hostname; } catch { return; }
}

/** Blob URLs belong to one document. An inactive tab must release even in-flight loads. */
export class MarkdownAssetCache {
  private entries = new Map<string, Promise<string>>();
  private urls = new Set<string>();
  private domains = new Set<string>();
  private listeners = new Set<(domain: string) => void>();

  constructor(private client: Pick<MarkdownDocumentClient, "asset">, private doc: MarkdownDocumentRequest, private workspaceRoot?: string) {}

  allowed(domain: string): boolean {
    if (this.domains.has(domain)) return true;
    try { return localStorage.getItem(permissionPrefix + domain) === "1"; } catch { return false; }
  }

  allow(domain: string): void {
    this.domains.add(domain);
    try { localStorage.setItem(permissionPrefix + domain, "1"); } catch { /* Session-only consent. */ }
    for (const listener of this.listeners) listener(domain);
  }

  onAllow(listener: (domain: string) => void, signal: AbortSignal): void {
    this.listeners.add(listener);
    signal.addEventListener("abort", () => this.listeners.delete(listener), { once: true });
  }

  load(src: string, once = false): Promise<string> {
    const domain = remoteDomain(src);
    const cached = this.entries.get(src);
    if (cached) return cached;
    if (!src || src.startsWith("//") || (/^[a-z][\w+.-]*:/iu.test(src) && (!domain || (!once && !this.allowed(domain))))) {
      return Promise.reject(new Error("Image access denied"));
    }
    const request = this.client.asset({
      hostId: this.doc.hostId, documentPath: this.doc.filePath, workspaceRoot: this.workspaceRoot, src, allowRemote: !!domain,
    }).then(({ mime, base64 }) => {
      if (this.entries.get(src) !== request) throw new Error("Document detached");
      const native = (Uint8Array as typeof Uint8Array & { fromBase64?(value: string): Uint8Array<ArrayBuffer> }).fromBase64;
      const bytes = native ? native(base64) : Uint8Array.from(atob(base64), char => char.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
      this.urls.add(url);
      return url;
    }).catch(error => {
      if (this.entries.get(src) === request) this.entries.delete(src);
      throw error;
    });
    this.entries.set(src, request);
    return request;
  }

  invalidate(src: string, url: string): void {
    if (!this.urls.delete(url)) return;
    URL.revokeObjectURL(url);
    this.entries.delete(src);
  }

  clear(): void {
    this.entries.clear();
    for (const url of this.urls) URL.revokeObjectURL(url);
    this.urls.clear();
    this.listeners.clear();
  }
}
