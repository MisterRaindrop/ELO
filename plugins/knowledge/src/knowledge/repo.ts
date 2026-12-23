// The knowledge repository: a local git repo in `<dataDir>/knowledge` with experience, skills and
// reports as Markdown files, an auto-generated INDEX.md and a README. Only this class writes it,
// one operation at a time; what goes in has already been through review (or is an on-demand
// report). Pushing happens only when the user set a remote.

import { mkdir, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import type { TrackBackground } from "../../../../src/shared/plugins/worker-runtime";
import { knowledgeError, type KnowledgeHost } from "../host-api";
import {
  entryFromFile,
  entryPathForId,
  isSafeEntryId,
  KIND_LABEL,
  serializeEntry,
  type EntryKind,
  type KnowledgeEntry,
} from "./entries";
import { GitError, runGit, validateRemoteUrl } from "./git";
import { isPendingId } from "./pending";
import { makeSnippet, queryTerms, searchEntries, type KnowledgeSearchHit } from "./search";

export const GIT_USER_NAME = "ELO Knowledge Base";
export const GIT_USER_EMAIL = "knowledge@moshi.local";
const BRANCH = "main";
const MAX_ENTRY_FILE_BYTES = 2 * 1024 * 1024;
const MAX_CACHED_ENTRY_BYTES = 8 * 1024 * 1024;
const MAX_CACHED_ENTRIES = 256;
const PUSH_STATUS_KEY = "knowledge.pushStatus";
const PENDING_TRAILER = "Moshi-Pending";
const LOCAL_CONFIG = { "user.name": GIT_USER_NAME, "user.email": GIT_USER_EMAIL, "core.quotepath": "false" };

export const README_TEXT = `# ELO Knowledge Base

The ELO Knowledge Base plugin maintains this repository using Claude and Codex sessions collected from your hosts.

- \`experience/<project or general>/\` contains lessons, with one file per problem, including prerequisites, steps, pitfalls, and verification.
- \`skills/<name>/SKILL.md\` contains reusable workflows you can install as agent skills.
- \`reports/\` contains on-demand daily, weekly, and custom-period work reports.
- \`INDEX.md\` is generated from the repository entries. Edit the source entries to update it.

Lessons and skills enter the repository after review in the ELO Knowledge Base. Work reports are saved when requested.
The plugin redacts content before saving it to the raw layer.
`;

export interface CommitOutcome {
  committed: boolean;
  commit?: string;
  pushed: boolean;
  pushError?: string;
}

export interface ListFilter {
  kind?: EntryKind;
  project?: string;
  id?: string;
}

interface RepoOptions {
  trackBackground?: TrackBackground;
  host?: Pick<KnowledgeHost, "storage" | "log">;
}

export class KnowledgeRepo {
  readonly dir: string;
  private queue: Promise<unknown> = Promise.resolve();
  private cache: { head: string; entries: Promise<KnowledgeEntry[]> } | undefined;
  private cachedBlobs = new Map<string, { blob: string; entry: KnowledgeEntry }>();
  private ready: Promise<void> | undefined;
  lastPushError: string | undefined;
  lastPushAt: number | undefined;

  constructor(dir: string, private readonly getRemote: () => Promise<string> = async () => "", private readonly options: RepoOptions = {}) {
    this.dir = resolve(dir);
  }

  /** Creates the repo on first use: `git init`, per-repo identity, README and INDEX. */
  ensure(): Promise<void> {
    this.ready ??= this.serialize(async () => {
      await mkdir(this.dir, { recursive: true });
      const hasGit = await stat(join(this.dir, ".git")).then(() => true, () => false);
      if (!hasGit) await runGit(this.dir, ["init", "--quiet", `--initial-branch=${BRANCH}`]);
      const { stdout } = await runGit(this.dir, ["config", "--local", "--null", "--list"]);
      const config = new Map(stdout.split("\0").map((entry) => {
        const at = entry.indexOf("\n");
        return at === -1 ? [entry, ""] : [entry.slice(0, at), entry.slice(at + 1)];
      }));
      for (const [key, value] of Object.entries(LOCAL_CONFIG)) {
        if (config.get(key) !== value) await runGit(this.dir, ["config", "--local", "--replace-all", key, value]);
      }
      const status = await this.options.host?.storage.get<{ lastPushError?: string; lastPushAt?: number }>(PUSH_STATUS_KEY).catch((error: unknown) => {
        this.logPushStatusError(error);
        return undefined;
      });
      if (status) {
        this.lastPushError = status.lastPushError;
        this.lastPushAt = status.lastPushAt;
      }
      const readme = join(this.dir, "README.md");
      if (!(await stat(readme).then(() => true, () => false))) await writeFile(readme, README_TEXT, "utf8");
      const gitignore = join(this.dir, ".gitignore");
      if (!(await stat(gitignore).then(() => true, () => false))) await writeFile(gitignore, ".DS_Store\n", "utf8");
      await this.writeIndex(await this.loadAll());
      await this.commitPaths(["README.md", ".gitignore", "INDEX.md"], "Initialize the Knowledge Base");
    }).catch((error) => {
      this.ready = undefined;
      throw error;
    });
    return this.ready;
  }

  /** Every entry, newest update first. */
  async list(filter: ListFilter = {}): Promise<KnowledgeEntry[]> {
    await this.ensure();
    if (filter.id !== undefined && !isSafeEntryId(filter.id)) return [];
    const all = await this.loadAll(filter.id && entryPathForId(filter.id));
    return all.filter((entry) => (!filter.id || entry.id === filter.id) && (!filter.kind || entry.kind === filter.kind) && (!filter.project || entry.project === filter.project));
  }

  async get(id: string): Promise<KnowledgeEntry | undefined> {
    if (!isSafeEntryId(id)) return undefined;
    const normalized = id.replace(/\.md$/, "").replace(/\/SKILL$/, "");
    return (await this.list({ id: normalized })).find((entry) => entry.id === normalized);
  }

  async search(query: string, options: {
    kind?: EntryKind; project?: string; limit?: number; redactBody?: (body: string) => Promise<string>;
  } = {}): Promise<KnowledgeSearchHit[]> {
    const entries = await this.list({ kind: options.kind });
    const hits = searchEntries(entries, query, { project: options.project, limit: Math.min(100, options.limit ?? 20) });
    const { redactBody } = options;
    if (!redactBody || !hits.length) return hits;
    const bodies = new Map(entries.map(({ id, body }) => [id, body]));
    const terms = queryTerms(query);
    return Promise.all(hits.map(async (hit) => ({
      ...hit, snippet: makeSnippet(await redactBody(bodies.get(hit.id) ?? ""), terms),
    })));
  }

  /** A free id for a new entry: `<base>`, `<base>-2`, … Call inside the write queue. */
  private freeId(base: string, entries: KnowledgeEntry[]): string {
    const taken = new Set(entries.map((entry) => entry.id));
    if (!taken.has(base)) return base;
    for (let index = 2; index < 1000; index += 1) {
      const candidate = `${base}-${index}`;
      if (!taken.has(candidate)) return candidate;
    }
    throw new Error("No available entry name");
  }

  /**
   * Writes one entry (new or replacing the one with the same id), regenerates INDEX.md, commits,
   * and pushes when a remote is set. Callers decide whether the content may enter the repo.
   */
  async writeEntry(
    entry: KnowledgeEntry,
    message: string | ((entry: KnowledgeEntry) => string),
    options: { newId?: boolean; push?: boolean; pendingId?: string; expectedUpdatedAt?: number } = {},
  ): Promise<CommitOutcome & { entry: KnowledgeEntry }> {
    await this.ensure();
    if (!isSafeEntryId(entry.id)) throw new Error(`Invalid entry ID: ${entry.id}`);
    const outcome = await this.serialize(async () => {
      if (options.pendingId !== undefined) {
        const previous = await this.committedPending(options.pendingId);
        if (previous) return previous;
      }
      const entries = await this.loadAll();
      if (options.expectedUpdatedAt !== undefined && entries.find((item) => item.id === entry.id)?.updated !== options.expectedUpdatedAt) {
        throw knowledgeError("conflict", "The target entry changed. Create a new draft.");
      }
      // A new entry gets its id inside the queue, so two approvals cannot pick the same file.
      const id = options.newId ? this.freeId(entry.id, entries) : entry.id;
      const path = entryPathForId(id);
      const final: KnowledgeEntry = {
        ...entry,
        id,
        path,
        ...(entry.kind === "skill" ? { name: options.newId || !entry.name ? id.slice("skills/".length) : entry.name } : {}),
      };
      const absolute = this.resolveInside(path);
      await mkdir(dirname(absolute), { recursive: true });
      await writeFile(absolute, serializeEntry(final), "utf8");
      const next = entries.filter((item) => item.id !== id);
      next.push(final);
      await this.writeIndex(next);
      const trailer = options.pendingId === undefined ? undefined : `${PENDING_TRAILER}: ${options.pendingId} ${JSON.stringify(id)}`;
      const committed = await this.commitPaths([path, "INDEX.md"], typeof message === "function" ? message(final) : message, trailer);
      return { ...committed, entry: final };
    });
    if (outcome.committed && options.push !== false) Object.assign(outcome, await this.pushIfConfigured());
    return outcome;
  }

  /** The entry and commit written for a pending id, including after a worker restart. */
  async committedPending(pendingId: string): Promise<(CommitOutcome & { entry: KnowledgeEntry }) | undefined> {
    if (!isPendingId(pendingId)) throw new Error("Invalid pending draft ID");
    const head = await this.head();
    if (!head) return undefined;
    const prefix = `${pendingId} `;
    const { stdout } = await runGit(this.dir, [
      "log", "--fixed-strings", `--grep=${PENDING_TRAILER}: ${prefix}`,
      `--format=%H%x00%(trailers:key=${PENDING_TRAILER},valueonly,unfold)`, head, "--",
    ]);
    for (const line of stdout.split("\n")) {
      const [commit, value] = line.split("\0");
      if (!value?.startsWith(prefix)) continue;
      const id = JSON.parse(value.slice(prefix.length)) as string;
      if (!isSafeEntryId(id)) throw new Error("The review record contains an invalid entry ID");
      const path = entryPathForId(id);
      const { stdout: content } = await runGit(this.dir, ["cat-file", "blob", `${commit}:${path}`]);
      const entry = entryFromFile(path, content);
      if (!entry) throw new Error("Committed entry not found for this review record");
      return { entry, committed: true, commit, pushed: false };
    }
    return undefined;
  }

  /** Recent commits for the activity tab. */
  async recentCommits(limit = 30): Promise<{ commit: string; at: number; message: string }[]> {
    await this.ensure();
    const count = Math.max(1, Math.min(200, Math.floor(limit)));
    const { stdout } = await runGit(this.dir, ["log", `--max-count=${count}`, "--format=%H%x1f%ct%x1f%s", "--"]);
    return stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [commit, at, message] = line.split("\x1f");
        return { commit, at: Number(at) * 1000, message: message ?? "" };
      });
  }

  /**
   * Pushes `main` to the configured remote, or clears an old error if the remote was removed.
   * Failures are kept for the panel and never undo the local commit.
   */
  async pushIfConfigured(): Promise<{ pushed: boolean; pushError?: string }> {
    await this.ensure();
    return this.serialize(async () => {
      let remote = "";
      let pushError: string | undefined;
      try {
        remote = (await this.getRemote()).trim();
        if (!remote) {
          await this.clearPushError();
          return { pushed: false };
        }
        pushError = validateRemoteUrl(remote);
        if (!pushError) {
          const { stdout } = await runGit(this.dir, ["remote"]);
          const remotes = stdout.split("\n").map((line) => line.trim());
          if (remotes.includes("origin")) await runGit(this.dir, ["remote", "set-url", "origin", remote]);
          else await runGit(this.dir, ["remote", "add", "origin", remote]);
          await runGit(this.dir, ["push", "--quiet", "origin", `HEAD:refs/heads/${BRANCH}`], { timeoutMs: 120_000 });
          this.lastPushAt = Date.now();
        }
      } catch (error) {
        pushError = error instanceof Error ? error.message : String(error);
        if (remote) pushError = pushError.replaceAll(remote, "[Repository URL]");
      }
      this.lastPushError = pushError;
      await this.savePushStatus(pushError);
      return pushError ? { pushed: false, pushError } : { pushed: true };
    });
  }

  retryPush(): Promise<{ pushed: boolean; pushError?: string }> {
    return this.pushIfConfigured();
  }

  async clearPushErrorIfUnconfigured(): Promise<void> {
    await this.ensure();
    if (this.lastPushError === undefined) return;
    await this.serialize(async () => {
      if (!(await this.getRemote()).trim()) await this.clearPushError();
    });
  }

  private async clearPushError(): Promise<void> {
    if (this.lastPushError !== undefined && await this.savePushStatus(undefined)) this.lastPushError = undefined;
  }

  private async savePushStatus(lastPushError: string | undefined): Promise<boolean> {
    try {
      await this.options.host?.storage.set(PUSH_STATUS_KEY, { lastPushError, lastPushAt: this.lastPushAt });
      return true;
    } catch (error) {
      this.logPushStatusError(error);
      return false;
    }
  }

  private logPushStatusError(error: unknown): void {
    this.options.host?.log("warn", `Failed to sync Knowledge Base push status: ${error instanceof Error ? error.message : String(error)}`);
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    this.options.trackBackground?.(this.queue);
    return run;
  }

  private resolveInside(path: string): string {
    const absolute = resolve(this.dir, path);
    if (absolute !== this.dir && !absolute.startsWith(this.dir + sep)) throw new Error("Path is outside the Knowledge Base repository");
    return absolute;
  }

  /**
   * Commits exactly these paths (written by us) and nothing else, so a stray file dropped into
   * the directory never rides along into git.
   */
  private async commitPaths(paths: string[], message: string, trailer?: string): Promise<CommitOutcome> {
    const literal = paths.map((path) => `:(literal)${path}`);
    await runGit(this.dir, ["add", "--all", "--", ...literal]);
    const { stdout } = await runGit(this.dir, ["diff", "--cached", "--name-only", "--", ...literal]);
    if (!stdout.trim() && !trailer) return { committed: false, pushed: false };
    const subject = message.replace(/[\r\n]+/g, " ").trim().slice(0, 200) || "Update the Knowledge Base";
    // The approval receipt and the file become visible together at the same HEAD update.
    const receipt = trailer ? ["--allow-empty", "-m", trailer] : [];
    await runGit(this.dir, ["commit", "--quiet", "--no-verify", "--only", "-m", subject, ...receipt, "--", ...literal]);
    const { stdout: head } = await runGit(this.dir, ["rev-parse", "HEAD"]);
    return { committed: true, commit: head.trim(), pushed: false };
  }

  private async head(): Promise<string | undefined> {
    const exists = await stat(join(this.dir, ".git")).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    });
    if (!exists) return undefined;
    const { stdout } = await runGit(this.dir, ["rev-parse", "--verify", "--quiet", "HEAD"]).catch((error: unknown) => {
      if (error instanceof GitError && error.stderr === "") return { stdout: "" };
      throw error;
    });
    return stdout.trim() || undefined;
  }

  /** Read a pinned commit tree. Staged files and filesystem contents may be newer than HEAD. */
  private async loadAll(onlyPath?: string): Promise<KnowledgeEntry[]> {
    const head = await this.head();
    if (!head) return [];
    if (this.cache?.head !== head) {
      if (onlyPath) return this.readCommittedEntries(head, onlyPath);
      const entries = this.readCommittedEntries(head).catch((error: unknown) => {
        if (this.cache?.entries === entries) this.cache = undefined;
        throw error;
      });
      this.cache = { head, entries };
    }
    return this.cache.entries;
  }

  private async readCommittedEntries(head: string, onlyPath?: string): Promise<KnowledgeEntry[]> {
    const paths = onlyPath ? [`:(literal)${onlyPath}`] : ["experience", "reports", "skills"];
    const { stdout } = await runGit(this.dir, ["ls-tree", "-rlz", head, "--", ...paths]);
    const files = [];
    let cacheBytes = 0;
    let cacheCount = 0;
    for (const line of stdout.split("\0")) {
      const match = /^100\d{3} blob ([0-9a-f]+) +([0-9]+)\t(.+)$/s.exec(line);
      if (!match || Number(match[2]) > MAX_ENTRY_FILE_BYTES) continue;
      const [, blob, , path] = match;
      const isEntry = /^(experience|reports)\/.+\.md$/.test(path) || /^skills\/[^/]+\/SKILL\.md$/.test(path);
      const id = path.replace(path.startsWith("skills/") ? /\/SKILL\.md$/ : /\.md$/, "");
      if (!isEntry || !isSafeEntryId(id) || (onlyPath && path !== onlyPath)) continue;
      const size = Number(match[2]);
      const retain = cacheCount < MAX_CACHED_ENTRIES && cacheBytes + size <= MAX_CACHED_ENTRY_BYTES;
      if (retain) { cacheCount++; cacheBytes += size; }
      files.push({ path, blob, retain });
    }
    // Reuse unchanged blobs during a batch while still checking each new commit's file tree.
    const oldCache = this.cachedBlobs;
    const newCache = new Map<string, { blob: string; entry: KnowledgeEntry }>();
    const entries: KnowledgeEntry[] = [];
    for (let index = 0; index < files.length; index += 8) {
      const batch = await Promise.all(files.slice(index, index + 8).map(async ({ path, blob, retain }) => {
        const cached = oldCache.get(path);
        if (cached?.blob === blob) {
          if (retain) newCache.set(path, cached);
          return cached.entry;
        }
        const { stdout: content } = await runGit(this.dir, ["cat-file", "blob", blob]);
        const entry = entryFromFile(path, content);
        if (entry?.created && retain) newCache.set(path, { blob, entry });
        if (entry && !entry.created) {
          const { stdout: timestamp } = await runGit(this.dir, ["log", "-1", "--format=%ct", head, "--", `:(literal)${path}`]);
          entry.created = entry.updated = Number(timestamp.trim()) * 1000;
        }
        return entry;
      }));
      for (const entry of batch) if (entry) entries.push(entry);
    }
    if (!onlyPath && this.cache?.head === head) {
      this.cachedBlobs = newCache;
      // Share an in-flight read of a large tree, then drop the promise that owns all its bodies.
      if (cacheCount !== files.length) this.cache = undefined;
    }
    return this.sortEntries(entries);
  }

  private sortEntries(entries: KnowledgeEntry[]): KnowledgeEntry[] {
    return entries.sort((left, right) => right.updated - left.updated || left.id.localeCompare(right.id));
  }

  private async writeIndex(entries: KnowledgeEntry[]): Promise<void> {
    const lines = ["# Knowledge Base Index", "", "Generated from repository entries. Each row shows the type, title, tags, and path.", ""];
    const order: EntryKind[] = ["experience", "skill", "report"];
    const sorted = [...entries].sort(
      (left, right) => order.indexOf(left.kind) - order.indexOf(right.kind) || left.path.localeCompare(right.path),
    );
    for (const entry of sorted) {
      const title = entry.title.replace(/[\r\n|]+/g, " ").trim();
      const tags = entry.tags.length ? entry.tags.join(", ") : "None";
      lines.push(`- ${KIND_LABEL[entry.kind]} · ${title} · Tags: ${tags} · [${entry.path}](${encodeURI(entry.path)})`);
    }
    if (sorted.length === 0) lines.push("(No entries yet)");
    await writeFile(join(this.dir, "INDEX.md"), `${lines.join("\n")}\n`, "utf8");
  }
}
