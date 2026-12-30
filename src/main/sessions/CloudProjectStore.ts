import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import {
  isValidCloudEnvId,
  isValidCloudProject,
  isValidCloudProjectId,
  normalizeGitHubRepo,
  type CloudProjectRecord,
  type SaveCloudProjectInput,
} from "../../shared/cloud-sessions";

const STORE_VERSION = 1;
const MAX_CLOUD_PROJECTS = 200;
const STUB_HEAD = "ref: refs/heads/main\n";

async function writeStubFileIfChanged(target: string, content: string): Promise<void> {
  const existing = await readFile(target, "utf8").catch(() => undefined);
  if (existing === content) return;
  const tmp = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, content, { flag: "wx", mode: 0o600 });
    await rename(tmp, target);
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
}

/**
 * Materializes a tiny local `.git` metadata stub with `remote.origin.url` pointing to the
 * canonical GitHub repo (`https://github.com/<owner>/<repo>.git`) so `codex --cloud -C <dir>`
 * automatically detects and mounts the GitHub repository in `/workspace/<owner>/<repo>`
 * without requiring a full local clone or manual Codex Cloud envId.
 */
export async function ensureCloudRepoStub(stubsDirectory: string, repo: string): Promise<string> {
  const canonical = normalizeGitHubRepo(repo);
  if (!canonical) {
    throw new Error("请输入有效的 GitHub 仓库（如 owner/repo 或完整链接）/ Enter a valid GitHub repository (owner/repo)");
  }
  const hash = createHash("sha256").update(canonical.toLowerCase()).digest("hex").slice(0, 12);
  const repoName = canonical.split("/")[1];
  const stubDir = join(stubsDirectory, hash, repoName);
  const gitDir = join(stubDir, ".git");
  await mkdir(join(gitDir, "objects"), { recursive: true, mode: 0o700 });
  await mkdir(join(gitDir, "refs"), { recursive: true, mode: 0o700 });
  const config = [
    "[core]",
    "\trepositoryformatversion = 0",
    "\tfilemode = true",
    "\tbare = false",
    '[remote "origin"]',
    `\turl = https://github.com/${canonical}.git`,
    "\tfetch = +refs/heads/*:refs/remotes/origin/*",
    "",
  ].join("\n");
  await writeStubFileIfChanged(join(gitDir, "HEAD"), STUB_HEAD);
  await writeStubFileIfChanged(join(gitDir, "config"), config);
  return stubDir;
}

// Keep the optional checkout alias and branch when round-tripping a project.
type ProjectFields = { localPath?: string; defaultBranch?: string };
type StoredProject = CloudProjectRecord & ProjectFields;

interface PersistedCloudProjects {
  version: typeof STORE_VERSION;
  projects: StoredProject[];
}

function cleanName(value: unknown): string {
  if (typeof value !== "string" || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error("无效的项目名称 / Invalid cloud project name");
  }
  const name = value.trim();
  if (!name || name.length > 120) {
    throw new Error("项目名称不能为空且不能超过 120 个字符 / Project name must be 1-120 characters");
  }
  return name;
}

function cleanOptionalSetting(value: unknown, valid: (value: string) => boolean, message: string): string | undefined {
  if (value == null) return undefined;
  if (typeof value !== "string" || /\p{Cc}/u.test(value)) throw new Error(message);
  const trimmed = value.trim();
  if (trimmed && !valid(trimmed)) throw new Error(message);
  return trimmed || undefined;
}

function cleanOptionalDirectory(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error("无效的本地目录路径 / Invalid local directory");
  }
  const dir = value.trim();
  if (!dir) return undefined;
  if (!isAbsolute(dir) || dir.length > 4_096) {
    throw new Error("本地目录必须为绝对路径 / Local directory must be an absolute path");
  }
  return dir;
}

function makeProjectId(repo: string): string {
  const slug = repo.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 48);
  return `cp_${slug || "project"}_${randomBytes(4).toString("hex")}`;
}

function validatePersistedRecord(raw: unknown): StoredProject | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const item = raw as Record<string, unknown>;
  if (!isValidCloudProjectId(item.id)) return undefined;
  const repo = normalizeGitHubRepo(item.repo);
  if (!repo) return undefined;
  if (typeof item.name !== "string" || !item.name.trim() || item.name.length > 120 || /[\u0000-\u001f\u007f]/u.test(item.name)) {
    return undefined;
  }
  const codexEnvId = item.codexEnvId === undefined ? undefined : (isValidCloudEnvId(item.codexEnvId) ? item.codexEnvId : undefined);
  const agyProject = item.agyProject === undefined ? undefined : (isValidCloudProject(item.agyProject) ? item.agyProject : undefined);
  const directory = (path: unknown) => typeof path === "string" && isAbsolute(path) && !/\p{Cc}/u.test(path) ? path : undefined;
  const localDirectory = directory(item.localDirectory);
  const localPath = directory(item.localPath);
  const defaultBranch = typeof item.defaultBranch === "string" && !/\p{Cc}/u.test(item.defaultBranch)
    ? item.defaultBranch.trim() : undefined;
  const createdAt = typeof item.createdAt === "string" && item.createdAt ? item.createdAt : new Date(0).toISOString();
  const updatedAt = typeof item.updatedAt === "string" && item.updatedAt ? item.updatedAt : createdAt;
  return {
    id: item.id,
    name: item.name.trim(),
    repo,
    ...(codexEnvId ? { codexEnvId } : {}),
    ...(agyProject ? { agyProject } : {}),
    ...(localDirectory ? { localDirectory } : {}),
    ...(localPath ? { localPath } : {}),
    ...(defaultBranch ? { defaultBranch } : {}),
    createdAt,
    updatedAt,
  };
}

export class CloudProjectStore {
  readonly filePath: string;
  readonly stubsDirectory: string;
  private readonly now: () => number;
  private projects: StoredProject[] | undefined;
  private queue: Promise<void> = Promise.resolve();

  constructor({ dataDirectory, now }: { dataDirectory: string; now?: () => number }) {
    this.filePath = join(dataDirectory, "cloud-projects.json");
    this.stubsDirectory = join(dataDirectory, "cloud-repo-stubs");
    this.now = now ?? Date.now;
  }

  ensureRepoStub(repo: string): Promise<string> {
    return ensureCloudRepoStub(this.stubsDirectory, repo);
  }

  list(): Promise<StoredProject[]> {
    return this.exclusive(async () => {
      await this.ensureLoaded();
      return this.projects!.map((item) => ({ ...item }));
    });
  }

  get(id: string): Promise<StoredProject | undefined> {
    return this.exclusive(async () => {
      if (!isValidCloudProjectId(id)) return undefined;
      await this.ensureLoaded();
      const found = this.projects!.find((item) => item.id === id);
      return found ? { ...found } : undefined;
    });
  }

  save(raw: unknown): Promise<StoredProject> {
    return this.exclusive(async () => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error("无效的云端项目输入 / Invalid cloud project payload");
      }
      const input = raw as Partial<SaveCloudProjectInput> & ProjectFields;
      const repo = normalizeGitHubRepo(input.repo);
      if (!repo) {
        throw new Error("请输入有效的 GitHub 仓库（如 owner/repo 或完整链接）/ Enter a valid GitHub repository (owner/repo)");
      }
      await this.ensureLoaded();
      const next = this.projects!.slice();
      const editing = input.id !== undefined && input.id !== "";
      const repoKey = repo.toLowerCase();
      const sameRepo = (item: StoredProject) => item.repo.toLowerCase() === repoKey;
      let index: number;
      if (editing) {
        if (!isValidCloudProjectId(input.id)) throw new Error("无效的云端项目 ID / Invalid cloud projectId");
        index = next.findIndex((item) => item.id === input.id);
        if (index < 0) throw new Error("Cloud project not found");
        if (next.some((item) => item.id !== input.id && sameRepo(item))) {
          throw new Error("A cloud project for this repository already exists");
        }
      } else {
        index = next.findIndex(sameRepo);
      }
      const existing = index >= 0 ? next[index] : undefined;
      // A second create may have been queued before the first one finished saving.
      // Only an edit replaces the whole set of optional settings.
      const defaults = editing ? undefined : existing;
      const name = input.name?.trim() ? cleanName(input.name) : defaults?.name ?? repo.split("/")[1];
      const codexEnvId = cleanOptionalSetting(input.codexEnvId ?? defaults?.codexEnvId, isValidCloudEnvId,
        "无效的 Codex 云端环境 ID / Invalid Codex cloud envId");
      const agyProject = cleanOptionalSetting(input.agyProject ?? defaults?.agyProject, isValidCloudProject,
        "无效的 AGY 云端项目名称 / Invalid AGY cloud project");
      const useSavedPath = input.localDirectory == null && input.localPath == null;
      const localDirectory = useSavedPath ? defaults?.localDirectory : cleanOptionalDirectory(input.localDirectory);
      const localPath = useSavedPath ? defaults?.localPath : cleanOptionalDirectory(input.localPath);
      const branch = input.defaultBranch ?? defaults?.defaultBranch;
      if (branch !== undefined && (typeof branch !== "string" || /\p{Cc}/u.test(branch))) {
        throw new Error("Invalid default branch");
      }
      const defaultBranch = branch?.trim();

      if (index === -1 && next.length >= MAX_CLOUD_PROJECTS) {
        throw new Error(`云端项目数量已达上限（${MAX_CLOUD_PROJECTS}） / Cloud project limit reached`);
      }

      const timestamp = new Date(this.now()).toISOString();
      const saved: StoredProject = {
        id: existing?.id ?? makeProjectId(repo),
        name,
        repo,
        ...(codexEnvId ? { codexEnvId } : {}),
        ...(agyProject ? { agyProject } : {}),
        ...(localDirectory ? { localDirectory } : {}),
        ...(localPath ? { localPath } : {}),
        ...(defaultBranch ? { defaultBranch } : {}),
        createdAt: existing?.createdAt ?? timestamp,
        updatedAt: timestamp,
      };
      if (index >= 0) next[index] = saved;
      else next.push(saved);

      await this.persist(next);
      this.projects = next;
      return { ...saved };
    });
  }

  remove(id: string): Promise<boolean> {
    return this.exclusive(async () => {
      if (!isValidCloudProjectId(id)) return false;
      await this.ensureLoaded();
      const next = this.projects!.filter((item) => item.id !== id);
      if (next.length === this.projects!.length) return false;
      await this.persist(next);
      this.projects = next;
      return true;
    });
  }

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.projects !== undefined) return;
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.projects = [];
        return;
      }
      throw error;
    }
    const parsed = JSON.parse(raw) as Partial<PersistedCloudProjects>;
    const list = Array.isArray(parsed?.projects) ? parsed.projects : [];
    const seen = new Set<string>();
    this.projects = list
      .map(validatePersistedRecord)
      .filter((item): item is StoredProject => Boolean(item && !seen.has(item.id) && (seen.add(item.id), true)));
  }

  private async persist(projects: StoredProject[]): Promise<void> {
    const payload: PersistedCloudProjects = { version: STORE_VERSION, projects };
    const tmp = `${this.filePath}.${randomUUID()}.tmp`;
    await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
    try {
      await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, { flag: "wx", mode: 0o600 });
      await rename(tmp, this.filePath);
    } catch (error) {
      await unlink(tmp).catch(() => undefined);
      throw error;
    }
  }
}
