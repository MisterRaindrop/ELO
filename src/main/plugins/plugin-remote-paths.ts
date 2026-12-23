import { posix } from "node:path";

/**
 * Path scoping for `remote:read` (DESIGN §8.1: only the paths the manifest declares). Pure and
 * POSIX-only: every host Moshi reads from is macOS or Linux. Globs start with `~/` or `/`; `**`
 * crosses directories, `*` and `?` stay inside one segment, and `dir/**` also matches `dir` itself
 * (so a plugin may list the directory it may read under).
 */

const isWinAbs = (value: string): boolean => /^[A-Za-z]:\//u.test(value);
const toSlash = (value: string): string => (value.includes("\\") ? value.replace(/\\/gu, "/") : value);
const isAbsolutePath = (value: string): boolean => posix.isAbsolute(value) || isWinAbs(value);

/** `~` and `~/x` against `home`; anything else is returned unchanged. */
export function expandHome(path: string, home: string): string {
  const slashHome = toSlash(home);
  const slashPath = toSlash(path);
  if (slashPath === "~") return slashHome;
  if (slashPath.startsWith("~/")) return posix.join(slashHome, slashPath.slice(2));
  return slashPath;
}

/**
 * The absolute, normalized form of a path a plugin asked for, or null when it is not one:
 * relative paths, NUL bytes and control characters are refused; `..` is resolved before matching,
 * so `~/.claude/projects/../.ssh/id_rsa` is judged as `~/.ssh/id_rsa`.
 */
export function normalizeRequestedPath(path: string, home: string): string | null {
  if (!path || path.length > 4096 || /[\0-\x1f\x7f]/u.test(path)) return null;
  const expanded = expandHome(path, home);
  if (!isAbsolutePath(expanded)) return null;
  const normalized = posix.normalize(expanded);
  if (isWinAbs(normalized)) {
    return normalized.length > 3 && normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
  }
  return normalized.length > 1 && normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
}

export function globToRegExp(glob: string): RegExp {
  let source = "";
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index]!;
    if (char === "*" && glob[index + 1] === "*") {
      // `/**` at the end: the directory itself or anything beneath it.
      if (glob[index - 1] === "/" && index + 2 === glob.length) {
        source = `${source.slice(0, -1)}(?:/.*)?`;
      } else {
        source += ".*";
      }
      index += 1;
    } else if (char === "*") {
      source += "[^/]*";
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/gu, "\\$&");
    }
  }
  return new RegExp(`^${source}$`, "u");
}

/** Whether an absolute, normalized `path` falls under one of `globs` with `~` read as each of `homes`. */
export function pathAllowed(path: string, globs: readonly string[], homes: readonly string[]): boolean {
  const slashPath = toSlash(path);
  for (const glob of globs) {
    for (const home of homes) {
      const expanded = expandHome(glob, home);
      if (!isAbsolutePath(expanded)) continue;
      if (globToRegExp(posix.normalize(expanded)).test(slashPath)) return true;
    }
  }
  return false;
}
