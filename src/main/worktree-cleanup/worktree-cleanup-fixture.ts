// Throwaway git repositories for the worktree cleanup tests: everything lives under one temporary
// directory, git runs with the user's global and system config shut out, and the script runs as a
// host would run it (python3 -I -B in the home directory, a C locale).
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { worktreeCleanupScript } from "./worktree-cleanup-script";

export interface CleanupFixture {
  root: string;
  home: string;
  env: NodeJS.ProcessEnv;
  git(cwd: string, ...args: string[]): string;
  write(path: string, content: string): void;
  run(request: Record<string, unknown>, options?: { path?: string; home?: string }): Record<string, unknown>;
  /**
   * A `tmux` on PATH that prints these panes for `list-panes -a`, and a `ps` that shows a tmux server
   * for each of `servers` (its arguments; the default server when none are given).
   */
  fakeTmux(panes: Array<{ session: string; pane: string; path: string }>, servers?: string[]): string;
  dispose(): void;
}

export function cleanupFixture(): CleanupFixture {
  const temporaryDirectory = realpathSync(tmpdir());
  const prefix = "moshi-worktree-cleanup-";
  const root = realpathSync(mkdtempSync(join(temporaryDirectory, prefix)));
  if (dirname(root) !== temporaryDirectory || !basename(root).startsWith(prefix)) throw new Error(`unsafe fixture root ${root}`);
  const home = join(root, "home");
  mkdirSync(home);
  // A `ps` that shows no tmux server, first on PATH: the script never sees this Mac's real tmux.
  const bin = join(root, "fakebin");
  mkdirSync(bin);
  writeFileSync(join(bin, "ps"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, "ps"), 0o755);
  const env: NodeJS.ProcessEnv = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: home,
    LC_ALL: "C",
    LANG: "C",
    // tmux's socket directory: the fixture's own, so a real tmux server is never seen.
    TMUX_TMPDIR: join(root, "tmux-sockets"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  writeFileSync(join(root, "gitconfig"), "[init]\n\tdefaultBranch = main\n[protocol \"file\"]\n\tallow = always\n");
  return {
    root,
    home,
    env,
    git: (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }),
    write: (path, content) => {
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, content);
    },
    run: (request, options = {}) => {
      const result = spawnSync("python3", ["-I", "-B", "-c", worktreeCleanupScript], {
        input: JSON.stringify({ v: 1, seconds: 60, ...request }),
        cwd: home,
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
        env: { ...env, ...(options.path ? { PATH: `${options.path}:${env.PATH}` } : {}), ...(options.home ? { HOME: options.home } : {}) },
      });
      if (result.status !== 0) throw new Error(`script failed: ${result.stderr}`);
      return JSON.parse(result.stdout.trim().split("\n").pop()!);
    },
    fakeTmux: (panes, servers = ["tmux new -s main"]) => {
      const lines = panes.map((pane) => `${pane.session}\t${pane.pane}\t${pane.path}`).join("\n");
      writeFileSync(join(bin, "tmux"), `#!/bin/sh\ncat <<'PANES'\n${lines}\nPANES\n`);
      chmodSync(join(bin, "tmux"), 0o755);
      const uid = process.getuid?.() ?? 0;
      writeFileSync(join(bin, "ps"), `#!/bin/sh\ncat <<'PS'\n${[`${uid + 1} tmux new -s someone-else`, ...servers.map((args) => `${uid} ${args}`)].join("\n")}\nPS\n`);
      return bin;
    },
    dispose: () => rmSync(root, { recursive: true, force: true }),
  };
}

/**
 * A repository with a pushed main and one linked worktree per piece of evidence:
 * merged (nothing new), dirty, unpushed, ignored (.env, plus regenerable and identical files that
 * do not count), detached (a commit on no branch), locked, gone (directory deleted), outer/inner
 * (nested), a path with spaces and Chinese, and a submodule.
 */
export function standardRepository(fixture: CleanupFixture): { repo: string; remote: string; wt: (name: string) => string } {
  const { root, git, write } = fixture;
  const remote = join(root, "remote.git");
  const repo = join(root, "repo");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote], { env: fixture.env });
  execFileSync("git", ["init", "-q", "-b", "main", repo], { env: fixture.env });
  write(join(repo, ".gitignore"), ".env\nnode_modules/\nconfig.local\n*.log\n");
  write(join(repo, "a.txt"), "a\n");
  write(join(repo, "config.local"), "same\n");
  git(repo, "add", ".gitignore", "a.txt");
  git(repo, "commit", "-qm", "init");
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "-q", "-u", "origin", "main");
  git(repo, "remote", "set-head", "origin", "main");
  const wt = (name: string): string => join(root, name);
  git(repo, "worktree", "add", "-q", "-b", "merged", wt("wt-merged"));
  git(repo, "worktree", "add", "-q", "-b", "dirty", wt("wt-dirty"));
  write(join(wt("wt-dirty"), "a.txt"), "changed\n");
  write(join(wt("wt-dirty"), "new.txt"), "new\n");
  git(repo, "worktree", "add", "-q", "-b", "unpushed", wt("wt-unpushed"));
  write(join(wt("wt-unpushed"), "c.txt"), "c\n");
  git(wt("wt-unpushed"), "add", "c.txt");
  git(wt("wt-unpushed"), "commit", "-qm", "c");
  git(repo, "worktree", "add", "-q", "-b", "ignored", wt("wt-ignored"));
  write(join(wt("wt-ignored"), ".env"), "SECRET=1\n");
  write(join(wt("wt-ignored"), "node_modules", "x", "index.js"), "x\n");
  write(join(wt("wt-ignored"), "debug.log"), "log\n");
  write(join(wt("wt-ignored"), "config.local"), "same\n");
  git(repo, "worktree", "add", "-q", "--detach", wt("wt-detached"));
  write(join(wt("wt-detached"), "d.txt"), "d\n");
  git(wt("wt-detached"), "add", "d.txt");
  git(wt("wt-detached"), "commit", "-qm", "d");
  git(repo, "worktree", "add", "-q", "-b", "locked", wt("wt-locked"));
  git(repo, "worktree", "lock", "--reason", "keep me", wt("wt-locked"));
  git(repo, "worktree", "add", "-q", "-b", "gone", wt("wt-gone"));
  rmSync(wt("wt-gone"), { recursive: true, force: true });
  git(repo, "worktree", "add", "-q", "-b", "outer", wt("wt-outer"));
  git(repo, "worktree", "add", "-q", "-b", "inner", join(wt("wt-outer"), "inner"));
  git(repo, "worktree", "add", "-q", "-b", "feat/空格", wt("wt 中文 空格"));
  const sub = join(root, "sub-origin");
  execFileSync("git", ["init", "-q", "-b", "main", sub], { env: fixture.env });
  write(join(sub, "s.txt"), "s\n");
  git(sub, "add", "s.txt");
  git(sub, "commit", "-qm", "s");
  git(repo, "worktree", "add", "-q", "-b", "withsub", wt("wt-sub"));
  git(wt("wt-sub"), "submodule", "add", "-q", sub, "sub");
  git(wt("wt-sub"), "commit", "-qm", "sub");
  git(wt("wt-sub"), "push", "-q", "origin", "withsub");
  return { repo, remote, wt };
}
