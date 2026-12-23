import { constants } from "node:fs";
import { lstat, open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { HostRecord } from "../../shared/contracts";
import { coreHostId } from "../../shared/execution-contracts";
import { shellQuotePath } from "../../shared/provider-accounts";
import { isLocalHost } from "../../shared/session-keeper";
import { currentLocalUser } from "../local-user";
import type { RemoteCommandRunner } from "../remote";
import { HostCommandRunner, outputExcerpt } from "../workbench/git-actions/host-command";

export interface ProjectScriptItem {
  id: string;
  name: string;
  command: string;
  source: "package.json" | "Makefile" | "workflow";
  description?: string;
}

export interface ProjectScriptsResponse {
  directory: string;
  packageManager: "pnpm" | "yarn" | "bun" | "npm" | null;
  scripts: ProjectScriptItem[];
}

interface MobileProjectScriptsOptions {
  runner: RemoteCommandRunner;
  findHost: (id: string) => HostRecord | undefined;
}

interface ProjectFiles {
  manifest?: string;
  makefile?: string;
  lockfile?: string;
  workflows: Array<{ file: string; content?: string }>;
}

const MAX_SCRIPTS = 50;
const MANIFEST_BYTES = 128 * 1024;
const WORKFLOW_BYTES = 8 * 1024;
const WORKFLOW_DIRECTORY = ".moshi/workflows";
const WORKFLOW_PREFIX = `./${WORKFLOW_DIRECTORY}/`;
const lockfiles = new Map<string, NonNullable<ProjectScriptsResponse["packageManager"]>>([
  ["pnpm-lock.yaml", "pnpm"], ["yarn.lock", "yarn"], ["bun.lockb", "bun"], ["bun.lock", "bun"], ["package-lock.json", "npm"],
]);

// The existing host runner changes directory using a quoted argv argument. Metadata is bounded
// on the host and encoded in NUL-separated pairs so file contents cannot become new records.
const readRemoteProject = String.raw`
export LC_ALL=C
manifest_limit=$1; workflow_limit=$2; max_workflows=$3; shift 3
regular() { [ -f "$1" ] && [ ! -L "$1" ]; }
emit_file() {
  printf '%s\0' "$1"
  head -c "$(( $2 + 1 ))" "$1" | base64 | tr -d '\r\n'
  printf '\0'
}
for file do
  if regular "$file"; then printf 'lockfile\0%s\0' "$file"; break; fi
done
for file in package.json Makefile; do
  if regular "$file" && [ -r "$file" ]; then emit_file "$file" "$manifest_limit"; fi
done
if [ -d .moshi ] && [ ! -L .moshi ] && [ -d .moshi/workflows ] && [ ! -L .moshi/workflows ]; then
  count=0
  for file in ./.moshi/workflows/*; do
    case "$file" in *.json|*.sh) ;; *) continue ;; esac
    if ! regular "$file"; then continue; fi
    case "$file" in
      *.json) if [ ! -r "$file" ]; then continue; fi; emit_file "$file" "$workflow_limit" ;;
      *.sh) printf '%s\0\0' "$file" ;;
    esac
    count=$((count + 1))
    if [ "$count" -ge "$max_workflows" ]; then break; fi
  done
fi
`;

function missingFile(error: unknown): boolean {
  const { code } = error as NodeJS.ErrnoException;
  return code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP" || code === "EACCES";
}

async function entry(path: string) {
  try { return await lstat(path); }
  catch (error) { if (!missingFile(error)) throw error; }
}

async function readProjectFile(path: string, limit: number): Promise<string | undefined> {
  if (!(await entry(path))?.isFile()) return undefined;
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > limit) return undefined;
      const buffer = Buffer.alloc(limit + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, null);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset <= limit) return buffer.toString("utf8", 0, offset);
    } finally {
      await file.close();
    }
  } catch (error) { if (!missingFile(error)) throw error; }
}

function workflowFile(file: string): boolean {
  return !file.startsWith(".") && !/[\/\x00-\x1f\x7f]/u.test(file) && /\.(json|sh)$/u.test(file);
}

async function readLocalWorkflows(directory: string): Promise<ProjectFiles["workflows"]> {
  const root = join(directory, WORKFLOW_DIRECTORY);
  if (!(await entry(join(directory, ".moshi")))?.isDirectory() || !(await entry(root))?.isDirectory()) return [];
  const entries = await readdir(root, { withFileTypes: true }).catch((error: unknown) => {
    if (missingFile(error)) return [];
    throw error;
  });
  const files = entries.filter((item) => item.isFile() && workflowFile(item.name)).map(({ name }) => name).sort();
  return Promise.all(files.slice(0, MAX_SCRIPTS).map(async (file) => ({ file,
    content: file.endsWith(".json") ? await readProjectFile(join(root, file), WORKFLOW_BYTES) : undefined,
  })));
}

async function readLocalProject(directory: string): Promise<ProjectFiles> {
  if (!(await stat(directory)).isDirectory()) throw new Error("Invalid project scripts directory");
  const [manifest, makefile, workflows, availableLocks] = await Promise.all([
    readProjectFile(join(directory, "package.json"), MANIFEST_BYTES),
    readProjectFile(join(directory, "Makefile"), MANIFEST_BYTES),
    readLocalWorkflows(directory),
    Promise.all([...lockfiles].map(async ([file]) => (await entry(join(directory, file)))?.isFile() ? file : undefined)),
  ]);
  return { manifest, makefile, workflows, lockfile: availableLocks.find(Boolean) };
}

function decodeContent(data: string, limit: number): string | undefined {
  const bytes = Buffer.from(data, "base64");
  if (bytes.length <= limit) return bytes.toString("utf8");
}

function parseRemoteProject(output: string): ProjectFiles {
  if (!output) return { workflows: [] };
  const records = output.split("\0");
  if (records.pop() !== "" || records.length % 2) throw new Error("Invalid project scripts output");
  const files: ProjectFiles = { workflows: [] };
  for (let index = 0; index < records.length; index += 2) {
    const [file, data] = [records[index], records[index + 1]];
    if (file === "lockfile") files.lockfile = data;
    else if (file === "package.json") files.manifest = decodeContent(data, MANIFEST_BYTES);
    else if (file === "Makefile") files.makefile = decodeContent(data, MANIFEST_BYTES);
    else if (file.startsWith(WORKFLOW_PREFIX)) {
      const name = file.slice(WORKFLOW_PREFIX.length);
      if (workflowFile(name)) files.workflows.push({ file: name, content: decodeContent(data, WORKFLOW_BYTES) });
    }
  }
  return files;
}

function jsonObject(text?: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text?.replace(/^\uFEFF/u, "") ?? "");
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch { /* An invalid manifest does not affect scripts from other files. */ }
}

function packageManagerFor(lockfile: string | undefined, declaration: unknown): ProjectScriptsResponse["packageManager"] {
  const fromLockfile = lockfile && lockfiles.get(lockfile);
  if (fromLockfile) return fromLockfile;
  const manager = typeof declaration === "string" ? /^(pnpm|yarn|bun|npm)@[^\s]+$/u.exec(declaration)?.[1] : undefined;
  return manager === "pnpm" || manager === "yarn" || manager === "bun" || manager === "npm" ? manager : null;
}

function makeTargets(makefile: string): Set<string> {
  const targets = new Set<string>();
  let defineDepth = 0;
  for (const line of makefile.replace(/\\\r?\n/gu, " ").split(/\r?\n/u)) {
    if (/^\s*(?:(?:override|export|private)\s+)*define\s/u.test(line) && !line.startsWith("\t")) defineDepth++;
    if (defineDepth > 0) {
      if (/^[ ]*endef(?:\s|$)/u.test(line)) defineDepth--;
      continue;
    }
    const rule = /^([A-Za-z0-9][A-Za-z0-9_.-]*(?:[ \t]+[A-Za-z0-9][A-Za-z0-9_.-]*)*)[ \t]*:{1,2}(?![:=])/u.exec(line);
    if (rule) for (const name of rule[1].split(/[ \t]+/u)) targets.add(name);
    if (targets.size >= MAX_SCRIPTS) break;
  }
  return targets;
}

function discoverScripts(files: ProjectFiles, directory: string): ProjectScriptsResponse {
  const manifest = jsonObject(files.manifest);
  const packageManager = packageManagerFor(files.lockfile, manifest?.packageManager);
  const scripts: ProjectScriptItem[] = [];
  if (manifest?.scripts && typeof manifest.scripts === "object" && !Array.isArray(manifest.scripts)) {
    for (const [name, description] of Object.entries(manifest.scripts)) {
      if (!name || /^[\s-]/u.test(name) || /[\x00-\x1f\x7f]/u.test(name) || typeof description !== "string" || !description.trim()) continue;
      scripts.push({ id: `package.json:${name}`, name, command: `${packageManager ?? "npm"} run ${shellQuotePath(name)}`, source: "package.json", description });
      if (scripts.length === MAX_SCRIPTS) return { directory, packageManager, scripts };
    }
  }
  for (const name of makeTargets(files.makefile ?? "")) {
    scripts.push({ id: `Makefile:${name}`, name, command: `make -f Makefile ${name}`, source: "Makefile" });
    if (scripts.length === MAX_SCRIPTS) return { directory, packageManager, scripts };
  }
  for (const { file, content } of files.workflows) {
    const id = `workflow:${file}`;
    const name = file.slice(0, file.lastIndexOf("."));
    if (file.endsWith(".sh")) {
      scripts.push({ id, name, command: `bash ${shellQuotePath(WORKFLOW_PREFIX + file)}`, source: "workflow" });
    } else {
      const workflow = jsonObject(content);
      if (typeof workflow?.command !== "string" || !workflow.command.trim() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(workflow.command)) continue;
      scripts.push({ id, name: typeof workflow.name === "string" ? workflow.name.trim() || name : name,
        command: workflow.command, source: "workflow",
        ...(typeof workflow.description === "string" ? { description: workflow.description } : {}),
      });
    }
    if (scripts.length === MAX_SCRIPTS) break;
  }
  return { directory, packageManager, scripts };
}

export class MobileProjectScripts {
  private readonly commands: HostCommandRunner;

  constructor(private readonly options: MobileProjectScriptsOptions) {
    this.commands = new HostCommandRunner(options.runner);
  }

  async list(value: unknown): Promise<ProjectScriptsResponse> {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid project scripts request");
    const { hostId, directory } = value as Record<string, unknown>;
    if (typeof hostId !== "string" || !hostId.trim() || Buffer.byteLength(hostId) > 256 || hostId.includes("\0")) throw new Error("Invalid host ID");
    if (typeof directory !== "string" || !directory.startsWith("/") || Buffer.byteLength(directory) > 4096 || /[\x00-\x1f\x7f-\x9f]/u.test(directory)) {
      throw new Error("Invalid project scripts directory");
    }
    const host = this.options.findHost(hostId);
    if (!host) throw new Error("Project scripts host not found. Refresh the host list.");
    const local = host.id === coreHostId || isLocalHost(host, currentLocalUser());
    const files = local ? await readLocalProject(directory) : await this.readRemote(host, directory);
    return discoverScripts(files, directory);
  }

  private async readRemote(host: HostRecord, directory: string): Promise<ProjectFiles> {
    const result = await this.commands.run(host, { cwd: directory, timeoutMs: 5_000, outputLimitBytes: 1024 * 1024,
      argv: ["sh", "-c", readRemoteProject, "moshi-project-scripts", String(MANIFEST_BYTES), String(WORKFLOW_BYTES), String(MAX_SCRIPTS), ...lockfiles.keys()],
    });
    if (result.exitCode || result.truncated) throw new Error(`Project scripts discovery failed. ${outputExcerpt(result) || "Incomplete host output"}`);
    return parseRemoteProject(result.stdout);
  }
}
