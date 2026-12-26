// The git CLI for the knowledge repository. Every call goes through execFile with an argv array
// (no shell), a clean environment, and per-call config that turns off hooks, credential prompts,
// signing and the dangerous transports. Nothing here reads or writes the user's global git config.

import { execFile } from "node:child_process";

export interface GitResult {
  stdout: string;
  stderr: string;
}

const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_BUFFER = 16 * 1024 * 1024;

/** Settings forced on every call, whatever the repo or the user's config says. */
const FORCED_CONFIG = [
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  "commit.gpgsign=false",
  "tag.gpgsign=false",
  "credential.interactive=false",
  "protocol.ext.allow=never",
  "protocol.fd.allow=never",
  "protocol.file.allow=user",
];

function gitEnv(): NodeJS.ProcessEnv {
  const keep = ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "SSH_AUTH_SOCK", "USER", "LOGNAME"];
  const env: NodeJS.ProcessEnv = {};
  for (const key of keep) if (process.env[key] !== undefined) env[key] = process.env[key];
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_ASKPASS = "";
  env.SSH_ASKPASS = "";
  // Never let ssh ask a question on a tty the worker does not have.
  env.GIT_SSH_COMMAND = "ssh -o BatchMode=yes";
  return env;
}

export class GitError extends Error {
  constructor(message: string, readonly stderr: string) {
    super(message);
  }
}

/** Runs `git <args>` in `cwd`. `args` is an argv array; it never goes through a shell. */
export function runGit(cwd: string, args: string[], options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<GitResult> {
  const argv: string[] = [];
  for (const setting of FORCED_CONFIG) argv.push("-c", setting);
  argv.push(...args);
  return new Promise((resolvePromise, reject) => {
    execFile(
      "git",
      argv,
      { cwd, env: gitEnv(), signal: options.signal, timeout: options.timeoutMs ?? GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          const detail = String(stderr || error.message).trim().slice(0, 2000);
          reject(new GitError(`git ${args[0] ?? ""} failed: ${detail}`, String(stderr)));
          return;
        }
        resolvePromise({ stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

/**
 * Checks a remote URL before it reaches git: scp-style `user@host:path`, ssh://, https:// or a
 * local absolute path (for tests and local mirrors). Rejects anything that git could read as an
 * option or as a helper transport (`ext::`, `fd::`, `<helper>::`).
 */
export function validateRemoteUrl(url: string): string | undefined {
  const trimmed = url.trim();
  if (!trimmed) return "Repository URL is empty";
  if (trimmed.length > 1024) return "Repository URL is too long";
  if (/[\0-\x1f\x7f\s]/.test(trimmed)) return "Repository URL must not contain whitespace or control characters";
  if (trimmed.startsWith("-")) return "Repository URL must not start with a hyphen";
  if (trimmed.includes("::")) return "Unsupported repository URL";
  if (/^(https|ssh):\/\/[^/]+\/.+/i.test(trimmed)) return undefined;
  if (/^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[^/].*/.test(trimmed)) return undefined;
  if (/^(?:\/|[A-Za-z]:[\\/])[^\0]+/.test(trimmed)) return undefined;
  if (/^file:\/\/\/.+/.test(trimmed)) return undefined;
  return "Unrecognized repository URL. Use git@host:path, ssh://, https://, or an absolute local path.";
}
