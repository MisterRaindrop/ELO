import { describe, expect, it } from "vitest";
import { conversationIsReadOnly, readOnlyCodexCommandVerdict, readOnlyCommandVerdict, readOnlyToolVerdict } from "./read-only";

const allowed = (command: string): boolean => readOnlyCommandVerdict(command).allowed;

describe("read-only enforcement", () => {
  it("permits ordinary inspection", () => {
    for (const command of [
      "pwd", "ls -la", "find . -name '*.ts' -type f", "cat README.md", "sed -n '1,80p' src/a.ts", "grep -rn foo src",
      "rg --files", "git status --short", "git diff HEAD~1", "git log --oneline -5", "git show HEAD", "git rev-parse HEAD",
      "git -C repo status", "git branch --show-current", "git remote -v", "docker ps -a", "docker inspect web",
      "cat a.txt | grep foo | wc -l", "ls 2>/dev/null", "git log 2>&1 | head -20", "head -n 5 < notes.txt", "wc -l \"file with space.txt\"",
    ]) expect(allowed(command), command).toBe(true);
  });

  it("blocks writes, network, installs, and container mutations", () => {
    for (const command of [
      "ssh -o StrictHostKeyChecking=no host uptime", "scp a host:", "curl https://example.com", "wget x", "rsync -a a b",
      "echo hi > ~/.ssh/known_hosts", "echo hi >> notes.txt", "cat a > b", "sed -i 's/a/b/' x", "sed -n 'w out' x", "sed 's/a/b/w out' x",
      "perl -pi -e 's/a/b/' x", "rm -rf build", "mv a b", "cp a b", "touch x", "mkdir x", "tee out", "find . -delete", "find . -exec rm {} ;",
      "git commit -m x", "git push", "git checkout main", "git reset --hard", "git stash", "git fetch", "git pull", "git branch new",
      "git tag v1", "git config user.name x", "git -c core.pager=sh log", "git diff --output=out.patch", "docker run alpine",
      "docker rm web", "docker compose up", "npm install", "pip install x", "brew install y", "npx something", "kubectl get pods",
      "python3 -c 'open(\"x\",\"w\")'", "node -e 1", "awk '{print > \"x\"}' a", "xargs rm", "sudo ls",
      "cat < /dev/tcp/example.com/80", "cat < \"/dev/udp/8.8.8.8/53\"", "rg --pre 'rm x' foo", "rg --hostname-bin=touch foo",
      "sort --compress-program=touch a", "file --compile -m custom.magic",
    ]) expect(allowed(command), command).toBe(false);
  });

  it("rejects shell expansion, executable path aliases and output options before execution", () => {
    for (const command of [
      "cat ${MISSING_FILE}", "cat $HOME/a", "cat $'a'", 'cat "$HOME/a"', "sort *",
      "./cat notes", "sort -uo output.txt input.txt", "sort --outp=output.txt input.txt",
      "tree -ao output.txt", "uniq - output.txt", "xxd - output.txt", "sed -n '1etouch output.txt' input.txt",
      "find . -execdir touch {} +", "find . -{delete,print}", "find . $'-exec' rm {} +",
      "find . -de$U'lete'", "git grep -O touch pattern", "git grep -O'touch /tmp/pwned' -e .",
      "printf x | uniq - .git/hooks/pre-commit", "xxd -r -p - out.bin", "sed --in s/a/b/ f",
      "gh api repos/o/r/issues -ftitle=x", "docker compose --profile ps down", "script/test",
      "git -c alias.status=push status",
    ]) expect(allowed(command), command).toBe(false);
    expect(allowed("cat '$HOME/a'")).toBe(true); // single quotes are literal
  });

  it("takes a quoted option value right after = as one word, and still judges the option", () => {
    for (const command of [
      'git log --format="%h %s" -5', "git log --format='%h %s'", 'rg --glob="*.ts" foo', "rg -g='*.ts' foo",
      'git log --pretty="format:%h %an" | head -3',
    ]) expect(allowed(command), command).toBe(true);
    for (const command of [
      'rg --pre="rm x" foo', "rg --hostname-bin='touch x' foo", 'git diff --output="out.patch"', "sort --compress-program='touch' a",
      'git log --format="$(rm x)"', 'git log --format="`rm x`"', 'git log --format="%h"x', "git log --format='%h'x",
      'git log x="%h"', 'git log --="%h"', 'git log --format=a"%h"', "ls src/*.ts",
    ]) expect(allowed(command), command).toBe(false);
  });

  it("fails closed on compound and unknown commands", () => {
    for (const command of [
      "ls; rm x", "ls && rm x", "ls || true", "ls & rm x", "echo $(rm x)", "echo `rm x`", "cat <(ls)", "cat <<EOF", "ls\nrm x",
      "FOO=1 ls", "GIT_SSH_COMMAND=x git status", "frobnicate --now", "'unterminated", "",
    ]) expect(allowed(command), command).toBe(false);
    expect(readOnlyCommandVerdict("ssh -o StrictHostKeyChecking=no host").reason).toContain("known_hosts");
  });

  it("decides Claude tools from structured arguments", () => {
    expect(readOnlyToolVerdict("Read", { file_path: "/etc/hosts" }).allowed).toBe(true);
    expect(readOnlyToolVerdict("Grep", { pattern: "x" }).allowed).toBe(true);
    expect(readOnlyToolVerdict("AskUserQuestion", { questions: [] }).allowed).toBe(true);
    expect(readOnlyToolVerdict("Bash", { command: "git status" }).allowed).toBe(true);
    expect(readOnlyToolVerdict("Bash", { command: "ssh -o StrictHostKeyChecking=no h" }).allowed).toBe(false);
    expect(readOnlyToolVerdict("Bash", { command: "ls", run_in_background: true }).allowed).toBe(false);
    expect(readOnlyToolVerdict("Bash", {}).allowed).toBe(false);
    // Moshi's own lookups only read what Moshi holds; a server merely named like it does not pass.
    expect(readOnlyToolVerdict("mcp__moshi__read_session", { sessionId: "s1" }).allowed).toBe(true);
    expect(readOnlyToolVerdict("mcp__moshi_evil__write", {}).allowed).toBe(false);
    for (const tool of ["Write", "Edit", "MultiEdit", "NotebookEdit", "WebFetch", "WebSearch", "Task", "Agent", "TodoWrite", "mcp__github__create_pr", "SomethingNew"]) {
      expect(readOnlyToolVerdict(tool, {}).allowed, tool).toBe(false);
    }
  });

  it("decides Codex argv and shell-wrapped commands", () => {
    expect(readOnlyCodexCommandVerdict(["git", "status"]).allowed).toBe(true);
    expect(readOnlyCodexCommandVerdict(["/bin/bash", "-lc", "git diff | head"]).allowed).toBe(true);
    expect(readOnlyCodexCommandVerdict(["bash", "-lc", "ssh -o StrictHostKeyChecking=no h"]).allowed).toBe(false);
    expect(readOnlyCodexCommandVerdict(["touch", "x"]).allowed).toBe(false);
    expect(readOnlyCodexCommandVerdict(undefined).allowed).toBe(false);
  });

  it("keeps native config paths as literal arguments and checks Windows executable names", () => {
    for (const platform of ["darwin", "linux"] as const) {
      expect(readOnlyCodexCommandVerdict(["cat", "/home/me/O'Brien/config.json"], platform).allowed).toBe(true);
    }
    const config = String.raw`C:\Users\O'Brien\AppData\Roaming\Cursor\User\settings.json`;
    expect(readOnlyCodexCommandVerdict(["RG.EXE", "theme", config], "win32").allowed).toBe(true);
    expect(readOnlyCodexCommandVerdict(["git.exe", "-C", String.raw`\\files\work trees\repo`, "status"], "win32").allowed).toBe(true);
    for (const command of [
      [String.raw`C:\repo\rg.exe`, "theme", config], ["rg.cmd", "theme", config],
      ["git.exe", "config", "user.email", "test@example.test"], ["sort", "/O", config],
      ["powershell.exe", "-Command", "Get-Content config.json"],
    ]) expect(readOnlyCodexCommandVerdict(command, "win32").allowed).toBe(false);
  });

  it("unwraps the whole-line shell string Codex 0.16x reports, without unwrapping anything that would expand", () => {
    expect(readOnlyCodexCommandVerdict("/bin/zsh -lc 'cat notes.txt'").allowed).toBe(true);
    expect(readOnlyCodexCommandVerdict("/bin/zsh -lc \"rg -n 结论 src\"").allowed).toBe(true);
    expect(readOnlyCodexCommandVerdict("bash -c 'grep -n '\\''a b'\\'' x.txt'").allowed).toBe(true);
    // Unquoted single-word commands that Codex emits without quotes.
    expect(readOnlyCodexCommandVerdict("/bin/zsh -lc pwd")).toEqual({ allowed: true });
    expect(readOnlyCodexCommandVerdict("/bin/bash -lc ls")).toEqual({ allowed: true });
    expect(readOnlyCodexCommandVerdict("sh -c date")).toEqual({ allowed: true });
    expect(readOnlyCodexCommandVerdict("/bin/zsh -lc rm").allowed).toBe(false);
    expect(readOnlyCodexCommandVerdict("/bin/zsh -lc /bin/pwd").allowed).toBe(false);
    expect(readOnlyCodexCommandVerdict("/bin/zsh -lc FOO=1").allowed).toBe(false);
    expect(readOnlyCodexCommandVerdict("/bin/zsh -lc pwd && touch x").allowed).toBe(false);
    expect(readOnlyCodexCommandVerdict("/bin/zsh -lc pwd;id").allowed).toBe(false);
    expect(readOnlyCodexCommandVerdict("/bin/zsh -lc $PWD").allowed).toBe(false);
    expect(readOnlyCodexCommandVerdict("/bin/zsh -lc ~/x").allowed).toBe(false);
    expect(readOnlyCodexCommandVerdict("/bin/zsh -lc 'touch created.txt'").allowed).toBe(false);
    expect(readOnlyCodexCommandVerdict("/bin/zsh -lc 'cat a; rm -rf b'").allowed).toBe(false);
    // Not one word: the trailing part would run as a second command.
    expect(readOnlyCodexCommandVerdict("/bin/zsh -lc 'cat a' && touch b").allowed).toBe(false);
    // Expansion inside double quotes is left wrapped and refused.
    expect(readOnlyCodexCommandVerdict("/bin/zsh -lc \"cat $(touch x)\"").allowed).toBe(false);
    expect(readOnlyCodexCommandVerdict("/bin/zsh -lc \"cat `touch x`\"").allowed).toBe(false);
  });

  it("maps the composer level to read-only", () => {
    expect(conversationIsReadOnly({ kind: "direct", approvalLevel: "readonly", leadLevel: "auto" })).toBe(true);
    expect(conversationIsReadOnly({ kind: "direct", approvalLevel: "auto", leadLevel: "auto" })).toBe(false);
    expect(conversationIsReadOnly({ kind: "group", approvalLevel: "readonly", leadLevel: "auto" })).toBe(true);
    expect(conversationIsReadOnly({ kind: "group", approvalLevel: "readonly", leadBotId: "b", leadLevel: "readonly" })).toBe(true);
    expect(conversationIsReadOnly({ kind: "group", approvalLevel: "readonly", leadBotId: "b", leadLevel: "full" })).toBe(false);
    expect(conversationIsReadOnly(undefined)).toBe(true);
  });

  it("allows read-only gh commands and refuses ones that write to GitHub (v0.8 §14)", () => {
    for (const command of [
      "gh pr list -R example-org/example-repo --state open --json number,author | jq -r '.[].number'",
      "gh pr view 2023 -R example-org/example-repo --json title,body",
      "gh pr diff 1979 -R example-org/example-repo",
      "gh pr checks 2023 -R example-org/example-repo",
      "gh run view 35191083866 -R example-org/example-repo --log-failed",
      "gh api repos/example-org/example-repo/pulls/2023/files",
      "gh api -X GET repos/example-org/example-repo/commits",
      "gh auth status",
    ]) expect(readOnlyCommandVerdict(command), command).toEqual({ allowed: true });
    for (const command of [
      "gh pr merge 2023", "gh pr comment 2023 -b hi", "gh pr review 2023 --approve", "gh pr checkout 2023", "gh pr close 2023",
      "gh pr view 2023 --web", "gh api -X POST repos/a/b/issues", "gh api repos/a/b/issues -f title=x", "gh api graphql -f query=x",
      "gh api -X GET --input payload.json repos/a/b/issues", "gh api -X GET -F body=@/etc/passwd repos/a/b/issues",
      "gh run rerun 1", "gh run watch 1", "gh run view 1 --exit-status", "gh auth login", "gh repo clone a/b",
    ]) expect(readOnlyCommandVerdict(command).allowed, command).toBe(false);
  });

  it("allows read-only glab commands and blocks mutating or token-exposing glab calls", () => {
    for (const command of [
      "glab --version",
      "glab auth status --hostname git.example.test",
      "glab mr view 1485 --comments",
      "glab mr diff 1485",
      "glab mr list",
      "glab ci status",
      "glab ci trace 99",
      "glab api projects/1/merge_requests/1485",
      "glab api -X GET projects/1/merge_requests/1485/notes",
    ]) expect(readOnlyCommandVerdict(command), command).toEqual({ allowed: true });
    for (const command of [
      "glab auth status --show-token",
      "glab auth login",
      "glab mr merge 1485",
      "glab mr approve 1485",
      "glab mr view 1485 --web",
      "glab ci retry 99",
      "glab ci trace 99 --live",
      "glab api -X POST projects/1/merge_requests/1485/notes",
      "glab api projects/1/merge_requests/1485/notes -f body=hi",
    ]) expect(readOnlyCommandVerdict(command).allowed, command).toBe(false);
  });

  it("allows double-quoted literal regex $ anchors and explicit GET gh api fields while keeping expansions and MCP item writes blocked", () => {
    for (const command of [
      'gh api "repos/o/r/git/trees/main?recursive=1" --jq \'.tree[] | .path\' | grep -E "\\.test\\.tsx?$"',
      'gh api repos/o/r/git/trees/main -f recursive=1 -X GET --jq \'.tree[] | .path\' | grep -E "^src/(main|shared)/" | grep -vE "\\.test\\.tsx?$"',
      'gh api --method=GET -F per_page=50 repos/o/r/commits',
      'grep -E "(foo$|bar$)" src/a.ts',
    ]) expect(readOnlyCommandVerdict(command), command).toEqual({ allowed: true });
    for (const command of [
      'grep -E "$HOME" src/a.ts', 'grep -E "$(id)" src/a.ts', 'grep -E "${PATH}" src/a.ts', 'grep -E "$$" src/a.ts', 'grep -E "$1" src/a.ts',
      'gh api -iXPOST repos/o/r/issues', 'gh api -sftitle=x repos/o/r/issues', 'gh api --unknown-flag repos/o/r/issues',
    ]) expect(readOnlyCommandVerdict(command).allowed, command).toBe(false);
    expect(readOnlyToolVerdict("mcp__moshi__item_list", {}).allowed).toBe(true);
    expect(readOnlyToolVerdict("mcp__moshi__item_show", { item: 1 }).allowed).toBe(true);
    for (const tool of ["mcp__moshi__item_add", "mcp__moshi__item_set", "mcp__moshi__item_comment", "mcp__moshi__item_link"]) {
      expect(readOnlyToolVerdict(tool, {}).allowed, tool).toBe(false);
    }
    expect(readOnlyToolVerdict("mcp__moshi__memory_list", {}).allowed).toBe(true);
    for (const tool of ["mcp__moshi__kb_save_document", "mcp__moshi__kb_propose_entry", "mcp__moshi__kb_generate_report", "mcp__moshi__memory_save", "mcp__moshi__memory_remove"]) {
      expect(readOnlyToolVerdict(tool, {}).allowed, tool).toBe(false);
    }
  });
});

describe("read-only command boundaries", () => {
  it("allows listing Moshi schedules and rejects all schedule writes", () => {
    expect(readOnlyToolVerdict("mcp__moshi__schedule_list", {})).toEqual({ allowed: true });
    for (const name of ["save", "toggle", "run_now"]) {
      expect(readOnlyToolVerdict(`mcp__moshi__schedule_${name}`, {})).toEqual({
        allowed: false,
        reason: "只读模式不允许修改或触发定时计划",
      });
    }
  });

  it.each([
    [null, "Bash 调用缺少命令"],
    ["ls", "Bash 调用缺少命令"],
    [{ command: "ls", run_in_background: true }, "只读模式不允许后台命令"],
  ])("explains why Bash input %j is rejected", (input, reason) => {
    expect(readOnlyToolVerdict("Bash", input)).toEqual({ allowed: false, reason });
  });

  it.each([
    [[], "空命令"],
    [[" "], "空命令"],
    [["cat", "one\ntwo"], "命令包含无法识别的控制字符"],
    [["cat", "x".repeat(3997)], "命令过长，无法确认只读"],
    [["cat", 1], "命令格式无法识别"],
  ])("rejects malformed or oversized Codex argv %#", (command, reason) => {
    expect(readOnlyCodexCommandVerdict(command)).toEqual({ allowed: false, reason });
  });

  it("applies the same 4,000-character limit in shell and argv reporting", () => {
    const file = "a".repeat(3996);
    expect(readOnlyCodexCommandVerdict(["cat", file])).toEqual({ allowed: true });
    expect(readOnlyCommandVerdict(`cat ${file}`)).toEqual({ allowed: true });
    expect(readOnlyCommandVerdict(`cat ${file}a`))
      .toEqual({ allowed: false, reason: "命令过长，无法确认只读" });
  });

  it.each([
    "cat notes\\ file.txt",
    "cat \\\nnotes.txt",
    "ls &>/dev/null | wc -l",
    "cat notes.txt>/dev/null",
    "git --no-pager",
    "git --git-dir .git worktree list",
    "git tag --list",
    "git tag",
    "git remote get-url origin",
    "git config --get user.name",
    "git stash show",
    "git stash list",
    "git reflog show",
    "git reflog",
    "date -u",
    "lsof -p 123",
    "tree -L 1",
    "xxd input.bin",
    "file -b input.bin",
    "uniq -- -input.txt",
    "hostname",
    "env",
    "command -v git",
    "type git",
    "docker --context=local stats --no-stream",
    "docker compose ps",
    "docker volume inspect cache",
  ])("allows inspection request %s", (command) => {
    expect(readOnlyCommandVerdict(command)).toEqual({ allowed: true });
  });

  it.each([
    ['cat "notes.txt', "引号不完整"],
    ["cat notes.txt\\", "命令以反斜杠结尾"],
    ["ls &>output.txt", "只读模式不允许重定向写文件"],
    ["ls 2>&log", "只读模式不允许重定向写文件"],
    ["cat <", "输入重定向缺少文件"],
    ['cat < "$HOME/notes.txt"', "只读模式不允许 shell 展开"],
    ["| wc -l", "管道两侧必须都有命令"],
    ["ls |", "管道两侧必须都有命令"],
    [">/dev/null", "空命令"],
    ["uniq -- -input.txt -output.txt", "uniq 的第二个文件参数会被写入"],
    ["xxd -r input.txt out.bin", "xxd 的第二个文件参数会被写入"],
    ["date --set=2026-12-04", "date -s 会修改系统时间"],
    ["tree -o tree.txt", "tree -o 会写文件"],
    ["file -C", "file --compile 会写 magic 数据库"],
    ["hostname build-host", "hostname 带参数会修改主机名"],
    ["env git status", "env 带参数会运行其他命令"],
    ["command git status", "command 会运行其他命令"],
    ["sed -n", "只读模式只允许 sed -n 的简单打印脚本"],
    ["git grep --open-files-in-pager pattern", "git grep 的此选项会运行外部程序"],
    ["git help --web log", "git help 的此选项会启动外部程序"],
    ["git worktree prune", "git worktree 会修改工作区"],
    ["git reflog expire", "git reflog 带参数可能删除记录"],
    ["git remote rename origin upstream", "git remote 带参数会修改远程配置或联网"],
    ["docker", "docker 缺少子命令"],
    ["docker stats", "docker stats 不加 --no-stream 不会结束"],
    ["docker compose", "docker compose 的这个子命令会修改容器"],
    ["docker volume prune", "docker volume prune 会修改容器状态"],
  ])("returns a specific refusal for %s", (command, reason) => {
    expect(readOnlyCommandVerdict(command)).toEqual({ allowed: false, reason });
  });

  it("leaves malformed shell wrappers blocked while still accepting plain command strings", () => {
    expect(readOnlyCodexCommandVerdict("git status")).toEqual({ allowed: true });
    for (const command of ["bash -c 'git status", 'bash -c "git status']) {
      expect(readOnlyCodexCommandVerdict(command)).toEqual({ allowed: false, reason: "引号不完整" });
    }
  });
});

describe("Moshi MCP read-only policy", () => {
  it.each([
    "mcp__moshi__create_task",
    "mcp__moshi__send_to_session",
    "mcp__moshi__item_archive",
    "mcp__moshi__read_future_tool",
    "mcp__moshi__list_tasks_extra",
    "mcp__moshi__kb_search",
    "mcp__other__list_tasks",
  ])("requires a trusted tool identity for %s", (tool) => {
    expect(readOnlyToolVerdict(tool, { readOnly: true, readOnlyHint: true })).toEqual({
      allowed: false,
      reason: `MCP 工具 ${tool} 的副作用未知`,
    });
  });
});

describe("read-only GitHub API requests", () => {
  it.each([
    "gh api --paginate --jq=.login user",
    "gh api -XGET -Fper_page=50 --raw-field=state=open repos/o/r/issues",
    "gh api -- repos/o/r/issues",
  ])("allows %s", (command) => {
    expect(readOnlyCommandVerdict(command)).toEqual({ allowed: true });
  });

  it.each([
    ["gh", "gh 缺少子命令"],
    ["gh pr", "gh pr  会修改 GitHub 或本机状态"],
    ["gh api --method", "gh api 缺少请求方法"],
    ["gh api -XPATCH repos/o/r/issues/1", "gh api PATCH 不是只读请求"],
    ["gh api -H Accept:application/json user", "gh api 的自定义请求头可能覆盖请求方法"],
    ["gh api -F", "gh api 缺少有效字段参数"],
    ["gh api -Fstate", "gh api 缺少有效字段参数"],
    ["gh api -XGET -Fbody=@request.json user", "gh api -F 读取本地文件不允许在只读模式使用"],
    ["gh api -f state", "gh api 缺少有效字段参数"],
    ["gh api --raw-field=state", "gh api 缺少有效字段参数"],
    ["gh api user --jq", "gh api --jq 缺少参数值"],
    ["glab ci status -l", "glab ci 的这个选项会一直等待"],
    ["glab ci status --live=true", "glab ci 的这个选项会一直等待"],
    ["glab mr view 1 --web=true", "glab --web 会打开浏览器"],
    ["glab mr view 1 -lw", "glab --web 会打开浏览器"],
    ["glab auth status --show-token=true", "glab --show-token 会暴露凭证"],
  ])("explains why %s cannot run", (command, reason) => {
    expect(readOnlyCommandVerdict(command)).toEqual({ allowed: false, reason });
  });
});
