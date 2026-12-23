import { posix } from "node:path";

const controlCharacter = /\p{Cc}/u;

export function isMobileProjectPath(path: string): boolean {
  return posix.isAbsolute(path) && !controlCharacter.test(path) && !path.split("/").includes("..");
}

type ProjectId =
  | { kind: "host"; hostId: string; path: string }
  | { kind: "local"; path: string }
  | { kind: "opaque"; id: string };

export function parseMobileProjectId(id: unknown): ProjectId | undefined {
  if (typeof id !== "string" || !id.length || id.length > 4096 || id.trim() !== id || controlCharacter.test(id)) return;
  const separator = id.indexOf("::");
  if (separator !== -1) {
    const hostId = id.slice(0, separator);
    const path = id.slice(separator + 2);
    if (!hostId || hostId.trim() !== hostId || hostId.includes("/") || !isMobileProjectPath(path)) return;
    return { kind: "host", hostId, path };
  }
  if (posix.isAbsolute(id)) return isMobileProjectPath(id) ? { kind: "local", path: id } : undefined;
  return { kind: "opaque", id };
}
