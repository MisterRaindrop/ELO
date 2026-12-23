import type { WebContents } from "electron";
import { isAllowedExternalUrl } from "./external-links";
import { isTrustedRendererUrl } from "./trusted-renderer";

/** Keep same-window links inside the app; route approved external links to the system browser. */
export function installDesktopNavigationGuard(
  contents: WebContents, entry: string, openExternal: (url: string) => Promise<unknown>,
): void {
  const open = (url: string): void => {
    if (isAllowedExternalUrl(url)) void openExternal(url).catch(() => undefined);
  };
  contents.setWindowOpenHandler(({ url }) => { open(url); return { action: "deny" }; });
  contents.on("will-frame-navigate", (event) => {
    if (isTrustedRendererUrl(event.url, entry)) return;
    event.preventDefault();
    if (event.isMainFrame) open(event.url);
  });
  contents.on("will-navigate", (event) => {
    if (!isTrustedRendererUrl(event.url, entry)) event.preventDefault();
  });
  // Server redirects have a separate cancellable event; the initial URL may be trusted.
  contents.on("will-redirect", (event) => {
    if (isTrustedRendererUrl(event.url, entry)) return;
    event.preventDefault();
    if (event.isMainFrame) open(event.url);
  });
}
