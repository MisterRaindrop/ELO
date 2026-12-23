import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readSync, readdirSync,
  realpathSync, renameSync, unlinkSync, writeFileSync, type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, parse, resolve, sep } from "node:path";
import { BOT_MEMORY_ENTRY_MAX } from "../../../shared/bot-contracts";
import { BOT_SOUL_MAX } from "../../../shared/bot-core-contracts";
import { hasUnsafeText, secretLines } from "../../../shared/bot-text-scan";
import { holdsSecret } from "../../../shared/secret-policy";
import { BOT_MEMORY_MAX_ENTRIES } from "../BotMemory";

export interface BotHomeSnapshot {
  botId: string;
  profileName: string;
  name: string;
  version: number;
  soul: string;
  /** The main notebook, one entry per Markdown bullet. */
  memories: readonly string[];
}

export interface BotHomeChanges {
  botId: string;
  profileName: string;
  /** The SQLite writer must compare this with its current revision before applying either field. */
  baseVersion: number;
  soul?: string;
  memories?: string[];
}

const manifest = ".moshi-bot-home.json";
const soulFile = "SOUL.md";
const memoryFile = "MEMORY.md";
const byteLimits = {
  [manifest]: 8_192,
  [soulFile]: BOT_SOUL_MAX * 4,
  [memoryFile]: BOT_MEMORY_MAX_ENTRIES * (BOT_MEMORY_ENTRY_MAX * 4 + 4),
};
type HomeFile = keyof typeof byteLimits;
type HomeIdentity = Pick<BotHomeSnapshot, "botId" | "profileName" | "name" | "version">;
interface Manifest extends HomeIdentity {
  publishing?: true;
  checksums: Record<typeof soulFile | typeof memoryFile, string>;
}

function checkText(value: string, max: number, multiline = false): void {
  if (typeof value !== "string" || value.length > max || (!multiline && !value.trim())
    || hasUnsafeText(multiline ? value.replace(/\r?\n|\t/gu, "") : value)
    || /[\uD800-\uDFFF]/u.test(value)) throw new Error("Invalid Bot Home text or length");
  if (holdsSecret(value) || secretLines(value, holdsSecret).length) throw new Error("Bot Home contains a credential");
}

function checkIdentity({ botId, profileName, name, version }: HomeIdentity): void {
  for (const value of [botId, profileName, name]) checkText(value, 256);
  if (!Number.isSafeInteger(version) || version < 0) throw new Error("Invalid Bot Home version");
}

function checkFields(value: unknown, fields: string[]): void {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).length !== fields.length || fields.some((key) => !Object.hasOwn(value, key))) {
    throw new Error("Invalid Bot Home fields");
  }
}

/** appName is the active runtime profile's own directory name. */
export function resolveBotHomeDir({ homeRoot = homedir(), appName, botId, name }: {
  homeRoot?: string; appName: string; botId: string; name: string;
}): string {
  for (const part of [appName, botId, name]) checkText(part, 256);
  if (!isAbsolute(homeRoot) || homeRoot.split(sep).includes("..") || /[\\/:]/u.test(appName) || /^\.{1,2}$/u.test(appName.trim())
    || !/^[\w-]+$/u.test(botId)) throw new Error("Invalid Bot Home path");
  const shortId = botId.replace(/^bot-(?=[0-9a-f]{8}-)/iu, "").slice(0, 8);
  const words = name.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-");
  const slug = Array.from(words).slice(0, 48).join("").replace(/^-|-$/gu, "") || "bot";
  return join(homeRoot, appName, "bots", `${shortId}-${slug}`);
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function checkMemories(entries: readonly string[]): void {
  if (!Array.isArray(entries) || entries.length > BOT_MEMORY_MAX_ENTRIES) throw new Error("Invalid Bot Home memories");
  for (const entry of entries) checkText(entry, BOT_MEMORY_ENTRY_MAX);
}

function parseMemories(text: string): string[] {
  const entries: string[] = [];
  for (const line of text.split(/\r?\n/u)) {
    if (!line) continue;
    if (!line.startsWith("- ")) throw new Error("Invalid MEMORY.md bullet");
    entries.push(line.slice(2));
  }
  checkMemories(entries);
  return entries;
}

function sameFile(expected: Stats, current: Stats | undefined): boolean {
  return current?.ino === expected.ino && current.dev === expected.dev;
}

// Check each ancestor before creating its child. A recursive mkdir could already have
// written outside the profile by the time the final realpath was checked.
function openHome(path: string, create: boolean) {
  if (!isAbsolute(path) || path.split(sep).includes("..")) throw new Error("Invalid Bot Home path");
  const dir = resolve(path);
  let parent = parse(dir).root;
  if (dir === parent) throw new Error("Invalid Bot Home root");
  for (const part of dir.slice(parent.length).split(sep)) {
    parent = join(parent, part);
    if (create && !lstatSync(parent, { throwIfNoEntry: false })) mkdirSync(parent, { mode: 0o700 });
    const stat = lstatSync(parent);
    if (stat.isSymbolicLink() || !stat.isDirectory() || realpathSync(parent) !== parent) {
      throw new Error("Unsafe Bot Home directory or symlink");
    }
  }
  const original = lstatSync(dir);
  function child(name: string): string {
    const current = lstatSync(dir);
    if (!current.isDirectory() || !sameFile(original, current)
      || realpathSync(dir) !== dir) throw new Error("Bot Home directory changed");
    return join(dir, name);
  }

  function inspect(name: string): Stats | undefined {
    const path = child(name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 || realpathSync(path) !== path)) {
      throw new Error("Unsafe Bot Home file or symlink");
    }
    return stat;
  }

  function read(name: HomeFile): string {
    const before = inspect(name);
    if (!before) throw new Error(`Missing Bot Home file ${name}`);
    const fd = openSync(child(name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!sameFile(before, stat) || stat.nlink !== 1 || stat.size > byteLimits[name]) {
        throw new Error(`Changed or oversized Bot Home file ${name}`);
      }
      // Bound the actual read too, even if another process is appending to the file.
      const bytes = Buffer.alloc(stat.size + 1);
      if (readSync(fd, bytes) !== stat.size || !sameFile(stat, inspect(name))) {
        throw new Error(`Bot Home file changed during read: ${name}`);
      }
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, stat.size));
    } finally {
      closeSync(fd);
    }
  }

  function publish(data: Manifest, soul: string, memory: string, previous?: Stats): void {
    const staged = new Map<string, { name: HomeFile; stat: Stats }>();
    function stage(name: HomeFile, text: string): void {
      const tmp = `.${randomUUID()}.tmp`;
      const fd = openSync(child(tmp), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try {
        const stat = fstatSync(fd);
        staged.set(tmp, { name, stat });
        if (!sameFile(stat, inspect(tmp))) throw new Error("Bot Home staging file changed");
        writeFileSync(fd, text);
      } finally {
        closeSync(fd);
      }
    }
    try {
      // A reader must never interpret a partially published revision as user edits.
      // After interruption the same SQLite owner can re-export over the pending marker.
      stage(manifest, JSON.stringify({ ...data, publishing: true }));
      stage(soulFile, soul);
      stage(memoryFile, memory);
      stage(manifest, JSON.stringify(data, null, 2) + "\n");
      let owner = previous;
      for (const [tmp, { name, stat }] of staged) {
        const current = inspect(manifest);
        if ((owner ? !sameFile(owner, current) : current) || !sameFile(stat, inspect(tmp))) {
          throw new Error("Bot Home changed during export");
        }
        inspect(name);
        if (!owner) {
          // An exclusive first claim cannot overwrite a competing profile's marker.
          linkSync(child(tmp), child(manifest));
          unlinkSync(child(tmp));
        } else {
          renameSync(child(tmp), child(name));
        }
        if (name === manifest) owner = stat;
        staged.delete(tmp);
      }
    } finally {
      for (const [tmp, { stat }] of staged) {
        if (sameFile(stat, inspect(tmp))) unlinkSync(child(tmp));
      }
    }
  }
  return { dir, inspect, read, publish };
}

function readManifest(text: string, botId: string, profileName: string): Manifest {
  const data: Manifest = JSON.parse(text);
  const fields = ["botId", "profileName", "name", "version", "checksums"];
  if (data?.publishing === true) fields.push("publishing");
  checkFields(data, fields);
  checkIdentity(data);
  if (data.botId !== botId || data.profileName !== profileName) throw new Error("Bot Home ownership mismatch");
  checkFields(data.checksums, [soulFile, memoryFile]);
  for (const hash of Object.values(data.checksums)) {
    if (typeof hash !== "string" || !/^[0-9a-f]{64}$/u.test(hash)) throw new Error("Invalid Bot Home checksum");
  }
  return data;
}

export function exportBotHome(homeDir: string, snapshot: BotHomeSnapshot): void {
  checkFields(snapshot, ["botId", "profileName", "name", "version", "soul", "memories"]);
  checkIdentity(snapshot);
  const { botId, profileName, version, name, soul, memories } = snapshot;
  checkText(soul, BOT_SOUL_MAX, true);
  checkMemories(memories);
  const memory = memories.map((entry) => `- ${entry}\n`).join("");
  const data: Manifest = {
    botId, profileName, name, version, checksums: { [soulFile]: sha256(soul), [memoryFile]: sha256(memory) },
  };
  const home = openHome(homeDir, true);
  home.inspect(soulFile);
  home.inspect(memoryFile);
  const marker = home.inspect(manifest);
  if (marker) {
    const previous = readManifest(home.read(manifest), botId, profileName);
    if (version < previous.version) throw new Error("Stale Bot Home version");
  } else if (readdirSync(home.dir).length) {
    throw new Error("Cannot claim a non-empty Bot Home without ownership");
  }
  home.publish(data, soul, memory, marker);
}

/** Checksums describe the last export. Only SQLite can accept edits and advance the version. */
export function importBotHomeChanges(homeDir: string, expectedBotId: string, expectedProfileName: string): BotHomeChanges {
  const home = openHome(homeDir, false);
  const metadata = home.read(manifest);
  const { botId, profileName, version, checksums, publishing } = readManifest(metadata, expectedBotId, expectedProfileName);
  if (publishing) throw new Error("Incomplete Bot Home export");
  const soul = home.read(soulFile);
  const memory = home.read(memoryFile);
  if (home.read(manifest) !== metadata) throw new Error("Bot Home changed during import");
  checkText(soul, BOT_SOUL_MAX, true);
  const memories = parseMemories(memory);
  const changes: BotHomeChanges = { botId, profileName, baseVersion: version };
  if (sha256(soul) !== checksums[soulFile]) changes.soul = soul;
  if (sha256(memory) !== checksums[memoryFile]) changes.memories = memories;
  return changes;
}
