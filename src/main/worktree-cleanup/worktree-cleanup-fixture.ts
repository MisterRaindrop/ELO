// Throwaway git repositories for the worktree cleanup tests: everything lives under one temporary
// directory, git runs with the user's global and system config shut out, and the script runs as a
// host would run it (python3 -I -B in the home directory, a C locale).
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { it } from "vitest";
import { worktreeCleanupScript } from "./worktree-cleanup-script";

const execute = promisify(execFile);
// The host script runs git hundreds of times. Avoid re-searching npx's bin
// directories on each subprocess launch, while keeping the fixture tools first.
const gitBin = dirname((await execute("sh", ["-c", "command -v git"])).stdout.trim());

export function runPython(args: readonly string[], input: string | undefined, cwd: string, env: NodeJS.ProcessEnv) {
  const command = execute("python3", args, { cwd, env, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  // A host that exits without reading the request can close its pipe first.
  command.child.stdin?.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE") command.child.kill();
  });
  command.child.stdin?.end(input);
  return command;
}

export interface CleanupFixture {
  root: string;
  home: string;
  env: NodeJS.ProcessEnv;
  git(cwd: string, ...args: string[]): Promise<string>;
  write(path: string, content: string): void;
  run(request: Record<string, unknown>, options?: { path?: string; home?: string; script?: string }): Promise<Record<string, unknown>>;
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
    PATH: `${bin}:${gitBin}:${process.env.PATH}`,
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
    git: async (cwd, ...args) => (await execute("git", ["-C", cwd, ...args], { env })).stdout,
    write: (path, content) => {
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, content);
    },
    run: async (request, options = {}) => {
      const result = await runPython(["-I", "-B", "-c", options.script ?? worktreeCleanupScript], JSON.stringify({ v: 1, seconds: 60, ...request }), home, {
        ...env,
        ...(options.path ? { PATH: `${options.path}:${env.PATH}` } : {}),
        ...(options.home ? { HOME: options.home } : {}),
      });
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
async function buildRepository(fixture: CleanupFixture) {
  const { git, write } = fixture;
  const root = join(fixture.root, "template");
  mkdirSync(root);
  const remote = join(root, "remote.git");
  const repo = join(root, "repo");
  await git(root, "init", "-q", "--bare", "-b", "main", remote);
  await git(root, "init", "-q", "-b", "main", repo);
  write(join(repo, ".gitignore"), ".env\nnode_modules/\nconfig.local\n*.log\n");
  write(join(repo, "a.txt"), "a\n");
  write(join(repo, "config.local"), "same\n");
  await git(repo, "add", ".gitignore", "a.txt");
  await git(repo, "commit", "-qm", "init");
  await git(repo, "remote", "add", "origin", remote);
  await git(repo, "push", "-q", "-u", "origin", "main");
  await git(repo, "remote", "set-head", "origin", "main");
  const wt = (name: string): string => join(root, name);
  await git(repo, "worktree", "add", "-q", "-b", "merged", wt("wt-merged"));
  await git(repo, "worktree", "add", "-q", "-b", "dirty", wt("wt-dirty"));
  write(join(wt("wt-dirty"), "a.txt"), "changed\n");
  write(join(wt("wt-dirty"), "new.txt"), "new\n");
  await git(repo, "worktree", "add", "-q", "-b", "unpushed", wt("wt-unpushed"));
  write(join(wt("wt-unpushed"), "c.txt"), "c\n");
  await git(wt("wt-unpushed"), "add", "c.txt");
  await git(wt("wt-unpushed"), "commit", "-qm", "c");
  await git(repo, "worktree", "add", "-q", "-b", "ignored", wt("wt-ignored"));
  write(join(wt("wt-ignored"), ".env"), "SECRET=1\n");
  write(join(wt("wt-ignored"), "node_modules", "x", "index.js"), "x\n");
  write(join(wt("wt-ignored"), "debug.log"), "log\n");
  write(join(wt("wt-ignored"), "config.local"), "same\n");
  await git(repo, "worktree", "add", "-q", "--detach", wt("wt-detached"));
  write(join(wt("wt-detached"), "d.txt"), "d\n");
  await git(wt("wt-detached"), "add", "d.txt");
  await git(wt("wt-detached"), "commit", "-qm", "d");
  await git(repo, "worktree", "add", "-q", "-b", "locked", wt("wt-locked"));
  await git(repo, "worktree", "lock", "--reason", "keep me", wt("wt-locked"));
  await git(repo, "worktree", "add", "-q", "-b", "gone", wt("wt-gone"));
  rmSync(wt("wt-gone"), { recursive: true, force: true });
  await git(repo, "worktree", "add", "-q", "-b", "outer", wt("wt-outer"));
  await git(repo, "worktree", "add", "-q", "-b", "inner", join(wt("wt-outer"), "inner"));
  await git(repo, "worktree", "add", "-q", "-b", "feat/空格", wt("wt 中文 空格"));
  const sub = join(root, "sub-origin");
  await git(root, "init", "-q", "-b", "main", sub);
  write(join(sub, "s.txt"), "s\n");
  await git(sub, "add", "s.txt");
  await git(sub, "commit", "-qm", "s");
  await git(repo, "worktree", "add", "-q", "-b", "withsub", wt("wt-sub"));
  await git(wt("wt-sub"), "submodule", "add", "-q", "../sub-origin", "sub");
  await git(wt("wt-sub"), "commit", "-qm", "sub");
  await git(wt("wt-sub"), "push", "-q", "origin", "withsub");
}

function repository(root: string) {
  return { repo: join(root, "repo"), remote: join(root, "remote.git"), wt: (name: string) => join(root, name) };
}

// Git records both sides of a linked checkout as absolute paths, including missing
// and nested worktrees. Rebase those links and local remotes before running any Git
// command in the copy. The committed .gitmodules uses a relative submodule URL.
async function copyRepository(source: string, root: string) {
  // Use APFS copy-on-write when available. No hard links between writable checkouts.
  await execute("cp", [process.platform === "darwin" ? "-Rc" : "-R", source + "/.", root]);
  const { repo } = repository(root);
  const relocate = (file: string) => {
    const contents = readFileSync(file, "utf8");
    writeFileSync(file, contents.replaceAll(source, () => root));
  };
  relocate(join(repo, ".git", "config"));
  const linked = join(repo, ".git", "worktrees");
  for (const id of readdirSync(linked)) {
    const backLink = join(linked, id, "gitdir");
    relocate(backLink);
    const gitFile = readFileSync(backLink, "utf8").trimEnd();
    if (existsSync(gitFile)) relocate(gitFile);
  }
  relocate(join(linked, "wt-sub", "modules", "sub", "config"));
}

export const cleanupTest = it.extend<{
  $file: { template: string };
  $test: { fixture: CleanupFixture; repository: ReturnType<typeof repository> };
}>({
  template: [async ({}, use) => {
    const base = cleanupFixture();
    try {
      await buildRepository(base);
      await use(join(base.root, "template"));
    } finally {
      base.dispose();
    }
  }, { scope: "file" }],
  fixture: async ({}, use) => {
    const fixture = cleanupFixture();
    try {
      await use(fixture);
    } finally {
      fixture.dispose();
    }
  },
  repository: async ({ fixture, template }, use) => {
    await copyRepository(template, fixture.root);
    await use(repository(fixture.root));
  },
});
