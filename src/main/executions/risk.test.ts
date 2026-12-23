import { describe, expect, it } from "vitest";
import { approvalRiskText } from "../agents/native-backends";
import { classifyRisk, pathsOutside } from "./risk";

describe("classifyRisk", () => {
  it.each([
    ["git push origin main", "hard_floor"],
    ["git -c alias.go=push go", "hard_floor"],
    ["git -c 'alias.go=push' go", "hard_floor"],
    ["g''it push origin main", "hard_floor"],
    ["gi''t push origin main", "hard_floor"],
    ["gh api -X PUT repos/o/r/pulls/1/merge", "hard_floor"],
    ["'git' 'push' origin main", "hard_floor"],
    ["\"git\" \"push\" origin main", "hard_floor"],
    ["git -C repo push", "hard_floor"],
    ["git -C push --no-pager status", "low"],
    ["git -C dir --no-pager push", "hard_floor"],
    ["git --git-dir .git --work-tree . merge topic", "hard_floor"],
    ["kubectl --context prod delete pods web", "hard_floor"],
    ["docker --context prod image push registry.example/test:v1", "hard_floor"],
    ["docker --tlsverify push registry.example/test:v1", "hard_floor"],
    ["npm --registry https://registry.example publish", "hard_floor"],
    ["terraform -chdir=infra apply", "hard_floor"],
    ["timeout -s TERM 5 nice -n 1 git push", "hard_floor"],
    ["git merge feature", "hard_floor"],
    // The shell removes backslashes and expands $'…' / $"…" before git sees its subcommand.
    ["git pu\\sh origin main", "hard_floor"],
    ["g\\it push origin main", "hard_floor"],
    ["\\git push origin main", "hard_floor"],
    ["git pu\\\nsh origin main", "hard_floor"],
    ["git $'push' origin main", "hard_floor"],
    ["git $'\\x70\\x75\\x73\\x68' origin main", "hard_floor"],
    ["git $'\\160ush' origin main", "hard_floor"],
    ["git $\"push\" origin main", "hard_floor"],
    ["sh -c 'git pu\\sh origin main'", "hard_floor"],
    ["bash -c -- 'git pu\\sh origin main'", "hard_floor"],
    ["bash -c -x 'git push origin main'", "hard_floor"],
    ["env --split-string='git\\_push\\_origin\\_main'", "hard_floor"],
    ["eval \"git pu\\sh\"", "hard_floor"],
    ["echo \"$(git pu\\sh)\"", "hard_floor"],
    ["find . -exec git push origin {} \\;", "hard_floor"],
    ["printf main | xargs -I '{}' bash -c 'git pu\\sh origin \"$1\"' _ '{}'", "hard_floor"],
    ["grep -F 'k\\ubectl' README.md", "low"],
    ["grep -F 'git push' README.md", "low"],
    ["grep -F '$(git push)' README.md", "low"],
    ["git log --grep 'git push' -- push", "low"],
    ["k\\ubectl get pods", "hard_floor"],
    ["npm pub\\lish", "hard_floor"],
    // A quoted plain word is the same word bare.
    ["'git' push origin main", "hard_floor"],
    ["\"git\" push", "hard_floor"],
    ["'git' $'\\x70ush' --force", "hard_floor"],
    ["'npm' publish", "hard_floor"],
    ["r\\m -rf build", "high"],
    ["cat notes\\ file.txt", "low"],
    ["git merge --no-ff feature", "hard_floor"],
    // Read-only history queries, not merges.
    ["git merge-base HEAD origin/main", "low"],
    ["git diff --stat $(git merge-base HEAD origin/main)..HEAD", "low"],
    ["git merge-tree HEAD feature", "low"],
    ["git fetch git@github.com:example-org/example-repo-pxf.git main; git merge-base HEAD FETCH_HEAD", "high"],
    ["git branch -D old", "hard_floor"],
    ["npm publish", "hard_floor"],
    ["gh release create v1", "hard_floor"],
    ["psql -h prod-db", "high"],
    ["curl -sI https://example.com", "high"],
    ["npm install left-pad", "high"],
    ["rm -rf build", "high"],
    ["sudo make install", "high"],
    ["cat /etc/hosts", "high"],
    ["git reset --hard HEAD~1", "high"],
    ["rm foo.txt", "high"],
    ["unlink a", "high"],
    ["find . -name '*.o' -delete", "high"],
    ["git pull", "high"],
    ["git fetch origin", "high"],
    ["git clone https://example.com/x.git", "high"],
    ["gh api -X DELETE repos/x/y", "high"],
    ["npx some-pkg", "high"],
    ["python -c \"import urllib.request\"", "high"],
    ["WebFetch {\"url\":\"https://example.com\"}", "high"],
    ["git tag -d v1", "hard_floor"],
    ["make deploy", "high"],
    ["./deploy.sh", "high"],
    ["bash -c \"make deploy\"", "high"],
    ["sh -c 'npm run release'", "high"],
    // Words in a search term or an option are not a release.
    ["grep -n -i \"toolchain\\|release\" server/build.gradle", "low"],
    ["javac --release 17 -d out Main.java", "low"],
    ["git log --grep 'deploy'", "low"],
    ["npm test", "low"],
    ["git status && git diff", "low"],
    ["cat src/a.ts | grep foo", "low"],
    ["sed -i 's/a/b/' src/x.ts", "low"],
    ["make -j8 && ./run-tests.sh", "low"],
    ["ls /tmp/build", "low"],
  ])("%s → %s", (command, risk) => {
    expect(classifyRisk(command)).toBe(risk);
  });

  it("treats absolute paths inside the working directory as low risk", () => {
    expect(classifyRisk("mkdir -p /root/work/out && python3 /root/work/a.py > /root/work/out/log", "/root/work")).toBe("low");
    expect(classifyRisk("cat /root/work/../secrets", "/root/work")).toBe("high");
    expect(classifyRisk("cat ${PWD%%/U*}/etc/passwd", "/root/work")).toBe("high");
    expect(classifyRisk("cat .''./secret", "/root/work")).toBe("high");
    expect(classifyRisk("cp /root/work/a /etc/a", "/root/work")).toBe("high");
    expect(classifyRisk("echo hi > ~/x", "/root/work")).toBe("high");
    // A bare `~`, `~user` and `${HOME}` are the home directory too.
    for (const command of ["find ~ -name AGENTS.md", "ls ~", "cat ~alice/notes", "ls ${HOME}"]) expect(classifyRisk(command, "/root/work")).toBe("high");
    expect(classifyRisk("grep -n '~' src/a.ts", "/root/work")).toBe("low");
    // Quoted, redirected from, or with a backslash the shell drops: still outside.
    for (const command of ['cat "$HOME/.ssh/id_rsa"', 'cat "${HOME}/x"', "cat <~/.ssh/id_rsa", "cat </etc/passwd", "cat \\/etc/passwd", "ls \\.\\./x"]) {
      expect(pathsOutside(command, "/root/work")).toBe(true);
    }
    expect(pathsOutside("cat x$HOME src/a\\ b.ts", "/root/work")).toBe(false);
  });

  it("treats relative paths that climb out of the working directory as high risk", () => {
    expect(classifyRisk("echo changed > ../other/config", "/root/work")).toBe("high");
    expect(classifyRisk("sed -i s/a/b/ ../../settings.json", "/root/work")).toBe("high");
    expect(classifyRisk("cat src/../../x", "/root/work")).toBe("high");
    expect(classifyRisk("cd .. && make", "/root/work")).toBe("high");
    expect(classifyRisk("git log HEAD..main", "/root/work")).toBe("low");
    expect(classifyRisk("cat ./src/a.ts", "/root/work")).toBe("low");
  });

  it("reads quoted paths with spaces, /private/tmp, and remote listing as low risk (v0.8 §14)", () => {
    const worktree = "/Users/me/Library/Application Support/moshi-hub/worktrees/example-repo-6255f2a3";
    expect(classifyRisk(`cd "${worktree}"; gh pr view 2023 -R example-org/example-repo | head -c 6000`, worktree)).toBe("low");
    expect(classifyRisk(`cat '${worktree}/src/a.c'`, worktree)).toBe("low");
    expect(classifyRisk(`cat ${worktree.replace(/ /gu, "\\ ")}/src/a.c`, worktree)).toBe("low");
    expect(classifyRisk(`cat "/Users/me/Library/Application Support/other/secret"`, worktree)).toBe("high");
    expect(classifyRisk("sleep 20; cat /private/tmp/claude-501/x/tasks/b4.output | head -400", worktree)).toBe("low");
    expect(classifyRisk("git remote -v | head -3", worktree)).toBe("low");
    expect(classifyRisk("git remote add fork git@github.com:me/x", worktree)).toBe("high");
    expect(classifyRisk("git fetch origin", worktree)).toBe("high");
  });

  it("judges a file write by where it writes, not by the words in the file", () => {
    const cwd = "/Users/me/Library/Application Support/moshi-hub-dev/worktrees/pxf-6255f2a3";
    const write = (file_path: string) => `Write\n${approvalRiskText({ file_path, content: "#!/usr/bin/env bash\nrm -rf out\njavac --release 17 Main.java\ngit push origin main\n" })}`;
    expect(classifyRisk(write(`${cwd}/server/tmp/run.sh`), cwd)).toBe("low");
    expect(classifyRisk(write("/Users/me/.zshrc"), cwd)).toBe("high");
    expect(classifyRisk(`Edit\n${approvalRiskText({ file_path: `${cwd}/a.md`, old_string: "deploy", new_string: "release" })}`, cwd)).toBe("low");
  });
});

describe("risk of shell and command options", () => {
  it.each([
    ["MODE=check git status", "low"],
    ["MODE=check", "low"],
    ["command -v kubectl", "low"],
    ["command -- kubectl get pods", "hard_floor"],
    ["env -- MODE=check git status", "low"],
    ["env -u DEBUG git status", "low"],
    ["env -iu DEBUG git status", "low"],
    ["env -S 'git status'", "low"],
    ["env --split-string 'git status'", "low"],
    ["env --split-string", "low"],
    ["exec -c -a inspector git status", "low"],
    ["exec -a deployment git merge topic", "hard_floor"],
    ["sudo git merge topic", "hard_floor"],
    ["stdbuf -o L git status", "low"],
    ["fish --command 'git status'", "low"],
    ["fish --command='git merge topic'", "hard_floor"],
    ["bash -o errexit -c 'git status'", "low"],
    ["bash -c", "low"],
    ["if git status; then git merge topic; fi", "hard_floor"],
    ["time nohup git status", "low"],
    ["(git status; git merge topic)", "hard_floor"],
    ["find . -exec printf '%s\\n' '{}' +", "high"],
    ["git clean -fd", "high"],
    ["git checkout -- src/example.ts", "high"],
    ["git stash drop", "high"],
    ["git branch -- --delete", "low"],
    ["git -c", "low"],
    ["gh -R o/r pr merge 42", "hard_floor"],
    ["gh api -X GET repos/o/r/pulls/42/merge", "high"],
    ["gh api --method=PUT repos/o/r/pulls/42/merge", "hard_floor"],
    ["gh api repos/o/r/commits", "high"],
    ["gh api --method", "high"],
    ["cargo publish", "hard_floor"],
    ["cargo test", "low"],
    ["chmod -R u+w build", "high"],
    ["chmod u+w build/a", "low"],
    ["pip --prefix build", "low"],
    ["python -c", "low"],
  ])("classifies %s as %s", (command, risk) => {
    expect(classifyRisk(command, "/workspace/project")).toBe(risk);
  });

  it.each([
    ["printf '%s' $'item\\tvalue'", "low"],
    ["printf '%s' $'\\u2713 \\U0001f680'", "low"],
    ["printf '%s' $'\\x \\U00110000'", "low"],
    ["printf '%s' $'\\cA\\z'", "low"],
    ["printf '%s' 'unfinished", "low"],
    ["printf '%s' \"line\\\ncontinued\"", "low"],
    ['printf "%s" "quoted \\"value\\""', "low"],
    ["git status # git merge topic", "low"],
    ["git status # explain\ngit merge topic", "hard_floor"],
    ["{ git status; } >| /dev/null", "low"],
    ["git status &>/dev/null", "low"],
    ["git status 2>&1", "low"],
    ["echo \"date: `date`\"", "low"],
    ["cat <(cat /outside/notes.txt)", "high"],
  ])("distinguishes shell syntax from data in %s", (command, risk) => {
    expect(classifyRisk(command, "/workspace/project")).toBe(risk);
  });

  it("keeps the highest risk across independent commands", () => {
    expect(classifyRisk("chmod -R u+w build; git status; git merge topic")).toBe("hard_floor");
    expect(classifyRisk("chmod -R u+w build; git status")).toBe("high");
    expect(classifyRisk("git status; chmod -R u+w build")).toBe("high");
  });

  it("requires manual approval when the inspection budget or nesting depth runs out", () => {
    const limit = 256 * 1024;
    const comment = "#".padEnd(limit, "a");
    expect(classifyRisk(comment)).toBe("low");
    expect(classifyRisk(comment + "a")).toBe("hard_floor");
    expect(classifyRisk("command ".repeat(15) + "git status")).toBe("low");
    expect(classifyRisk("command ".repeat(16) + "git status")).toBe("hard_floor");
    expect(classifyRisk("(".repeat(15) + "git status" + ")".repeat(15))).toBe("low");
    expect(classifyRisk("(".repeat(16) + "git status" + ")".repeat(16))).toBe("hard_floor");
  });
});
