import { describe, expect, it } from "vitest";
import { clipMiddle } from "./clip";
import { parseClaudeLine } from "./parse-claude";
import { parseCodexLine } from "./parse-codex";
import { newParseContext, type LineResult } from "./parse-types";
import { claudeLines, codexLines } from "./test-fixtures";

function parseAll(lines: string[], parse: typeof parseClaudeLine) {
  const context = newParseContext();
  const results: LineResult[] = lines.map((line, index) => parse(line, index + 1, context));
  return {
    records: results.flatMap((result) => result.records),
    meta: Object.assign({}, ...results.map((result) => result.meta ?? {})),
    writes: results.flatMap((result) => result.writes ?? []),
  };
}

describe("Claude transcript parser", () => {
  it("keeps words, tool calls and results and drops the rest", () => {
    const { records, meta, writes } = parseAll(claudeLines(), parseClaudeLine);
    expect(records.map((record) => [record.role, record.line])).toEqual([
      ["user", 3], ["assistant", 7], ["tool_call", 8], ["tool_result", 9], ["tool_call", 10], ["tool_result", 11],
      ["tool_call", 12], ["tool_result", 13], ["assistant", 15],
    ]);
    const all = JSON.stringify(records);
    for (const dropped of ["private reasoning", "request body", "lots of text", "Caveat"]) expect(all).not.toContain(dropped);
    expect(records[2]).toMatchObject({ tool: "Bash", command: "make build", text: "Build the project" });
    expect(records[3]).toMatchObject({ tool: "Bash", isError: true, exitCode: 2 });
    expect(records[4]).toMatchObject({ tool: "Write", path: "/work/demo/REPORT.md" });
    expect(records[7]).toMatchObject({ tool: "Bash", exitCode: 0 });
    expect(records[0].ts).toBe(Date.parse("2026-11-10T08:00:01Z"));
    expect(meta).toMatchObject({ title: "编译 demo 项目", cwd: "/work/demo", gitBranch: "main", agentSessionId: "11111111-2222-4333-8444-555555555555" });
    expect(writes).toEqual([{ path: "/work/demo/REPORT.md", content: "# 构建报告\n成功\n", ts: Date.parse("2026-11-10T08:00:06Z") }]);
  });

  it("ignores broken lines", () => {
    expect(parseClaudeLine("{not json", 1, newParseContext()).records).toEqual([]);
    expect(parseClaudeLine("[]", 1, newParseContext()).records).toEqual([]);
  });

  it("marks injected notifications as system", () => {
    const line = JSON.stringify({ type: "user", message: { role: "user", content: "<task-notification>done</task-notification>" }, timestamp: "2026-11-10T08:00:00Z" });
    expect(parseClaudeLine(line, 1, newParseContext()).records[0]).toMatchObject({ role: "system" });
  });

  it("skips CLI fallback transcripts by their working directory", () => {
    const cwd = "/var/folders/demo/T/moshi-kb-cli-abcdef/child";
    expect(parseClaudeLine(claudeLines({ cwd })[2], 3, newParseContext())).toMatchObject({ records: [], meta: { cwd, skip: true } });
    expect(parseClaudeLine(claudeLines({ cwd: "/work/my-moshi-kb-cli-demo" })[2], 3, newParseContext()).records).toHaveLength(1);
  });
});

describe("Codex rollout parser", () => {
  it("keeps messages, calls and outputs with exit codes and patch paths", () => {
    const { records, meta, writes } = parseAll(codexLines(), parseCodexLine);
    expect(records.map((record) => record.role)).toEqual(["user", "tool_call", "tool_result", "tool_call", "tool_result", "tool_call", "tool_result", "assistant"]);
    expect(records[0].text).toBe("run the tests please");
    expect(records[1]).toMatchObject({ tool: "shell", command: "npm test" });
    expect(records[2]).toMatchObject({ tool: "shell", exitCode: 1, isError: true, text: "1 failed" });
    expect(records[3]).toMatchObject({ tool: "apply_patch", path: "/srv/app/NOTES.md" });
    expect(records[5]).toMatchObject({ tool: "exec", command: "npm test -- --run" });
    expect(records[6]).toMatchObject({ tool: "exec", exitCode: 0 });
    expect(JSON.stringify(records)).not.toContain("environment_context");
    expect(meta).toMatchObject({ agentSessionId: "019a0000-0000-7000-8000-000000000001", cwd: "/srv/app", remoteUrl: "git@github.com:acme/app.git", gitBranch: "feature/x" });
    expect(writes.map((write) => [write.path, write.content])).toEqual([["/srv/app/NOTES.md", "# Notes\nfixed the flaky test\n"], ["/srv/app/src/a.ts", undefined]]);
  });

  it("marks guardian sub-agents as skipped and others as children of their thread", () => {
    const guardian = parseCodexLine(codexLines({ source: { subagent: { other: "guardian" } }, parent: "p1" })[0], 1, newParseContext());
    expect(guardian.meta).toMatchObject({ skip: true });
    const child = parseCodexLine(codexLines({ source: { subagent: { other: "worker" } }, parent: "p1" })[0], 1, newParseContext());
    expect(child.meta).toMatchObject({ parentSessionId: "p1" });
    expect(child.meta?.skip).toBeUndefined();
  });

  it("skips CLI fallback directories in both session metadata and turn context", () => {
    const cwd = "C:\\Temp\\moshi-kb-cli-abcdef\\child";
    const lines = codexLines({ cwd });
    for (const index of [0, 3]) {
      expect(parseCodexLine(lines[index], index + 1, newParseContext())).toMatchObject({ records: [], meta: { cwd, skip: true } });
    }
    expect(parseCodexLine(codexLines({ cwd: "/work/my-moshi-kb-cli-demo" })[0], 1, newParseContext()).meta?.skip).toBeUndefined();
  });
});

describe("clipMiddle", () => {
  it("keeps the first and last 2 KB of long output", () => {
    const text = `${"a".repeat(3000)}MIDDLE${"z".repeat(3000)}`;
    const clipped = clipMiddle(text);
    expect(clipped.startsWith("a".repeat(2048))).toBe(true);
    expect(clipped.endsWith("z".repeat(2048))).toBe(true);
    expect(clipped).not.toContain("MIDDLE");
    expect(clipped).toContain("省略 1910 字节");
    expect(clipMiddle("short")).toBe("short");
  });

  it("never splits a multi-byte character or a marker", () => {
    const text = `${"编".repeat(2000)}${"x".repeat(2000)}`;
    const clipped = clipMiddle(text);
    expect(Buffer.byteLength(clipped.split("\n")[0])).toBeLessThanOrEqual(2048);
    expect(clipped).not.toContain("�");
    const marker = "[已脱敏:api-key:0123abcd]";
    const around = `${"a".repeat(2040)}${marker}${"b".repeat(5000)}`;
    expect(clipMiddle(around).split("\n")[0]).toBe("a".repeat(2040));
  });
});
