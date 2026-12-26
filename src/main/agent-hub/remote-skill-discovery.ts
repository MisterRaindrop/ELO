import { gunzipSync } from "node:zlib";
import { z } from "zod";
import type { HostRecord } from "../../shared/contracts";
import type { RemoteCommandRunner } from "../remote";
import { remotePathPreamble } from "../remote-environment";
import { validateManagedTree } from "./managed-skill-store";
import { withTimeout } from "./remote-checks";
import { computeSkillTreeDigest, managedSkillLimits, type SkillTree } from "./skill-catalog";
import { codexVersion, internalDirectories, systemCodexMarkets } from "./skill-discovery-sources";
import { excludedSkillComponent } from "./skill-tree-filter";
import { skillDigest, skillOriginClient, skillOriginPath } from "./skill-receipt";

export interface RemoteDiscoveryOptions {
  runner: RemoteCommandRunner;
  timeoutMs?: number;
  signal?: AbortSignal;
}

// Only the leaf skill directory can be a link. Walk its resolved tree with directory
// descriptors, and never import Python code from HOME, the working directory or a skill.
const reader = String.raw`
import base64, hashlib, io, json, os, re, stat, sys, tarfile
from os.path import join, realpath, basename, dirname, isabs, isfile
home = os.environ["HOME"]
limit, count = ${managedSkillLimits.bytes}, ${managedSkillLimits.files}
system_markets = ${JSON.stringify(systemCodexMarkets)}
internal_dirs = ${JSON.stringify(internalDirectories)}

def internal(path):
    cli = False
    for part in path.split("/"):
        if part in internal_dirs or (cli and part.startswith(".")): return True
        if part in (".codex", ".claude", ".gemini", ".agents"): cli = True
    return any("/.codex/plugins/cache/"+name+"/" in path for name in system_markets)

def skip_dir(name):
    return name.startswith(".") or name == "node_modules"

def read_tree(root, excluded=None):
    files, total, entries = {}, 0, 0
    def fail(err): raise err
    for folder, dirs, names, fd in os.fwalk(root, onerror=fail, follow_symlinks=False):
        entries += len(dirs) + len(names)
        if entries > count * 10: raise ValueError()
        for name in dirs + names:
            if re.search(r"${excludedSkillComponent.source}", name, re.I):
                if excluded is not None: excluded.append(os.path.relpath(join(folder, name), root))
                if name in dirs: dirs.remove(name)
                continue
            info = os.stat(name, dir_fd=fd, follow_symlinks=False)
            if stat.S_ISLNK(info.st_mode): raise ValueError()
            if any(ord(c) < 32 or c in ":\\" for c in name): raise ValueError()
            if stat.S_ISDIR(info.st_mode): continue
            if not stat.S_ISREG(info.st_mode) or len(files) >= count: raise ValueError()
            if total + info.st_size > limit: raise ValueError()
            path = os.path.relpath(join(folder, name), root)
            with os.fdopen(os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd), "rb") as f:
                if not os.path.samestat(info, os.fstat(f.fileno())): raise ValueError()
                data = f.read(info.st_size + 1)
            if len(data) != info.st_size: raise ValueError()
            files[path] = data
            total += len(data)
    if "SKILL.md" not in files: raise ValueError()
    return files

def digest(files):
    h = hashlib.sha256()
    for path in sorted(files, key=lambda p: p.encode("utf-16-be")):
        h.update(path.encode("utf-8") + b"\0" + hashlib.sha256(files[path]).hexdigest().encode())
    return h.hexdigest()

def pull(path):
    if path.startswith("~/"): path = join(home, path[2:])
    if not isabs(path) or ".." in path.split("/") or not isfile(join(path, "SKILL.md")): raise ValueError()
    files = read_tree(realpath(path))
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz", format=tarfile.USTAR_FORMAT, encoding="utf-8") as tar:
        for name, data in files.items():
            info = tarfile.TarInfo(name)
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
    print(digest(files), base64.b64encode(buf.getvalue()).decode())

def config(path):
    try:
        if not isfile(path) or os.path.getsize(path) > 4194304: return {}
        with open(path, "rb") as f: data = f.read(4194305)
        if len(data) > 4194304: return {}
        obj = json.loads(data)
        if isinstance(obj, dict): return obj
    except (OSError, ValueError): pass
    return {}

def children(root, links=True):
    try:
        return sorted(join(root, d) for d in os.listdir(root) if not skip_dir(d)
                      and (links or not os.path.islink(join(root, d))) and os.path.isdir(join(root, d)))
    except OSError: return []

def mapping(obj): return obj if isinstance(obj, dict) else {}
seen = set()
def emit(path, client, **meta):
    try:
        root = realpath(path)
        if root in seen or internal(root) or not isfile(join(root, "SKILL.md")): return
        excluded = []
        files = read_tree(root, excluded)
        out = dict(files=list(files), excludedSensitiveFiles=excluded, originPath=path, originClient=client, digest=digest(files),
                   head=files["SKILL.md"][:16384].decode("utf-8","replace"))
        out.update({k:v for k,v in meta.items() if isinstance(v,str) and v})
        print(json.dumps(out, ensure_ascii=False))
        seen.add(root)
    except (OSError, ValueError, RuntimeError): pass

def version_key(path):
    match = re.fullmatch(r"${codexVersion.source}", basename(path), re.I)
    if not match: return (0 if basename(path) == "latest" else -1,)
    release, pre = match.groups()
    return (1, tuple(map(int, release.split("."))), not pre,
            [int(s) if i % 2 else s.lower() for i, s in enumerate(re.split(r"(\d+)", pre or ""))])

def codex_plugins():
    for vendor in children(join(home, ".codex/plugins/cache"), False):
        market = basename(vendor)
        if market in system_markets: continue
        for plugin in children(vendor, False):
            versions = children(plugin, False)
            if not versions: continue
            latest = max(versions, key=version_key)
            if version_key(latest)[0] < 0: continue
            for item in children(join(latest, "skills")):
                emit(item, "codex-plugin", marketplace=market, pluginId=basename(plugin)+"@"+market,
                     version=basename(latest))

def indexed_plugins(index, client, known):
    for plugin, entries in mapping(index).items():
        for item in entries if isinstance(entries, list) else [entries]:
            path = mapping(item).get("installPath")
            if not isinstance(path, str) or not isabs(path) or "\0" in path: continue
            if item.get("enabled") is False or internal(path): continue
            market = plugin.partition("@")[2]
            if client == "codex-plugin" and market in system_markets: continue
            if not market:
                for key, obj in known.items():
                    base = mapping(obj).get("installLocation")
                    if isinstance(base,str) and path.startswith(base+"/"): market = key
            for skill in children(join(path, "skills")):
                emit(skill, client, pluginId=plugin, marketplace=market,
                     version=item.get("version"), gitCommitSha=item.get("gitCommitSha"))

def scan():
    plugins = join(home, ".claude/plugins")
    known = config(join(plugins, "known_marketplaces.json"))
    installed = config(join(plugins, "installed_plugins.json"))
    indexed_plugins(installed.get("plugins"), "claude-plugin", known)
    codex = config(join(home, ".codex/plugins/installed_plugins.json"))
    if isinstance(codex.get("plugins"), dict): indexed_plugins(codex["plugins"], "codex-plugin", {})
    else: codex_plugins()
    for plugin in children(join(home, ".gemini/config/plugins")):
        for skill in children(join(plugin, "skills")): emit(skill, "agy-plugin", pluginId=basename(plugin))
    lock = mapping(config(join(home, ".agents/.skill-lock.json")).get("skills"))
    for client, folder in [("claude",".claude"), ("codex",".codex"), ("agy",".gemini/config"), ("agy",".gemini/antigravity-cli"), ("agy",".gemini"), ("agents",".agents")]:
        for path in children(join(home,folder,"skills")):
            if client == "agy" and not isfile(join(path, "SKILL.md")):
                versions = children(path, False)
                if versions:
                    latest = max(versions, key=version_key)
                    if version_key(latest)[0] >= 0: emit(latest, client, version=basename(latest))
                continue
            nested = client == "claude" and (basename(path) == "synced" or not isfile(join(path,"SKILL.md")))
            for skill in children(path) if nested else [path]:
                source = mapping(lock.get(basename(skill))).get("source") if client == "agents" else None
                emit(skill, client, lockSource=source)

if len(sys.argv) > 1: pull(sys.argv[1])
else: scan()
`;

async function runReader(host: HostRecord, options: RemoteDiscoveryOptions, path?: string) {
  const timeoutMs = options.timeoutMs ?? 12_000;
  const argv = ["sh", "-c", `${remotePathPreamble}\nexec python3 -I -B -S -c "$@"`, "moshi-read-skills", reader];
  if (path) argv.push(path);
  const result = await withTimeout(signal => options.runner.run(host, argv, { timeoutMs, signal }), timeoutMs, options.signal);
  if (result.exitCode !== 0 || result.stdout.length > 16 * 1024 * 1024) throw new Error("Remote skill read failed");
  return result.stdout;
}

const metadata = z.string().max(4096).optional();
const remoteCandidate = z.object({
  originPath: skillOriginPath, originClient: skillOriginClient.exclude(["manual"]), digest: skillDigest,
  files: z.array(z.string()).max(managedSkillLimits.files).transform(paths => paths.sort()),
  excludedSensitiveFiles: z.array(z.string()).max(managedSkillLimits.files * 10).transform(paths => paths.sort()),
  head: z.string().max(16384), pluginId: metadata, marketplace: metadata, version: metadata,
  gitCommitSha: metadata, lockSource: metadata,
});

export async function readRemoteCandidates(host: HostRecord, options: RemoteDiscoveryOptions) {
  const output = await runReader(host, options);
  const rows: z.infer<typeof remoteCandidate>[] = [];
  for (const line of output.split("\n")) {
    try {
      if (!line.startsWith("{")) continue;
      const result = remoteCandidate.safeParse(JSON.parse(line));
      if (result.success) rows.push(result.data);
    } catch { /* Ignore login banners and malformed entries. */ }
  }
  return rows;
}

// Accept only the regular-file subset emitted by the reader. No extraction on disk,
// extension headers, links, alternate number formats or unbounded decompression.
function unpack(encoded: string): SkillTree {
  const archive = Buffer.from(encoded, "base64");
  if (archive.toString("base64") !== encoded) throw new Error("Invalid skill archive encoding");
  const tar = gunzipSync(archive, { maxOutputLength: managedSkillLimits.bytes + 1024 * managedSkillLimits.files + 10240 });
  const files: Record<string, Uint8Array> = Object.create(null);
  const invalid = () => new Error("Invalid remote skill archive");
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let offset = 0;
  for (let count = 0; offset + 512 <= tar.length; count++) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) break;
    if (count >= managedSkillLimits.files || header[156] !== 48 || header.toString("ascii", 257, 263) !== "ustar\0") throw invalid();
    const field = (start: number, length: number) => text.decode(header.subarray(start, start + length)).replace(/\0+$/u, "");
    const octal = (start: number, length: number) => {
      const value = field(start, length).trim();
      if (!/^[0-7]+$/u.test(value)) throw invalid();
      return Number.parseInt(value, 8);
    };
    const sum = header.reduce((v, byte, i) => v + (i >= 148 && i < 156 ? 32 : byte), 0);
    if (octal(148, 7) !== sum) throw invalid();
    const prefix = field(345, 155);
    const path = (prefix ? prefix + "/" : "") + field(0, 100);
    const size = octal(124, 12);
    offset += 512;
    if (Object.hasOwn(files, path) || offset + size > tar.length) throw invalid();
    files[path] = tar.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;
  }
  if (tar.length - offset < 1024 || tar.subarray(offset).some(byte => byte !== 0)) throw invalid();
  validateManagedTree(files);
  return files;
}

export async function pullRemoteSkillTree(host: HostRecord, path: string, options: RemoteDiscoveryOptions) {
  if (!/^~\/\.agents\/skills\/[a-z0-9-]+$/u.test(path)) skillOriginPath.parse(path);
  const line = (await runReader(host, options, path)).trimEnd().split("\n").at(-1)!;
  const [expected, encoded, ...extra] = line.split(" ");
  if (extra.length || !encoded || !skillDigest.safeParse(expected).success) throw new Error("Invalid remote skill response");
  const files = unpack(encoded);
  const digest = computeSkillTreeDigest(files);
  if (digest !== expected) throw new Error("Remote skill digest mismatch");
  return { files, digest };
}
