import { describe, expect, it } from "vitest";
import { summarizeToolCall, unwrapShellCommand, type ToolSummaryInput } from "./tool-summary";

describe("unwrapShellCommand", () => {
  it.each(["/bin/zsh -lc", "/bin/bash -lc", "zsh -lc", "bash -lc", "sh -c", "/bin/sh -c"])("unwraps %s and matching quotes", (wrapper) => {
    expect(unwrapShellCommand(`${wrapper} 'cat /Users/dev/skills/SKILL.md'`)).toBe("cat /Users/dev/skills/SKILL.md");
    expect(unwrapShellCommand(`${wrapper} "git status"`)).toBe("git status");
    expect(unwrapShellCommand(`${wrapper} git status`)).toBe("git status");
  });

  it("preserves quoting within scripts and removes only the wrapper's escaping", () => {
    expect(unwrapShellCommand(`/bin/zsh -lc 'cat "/Users/dev/My Skills/SKILL.md"'`)).toBe('cat "/Users/dev/My Skills/SKILL.md"');
    expect(unwrapShellCommand(String.raw`bash -lc "echo \"hello\""`)).toBe('echo "hello"');
    expect(unwrapShellCommand(`bash -lc "echo '\\d'"`)).toBe("echo '\\d'");
    expect(unwrapShellCommand(`bash -lc 'sh -c "git status"'`)).toBe("git status");
  });

  it.each(["", "cat 'some file'", "bash --version", "zsh -lc 'unterminated", "fish -c 'git status'", "echo $(date)"])("leaves ordinary or malformed input intact: %j", (raw) => {
    expect(unwrapShellCommand(`  ${raw}  `)).toBe(raw);
  });
});

describe("summarizeToolCall", () => {
  it("turns the screenshot's wrapped shell command into a semantic file read", () => {
    expect(summarizeToolCall({ tool: "exec_command", command: "/bin/zsh -lc 'cat /Users/dev/.agents/skills/orca-cli/SKILL.md'" })).toEqual({
      summary: "读取 SKILL.md", rawDetail: "cat /Users/dev/.agents/skills/orca-cli/SKILL.md",
    });
  });

  it.each<[ToolSummaryInput, string]>([
    [{ tool: "Read", filePath: "/tmp/SKILL.md" }, "读取 SKILL.md"],
    [{ tool: "Edit", detail: '{"file_path":"src/BotWorkspace.tsx","old_string":"before","new_string":"after"}' }, "编辑 BotWorkspace.tsx"],
    [{ tool: "mcp__filesystem__read_file", detail: '{"path":"/tmp/readme.md"}' }, "读取 readme.md"],
    [{ tool: "fileChange", filePath: "src/BotWorkspace.tsx" }, "编辑 BotWorkspace.tsx"],
    [{ tool: "apply_patch", detail: "*** Begin Patch\n*** Update File: src/app.ts\n@@\n-before\n+after\n*** End Patch" }, "编辑 app.ts"],
    [{ tool: "apply_patch", detail: JSON.stringify({ patch: "*** Update File: src/app.ts\n@@\n-before\n+after" }) }, "编辑 app.ts"],
    [{ command: 'cat "/tmp/My Skills/SKILL.md"' }, "读取 SKILL.md"],
    [{ command: "sed -n '1,100p' src/app.ts" }, "读取 app.ts"],
    [{ command: "sed -i 's/before/after/' src/app.ts" }, "编辑 app.ts"],
    [{ command: "head -n 20 README.md" }, "读取 README.md"],
    [{ command: "cat a.ts b.ts" }, "读取 a.ts 等 2 个文件"],
    [{ command: "ls -la src" }, "查看目录"],
    [{ command: "rg --files src" }, "查看目录"],
    [{ command: "rg -n --glob '*.tsx' 'Orca' src" }, "搜索仓库 “Orca”"],
    [{ command: "grep -R -e Orca src" }, "搜索仓库 “Orca”"],
    [{ tool: "Grep", pattern: "Orca" }, "搜索仓库 “Orca”"],
    [{ tool: "WebSearch", query: "Orca runtime" }, "搜索网页 “Orca runtime”"],
    [{ tool: "WebFetch", url: "https://example.com" }, "获取 https://example.com"],
    [{ command: "gh api repos/stablyai/orca" }, "查询 GitHub API"],
    [{ command: "curl https://api.github.com/repos/stablyai/orca" }, "查询 GitHub API"],
    [{ command: "bash -lc 'git status'" }, "运行 git status"],
    [{ tool: "Bash", detail: '{"command":"npm test"}' }, "运行 npm test"],
    [{ tool: "shell", detail: JSON.stringify({ command: ["/bin/zsh", "-lc", 'cat "/tmp/My Skills/SKILL.md"'] }) }, "读取 SKILL.md"],
    [{ tool: "shell", detail: '{"command":["git","status"]}' }, "运行 git status"],
    [{ tool: "LS" }, "查看目录"],
    [{ tool: "unknown" }, "调用 unknown"],
    [{ tool: "unknown", detail: '{"data":"raw input"}' }, "调用 unknown"],
    [{}, "工具调用"],
  ])("summarizes %j", (input, summary) => {
    expect(summarizeToolCall(input).summary).toBe(summary);
  });

  it.each(["cat a.ts && rm b.ts", "cat a.ts; npm test", "cat a.ts\nnpm test", "cat a.ts | sort", "cat $(echo filename)"])("keeps compound scripts visible: %s", (command) => {
    expect(summarizeToolCall({ command })).toEqual({ summary: `运行 ${command.replace(/\s+/gu, " ")}`, rawDetail: command });
  });

  it("clips only the one-line summary while retaining the full input", () => {
    const command = `custom-tool ${"long-argument ".repeat(30)}`.trim();
    const result = summarizeToolCall({ command: `zsh -lc '${command}'` });
    expect(result.summary.length).toBeLessThanOrEqual(80);
    expect(result.summary.endsWith("…")).toBe(true);
    expect(result.rawDetail).toBe(command);
    expect(summarizeToolCall({ tool: "custom", detail: "invalid {\njson" })).toEqual({ summary: "invalid { json", rawDetail: "invalid {\njson" });
  });
});
