import { pathToFileURL } from "node:url";

/** The only document allowed to own the desktop bridge. A development server
 * must be a loopback URL so an arbitrary ELECTRON_RENDERER_URL cannot grant IPC. */
export function trustedRendererEntry(rendererUrl: string | undefined, indexPath: string): string {
  if (!rendererUrl) return pathToFileURL(indexPath).href;
  const url = new URL(rendererUrl);
  if (!["http:", "https:"].includes(url.protocol) || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash) throw new Error("Untrusted renderer development URL");
  return url.href;
}

export function isTrustedRendererUrl(value: string, entry: string): boolean {
  try {
    const actual = new URL(value), expected = new URL(entry);
    return actual.protocol === expected.protocol && actual.host === expected.host &&
      actual.pathname === expected.pathname && actual.search === expected.search &&
      actual.username === expected.username && actual.password === expected.password;
  } catch { return false; }
}

/** A subframe, another window, or a window already navigated away may not call IPC. */
export function isTrustedMainWindowEvent(
  event: { sender: { mainFrame: unknown; getURL(): string }; senderFrame: { url: string } | null },
  window: { webContents: unknown } | null,
  entry: string,
): boolean {
  const frame = event.senderFrame;
  return !!window && !!frame && event.sender === window.webContents && frame === event.sender.mainFrame &&
    isTrustedRendererUrl(frame.url, entry) && isTrustedRendererUrl(event.sender.getURL(), entry);
}

/** Only target the application-owned window, and recheck both URLs at delivery time. */
export function sendToTrustedRenderer(
  window: {
    isDestroyed(): boolean;
    webContents: { isDestroyed(): boolean; mainFrame: { url: string }; getURL(): string; send(channel: string, data: unknown): void };
  } | null,
  entry: string, channel: string, data: unknown,
): void {
  if (!window || window.isDestroyed()) return;
  try {
    const contents = window.webContents;
    if (contents.isDestroyed() || !isTrustedRendererUrl(contents.getURL(), entry)
      || !isTrustedRendererUrl(contents.mainFrame.url, entry)) return;
    contents.send(channel, data);
  } catch { /* A navigation or teardown may detach the main frame during the update. */ }
}
