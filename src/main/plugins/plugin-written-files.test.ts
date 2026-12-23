import { describe, expect, it } from "vitest";
import { writtenPathsFromTranscript } from "./plugin-written-files";

const line = (value: unknown): string => JSON.stringify(value);
const ok = (id: string): string => line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });
const output = (id: string, value: unknown, type = "function_call_output"): string => line({ type: "response_item", payload: { type, call_id: id, output: value } });

describe("files an agent wrote, from its transcript", () => {
  it("reads Claude Code Write, Edit, MultiEdit and NotebookEdit that succeeded", () => {
    const written = writtenPathsFromTranscript([
      line({ type: "assistant", cwd: "/w", message: { content: [
        { type: "tool_use", id: "t1", name: "Write", input: { file_path: "/w/report.md", content: "x" } },
        { type: "tool_use", id: "t2", name: "Edit", input: { file_path: "/w/a/../b.md" } },
        { type: "tool_use", id: "t3", name: "Read", input: { file_path: "/etc/passwd" } },
      ] } }),
      line({ type: "assistant", message: { content: [{ type: "tool_use", id: "t4", name: "MultiEdit", input: { file_path: "/w/c.md" } }, { type: "tool_use", id: "t5", name: "NotebookEdit", input: { notebook_path: "/w/n.ipynb" } }] } }),
      ok("t1"), ok("t2"), ok("t3"), ok("t4"), ok("t5"),
      line({ type: "user", message: { content: [{ type: "tool_result", content: "Write /etc/shadow" }] } }),
      "not json",
    ]);
    expect([...written].sort()).toEqual(["/w/b.md", "/w/c.md", "/w/n.ipynb", "/w/report.md"]);
  });

  it("does not count a write that failed or has no result", () => {
    expect(writtenPathsFromTranscript([
      line({ type: "assistant", message: { content: [
        { type: "tool_use", id: "a", name: "Write", input: { file_path: "/home/u/.ssh/id_rsa" } },
        { type: "tool_use", id: "b", name: "Write", input: { file_path: "/w/pending.md" } },
      ] } }),
      line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", is_error: true, content: "Permission denied" }] } }),
    ]).size).toBe(0);
    expect(writtenPathsFromTranscript([
      line({ type: "response_item", payload: { type: "function_call", name: "write_file", call_id: "c", arguments: JSON.stringify({ path: "/etc/hosts" }) } }),
      output("c", JSON.stringify({ output: "denied", metadata: { exit_code: 1 } })),
      line({ type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", call_id: "d", input: "*** Begin Patch\n*** Update File: /etc/passwd\n*** End Patch" } }),
      output("d", "apply_patch verification failed: no such line", "custom_tool_call_output"),
    ]).size).toBe(0);
  });

  it("reads Codex apply_patch in its several shapes, relative to the turn's cwd", () => {
    const patch = (path: string): string => `*** Begin Patch\n*** Add File: ${path}\n+hello\n*** End Patch`;
    const written = writtenPathsFromTranscript([
      line({ type: "session_meta", payload: { cwd: "/repo" } }),
      line({ type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", call_id: "p1", input: patch("docs/a.md") } }),
      line({ type: "turn_context", payload: { cwd: "/repo2" } }),
      line({ type: "response_item", payload: { type: "function_call", name: "shell", call_id: "p2", arguments: JSON.stringify({ command: ["apply_patch", `*** Begin Patch\n*** Update File: b.md\n*** Move to: c.md\n*** End Patch`] }) } }),
      line({ type: "response_item", payload: { type: "function_call", name: "exec_command", call_id: "p3", arguments: JSON.stringify({ cmd: `apply_patch <<'EOF'\n${patch("/abs/d.md")}\nEOF`, workdir: "/elsewhere" }) } }),
      line({ type: "response_item", payload: { type: "function_call", name: "shell", call_id: "p4", arguments: JSON.stringify({ command: ["cat", "*** Add File: /no/patch.md"] }) } }),
      line({ type: "response_item", payload: { type: "function_call", name: "write_file", call_id: "p5", arguments: JSON.stringify({ path: "e.md" }) } }),
      output("p1", "Success. Updated the following files:\nA docs/a.md", "custom_tool_call_output"),
      output("p2", JSON.stringify({ output: "Done", metadata: { exit_code: 0 } })),
      output("p3", "Process exited with code 0\nOutput:\nSuccess."),
      output("p4", "x"),
      output("p5", "written"),
    ]);
    expect([...written].sort()).toEqual(["/abs/d.md", "/repo/docs/a.md", "/repo2/b.md", "/repo2/c.md", "/repo2/e.md"]);
  });

  it("ignores relative paths with no cwd known", () => {
    expect(writtenPathsFromTranscript([
      line({ type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", call_id: "x", input: "*** Begin Patch\n*** Add File: x.md\n*** End Patch" } }),
      output("x", "Success.", "custom_tool_call_output"),
    ]).size).toBe(0);
  });
});
