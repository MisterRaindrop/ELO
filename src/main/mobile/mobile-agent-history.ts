import { constants } from "node:fs";
import { lstat, open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, normalize } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { AppSnapshot, CreateSessionResult, HostRecord, StartSessionLaunch, TmuxSessionInfo } from "../../shared/contracts";
import { isLocalHost, savedSessionNames } from "../../shared/session-keeper";
import { currentLocalUser } from "../local-user";
import type { RemoteCommandRunner } from "../remote";
import { shellWord } from "../sessions/agent-launch";
import { startNewSession } from "../sessions/new-session";
import type { SessionBackends } from "../sessions/SessionBackends";
import { redactSecrets } from "../workbench/git-actions/host-command";
import { normalizeAgentRecord } from "./mobile-session-chat";

type HistoryAgent = "claude" | "codex" | "antigravity";

export interface MobileAgentHistoryEntry {
  id: string;
  agent: HistoryAgent;
  title: string;
  directory: string | null;
  updatedAt: string;
  sessionFile: string;
}

interface Candidate {
  agent: HistoryAgent;
  id: string;
  sessionFile: string;
}

interface HistorySource {
  home?: string;
  env?: NodeJS.ProcessEnv;
  directory?: string;
  limit: number;
  agent?: HistoryAgent;
  id?: string;
}

const DEFAULT_LIMIT = 40;
const MAX_LIMIT = 100;
const MAX_FILES_PER_AGENT = 20_000;
const TRANSCRIPT_PREFIX = 160 * 1024;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,159}$/u;
const CODEX_FILE = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-(.+)\.jsonl$/u;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const str = (value: unknown): string => typeof value === "string" ? value : "";

function directoryOf(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 4_096 || /[\x00-\x1f\x7f]/u.test(value)) return undefined;
  try {
    const path = value.startsWith("file://") ? fileURLToPath(value) : value;
    return path.startsWith("/") && !/[\x00-\x1f\x7f]/u.test(path) ? normalize(path).replace(/\/$/u, "") || "/" : undefined;
  } catch { return undefined; }
}

function firstDirectory(value: unknown): string | undefined {
  return Array.isArray(value) ? value.map(directoryOf).find(Boolean) : undefined;
}

async function entries(path: string) {
  try { return await readdir(path, { withFileTypes: true }); } catch { return []; }
}

async function regularFile(path: string) {
  try {
    const info = await lstat(path);
    if (info.isFile()) return info;
  } catch { /* The agent may move or delete a record during the scan. */ }
  return undefined;
}

async function isDirectory(path: string): Promise<boolean> {
  try { return (await lstat(path)).isDirectory(); } catch { return false; }
}

async function* claudeFiles(root: string): AsyncGenerator<Candidate> {
  for (const project of await entries(root)) {
    if (!project.isDirectory()) continue;
    for (const file of await entries(join(root, project.name))) {
      if (file.isFile() && file.name.endsWith(".jsonl")) {
        yield { agent: "claude", id: file.name.slice(0, -6), sessionFile: join(root, project.name, file.name) };
      }
    }
  }
}

async function* codexFiles(root: string, depth = 0): AsyncGenerator<Candidate> {
  const children = await entries(root);
  if (depth < 3) children.sort((a, b) => b.name.localeCompare(a.name));
  for (const file of children) {
    if (depth < 3 && file.isDirectory() && (depth === 0 ? /^\d{4}$/u : /^\d{2}$/u).test(file.name)) {
      yield* codexFiles(join(root, file.name), depth + 1);
    } else if (file.isFile()) {
      const id = CODEX_FILE.exec(file.name)?.[1];
      if (id) yield { agent: "codex", id, sessionFile: join(root, file.name) };
    }
  }
}

async function* antigravityFiles(root: string, id?: string): AsyncGenerator<Candidate> {
  const conversations = id ? SAFE_ID.test(id) && await isDirectory(join(root, id)) ? [id] : []
    : (await entries(root)).filter((entry) => entry.isDirectory() && SAFE_ID.test(entry.name)).map((entry) => entry.name);
  for (const conversation of conversations) {
    const system = join(root, conversation, ".system_generated"), logs = join(system, "logs");
    if (!await isDirectory(system) || !await isDirectory(logs)) continue;
    const files = await entries(logs);
    const selected = ["transcript_full.jsonl", "transcript.jsonl"].find((name) => files.some((file) => file.isFile() && file.name === name));
    if (selected) yield { agent: "antigravity", id: conversation, sessionFile: join(logs, selected) };
  }
}

async function fileMetadata(candidate: Candidate): Promise<{ directory?: string; title?: string } | undefined> {
  let file;
  try {
    file = await open(candidate.sessionFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await file.stat();
    if (!info.isFile()) return undefined;
    const buffer = Buffer.alloc(Math.min(info.size, TRANSCRIPT_PREFIX));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    let sample = buffer.toString("utf8", 0, bytesRead);
    if (bytesRead < info.size) sample = sample.slice(0, sample.lastIndexOf("\n") + 1);

    let directory: string | undefined, title: string | undefined, prompt: string | undefined, hasRecord = false;
    for (const line of sample.split("\n")) {
      if (!line.trim()) continue;
      let row: Record<string, unknown>;
      try { row = record(JSON.parse(line)); } catch { continue; }
      if (!Object.keys(row).length) continue;
      if (row.isSidechain === true) continue;
      hasRecord = true;
      const payload = record(row.payload);
      directory ??= directoryOf(row.cwd) ?? directoryOf(row.workingDirectory) ?? directoryOf(payload.cwd) ?? firstDirectory(row.directories);
      if (candidate.agent === "claude" && row.type === "custom-title") title = str(row.customTitle) || title;
      if (candidate.agent === "codex" && row.type === "session_meta" && typeof payload.id === "string" && payload.id !== candidate.id) return undefined;
      const possiblePrompt = candidate.agent === "claude" ? row.type === "user" : candidate.agent === "antigravity"
        ? row.type === "USER_INPUT" : (row.type === "response_item" && payload.role === "user") || row.type === "event_msg";
      if (!prompt && possiblePrompt) {
        const user = candidate.agent === "codex" && row.type === "event_msg" && payload.type === "user_message"
          ? str(payload.message) : normalizeAgentRecord(candidate.agent, row, "").find((event) => event.kind === "user")?.text;
        if (user && !/^\s*(?:<environment_context>|<permissions instructions>|# AGENTS\.md instructions)/u.test(user)) prompt = user;
      }
    }
    return hasRecord ? { directory, title: title || prompt } : {};
  } catch { return undefined; }
  finally { await file?.close(); }
}

async function antigravitySummary(base: string) {
  const path = join(base, "conversation_summaries.db");
  if (!await regularFile(path)) return undefined;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    const statement = db.prepare("SELECT title, workspace_uris FROM conversation_summaries WHERE conversation_id = ?");
    return { read(id: string) {
      try {
        const row = statement.get(id);
        if (!row) return undefined;
        return { title: str(row.title), directory: firstDirectory(JSON.parse(str(row.workspace_uris))) };
      } catch { return undefined; }
    }, close: () => db?.close() };
  } catch {
    db?.close();
    return undefined;
  }
}

export async function scanMobileAgentHistory(source: HistorySource): Promise<MobileAgentHistoryEntry[]> {
  const home = source.home ?? homedir(), env = source.env ?? process.env;
  const agy = env.ANTIGRAVITY_HOME || join(env.GEMINI_CLI_HOME || env.GEMINI_CONFIG_DIR || join(home, ".gemini"), "antigravity-cli");
  const sources = {
    claude: claudeFiles(join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "projects")),
    codex: codexFiles(join(env.CODEX_HOME || join(home, ".codex"), "sessions")),
    antigravity: antigravityFiles(join(agy, "brain"), source.id),
  };
  const agents: HistoryAgent[] = source.agent ? [source.agent] : ["claude", "codex", "antigravity"];
  const groups = await Promise.all(agents.map(async (agent) => {
    const files: Candidate[] = [];
    let seen = 0;
    for await (const candidate of sources[agent]) {
      if (++seen > MAX_FILES_PER_AGENT) break;
      if (SAFE_ID.test(candidate.id) && (!source.id || source.id === candidate.id)) files.push(candidate);
    }
    const dated: Array<Candidate & { mtime: number }> = [];
    for (let offset = 0; offset < files.length; offset += 64) {
      const batch = await Promise.all(files.slice(offset, offset + 64).map(async (candidate) => {
        const info = await regularFile(candidate.sessionFile);
        return info?.size ? { ...candidate, mtime: info.mtimeMs } : undefined;
      }));
      for (const candidate of batch) if (candidate) dated.push(candidate);
    }
    return dated;
  }));
  const candidates = groups.flat().sort((a, b) => b.mtime - a.mtime || a.sessionFile.localeCompare(b.sessionFile));
  const budget = source.directory ? Math.max(800, source.limit * 8) : source.limit * 4;
  const result: MobileAgentHistoryEntry[] = [];
  const seen = new Set<string>();
  const summaries = candidates.some((candidate) => candidate.agent === "antigravity") ? await antigravitySummary(agy) : undefined;
  try {
    for (const candidate of candidates.slice(0, budget)) {
      if (result.length >= source.limit) break;
      const key = `${candidate.agent}:${candidate.id}`;
      if (seen.has(key)) continue;
      const summary = candidate.agent === "antigravity" ? summaries?.read(candidate.id) : undefined;
      const metadata = await fileMetadata(candidate);
      if (!metadata) continue;
      const directory = metadata.directory ?? summary?.directory ?? null;
      if (source.directory && directory !== source.directory) continue;
      seen.add(key);
      const rawTitle = summary?.title?.trim() || metadata.title || "";
      const title = redactSecrets(rawTitle).replace(/[\s\x00-\x1f\x7f]+/gu, " ").trim().slice(0, 200);
      result.push({ id: candidate.id, agent: candidate.agent, title: title || candidate.id, directory,
        updatedAt: new Date(candidate.mtime).toISOString(), sessionFile: candidate.sessionFile });
    }
  } finally { summaries?.close(); }
  return result;
}

interface HistoryLaunch {
  ok: boolean;
  sessionId: string;
  agent: HistoryAgent;
  directory: string;
  launch: StartSessionLaunch;
  launchError?: string;
}

type LocalHistoryLaunch = (input: { host: HostRecord; entry: MobileAgentHistoryEntry & { directory: string }; argv: string[] }) => Promise<HistoryLaunch>;

export class MobileAgentHistory {
  constructor(
    private readonly hosts: () => HostRecord[],
    private readonly launch?: LocalHistoryLaunch,
    private readonly source: Pick<HistorySource, "home" | "env"> & { localUser?: string } = {},
  ) {}

  async list(value: unknown): Promise<{ sessions: MobileAgentHistoryEntry[] }> {
    const input = this.request(value);
    this.localHost(input.hostId);
    const directory = directoryOf(input.directory);
    if (input.directory !== undefined && !directory) throw new Error("Choose an absolute directory on this Mac.");
    const limit = input.limit === undefined ? DEFAULT_LIMIT : input.limit;
    if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid agent history limit");
    return { sessions: await scanMobileAgentHistory({ home: this.source.home, env: this.source.env, directory, limit: Math.min(limit, MAX_LIMIT) }) };
  }

  async start(value: unknown, mode: "resume" | "fork"): Promise<HistoryLaunch> {
    if (!this.launch) throw new Error("Launching a session from history is unavailable.");
    const input = this.request(value);
    const host = this.localHost(input.hostId);
    if (!host) throw new Error("Add this Mac as a session host before launching from history.");
    const id = str(input.sessionId);
    const agent = input.agent === "agy" ? "antigravity" : input.agent;
    if (!SAFE_ID.test(id) || (agent !== "claude" && agent !== "codex" && agent !== "antigravity")) throw new Error("Invalid historical session or agent");
    const [entry] = await scanMobileAgentHistory({ home: this.source.home, env: this.source.env, id, agent, limit: 1 });
    if (!entry) throw new Error("Agent history session not found. Refresh the history list.");
    if (!entry.directory) throw new Error("This transcript has no saved workspace directory. Open the conversation in the agent's terminal.");
    const folder = await stat(entry.directory).catch(() => undefined);
    if (!folder?.isDirectory()) throw new Error("The historical workspace directory is unavailable on this Mac.");
    const argv = agent === "claude" ? ["claude", "--resume", id, ...(mode === "fork" ? ["--fork-session"] : [])]
      : agent === "codex" ? ["codex", mode, id]
        : mode === "resume" ? ["agy", "--conversation", id] : ["agy"];
    return this.launch({ host, entry: { ...entry, directory: entry.directory }, argv });
  }

  private request(value: unknown): Record<string, unknown> {
    if (value === undefined || value === null) return {};
    if (typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid agent history request");
    return record(value);
  }

  private localHost(value: unknown): HostRecord | undefined {
    const localUser = this.source.localUser ?? currentLocalUser();
    const hosts = this.hosts();
    if (value === undefined) return hosts.find((host) => isLocalHost(host, localUser));
    if (typeof value !== "string" || !value || value.length > 256 || /[\x00-\x1f\x7f]/u.test(value)) throw new Error("Invalid host ID");
    const host = hosts.find((item) => item.id === value);
    if (!host || !isLocalHost(host, localUser)) throw new Error("Agent history is available on this Mac. Select its local host.");
    return host;
  }
}

/** Runs the fixed argv in a newly kept terminal, using the same create/save handoff as the phone. */
export function mobileHistoryLauncher(
  snapshot: () => AppSnapshot, backends: SessionBackends, runner: RemoteCommandRunner,
  createTerminal: (value: unknown) => unknown, saveSession: (value: unknown) => unknown,
): LocalHistoryLaunch {
  return async ({ host, entry, argv }) => {
    const taken = snapshot().hosts.find((item) => item.host.id === host.id)?.sessions.flatMap(savedSessionNames);
    const outcome = await startNewSession({
      backends: {
        listAllSessions: (target) => backends.listAllSessions(target),
        get: (id) => backends.get(id),
        createSession: async (_target, input) => await createTerminal(input) as TmuxSessionInfo,
      },
      sessions: {
        create: async (_target, input) => {
          const result = await saveSession({ ...input, agentType: entry.agent }) as CreateSessionResult;
          const session = result.hosts.find((item) => item.host.id === host.id)?.sessions.find((item) => item.id === result.createdSessionId);
          if (!session) throw new Error("The new agent session was not recorded in the workspace.");
          return session;
        },
      },
      commands: runner,
      shellContinuationAgent: entry.agent,
    }, host, { hostId: host.id, directory: entry.directory, checkout: "current", agent: "shell", prompt: argv.map(shellWord).join(" ") }, taken);
    return { ok: outcome.launch === "sent", sessionId: outcome.session.id, agent: entry.agent, directory: entry.directory,
      launch: outcome.launch, ...(outcome.launchError ? { launchError: outcome.launchError } : {}) };
  };
}
