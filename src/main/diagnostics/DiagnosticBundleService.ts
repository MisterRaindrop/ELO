import { execFile } from "node:child_process";
import { stripVTControlCharacters } from "node:util";
import { constants as fsConstants } from "node:fs";
import { access, open, readdir, stat, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { homedir, release } from "node:os";
import { delimiter, extname, join, resolve } from "node:path";
import { version } from "../../../package.json";
import { daemonRuntimeDirFor } from "../../daemon/daemon-paths";
import { redactSecretLines } from "../../shared/bot-text-scan";
import { LanguageStore } from "../application/language-store";
import { findProjectContract, loadProjectContract } from "../project-contract/ProjectContractLoader";

type Environment = Readonly<NodeJS.ProcessEnv>;
type ContractStatus = "missing" | "valid" | "invalid";
type SandboxStatus = {
  tool: "sandbox-exec" | "bwrap" | null;
  status: "available" | "missing" | "unusable" | "unsupported";
};
type LogStatus = "included" | "missing" | "unreadable" | "too-large";

export interface DiagnosticBundle {
  version: 1;
  environment: {
    elo: string;
    electron: string | null;
    node: string;
    os: string;
    osRelease: string;
    arch: string;
    language: "en" | "zh-CN";
  };
  sandbox: SandboxStatus;
  projectContract: ContractStatus;
  log: { status: LogStatus; tail: string[] };
}

export interface DiagnosticOptions {
  cwd?: string;
  env?: Environment;
  dataDirectory?: string;
  language?: "en" | "zh-CN";
  /** Use an application log selected by the caller. Terminal transcripts are excluded. */
  logFile?: string;
}

const LOG_BYTES = 1024 * 1024;
const LOG_LINES = 100;
const REDACTED = "[redacted]";
const agentNames = ["codex", "claude", "gemini", "opencode"] as const;
const sensitiveEnv = /token|password|passwd|passphrase|credential|secret|auth|cookie|(?:^|_)(?:key|pat|jwt|psk|pin)(?:_|$)|(?:api|access|private|deploy|client)[_-]?key/iu;

function replaceAllLiteral(source: string, value: string, replacement: string, ignoreCase = false): string {
  const escaped = value.replace(/[.*+?^\${}()|[\]\\]/gu, "\\$&");
  return source.replace(new RegExp(escaped, ignoreCase ? "giu" : "gu"), () => replacement);
}

function scrubAddresses(source: string): string {
  return source.replace(
    /(?<![\w:])(?:[0-9a-f]{0,4}:){2,}[0-9a-f:.]*(?:%[a-z\d_.-]+)?/giu,
    (match) => {
      // Trailing punctuation may be part of a log sentence, while a scope is part of the address.
      const address = match.replace(/\.+$/u, "");
      return isIP(address) === 6 ? `[ip]${match.slice(address.length)}` : match;
    },
  ).replace(
    /(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?![\w]|\.\d)/gu,
    (match) => isIP(match) === 4 ? "[ip]" : match,
  );
}

/** Apply the shared secret policy, plus diagnostic-specific removal of known values and identifiers. */
export function redactDiagnosticText(
  source: string, env: Environment = process.env, home = homedir(), contractReferences: ReadonlySet<string> = new Set(),
): string {
  let text = stripVTControlCharacters(source)
    .replace(/\r\n?/gu, "\n")
    .replace(/\t/gu, " ")
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/gu, "");
  text = redactSecretLines(text, REDACTED);

  const values = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (!value || (!sensitiveEnv.test(name) && !contractReferences.has(name))) continue;
    values.add(value);
    values.add(JSON.stringify(value).slice(1, -1));
    values.add(encodeURIComponent(value));
    // Redact the constituent lines if a multiline value was logged in pieces.
    for (const line of value.split(/\r?\n/u)) if (line.trim()) values.add(line);
  }
  for (const value of [...values].sort((a, b) => b.length - a.length)) {
    text = replaceAllLiteral(text, value, REDACTED);
  }

  for (const root of new Set([home, env.HOME, env.USERPROFILE])) {
    if (!root || root.length <= 1 || /^[A-Z]:[\\/]?$/iu.test(root)) continue;
    const slash = root.replaceAll("\\", "/");
    const backslash = slash.replaceAll("/", "\\");
    const paths = [slash, backslash, backslash.replaceAll("\\", "\\\\"), encodeURI(slash), encodeURIComponent(slash)];
    for (const path of new Set(paths.sort((a, b) => b.length - a.length))) {
      text = replaceAllLiteral(text, path, "~", true);
    }
  }
  return scrubAddresses(text);
}

function defaultDataDirectory(env: Environment): string {
  const home = homedir();
  if (process.platform === "darwin") return join(home, "Library", "Application Support", "moshi-hub");
  if (process.platform === "win32") return join(env.APPDATA || join(home, "AppData", "Roaming"), "moshi-hub");
  return join(env.XDG_CONFIG_HOME || join(home, ".config"), "moshi-hub");
}

async function findExecutable(name: string, env: Environment): Promise<string | undefined> {
  const path = Object.entries(env).find(([key]) => process.platform === "win32" ? key.toUpperCase() === "PATH" : key === "PATH")?.[1];
  const extensions = process.platform === "win32"
    ? (env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter((ext) => /^\.[a-z0-9]+$/iu.test(ext))
    : [""];
  for (const dir of (path ?? "").split(delimiter).filter(Boolean)) {
    for (const ext of extensions) {
      const file = resolve(dir.replace(/^"|"$/gu, ""), name + ext);
      try {
        if (!(await stat(file)).isFile()) continue;
        await access(file, fsConstants.X_OK);
        return file;
      } catch {
        // Try the next PATH entry.
      }
    }
  }
  return undefined;
}

async function probeSandbox(env: Environment): Promise<SandboxStatus> {
  const tool = process.platform === "darwin" ? "sandbox-exec" : process.platform === "linux" ? "bwrap" : null;
  if (!tool) return { tool, status: "unsupported" };
  const executable = await findExecutable(tool, env);
  if (!executable) return { tool, status: "missing" };
  const args = tool === "sandbox-exec"
    ? ["-p", "(version 1) (allow default)", "/usr/bin/true"]
    : ["--unshare-user", "--ro-bind", "/", "/", "--", "/bin/true"];
  const available = await new Promise<boolean>((done) => {
    execFile(executable, args, { env: { ...env }, timeout: 2_000, maxBuffer: 8192, windowsHide: true }, (error) => done(!error));
  });
  return { tool, status: available ? "available" : "unusable" };
}

async function inspectProjectContract(cwd: string): Promise<{ status: ContractStatus; references: Set<string> }> {
  const references = new Set<string>();
  try {
    const path = await findProjectContract(cwd);
    if (!path) return { status: "missing", references };
    const contract = await loadProjectContract(path);
    for (const match of JSON.stringify(contract.mcp ?? {}).matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/gu)) {
      references.add(match[1]);
    }
    return { status: "valid", references };
  } catch {
    // Validation may mention project-specific names and paths. Export only its status.
    return { status: "invalid", references };
  }
}

export async function checkDiagnosticPrerequisites(options: DiagnosticOptions = {}) {
  const { cwd = process.cwd(), env = process.env } = options;
  const [git, sandbox, projectContract, ...agents] = await Promise.all([
    findExecutable("git", env),
    probeSandbox(env),
    inspectProjectContract(cwd),
    ...agentNames.map((name) => findExecutable(name, env)),
  ] as const);
  return {
    node: { version: process.versions.node, supported: Number(process.versions.node.split(".")[0]) >= 24 },
    git: Boolean(git),
    agents: Object.fromEntries(agentNames.map((name, index) => [name, Boolean(agents[index])])),
    sandbox,
    projectContract: projectContract.status,
  };
}

async function latestDaemonLog(dataDirectory: string): Promise<string | undefined> {
  const directory = daemonRuntimeDirFor(dataDirectory);
  const entries = await readdir(directory, { withFileTypes: true });
  const logs = await Promise.all(entries
    .filter((entry) => entry.isFile() && /^moshi-v\d+-[\w.+-]+\.log$/u.test(entry.name))
    .map(async (entry) => {
      const path = join(directory, entry.name);
      const info = await stat(path).catch(() => undefined);
      return { path, modified: info?.mtimeMs ?? 0 };
    }));
  logs.sort((a, b) => b.modified - a.modified || (a.path < b.path ? -1 : 1));
  return logs[0]?.path;
}

async function collectLog(
  dataDirectory: string, logFile: string | undefined, env: Environment, references: ReadonlySet<string>,
): Promise<DiagnosticBundle["log"]> {
  try {
    const path = logFile ?? await latestDaemonLog(dataDirectory);
    if (!path) return { status: "missing", tail: [] };
    const file = await open(path, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | fsConstants.O_NOFOLLOW);
    try {
      const info = await file.stat();
      if (!info.isFile()) return { status: "unreadable", tail: [] };
      // Read from the beginning to avoid attaching the unlabeled end of a key block.
      if (info.size > LOG_BYTES) return { status: "too-large", tail: [] };
      const buffer = Buffer.alloc(info.size);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length, null);
        if (!bytesRead) break;
        length += bytesRead;
      }
      const text = redactDiagnosticText(buffer.subarray(0, length).toString("utf8"), env, homedir(), references);
      return { status: "included", tail: text.trimEnd().split("\n").filter(Boolean).slice(-LOG_LINES) };
    } finally {
      await file.close();
    }
  } catch (error) {
    return { status: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable", tail: [] };
  }
}

export async function collectDiagnosticBundle(options: DiagnosticOptions = {}): Promise<DiagnosticBundle> {
  const { cwd = process.cwd(), env = process.env, dataDirectory = defaultDataDirectory(env) } = options;
  const contract = inspectProjectContract(cwd);
  const [sandbox, projectContract, log] = await Promise.all([
    probeSandbox(env), contract,
    contract.then(({ references }) => collectLog(dataDirectory, options.logFile, env, references)),
  ]);
  return {
    version: 1,
    environment: {
      elo: version,
      electron: process.versions.electron ?? null,
      node: process.versions.node,
      os: process.platform,
      osRelease: release(),
      arch: process.arch,
      language: options.language ?? new LanguageStore(dataDirectory).load(Intl.DateTimeFormat().resolvedOptions().locale),
    },
    sandbox,
    projectContract: projectContract.status,
    log,
  };
}

export function formatDiagnosticBundle(bundle: DiagnosticBundle, format: "json" | "markdown"): string {
  if (format === "json") return `${JSON.stringify(bundle, null, 2)}\n`;
  const env = bundle.environment;
  return [
    "# ELO diagnostics",
    "",
    `- ELO ${env.elo}`,
    `- Electron ${env.electron ?? "unavailable"}`,
    `- Node ${env.node}`,
    `- OS ${env.os} ${env.osRelease} (${env.arch})`,
    `- Language ${env.language}`,
    `- Sandbox ${bundle.sandbox.status}${bundle.sandbox.tool ? ` (${bundle.sandbox.tool})` : ""}`,
    `- elo.yaml ${bundle.projectContract}`,
    "",
    "## Recent application log",
    "",
    `Status: ${bundle.log.status}`,
    "",
    ...bundle.log.tail.map((line) => `    ${line}`),
    "",
  ].join("\n");
}

/** Export a private file without overwriting an earlier report or following a destination link. */
export async function exportDiagnosticBundle(bundle: DiagnosticBundle, path: string): Promise<void> {
  const format = extname(path).toLowerCase() === ".json" ? "json" : "markdown";
  await writeFile(path, formatDiagnosticBundle(bundle, format), { encoding: "utf8", mode: 0o600, flag: "wx" });
}
