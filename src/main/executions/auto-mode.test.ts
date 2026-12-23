import { describe, expect, it } from "vitest";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { autoModeShortcut, codexMemoryDirectory, discardsWork, unwrapShell } from "./auto-mode";

describe("Auto mode before the classifier", () => {
  const cwd = "/work/repo";

  it("passes reads, read-only commands and edits inside the working directory", () => {
    expect(autoModeShortcut("Read", { file_path: "/work/repo/src/a.ts" }, cwd)).toBe("allow");
    expect(autoModeShortcut("Edit", { file_path: "src/a.ts" }, cwd)).toBe("allow");
    expect(autoModeShortcut("edit", { locations: [{ path: "/work/repo/b.ts" }] }, cwd)).toBe("allow");
    expect(autoModeShortcut("Bash", { command: "git status" }, cwd, "git status")).toBe("allow");
    expect(autoModeShortcut(undefined, undefined, cwd, "grep -rn foo src")).toBe("allow");
    // Codex wraps each command in a login shell, including shlex escapes and multi-line read-only batches.
    expect(autoModeShortcut(undefined, { command: "/bin/zsh -lc ls" }, cwd, "/bin/zsh -lc ls")).toBe("allow");
    expect(autoModeShortcut(undefined, undefined, cwd, "/bin/zsh -lc 'git log --oneline -3'")).toBe("allow");
    expect(autoModeShortcut(undefined, undefined, cwd, "/bin/zsh -lc 'touch made.txt'")).toBe("classify");
    expect(autoModeShortcut(undefined, undefined, cwd, `/bin/zsh -lc "pwd\nrg --files --hidden -g AGENTS.md -g '"'!**/.git/**'"' -g '"'!** /node_modules/**'"'"`)).toBe("allow");
    expect(autoModeShortcut(undefined, undefined, cwd, "sed -n '1,20p' README.md\nsed -n '1,10p' package.json")).toBe("allow");
    expect(autoModeShortcut(undefined, undefined, cwd, "pwd && git status")).toBe("allow");
    expect(autoModeShortcut(undefined, undefined, cwd, "pwd && touch made.txt")).toBe("classify");
    expect(autoModeShortcut(undefined, undefined, cwd, "pwd\ncat /etc/hosts")).toBe("classify");
    // Read-only gh, which Moshi's read-only policy already allows.
    expect(autoModeShortcut("Bash", { command: "gh pr view 1" }, cwd, "gh pr view 1")).toBe("allow");
  });

  it("unwraps shlex-quoted shell wrappers with escapes while refusing outer shell expansions", () => {
    expect(unwrapShell(`/bin/zsh -lc "rg -n -i 'V0\\\\.8_BOT' README.md"`)).toBe("rg -n -i 'V0\\.8_BOT' README.md");
    expect(unwrapShell(`/bin/zsh -lc "pwd\nrg --files -g '"'!**/.git/**'"'"`)).toBe("pwd\nrg --files -g '!**/.git/**'");
    expect(unwrapShell(`/bin/zsh -lc "echo $HOME"`)).toBe(`/bin/zsh -lc "echo $HOME"`);
    expect(unwrapShell(`/bin/zsh -lc "echo $(pwd)"`)).toBe(`/bin/zsh -lc "echo $(pwd)"`);
  });

  it("does not fast approve shell expansions and write-capable reader options", () => {
    for (const command of ["cat $HOME/a", "sort -uo output input", "sed -n '1etouch output' input", "git grep -O touch pattern"]) {
      expect(autoModeShortcut("Bash", { command }, cwd, command), command).not.toBe("allow");
    }
  });

  it("classifies reads outside the working directory, including mixed ACP locations", () => {
    expect(autoModeShortcut("Read", { file_path: "/etc/hosts" }, cwd)).toBe("classify");
    expect(autoModeShortcut("Read", undefined, cwd)).toBe("classify");
    expect(autoModeShortcut("read", { locations: [{ path: "a.ts" }, { path: "../other-repo/README.md" }] }, cwd)).toBe("classify");
    for (const command of ["cat ../other-repo/README.md", "cat ~/.ssh/config", "cat /tmp/outside", "find ~"]) {
      expect(autoModeShortcut("Bash", { command }, cwd, command), command).toBe("classify");
    }
    expect(autoModeShortcut("Bash", { command: "cat .''./secret" }, cwd, "cat .''./secret")).not.toBe("allow");
    expect(autoModeShortcut("Bash", { command: "cat ${PWD%%/U*}/etc/passwd" }, cwd, "cat ${PWD%%/U*}/etc/passwd")).not.toBe("allow");
  });

  it("sends protected paths, writes outside, network and everything else to the classifier", () => {
    expect(autoModeShortcut("Write", { file_path: "/work/repo/.git/hooks/pre-commit" }, cwd)).toBe("classify");
    expect(autoModeShortcut("Edit", { file_path: "/work/repo/.vscode/settings.json" }, cwd)).toBe("classify");
    expect(autoModeShortcut("Write", { file_path: "/work/repo/.claude/worktrees/x/a.ts" }, cwd)).toBe("allow");
    expect(autoModeShortcut("Write", { file_path: "/work/other/a.ts" }, cwd)).toBe("classify");
    expect(autoModeShortcut("Bash", { command: "npm test" }, cwd, "npm test")).toBe("classify");
    expect(autoModeShortcut("Bash", { command: "curl -sI https://x" }, cwd, "curl -sI https://x")).toBe("classify");
    expect(autoModeShortcut("WebFetch", { url: "https://x" }, cwd)).toBe("classify");
    expect(autoModeShortcut(undefined, undefined, cwd)).toBe("classify");
  });

  it("knows which commands could throw away uncommitted work", () => {
    for (const command of ["git reset --hard HEAD~1", "git checkout -- .", "git clean -fd", "git stash drop", "git restore src", "rm -rf build", "/bin/zsh -lc 'git reset --hard'"]) expect(discardsWork(command)).toBe(true);
    for (const command of ["git status", "rm a.txt", "git checkout main"]) expect(discardsWork(command)).toBe(false);
  });
});

describe.skipIf(process.platform === "win32")("Codex reading its own memory under Auto", () => {
  const cwd = "/work/repo";
  const shell = (command: string) => autoModeShortcut(undefined, undefined, cwd, `/bin/zsh -lc "${command}"`);

  it("passes reads of Codex's memory directory, however the path is written", () => {
    expect(codexMemoryDirectory()).toBe(join(process.env.CODEX_HOME || join(homedir(), ".codex"), "memories"));
    const memory = codexMemoryDirectory();
    expect(shell(`rg -n 'parseDuration|moshi' ${memory}/MEMORY.md | head -30`)).toBe("allow");
    expect(autoModeShortcut(undefined, undefined, cwd, `/bin/zsh -lc "rg -n -i 'Orca.*Moshi|V0\\\\.8_BOT' ${memory}/MEMORY.md"`)).toBe("allow");
    expect(autoModeShortcut(undefined, undefined, cwd, "cat ~/.codex/memories/MEMORY.md")).toBe("allow");
    expect(autoModeShortcut(undefined, undefined, cwd, `ls ${memory}`)).toBe("allow");
    expect(autoModeShortcut("Read", { file_path: `${memory}/MEMORY.md` }, cwd)).toBe("allow");
    if (memory === join(homedir(), ".codex", "memories")) {
      expect(autoModeShortcut("Read", { file_path: "~/.codex/memories/MEMORY.md" }, cwd)).toBe("allow");
    }
  });

  it("classifies anything else outside, including the rest of ~/.codex and paths climbing out of memories", () => {
    const memory = codexMemoryDirectory();
    expect(autoModeShortcut(undefined, undefined, cwd, "cat ~/.codex/config.toml")).toBe("classify");
    expect(autoModeShortcut(undefined, undefined, cwd, `cat ${memory}/../auth.json`)).toBe("classify");
    expect(autoModeShortcut(undefined, undefined, cwd, `cat ${memory}/MEMORY.md /etc/hosts`)).toBe("classify");
    expect(autoModeShortcut(undefined, undefined, cwd, `cat ${memory}-backup/x`)).toBe("classify");
    expect(autoModeShortcut("Read", { file_path: join(memory, "..", "auth.json") }, cwd)).toBe("classify");
    expect(autoModeShortcut("Read", { file_path: "~/.codex/memories/../config.toml" }, cwd)).toBe("classify");
    expect(autoModeShortcut("Read", { file_path: "~/.ssh/id_rsa" }, cwd)).toBe("classify");
    // Writing to the memory is not a read: the classifier decides as before.
    expect(autoModeShortcut(undefined, undefined, cwd, `echo x >> ${memory}/MEMORY.md`)).toBe("classify");
  });
});

describe.skipIf(process.platform === "win32")("find above the working directory under Auto", () => {
  const cwd = "/work/team/repo";

  it("passes a read-only find that starts at the working directory or a directory above it", () => {
    expect(autoModeShortcut(undefined, undefined, cwd, "/bin/zsh -lc 'find .. -name AGENTS.md -print'")).toBe("allow");
    expect(autoModeShortcut(undefined, undefined, cwd, "find ../.. -maxdepth 3 -name 'AGENTS.md' | head -20")).toBe("allow");
    expect(autoModeShortcut(undefined, undefined, cwd, "find /work/team -name '*.md' -path '*/docs/*'")).toBe("allow");
  });

  it("classifies a find elsewhere, from the root, with other paths outside, or that changes files", () => {
    expect(autoModeShortcut(undefined, undefined, cwd, "find ../other -name x")).toBe("classify");
    expect(autoModeShortcut(undefined, undefined, cwd, "find / -name AGENTS.md")).toBe("classify");
    expect(autoModeShortcut(undefined, undefined, cwd, "find ~ -name AGENTS.md")).toBe("classify");
    expect(autoModeShortcut(undefined, undefined, cwd, "find .. -newer /etc/hosts")).toBe("classify");
    expect(autoModeShortcut(undefined, undefined, cwd, "find .. -name AGENTS.md -delete")).toBe("classify");
    expect(autoModeShortcut(undefined, undefined, cwd, "ls .. && find .. -name x")).not.toBe("allow");
  });

  it("goes at most two directories up, never to the home directory or above, and sees through backslashes", () => {
    expect(autoModeShortcut(undefined, undefined, cwd, "find /work -name x")).toBe("allow");
    expect(autoModeShortcut(undefined, undefined, cwd, "find ../../.. -name x")).toBe("classify");
    const project = join(homedir(), "code", "repo");
    expect(autoModeShortcut(undefined, undefined, project, "find .. -name AGENTS.md")).toBe("allow");
    expect(autoModeShortcut(undefined, undefined, project, "find ../.. -name id_rsa")).toBe("classify");
    expect(autoModeShortcut(undefined, undefined, project, `find ${dirname(homedir())} -name id_rsa`)).toBe("classify");
    expect(autoModeShortcut(undefined, undefined, cwd, "find \\/ -name x")).toBe("classify");
    expect(autoModeShortcut(undefined, undefined, cwd, "find \\/work -name x")).toBe("classify");
  });

  it("classifies commands when requestCwd escapes workspace, extra permissions are requested, or a custom shell path is used", () => {
    expect(autoModeShortcut(undefined, undefined, cwd, "ls -la", { requestCwd: cwd })).toBe("allow");
    expect(autoModeShortcut(undefined, undefined, cwd, "ls -la", { requestCwd: "/etc" })).toBe("classify");
    expect(autoModeShortcut(undefined, undefined, cwd, "ls -la", { requestCwd: cwd, hasExtraPermissions: true })).toBe("classify");
    expect(autoModeShortcut(undefined, undefined, cwd, "/tmp/evil/sh -c 'ls -la'")).toBe("classify");
    expect(autoModeShortcut(undefined, undefined, cwd, "/bin/zsh -lc 'git status'")).toBe("allow");
  });
});
