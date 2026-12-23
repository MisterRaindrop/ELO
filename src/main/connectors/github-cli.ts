// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// GitHub through this Mac's own gh: the accounts `gh auth status` reports on each host (github.com and
// GitHub Enterprise), the orgs each can see, and gh runs as a chosen account. A chosen account's token
// is put into gh's own environment inside the shell that runs it (`gh auth token --user`), so it never
// appears in an argv, in Moshi's memory or in a log.
import type { HostRecord } from "../../shared/contracts";
import type { GitHubAccountBinding, GitHubAccountView } from "../../shared/bot-connectors";
import type { HostCommandOptions, HostCommandResult } from "../workbench/git-actions/host-command";
import { describeGhFailure } from "../workbench/git-actions/GitHubCliService";

/** gh never asks anything, never checks for updates and prints no colours or spinners. */
const GH_ENV = ["env", "GH_PROMPT_DISABLED=1", "GH_NO_UPDATE_NOTIFIER=1", "GH_SPINNER_DISABLED=1", "NO_COLOR=1", "CLICOLOR=0"] as const;
/**
 * Runs gh as one account: its token goes only into the environment gh is started with, and only in the
 * variable gh reads for that account's own host (GH_TOKEN for github.com and *.ghe.com,
 * GH_ENTERPRISE_TOKEN for a GitHub Enterprise Server). Callers check the target is on that host too.
 */
const AS_ACCOUNT = 'h=$1; u=$2; shift 2; t=$(gh auth token --hostname "$h" --user "$u" 2>/dev/null) || exit 4; [ -n "$t" ] || exit 4; '
  + 'unset GH_TOKEN GITHUB_TOKEN GH_ENTERPRISE_TOKEN GITHUB_ENTERPRISE_TOKEN; '
  + 'case "$h" in github.com|*.ghe.com) GH_TOKEN=$t; export GH_TOKEN ;; *) GH_ENTERPRISE_TOKEN=$t; export GH_ENTERPRISE_TOKEN ;; esac; '
  + 'GH_HOST=$h exec gh "$@"';

export interface GitHubCliOptions {
  commands: { run(host: HostRecord, options: HostCommandOptions): Promise<HostCommandResult> };
  /** This Mac, where gh and its keyring login live. */
  host(): Promise<HostRecord | undefined> | HostRecord | undefined;
}

/** The argv that runs `gh args…`, as `account` when one is chosen. */
export function ghArgv(args: readonly string[], account: GitHubAccountBinding | null = null): string[] {
  if (!account) return [...GH_ENV, "gh", ...args];
  return [...GH_ENV, "sh", "-c", AS_ACCOUNT, "moshi-gh", account.host, account.user, ...args];
}

/** gh auth status has used both streams; reads either. */
export function parseAuthStatus(text: string): GitHubAccountView[] {
  const accounts: GitHubAccountView[] = [];
  let currentHost: string | null = null;
  let current: GitHubAccountView | null = null;
  for (const rawLine of text.split("\n")) {
    const line = rawLine.replace(/\r$/u, "");
    // Single-label Enterprise hosts and optional trailing colons.
    const hostMatch = /^([a-z0-9][a-z0-9.-]*(?::\d+)?)\s*:?\s*$/iu.exec(line);
    if (hostMatch && !/^logged\b/iu.test(line)) {
      currentHost = hostMatch[1]!;
      continue;
    }
    const loggedIn = /Logged in to (\S+) (?:account|as) (\S+)(?:\s+\(([^)]+)\))?/iu.exec(line);
    if (loggedIn) {
      if (current) accounts.push(current);
      const sourceLabel = (loggedIn[3] ?? "").trim();
      const env = sourceLabel === "GITHUB_TOKEN" || sourceLabel === "GH_TOKEN" || sourceLabel === "GH_ENTERPRISE_TOKEN";
      current = { host: (loggedIn[1] || currentHost || "github.com").toLowerCase(), user: loggedIn[2]!, active: false, source: env ? "env" : "keyring", scopes: [] };
      continue;
    }
    if (!current) continue;
    const activeMatch = /Active account:\s*(true|false)/iu.exec(line);
    if (activeMatch) {
      current.active = activeMatch[1]!.toLowerCase() === "true";
      continue;
    }
    const scopesMatch = /Token scopes:\s*(.+)$/iu.exec(line);
    if (scopesMatch) current.scopes = scopesMatch[1]!.split(",").map((scope) => scope.trim().replace(/^['"]|['"]$/gu, "")).filter(Boolean);
  }
  if (current) accounts.push(current);
  // An older gh lists one account per host without "Active account": that one is active.
  for (const host of new Set(accounts.map((account) => account.host))) {
    const onHost = accounts.filter((account) => account.host === host);
    if (onHost.length === 1 && !onHost[0]!.active) onHost[0]!.active = true;
  }
  return accounts;
}

export class GitHubCli {
  constructor(private readonly options: GitHubCliOptions) {}

  async run(args: readonly string[], options: { account?: GitHubAccountBinding | null; stdin?: string; timeoutMs?: number; outputLimitBytes?: number } = {}): Promise<HostCommandResult> {
    const host = await this.options.host();
    if (!host) throw new Error("找不到这台 Mac 的主机记录，用不了 gh。");
    const result = await this.options.commands.run(host, {
      cwd: "/",
      argv: ghArgv(args, options.account ?? null),
      login: true,
      timeoutMs: options.timeoutMs ?? 30_000,
      outputLimitBytes: options.outputLimitBytes ?? 2 * 1024 * 1024,
      ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
    });
    return result;
  }

  /** What gh says about its logins; gh missing is reported, not thrown. */
  async authStatus(): Promise<{ ghAvailable: boolean; accounts: GitHubAccountView[]; error: string | null }> {
    let result: HostCommandResult;
    try {
      result = await this.run(["auth", "status"], { timeoutMs: 20_000 });
    } catch (error) {
      return { ghAvailable: false, accounts: [], error: error instanceof Error ? error.message : String(error) };
    }
    const output = `${result.stdout}\n${result.stderr}`;
    if (result.exitCode === 127 || /(?:^|\s)gh: (?:command )?not found|command not found: gh/iu.test(output)) {
      return { ghAvailable: false, accounts: [], error: "这台 Mac 上没有安装 GitHub CLI（gh）。装好后运行 gh auth login。" };
    }
    const accounts = parseAuthStatus(output);
    return { ghAvailable: true, accounts, error: accounts.length ? null : "gh 还没有登录任何 GitHub 账号。在终端里运行 gh auth login（Enterprise 加 --hostname）。" };
  }

  /** The orgs an account belongs to (needs read:org). */
  async orgs(account: GitHubAccountBinding): Promise<string[]> {
    const result = await this.run(["api", "--hostname", account.host, "user/orgs?per_page=100", "--jq", ".[].login"], { account });
    if (result.exitCode === 4) throw new Error(`gh 里没有 ${account.user}@${account.host} 这个账号，或者它的 gh 太旧（需要 2.40 以上）。`);
    if (result.exitCode !== 0) throw new Error(describeGhFailure(result, "读取组织"));
    return result.stdout.split("\n").map((line) => line.trim()).filter((login) => /^[\w.-]{1,100}$/u.test(login));
  }
}
