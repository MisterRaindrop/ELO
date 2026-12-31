import { createContext } from "react";
import { isRuntimePathAbsolute, resolveRuntimePath } from "../../../shared/orca/file-access/cross-platform-path";
import { parseFileLinkLocation } from "../../../shared/orca/file-links/file-link-location";
import { NATIVE_CHAT_FILE_HREF_PREFIX, routeNativeChatHref, type NativeChatHrefRoute } from "../../../shared/orca/native-chat/file-access/native-chat-href-routing";

type OpenChatFile = (path: string, line?: number) => void;

// The same cached Markdown elements can be mounted in several chats at once.
// Bind the opener at render time, never when creating the cached tree.
export const ChatFileOpener = createContext<OpenChatFile | undefined>(undefined);

export function resolveChatFilePath(path: string, cwd?: string): string {
  return cwd && !isRuntimePathAbsolute(path) && !path.startsWith("~/") ? resolveRuntimePath(cwd, path) : path;
}

export function routeChatLink(href: string | null): NativeChatHrefRoute {
  // Markdown percent-encodes backslashes, including the first one after a drive letter.
  const raw = href && /^[a-z]:%5c/iu.test(href) ? href.replace(/%5c/giu, "/") : href;
  const route = routeNativeChatHref(raw);
  if (route.kind !== "file" || !raw) return route;
  if (route.pathText.includes("\0")) return { kind: "none" };

  // Only a literal :line[:column] in a URL is a location. Keep encoded colons
  // and tool-provided literal filenames (including # and ?) intact.
  if (route.pathKind === "literal" || (!raw.startsWith(NATIVE_CHAT_FILE_HREF_PREFIX)
    && !/:\d+$/u.test(raw.split(/[?#]/u, 1)[0]))) return route;
  const target = parseFileLinkLocation(route.pathText);
  return target ? { kind: "file", pathText: target.pathText, line: route.line ?? target.line } : { kind: "none" };
}
