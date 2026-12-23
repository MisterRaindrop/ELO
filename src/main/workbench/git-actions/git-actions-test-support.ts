// Shared by the git-actions tests: the argv the ssh runner would send, executed here instead, with
// HOME in a throwaway directory and fake gh / claude / codex scripts first on PATH. The run script
// appends /opt/homebrew/bin and the like to PATH, so every test that runs one of those names must
// write its fake first (fakeCommand checks it is there), or the real CLI would run.
import { execFile, execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostRecord } from "../../../shared/contracts";
import { RemoteCommandError, type RemoteCommandOptions, type RemoteCommandResult, type RemoteCommandRunner } from "../../remote";
import type { HostShells } from "./host-command";

export const testHost = {
  id: "host-1",
  displayName: "devbox",
  address: "10.0.0.5",
  sshPort: 22,
  username: "dev",
  authKind: "ssh-agent",
  preferredTransport: "ssh",
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:00:00.000Z",
} as HostRecord;

/** No login profile in tests: a profile could reorder PATH ahead of the fakes. */
export const testShells: HostShells = { plain: ["sh", "-c"], login: ["bash", "-c"] };

export class LocalHostRunner implements RemoteCommandRunner {
  readonly calls: Array<{ argv: string[]; stdin?: string }> = [];
  constructor(private readonly env: NodeJS.ProcessEnv) {}

  run(_host: HostRecord, argv: readonly string[], options: RemoteCommandOptions = {}): Promise<RemoteCommandResult> {
    this.calls.push({ argv: [...argv], ...(options.stdin === undefined ? {} : { stdin: options.stdin }) });
    return new Promise((resolve, reject) => {
      const child = execFile(argv[0], argv.slice(1), {
        env: this.env, encoding: "utf8", timeout: options.timeoutMs ?? 20_000, maxBuffer: 16 * 1024 * 1024,
      }, (error, stdout, stderr) => {
        if (error) reject(new RemoteCommandError(`The remote SSH command failed\n${stderr}`, typeof error.code === "number" ? error.code : undefined));
        else resolve({ stdout, stderr, exitCode: 0 });
      });
      child.stdin?.on("error", () => undefined);
      if (options.stdin !== undefined) child.stdin?.end(options.stdin);
      else child.stdin?.end();
    });
  }
}

export interface Scratch {
  root: string;
  home: string;
  bin: string;
  env: NodeJS.ProcessEnv;
  cleanup(): void;
}

export function makeScratch(prefix: string): Scratch {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  const home = join(root, "home");
  const bin = join(root, "bin");
  mkdirSync(home);
  mkdirSync(bin);
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    LANG: "C",
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
  };
  return { root, home, bin, env, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** A fake CLI on the scratch PATH: a sh script, given as its body. */
export function fakeCommand(scratch: Scratch, name: string, body: string): string {
  const path = join(scratch.bin, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  if (!existsSync(path)) throw new Error(`fake ${name} was not written`);
  return path;
}

/** git in the scratch environment (no global or system config). */
export function git(scratch: Scratch, cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { env: scratch.env, encoding: "utf8" }).trim();
}

/** A repository on main with one commit, pushed to a bare repository that is its origin. */
export function repositoryWithRemote(scratch: Scratch, name = "repo"): { repo: string; remote: string } {
  const remote = join(scratch.root, `${name}-remote.git`);
  const repo = join(scratch.root, name);
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote], { env: scratch.env });
  execFileSync("git", ["init", "-q", "-b", "main", repo], { env: scratch.env });
  git(scratch, repo, "config", "user.email", "test@example.com");
  git(scratch, repo, "config", "user.name", "Test");
  writeFileSync(join(repo, "README.md"), "# project\n");
  git(scratch, repo, "add", "README.md");
  git(scratch, repo, "commit", "-q", "-m", "Initial commit");
  git(scratch, repo, "remote", "add", "origin", remote);
  git(scratch, repo, "push", "-q", "-u", "origin", "main");
  git(scratch, repo, "remote", "set-head", "origin", "main");
  return { repo, remote };
}
