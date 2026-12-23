// Offline GitLab CLI discovery: detects whether `glab` is installed (`glab --version`), reads
// `glab`'s local `config.yml` hosts section, and retrieves keyring-backed tokens/OAuth metadata
// strictly offline via `glab config get <key> --host <host>` (plus `GITLAB_TOKEN` / `GITLAB_ACCESS_TOKEN`
// env fallback).
//
// IMPORTANT: This module intentionally NEVER executes any network-calling `glab` subcommand
// (`glab auth status`, `glab api`, etc.). ALL GitLab HTTP requests — including `/user` token
// verification and MR API calls — go through GitLabClient's controlled
// `fetch(..., { redirect: "error" })` so redirects are never followed and credentials can never
// leak cross-origin or downgrade to HTTP.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { HostRecord } from "../../shared/contracts";
import { normalizeGitLabBaseUrl } from "../../shared/bot-connectors";
import { redactSecrets, type HostCommandOptions, type HostCommandResult } from "../workbench/git-actions/host-command";

export type GitLabAuthCredential = {
  token: string;
  kind: "private-token" | "bearer";
};

export type GitLabDiscoveredHost = {
  host: string;
  baseUrl: string;
  /** Web base URL (`https://<host>[/<subfolder>]`), tracked separately when `api_host` differs from `host`. */
  webBaseUrl?: string;
  user: string | null;
  source: "glab" | "env";
  credential: GitLabAuthCredential;
};

export type GitLabDiscoveryResult = {
  glabAvailable: boolean;
  hosts: GitLabDiscoveredHost[];
  error: string | null;
};

export type ParsedGlabConfigHost = {
  host: string;
  baseUrl: string;
  webBaseUrl: string;
  apiHost: string;
  subfolder: string | null;
  token: string | null;
  isOAuth2: boolean | null;
  user: string | null;
};

/** Environment assignments: glab never prompts, checks updates, logs HTTP debug, or prints colours. */
const GLAB_ENV_ASSIGNMENTS = ["NO_PROMPT=1", "GLAB_CHECK_UPDATE=false", "NO_COLOR=1", "CLICOLOR=0", "DEBUG=0"] as const;

/** Default `env` prefix with `-u` flags before `KEY=VAL` assignments (required by BSD/macOS `env`). */
export const GLAB_ENV = [
  "env",
  "-u", "GLAB_DEBUG_HTTP",
  "-u", "GITLAB_HOST",
  "-u", "GITLAB_TOKEN",
  "-u", "GITLAB_ACCESS_TOKEN",
  "-u", "OAUTH_TOKEN",
  ...GLAB_ENV_ASSIGNMENTS,
] as const;

export interface GitLabCliOptions {
  commands: { run(host: HostRecord, options: HostCommandOptions): Promise<HostCommandResult> };
  /** This Mac, where glab and its config/keyring live. */
  host(): Promise<HostRecord | undefined> | HostRecord | undefined;
  /** Optional override for reading `glab`'s `config.yml` (used by unit tests). */
  readConfigFile?: () => Promise<string | null>;
  /** Optional environment override (used by unit tests). */
  env?: NodeJS.ProcessEnv;
}

/** The argv that runs `glab args…` with sanitized non-interactive environment. */
export function glabArgv(args: readonly string[]): string[] {
  return [...GLAB_ENV, "glab", ...args];
}

function normalizeHost(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Never silently upgrade http:// or other non-https schemes to https://.
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed) && !/^https:\/\//iu.test(trimmed)) return null;
  const cleaned = trimmed.toLowerCase().replace(/^https:\/\//iu, "").replace(/\/+$/u, "");
  return /^[a-z0-9][a-z0-9.-]*(?::\d{1,5})?$/u.test(cleaned) ? cleaned : null;
}

function parseTokenCandidate(raw: string): string | null {
  const value = raw.trim();
  if (!value || value.length > 500 || /\s/u.test(value)) return null;
  if (/^\*+$/u.test(value) || /\*{3,}/u.test(value)) return null;
  if (/^(?:invalid|expired|revoked|missing|none|null|<nil>)$/iu.test(value)) return null;
  return value;
}

function stripYamlCommentOutsideQuotes(line: string): string {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quote === '"') {
      if (ch === "\\" && i + 1 < line.length) {
        i += 1;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'" && line[i + 1] === "'") {
        i += 1;
        continue;
      }
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/u.test(line[i - 1]!))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith('"')) {
    let out = "";
    for (let i = 1; i < trimmed.length; i += 1) {
      const ch = trimmed[i]!;
      if (ch === "\\" && i + 1 < trimmed.length) {
        const next = trimmed[i + 1]!;
        if (next === "n") out += "\n";
        else if (next === "r") out += "\r";
        else if (next === "t") out += "\t";
        else out += next;
        i += 1;
        continue;
      }
      if (ch === '"') return out;
      out += ch;
    }
    return out;
  }
  if (trimmed.startsWith("'")) {
    let out = "";
    for (let i = 1; i < trimmed.length; i += 1) {
      const ch = trimmed[i]!;
      if (ch === "'" && trimmed[i + 1] === "'") {
        out += "'";
        i += 1;
        continue;
      }
      if (ch === "'") return out;
      out += ch;
    }
    return out;
  }
  if (/^(?:~|null)$/iu.test(trimmed)) return "";
  return trimmed;
}

function parseYamlHostKey(content: string): string | null {
  const stripped = stripYamlCommentOutsideQuotes(content).trim();
  if (!stripped) return null;
  // Quoted key: "gitlab.internal:8443": or 'gitlab.com': {}
  if (stripped.startsWith('"') || stripped.startsWith("'")) {
    const quote = stripped[0]!;
    let end = -1;
    for (let i = 1; i < stripped.length; i += 1) {
      const ch = stripped[i]!;
      if (quote === '"' && ch === "\\" && i + 1 < stripped.length) {
        i += 1;
        continue;
      }
      if (quote === "'" && ch === "'" && stripped[i + 1] === "'") {
        i += 1;
        continue;
      }
      if (ch === quote) {
        end = i;
        break;
      }
    }
    if (end === -1) return null;
    const after = stripped.slice(end + 1).trim();
    if (!/^:(?:\s*\{\})?$/u.test(after)) return null;
    return unquoteYamlScalar(stripped.slice(0, end + 1));
  }
  // Unquoted host key may contain `:port` before the trailing mapping colon (e.g. `gitlab.internal:8443:`).
  const match = /^(.+?):\s*(?:\{\})?$/u.exec(stripped);
  if (!match) return null;
  return match[1]!.trim();
}

function parseYamlProperty(content: string): { key: string; value: string } | null {
  const stripped = stripYamlCommentOutsideQuotes(content).trim();
  if (!stripped) return null;
  const match = /^([a-z0-9_-]+)\s*:(?:\s+(.*))?$/iu.exec(stripped);
  if (!match) return null;
  return {
    key: match[1]!.toLowerCase(),
    value: unquoteYamlScalar(match[2] ?? ""),
  };
}

type RawHostEntry = {
  host: string;
  props: Map<string, string>;
};

function parseGlabConfigInternal(yaml: string): { hosts: ParsedGlabConfigHost[]; rejectedHosts: Set<string> } {
  const rawEntries: RawHostEntry[] = [];
  let inHosts = false;
  let hostIndent: number | null = null;
  let propIndent: number | null = null;
  let current: RawHostEntry | null = null;

  for (const rawLine of yaml.split("\n")) {
    const line = rawLine.replace(/\r$/u, "");
    const withoutComment = stripYamlCommentOutsideQuotes(line);
    if (!withoutComment.trim()) continue;

    const indentMatch = /^( *)/u.exec(line);
    const indent = indentMatch ? indentMatch[1]!.length : 0;
    const content = line.slice(indent);

    if (!inHosts) {
      if (indent === 0 && /^hosts\s*:\s*(?:\{\})?$/u.test(withoutComment.trim())) {
        if (/\{\}\s*$/u.test(withoutComment.trim())) {
          // Empty inline map `hosts: {}`
          continue;
        }
        inHosts = true;
        hostIndent = null;
        propIndent = null;
        current = null;
      }
      continue;
    }

    // Left the top-level `hosts:` section.
    if (indent === 0) {
      inHosts = false;
      current = null;
      if (/^hosts\s*:\s*$/u.test(withoutComment.trim())) {
        inHosts = true;
        hostIndent = null;
        propIndent = null;
      }
      continue;
    }

    if (hostIndent === null) {
      hostIndent = indent;
    }

    if (indent === hostIndent) {
      const parsedKey = parseYamlHostKey(content);
      propIndent = null;
      if (!parsedKey) {
        current = null;
        continue;
      }
      current = { host: parsedKey, props: new Map() };
      rawEntries.push(current);
      continue;
    }

    if (indent > hostIndent && current) {
      if (propIndent === null) {
        propIndent = indent;
      }
      if (indent !== propIndent) continue;
      const prop = parseYamlProperty(content);
      if (prop) {
        current.props.set(prop.key, prop.value);
      }
    }
  }

  const byHost = new Map<string, ParsedGlabConfigHost>();
  const rejectedHosts = new Set<string>();

  for (const entry of rawEntries) {
    const host = normalizeHost(entry.host);
    if (!host) continue;

    const rawProtocol = entry.props.get("api_protocol")?.trim().toLowerCase() ?? "";
    if (rawProtocol && rawProtocol !== "https") {
      byHost.delete(host);
      rejectedHosts.add(host);
      continue;
    }

    const rawApiHost = entry.props.get("api_host")?.trim() ?? "";
    const apiHost = rawApiHost ? normalizeHost(rawApiHost) : host;
    if (!apiHost) {
      byHost.delete(host);
      rejectedHosts.add(host);
      continue;
    }

    const rawSubfolder = entry.props.get("subfolder")?.trim() ?? "";
    const subfolder = rawSubfolder.replace(/^\/+|\/+$/gu, "") || null;
    const baseUrl = normalizeGitLabBaseUrl(`https://${apiHost}${subfolder ? `/${subfolder}` : ""}`);
    const webBaseUrl = normalizeGitLabBaseUrl(`https://${host}${subfolder ? `/${subfolder}` : ""}`);
    if (!baseUrl || !webBaseUrl) {
      byHost.delete(host);
      rejectedHosts.add(host);
      continue;
    }

    rejectedHosts.delete(host);
    const rawToken = entry.props.get("token") ?? "";
    const token = parseTokenCandidate(rawToken);
    const rawOAuth = entry.props.get("is_oauth2")?.trim().toLowerCase() ?? "";
    const isOAuth2 = rawOAuth === "true" ? true : rawOAuth === "false" ? false : null;
    const rawUser = entry.props.get("user")?.trim() ?? "";
    const user = rawUser && !/\s/u.test(rawUser) ? rawUser : null;

    byHost.set(host, {
      host,
      baseUrl,
      webBaseUrl,
      apiHost,
      subfolder,
      token,
      isOAuth2,
      user,
    });
  }

  return { hosts: [...byHost.values()], rejectedHosts };
}

/**
 * Dependency-free parser for `glab`'s `config.yml` `hosts:` section.
 * Rejects any host whose `api_protocol` is explicitly non-`https` (or whose URL is invalid)
 * before any network request can ever be made, and preserves both `api_host` and `subfolder`.
 */
export function parseGlabConfigYaml(yaml: string): ParsedGlabConfigHost[] {
  return parseGlabConfigInternal(yaml).hosts;
}

async function readDefaultGlabConfig(env: NodeJS.ProcessEnv): Promise<string | null> {
  const candidates: string[] = [];
  const glabConfigDir = env.GLAB_CONFIG_DIR?.trim();
  if (glabConfigDir) {
    candidates.push(join(glabConfigDir, "config.yml"));
  }
  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
  if (xdgConfigHome) {
    candidates.push(join(xdgConfigHome, "glab-cli", "config.yml"));
  }
  const home = homedir();
  if (home) {
    candidates.push(join(home, ".config", "glab-cli", "config.yml"));
    candidates.push(join(home, "Library", "Application Support", "glab-cli", "config.yml"));
  }
  for (const filePath of candidates) {
    try {
      return await readFile(filePath, "utf8");
    } catch {
      continue;
    }
  }
  return null;
}

export class GitLabCli {
  constructor(private readonly options: GitLabCliOptions) {}

  private get env(): NodeJS.ProcessEnv {
    return this.options.env ?? process.env;
  }

  async run(
    args: readonly string[],
    options: { stdin?: string; timeoutMs?: number; outputLimitBytes?: number } = {},
  ): Promise<HostCommandResult> {
    const hostRecord = await this.options.host();
    if (!hostRecord) throw new Error("找不到这台 Mac 的主机记录，用不了 glab。");
    return await this.options.commands.run(hostRecord, {
      cwd: "/",
      argv: glabArgv(args),
      login: true,
      timeoutMs: options.timeoutMs ?? 30_000,
      outputLimitBytes: options.outputLimitBytes ?? 2 * 1024 * 1024,
      ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
    });
  }

  private async readConfigYaml(): Promise<string | null> {
    if (this.options.readConfigFile) return await this.options.readConfigFile();
    return await readDefaultGlabConfig(this.env);
  }

  private async configGet(key: string, host: string): Promise<string | null> {
    try {
      const result = await this.run(["config", "get", key, "--host", host], { timeoutMs: 10_000 });
      if (result.exitCode !== 0 || result.truncated) return null;
      const value = result.stdout.trim();
      return value || null;
    } catch {
      return null;
    }
  }

  private readEnvHost(): GitLabDiscoveredHost | null {
    const rawToken = this.env.GITLAB_TOKEN || this.env.GITLAB_ACCESS_TOKEN || "";
    const token = parseTokenCandidate(rawToken);
    if (!token) return null;
    const rawHost = this.env.GITLAB_HOST?.trim() || "gitlab.com";
    const baseUrl = normalizeGitLabBaseUrl(rawHost);
    if (!baseUrl) return null;
    const host = new URL(baseUrl).host.toLowerCase();
    return {
      host,
      baseUrl,
      user: null,
      source: "env",
      credential: { token, kind: "private-token" },
    };
  }

  /**
   * 100% offline discovery of glab availability, configured HTTPS hosts, and their credentials.
   * Never executes `glab auth status`, `glab api`, or any network-calling subcommand.
   */
  async discover(): Promise<GitLabDiscoveryResult> {
    let glabAvailable = false;
    let versionError: string | null = null;

    // Step 1: Check whether `glab` is installed via offline `glab --version`.
    try {
      const version = await this.run(["--version"], { timeoutMs: 10_000 });
      const output = `${version.stdout}\n${version.stderr}`;
      if (version.exitCode === 127 || /(?:^|\s)glab: (?:command )?not found|command not found: glab|\bENOENT\b/iu.test(output)) {
        glabAvailable = false;
      } else {
        glabAvailable = true;
        if (version.exitCode !== 0) {
          versionError = redactSecrets(output.trim() || `glab --version failed (${version.exitCode})`);
        }
      }
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : String(error);
      const missing = /\bENOENT\b|command not found/iu.test(rawMessage);
      glabAvailable = !missing;
      if (!missing) {
        versionError = redactSecrets(rawMessage);
      }
    }

    // Step 2: Read `config.yml` offline.
    const yaml = await this.readConfigYaml().catch(() => null);
    const parsed = yaml ? parseGlabConfigInternal(yaml) : { hosts: [], rejectedHosts: new Set<string>() };

    // Step 3: Resolve credentials for each configured HTTPS host (offline keyring lookup if needed).
    const hosts: GitLabDiscoveredHost[] = [];
    const seenHosts = new Set<string>();
    const seenBaseUrls = new Set<string>();

    for (const entry of parsed.hosts) {
      let token = entry.token;
      if (!token && glabAvailable) {
        const raw = await this.configGet("token", entry.host);
        token = raw ? parseTokenCandidate(raw) : null;
      }
      if (!token) continue;

      let isOAuth2 = entry.isOAuth2;
      if (isOAuth2 === null && glabAvailable) {
        const rawOAuth = await this.configGet("is_oauth2", entry.host);
        isOAuth2 = rawOAuth?.toLowerCase() === "true";
      }
      const oauth = isOAuth2 === true;

      const credential: GitLabAuthCredential = {
        token,
        kind: oauth ? "bearer" : "private-token",
      };

      hosts.push({
        host: entry.host,
        baseUrl: entry.baseUrl,
        ...(entry.webBaseUrl !== entry.baseUrl ? { webBaseUrl: entry.webBaseUrl } : {}),
        user: entry.user,
        source: "glab",
        credential,
      });
      seenHosts.add(entry.host.toLowerCase());
      seenBaseUrls.add(entry.baseUrl.toLowerCase());
    }

    // Step 4: Check `GITLAB_TOKEN` / `GITLAB_ACCESS_TOKEN` env fallback (HTTPS only).
    const envEntry = this.readEnvHost();
    if (
      envEntry
      && !parsed.rejectedHosts.has(envEntry.host)
      && !seenHosts.has(envEntry.host)
      && !seenBaseUrls.has(envEntry.baseUrl.toLowerCase())
    ) {
      hosts.push(envEntry);
    }

    const error = hosts.length > 0
      ? null
      : !glabAvailable
        ? "这台 Mac 上没有安装 GitLab CLI（glab）。装好后运行 glab auth login。"
        : versionError ?? "glab 还没有登录任何 GitLab 账号。在终端里运行 glab auth login（自建实例加 --hostname）。";

    return { glabAvailable, hosts, error };
  }

  /**
   * 100% offline credential lookup for `host` via `config.yml`, `glab config get`, and env fallback.
   * Never executes `glab auth status` or `glab api`.
   */
  async tokenFor(host: string): Promise<GitLabAuthCredential | null> {
    const normalizedHost = normalizeHost(host);
    if (!normalizedHost) return null;

    const yaml = await this.readConfigYaml().catch(() => null);
    const parsed = yaml ? parseGlabConfigInternal(yaml) : { hosts: [], rejectedHosts: new Set<string>() };
    if (parsed.rejectedHosts.has(normalizedHost)) return null;

    const configEntry = parsed.hosts.find(
      (entry) => entry.host === normalizedHost || entry.apiHost === normalizedHost,
    );
    const lookupHost = configEntry?.host ?? normalizedHost;

    let token = configEntry?.token ?? null;
    if (!token) {
      const raw = await this.configGet("token", lookupHost);
      token = raw ? parseTokenCandidate(raw) : null;
    }

    if (token) {
      let isOAuth2 = configEntry?.isOAuth2 ?? null;
      if (isOAuth2 === null) {
        const rawOAuth = await this.configGet("is_oauth2", lookupHost);
        isOAuth2 = rawOAuth?.toLowerCase() === "true";
      }
      const oauth = isOAuth2 === true;
      return {
        token,
        kind: oauth ? "bearer" : "private-token",
      };
    }

    const envEntry = this.readEnvHost();
    if (envEntry && envEntry.host === normalizedHost) {
      return envEntry.credential;
    }

    return null;
  }
}
