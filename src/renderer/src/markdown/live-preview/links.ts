import { isPathInsideOrEqual, resolveRuntimePath } from "../../../../shared/orca/file-access/cross-platform-path";
import { parseFileLinkLineHash, parseFileLinkLocation } from "../../../../shared/orca/file-links/file-link-location";
import type { PreviewContext } from "./media";

export interface DocumentLink {
  filePath: string;
  line?: number;
  heading?: string;
}

// A Markdown link never becomes a DOM href. Only the owning workbench can
// navigate files, and only on the current host, within the document's root.
export function resolveLink(raw: string, filePath: string, workspaceRoot?: string): DocumentLink | { url: string } | undefined {
  const href = raw.trim().replace(/^<|>$/gu, "").replace(/\\([()])/gu, "$1");
  if (!href || /[\0\r\n\\]/u.test(href) || href.startsWith("//")) return;
  try {
    if (/^https?:\/\//iu.test(href)) {
      const url = new URL(href);
      if (!url.username && !url.password) return { url: url.href };
      return;
    }
    const [path, hash] = href.split("#", 2);
    const anchor = hash && decodeURIComponent(hash);
    const location = parseFileLinkLineHash(anchor || "");
    const target = location ? { line: location.line } : anchor ? { heading: anchor.toLowerCase() } : {};
    if (!path) return anchor ? { filePath, ...target } : undefined;
    const parsed = parseFileLinkLocation(path.split("?", 1)[0]);
    if (!parsed) return;
    const name = decodeURIComponent(parsed.pathText);
    if (!/\.(?:md|markdown|mdx)$/iu.test(name) || /[:\\\0\r\n]/u.test(name) || name.startsWith("//")) return;
    const directory = filePath.slice(0, filePath.lastIndexOf("/")) || "/";
    const root = workspaceRoot && isPathInsideOrEqual(workspaceRoot, filePath) ? workspaceRoot : directory;
    const next = resolveRuntimePath(directory, name);
    if (!isPathInsideOrEqual(root, next)) return;
    return { filePath: next, line: parsed.line ?? undefined, ...target };
  } catch {
    return;
  }
}

const modifier = /Mac|iPhone|iPad/u.test(globalThis.navigator?.platform ?? "") ? "⌘" : "Ctrl";

export function linkAttributes(href: string, ctx: PreviewContext) {
  return {
    "data-md-href": href,
    "data-tooltip": modifier + ctx.t(" 点击打开链接", " + click to open link"),
  };
}

// Intercept ahead of CodeMirror's mouse selection (and of table widget
// editing). A regular click keeps the normal in-place editing behavior.
export function installLinkClicks(content: HTMLElement, follow: (href: string) => void) {
  const handle = (event: MouseEvent) => {
    if (event.button !== 0 || !(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return;
    const link = (event.target as Element).closest<HTMLElement>("[data-md-href]");
    if (!link || !content.contains(link)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.type === "click") follow(link.dataset.mdHref!);
  };
  content.addEventListener("mousedown", handle, true);
  content.addEventListener("click", handle, true);
  return () => {
    content.removeEventListener("mousedown", handle, true);
    content.removeEventListener("click", handle, true);
  };
}
