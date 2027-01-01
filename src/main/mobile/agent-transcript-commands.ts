import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { parseFrontMatter } from "../../../plugins/knowledge/src/knowledge/entries";
import { TERMINAL_COMMANDS } from "../../shared/chat-commands";
import type { HostRecord } from "../../shared/contracts";
import { hostConnectionKey, isLocalHost } from "../../shared/session-keeper";
import type { ChatSlashCommand } from "../../shared/structured-chat";
import { skillMetadata } from "../agent-hub/skill-catalog";
import { localOrigins, skipSkillDirectory } from "../agent-hub/skill-discovery-sources";
import { currentLocalUser } from "../local-user";
import type { RemoteCommandRunner } from "../remote";

type Header = { slug: string; text: string };
type Catalog = { commands: readonly ChatSlashCommand[]; revision: string };
export interface SessionSkillOptions {
  home?: string;
  bundledRoots?: readonly string[];
}

function skillCommand({ slug, text }: Header): ChatSlashCommand | undefined {
  const { meta } = parseFrontMatter(text.replace(/^\uFEFF/u, ""));
  if (/^true(?:\s+#.*)?$/iu.test(String(meta["disable-slash-command"])) || String(meta["user-invocable"]) === "false") return;
  const { name: title, description } = skillMetadata(slug, text);
  const valid = /^[\p{L}\p{N}_][\p{L}\p{N}._:-]{0,127}$/u;
  const name = valid.test(title) ? title : slug;
  if (!valid.test(name)) return;
  const hint = meta["argument-hint"] ?? meta.inputHint;
  return { name, ...(description && { description: description.slice(0, 300) }),
    ...(typeof hint === "string" && hint.trim() && { inputHint: hint.trim().slice(0, 120) }) };
}

async function header(path: string, slug: string): Promise<Header | undefined> {
  const file = await open(join(path, "SKILL.md"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) return;
    const { buffer, bytesRead } = await file.read(Buffer.alloc(16_384));
    return { slug, text: buffer.toString("utf8", 0, bytesRead) };
  } finally { await file.close(); }
}

function skillFolders(agent: string) {
  return agent === "antigravity"
    ? [".gemini/antigravity-cli/skills", ".gemini/config/skills", ".gemini/skills", ".agent/skills", ".agents/skills"]
    : [`.${agent}/skills`, ".agents/skills"];
}

async function localHeaders(cwd: string, agent: string, options: SessionSkillOptions): Promise<Header[]> {
  const home = options.home ?? homedir();
  const paths = new Map<string, string>();
  async function scan(root: string, workspace = false) {
    // Workspace configuration cannot redirect a scan through a linked directory.
    if (workspace && await realpath(root).catch(() => "") !== root) return;
    const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isDirectory() && !skipSkillDirectory(entry.name)) paths.set(join(root, entry.name), entry.name);
    }
  }
  const project = isAbsolute(cwd) && await realpath(cwd).catch(() => undefined);
  if (project) for (const folder of skillFolders(agent)) await scan(join(project, folder), true);
  const client = agent === "antigravity" ? "agy" : agent;
  for (const origin of await localOrigins(home, [])) {
    if (![client, client + "-plugin", "agents"].includes(origin.originClient)) continue;
    const path = origin.originPath;
    paths.set(path, basename(origin.version && origin.originClient === "agy" ? dirname(path) : path));
  }
  if (agent === "antigravity") await scan(join(home, ".gemini/antigravity-cli/builtin/skills"));
  if (agent === "codex") await scan(join(home, ".codex/skills/.system"));
  for (const root of options.bundledRoots ?? []) await scan(root);
  const entries = [...paths];
  const result: Header[] = [];
  for (let i = 0; i < entries.length; i += 16) {
    const batch = await Promise.all(entries.slice(i, i + 16).map(([path, slug]) => header(path, slug).catch(() => undefined)));
    for (const item of batch) if (item) result.push(item);
  }
  return result;
}

// Run on the session's own host. Only read front matter, never import or execute skill code.
const remoteHeaders = String.raw`
import json, os, stat, sys
cwd, folders, agent = sys.argv[1], json.loads(sys.argv[2]), sys.argv[3]
home = os.path.expanduser("~")
roots = [os.path.join(os.path.realpath(base), f) for base in (cwd, home) if os.path.isabs(base) for f in folders]
if agent == "antigravity": roots.append(os.path.join(home, ".gemini/antigravity-cli/builtin/skills"))
if agent == "codex": roots.append(os.path.join(home, ".codex/skills/.system"))
for root in roots:
    try:
        if os.path.realpath(root) != root: continue
        names = sorted(os.listdir(root))
    except OSError: continue
    for name in names:
        path = os.path.join(root, name, "SKILL.md")
        try:
            if name.startswith(".") or name == "node_modules" or os.path.islink(os.path.dirname(path)): continue
            if not stat.S_ISREG(os.lstat(path).st_mode): continue
            with os.fdopen(os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW), "rb") as f:
                text = f.read(16384).decode("utf-8-sig","replace").replace("\r\n","\n")
            front, end, _ = text.partition("\n---")
            print(json.dumps(dict(slug=name, text=front+end if end and front.startswith("---\n") else "")))
        except OSError: pass
`;

async function hostHeaders(runner: RemoteCommandRunner, host: HostRecord, cwd: string, agent: string): Promise<Header[]> {
  if (!host.address) return [];
  const reply = await runner.run(host, ["python3", "-I", "-B", "-c", remoteHeaders, cwd, JSON.stringify(skillFolders(agent)), agent], { timeoutMs: 3_000 });
  return reply.stdout.split("\n").flatMap((line) => {
    try {
      const row = JSON.parse(line);
      if (typeof row?.slug === "string" && typeof row.text === "string") return [{ slug: row.slug, text: row.text }];
    } catch { /* A remote shell may print a banner. */ }
    return [];
  });
}

function catalog(commands: readonly ChatSlashCommand[]): Catalog {
  return { commands, revision: createHash("sha256").update(JSON.stringify(commands)).digest("hex").slice(0, 16) };
}

export class SessionCommandCatalog {
  private readonly cache = new Map<string, { expires: number; value: Promise<Catalog> }>();
  private readonly user = currentLocalUser();

  async read(runner: RemoteCommandRunner, host: HostRecord, cwd: string, agent: string, options: SessionSkillOptions = {}): Promise<Catalog> {
    const core = Object.hasOwn(TERMINAL_COMMANDS, agent) ? TERMINAL_COMMANDS[agent] : undefined;
    if (!core) return catalog([]);
    const key = JSON.stringify([hostConnectionKey(host), cwd, agent]);
    const cached = this.cache.get(key);
    if (cached && cached.expires > Date.now()) return cached.value;
    const local = isLocalHost(host, this.user);
    const headers = local ? localHeaders(cwd, agent, options) : hostHeaders(runner, host, cwd, agent);
    const value = headers.then((rows) => {
      const seen = new Set(core.map(({ name }) => name));
      const skills: ChatSlashCommand[] = [];
      for (const row of rows) {
        const command = skillCommand(row);
        if (!command || seen.has(command.name.toLowerCase())) continue;
        seen.add(command.name.toLowerCase());
        skills.push(command);
      }
      return catalog([...core, ...skills.sort((a, b) => a.name.localeCompare(b.name))]);
    }).catch(() => catalog(core));
    this.cache.delete(key);
    const entry = { expires: Date.now() + 30_000, value };
    this.cache.set(key, entry);
    if (this.cache.size > 200) this.cache.delete(this.cache.keys().next().value!);
    if (local) return value;
    // First paint should never wait for a slow second SSH request. The next
    // cursor comparison will deliver any skills that arrived in the meantime.
    entry.value = new Promise<Catalog>(resolve => {
      const timer = setTimeout(() => resolve(catalog(core)), 250);
      void value.then(result => {
        clearTimeout(timer);
        entry.value = value;
        resolve(result);
      });
    });
    return entry.value;
  }
}
