import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { basename, isAbsolute, join, resolve, sep } from "node:path";
import type { SshConfigEntry, SshConfigNote, SshConfigRead } from "../../shared/ssh-config";

/**
 * Reads ~/.ssh/config the way ssh resolves it for each concrete `Host` alias: for every keyword the
 * first value obtained wins, `Host` patterns with `*`, `?` and `!` decide which blocks apply, and
 * blocks before the first `Host` apply to all. Only HostName, User, Port and IdentityFile are kept.
 *
 * Deliberately limited: `Match` blocks are skipped (they depend on things only ssh knows at connect
 * time), and `Include` is followed only for files inside the home directory (after following
 * symlinks), with `*` or `?` at most in the file name, a few levels deep, and never for a file named
 * like a key. Whatever is left out comes back as a note.
 */

export interface SshConfigSource {
  /** The file's text; undefined when it does not exist or is not a regular file. */
  read(path: string): Promise<string | undefined>;
  /** The names in a directory; empty when it does not exist. */
  list(directory: string): Promise<string[]>;
  /** The path with every symlink followed; rejects when it does not exist. Absent: paths are taken as they are. */
  realpath?(path: string): Promise<string>;
}

export class SshConfigFileTooLarge extends Error {
  constructor(readonly path: string) {
    super(`${path} is too large to read`);
  }
}

const MAX_FILE_BYTES = 256 * 1024;
const MAX_INCLUDE_DEPTH = 4;
const MAX_FILES = 32;

/** Files on this Mac. Never used for key files: their paths are kept, their contents never read. */
export function nodeSshConfigSource(maxBytes = MAX_FILE_BYTES): SshConfigSource {
  const missing = (error: unknown): boolean => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");
  return {
    async read(path) {
      let info;
      try {
        info = await stat(path);
      } catch (error) {
        if (missing(error)) return undefined;
        throw error;
      }
      if (!info.isFile()) return undefined;
      if (info.size > maxBytes) throw new SshConfigFileTooLarge(path);
      return readFile(path, "utf8");
    },
    async list(directory) {
      try {
        return await readdir(directory);
      } catch (error) {
        if (missing(error)) return [];
        throw error;
      }
    },
    realpath: (path) => realpath(path),
  };
}

/** Names private and public keys usually have; an Include naming one is not read. */
const KEY_FILE = /^id_|\.(?:pem|key|ppk|p12|pfx|pub)$|_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?$/iu;

export interface ReadSshConfigOptions {
  home?: string;
  /** The OS user ssh would log in as when no `User` is set; also what `%u` stands for. */
  localUser?: string;
  source?: SshConfigSource;
}

interface ConfigLine {
  keyword: string;
  args: string[];
}

export async function readSshConfig(options: ReadSshConfigOptions = {}): Promise<SshConfigRead> {
  const home = resolve(options.home ?? homedir());
  const localUser = options.localUser ?? safeLocalUser();
  const source = options.source ?? nodeSshConfigSource();
  const notes: SshConfigNote[] = [];
  const note = (kind: SshConfigNote["kind"], detail?: string): void => {
    if (!notes.some((existing) => existing.kind === kind && existing.detail === detail)) notes.push({ kind, ...(detail === undefined ? {} : { detail }) });
  };
  const shown = (path: string): string => path === home ? "~" : path.startsWith(home + sep) ? `~/${path.slice(home.length + 1).split(sep).join("/")}` : path;
  const mainPath = join(home, ".ssh", "config");
  const realHome = source.realpath ? await source.realpath(home).catch(() => home) : home;
  let reads = 0;

  /**
   * One file's lines with its Includes in place. The same file may be included at several places
   * (each applies where it stands, as in ssh); only a file including itself through `chain` is cut.
   */
  const collect = async (path: string, depth: number, chain: ReadonlySet<string>): Promise<ConfigLine[] | undefined> => {
    if (chain.has(path)) return [];
    if (reads >= MAX_FILES) {
      note("include-limit", shown(path));
      return [];
    }
    let target = path;
    if (depth > 0) {
      // An included file, or a directory on its way, may be a symlink: what is opened must be in the home directory too.
      if (source.realpath) {
        try {
          target = await source.realpath(path);
        } catch {
          return undefined;
        }
      }
      if (!target.startsWith(realHome + sep)) {
        note("include-outside-home", shown(path));
        return [];
      }
      if (KEY_FILE.test(basename(path)) || KEY_FILE.test(basename(target))) {
        note("include-key-file", shown(path));
        return [];
      }
    }
    reads += 1;
    const inner = new Set(chain).add(path);
    let text: string | undefined;
    try {
      text = await source.read(target);
    } catch (error) {
      if (error instanceof SshConfigFileTooLarge) {
        note("file-too-large", shown(path));
        return [];
      }
      if (depth === 0) throw error;
      note("include-missing", shown(path));
      return [];
    }
    if (text === undefined) return undefined;
    const lines: ConfigLine[] = [];
    for (const raw of text.split(/\r?\n/u)) {
      const line = parseLine(raw);
      if (!line) continue;
      if (line.keyword === "match") note("match-unsupported");
      if (line.keyword !== "include") {
        lines.push(line);
        continue;
      }
      for (const argument of line.args) lines.push(...await include(argument, depth + 1, inner));
    }
    return lines;
  };

  const include = async (argument: string, depth: number, chain: ReadonlySet<string>): Promise<ConfigLine[]> => {
    const expanded = argument === "~" ? home : argument.startsWith("~/") ? join(home, argument.slice(2)) : argument;
    // A relative Include in the user's file is relative to ~/.ssh, as ssh does.
    const path = resolve(isAbsolute(expanded) ? expanded : join(home, ".ssh", expanded));
    if (!path.startsWith(home + sep)) {
      note("include-outside-home", argument);
      return [];
    }
    if (depth > MAX_INCLUDE_DEPTH) {
      note("include-too-deep", shown(path));
      return [];
    }
    const slash = path.lastIndexOf(sep);
    const directory = path.slice(0, slash);
    const name = path.slice(slash + 1);
    if (/[*?[\]{}]/u.test(directory) || /[[\]{}]/u.test(name)) {
      note("include-pattern-unsupported", argument);
      return [];
    }
    if (!/[*?]/u.test(name)) {
      const lines = await collect(path, depth, chain);
      if (lines === undefined) note("include-missing", shown(path));
      return lines ?? [];
    }
    let names: string[];
    try {
      names = await source.list(directory);
    } catch {
      note("include-missing", shown(path));
      return [];
    }
    const pattern = globPattern(name, false);
    const lines: ConfigLine[] = [];
    // Like glob(3): sorted, and a wildcard never matches a leading dot.
    for (const candidate of names.filter((entry) => !entry.startsWith(".") && pattern.test(entry)).sort()) {
      lines.push(...(await collect(join(directory, candidate), depth, chain) ?? []));
    }
    return lines;
  };

  const lines = await collect(mainPath, 0, new Set());
  if (lines === undefined) return { path: shown(mainPath), found: false, entries: [], notes };

  // One entry per Host line, named by its first concrete pattern; the line's other names are kept so a
  // host saved under any of them counts as added.
  const hostLines: Array<{ alias: string; others: string[] }> = [];
  const seen = new Set<string>();
  for (const line of lines) {
    if (line.keyword !== "host") continue;
    const names = line.args.filter((pattern) => !pattern.startsWith("!") && !/[*?]/u.test(pattern) && !seen.has(pattern.toLowerCase()));
    if (!names.length) continue;
    for (const name of names) seen.add(name.toLowerCase());
    hostLines.push({ alias: names[0]!, others: names.slice(1) });
  }

  const entries = hostLines.map(({ alias, others }): SshConfigEntry => {
    const values: Partial<Record<"hostname" | "user" | "port" | "identityfile" | "proxyjump" | "proxycommand", string>> = {};
    let active = true;
    for (const line of lines) {
      if (line.keyword === "host") {
        active = hostMatches(alias, line.args);
        continue;
      }
      if (line.keyword === "match") {
        active = false;
        continue;
      }
      if (!active || line.args[0] === undefined) continue;
      const keyword = line.keyword as keyof typeof values;
      if (["hostname", "user", "port", "identityfile", "proxyjump", "proxycommand"].includes(keyword) && values[keyword] === undefined) values[keyword] = line.args[0];
    }
    const hostName = values.hostname === undefined ? undefined : expandTokens(values.hostname, { h: alias });
    const user = values.user === undefined ? undefined : expandTokens(values.user, { u: localUser });
    let port: number | undefined;
    if (values.port !== undefined) {
      const parsed = /^\d{1,5}$/u.test(values.port) ? Number(values.port) : Number.NaN;
      if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65_535) port = parsed;
      else note("bad-port", `${alias}: ${values.port}`);
    }
    const identityFile = values.identityfile === undefined ? undefined : expandIdentityFile(values.identityfile, {
      home,
      tokens: { d: home, u: localUser, h: hostName ?? alias, r: user ?? localUser },
    });
    const routed = [values.proxyjump, values.proxycommand].some((value) => value !== undefined && value.toLowerCase() !== "none");
    return {
      alias,
      ...(others.length ? { otherAliases: others } : {}),
      ...(routed ? { routed } : {}),
      ...(hostName && hostName !== alias ? { hostName } : {}),
      ...(user ? { user } : {}),
      ...(port === undefined ? {} : { port }),
      ...(identityFile ? { identityFile } : {}),
    };
  });

  return { path: shown(mainPath), found: true, entries, notes };
}

/** `Keyword value…` or `Keyword=value…`; blank lines and comments give undefined. */
export function parseLine(raw: string): ConfigLine | undefined {
  const line = raw.trim();
  if (!line || line.startsWith("#")) return undefined;
  const match = /^([A-Za-z][A-Za-z0-9]*)(?:\s*=\s*|\s+|$)(.*)$/u.exec(line);
  if (!match) return undefined;
  return { keyword: match[1]!.toLowerCase(), args: splitArguments(match[2] ?? "") };
}

/** Words separated by spaces; double quotes keep spaces; an unquoted word starting with # ends the line. */
function splitArguments(text: string): string[] {
  const args: string[] = [];
  let index = 0;
  while (index < text.length) {
    while (index < text.length && /\s/u.test(text[index]!)) index += 1;
    if (index >= text.length) break;
    if (text[index] === "#") break;
    let word = "";
    while (index < text.length && !/\s/u.test(text[index]!)) {
      if (text[index] === "\"") {
        const end = text.indexOf("\"", index + 1);
        if (end < 0) {
          word += text.slice(index + 1);
          index = text.length;
          break;
        }
        word += text.slice(index + 1, end);
        index = end + 1;
        continue;
      }
      word += text[index];
      index += 1;
    }
    args.push(word);
  }
  return args;
}

function globPattern(pattern: string, ignoreCase: boolean): RegExp {
  const body = [...pattern].map((character) => character === "*" ? ".*" : character === "?" ? "." : character.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("");
  return new RegExp(`^${body}$`, ignoreCase ? "iu" : "u");
}

function hostMatches(host: string, patterns: readonly string[]): boolean {
  let matched = false;
  for (const entry of patterns) {
    const negated = entry.startsWith("!");
    if (!globPattern(negated ? entry.slice(1) : entry, true).test(host)) continue;
    if (negated) return false;
    matched = true;
  }
  return matched;
}

/** `%h`, `%u`, `%%` and the like; a token with no value given is left as it is. */
function expandTokens(value: string, tokens: Record<string, string | undefined>): string {
  return value.replace(/%(.)/gu, (whole, token: string) => token === "%" ? "%" : tokens[token] ?? whole);
}

function expandIdentityFile(value: string, { home, tokens }: { home: string; tokens: Record<string, string | undefined> }): string {
  const expanded = expandTokens(value, tokens);
  if (expanded === "~") return home;
  if (expanded.startsWith("~/")) return join(home, expanded.slice(2));
  return expanded;
}

function safeLocalUser(): string | undefined {
  try {
    return userInfo().username || undefined;
  } catch {
    return undefined;
  }
}
