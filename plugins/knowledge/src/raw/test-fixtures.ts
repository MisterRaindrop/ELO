// Synthetic transcripts in the shapes Claude Code and Codex write (no real conversation content).

const SESSION = "11111111-2222-4333-8444-555555555555";

export function claudeLines(options: { sessionId?: string; cwd?: string; start?: number } = {}): string[] {
  const sessionId = options.sessionId ?? SESSION;
  const cwd = options.cwd ?? "/work/demo";
  const start = options.start ?? Date.parse("2026-11-10T08:00:00Z");
  const at = (seconds: number) => new Date(start + seconds * 1000).toISOString();
  const base = { isSidechain: false, userType: "external", entrypoint: "cli", cwd, sessionId, version: "2.1.0", gitBranch: "main" };
  return [
    JSON.stringify({ type: "queue-operation", operation: "enqueue", timestamp: at(0), sessionId }),
    JSON.stringify({ type: "file-history-snapshot", messageId: "m0", snapshot: { messageId: "m0", trackedFileBackups: {} } }),
    JSON.stringify({ parentUuid: null, ...base, type: "user", message: { role: "user", content: "帮我编译 demo 项目" }, uuid: "u1", timestamp: at(1) }),
    JSON.stringify({ parentUuid: "u1", isSidechain: false, attachment: { type: "skill_listing", content: "lots of text" }, type: "attachment", uuid: "a1", timestamp: at(1), cwd, sessionId }),
    JSON.stringify({ type: "api-request-blob", sessionId, hash: "h", message: { role: "user", content: [{ type: "text", text: "request body" }] } }),
    JSON.stringify({ parentUuid: "u1", ...base, type: "assistant", message: { role: "assistant", content: [{ type: "thinking", thinking: "private reasoning", signature: "s" }] }, uuid: "x1", timestamp: at(2) }),
    JSON.stringify({ parentUuid: "x1", ...base, type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "好的，先跑构建。" }] }, uuid: "x2", timestamp: at(3) }),
    JSON.stringify({ parentUuid: "x2", ...base, type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "make build", description: "Build the project" } }] }, uuid: "x3", timestamp: at(4) }),
    JSON.stringify({ parentUuid: "x3", ...base, type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "Exit code 2\nerror: missing header", is_error: true }] }, toolUseResult: "Error: Exit code 2", uuid: "u2", timestamp: at(5) }),
    JSON.stringify({ parentUuid: "u2", ...base, type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_2", name: "Write", input: { file_path: "/work/demo/REPORT.md", content: "# 构建报告\n成功\n" } }] }, uuid: "x4", timestamp: at(6) }),
    JSON.stringify({ parentUuid: "x4", ...base, type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_2", content: "File created successfully" }] }, toolUseResult: { type: "create", filePath: "/work/demo/REPORT.md" }, uuid: "u3", timestamp: at(7) }),
    JSON.stringify({ parentUuid: "u3", ...base, type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_3", name: "Bash", input: { command: "make build CFLAGS=-I/opt/inc" } }] }, uuid: "x5", timestamp: at(8) }),
    JSON.stringify({ parentUuid: "x5", ...base, type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_3", content: "build ok", is_error: false }] }, toolUseResult: { stdout: "build ok", stderr: "", interrupted: false, isImage: false, noOutputExpected: false }, uuid: "u4", timestamp: at(9) }),
    JSON.stringify({ parentUuid: "u4", ...base, type: "user", isMeta: true, message: { role: "user", content: "<local-command-caveat>Caveat: ignore</local-command-caveat>" }, uuid: "u5", timestamp: at(10) }),
    JSON.stringify({ parentUuid: "u5", ...base, type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "构建成功，报告在 REPORT.md。" }] }, uuid: "x6", timestamp: at(11) }),
    JSON.stringify({ type: "ai-title", aiTitle: "编译 demo 项目", sessionId }),
    JSON.stringify({ type: "last-prompt", lastPrompt: "x", leafUuid: "x6", sessionId }),
  ];
}

export function codexLines(options: { id?: string; cwd?: string; start?: number; source?: unknown; parent?: string } = {}): string[] {
  const id = options.id ?? "019a0000-0000-7000-8000-000000000001";
  const cwd = options.cwd ?? "/srv/app";
  const start = options.start ?? Date.parse("2026-11-11T09:00:00Z");
  const at = (seconds: number) => new Date(start + seconds * 1000).toISOString();
  let ordinal = 0;
  const line = (type: string, payload: unknown) => JSON.stringify({ timestamp: at(ordinal), ordinal: ordinal++, type, payload });
  return [
    line("session_meta", {
      id, timestamp: at(0), cwd, originator: "codex_cli_rs", cli_version: "0.50.0",
      source: options.source ?? "cli", ...(options.parent ? { parent_thread_id: options.parent } : {}),
      git: { commit_hash: "1ead324a9c4f0b2e8d7c6b5a4f3e2d1c0b9a8f7e", branch: "feature/x", repository_url: "git@github.com:acme/app.git" },
      base_instructions: { text: "long instructions" },
    }),
    line("response_item", { type: "message", role: "developer", content: [{ type: "input_text", text: "<permissions instructions>…" }] }),
    line("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>\n  <cwd>/srv/app</cwd>\n</environment_context>" }] }),
    line("turn_context", { cwd, approval_policy: "on-request", model: "gpt-5" }),
    line("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "run the tests please" }] }),
    line("event_msg", { type: "user_message", message: "run the tests please" }),
    line("response_item", { type: "reasoning", summary: [], encrypted_content: "zzz" }),
    line("response_item", { type: "function_call", name: "shell", arguments: JSON.stringify({ command: ["bash", "-lc", "npm test"], workdir: cwd }), call_id: "call_1" }),
    line("response_item", { type: "function_call_output", call_id: "call_1", output: JSON.stringify({ output: "1 failed", metadata: { exit_code: 1, duration_seconds: 1.2 } }) }),
    line("response_item", { type: "custom_tool_call", name: "apply_patch", call_id: "call_2", input: "*** Begin Patch\n*** Add File: /srv/app/NOTES.md\n+# Notes\n+fixed the flaky test\n*** Update File: /srv/app/src/a.ts\n@@\n-old\n+new\n*** End Patch" }),
    line("response_item", { type: "custom_tool_call_output", call_id: "call_2", output: "Success. Updated the following files:\nA NOTES.md\nM src/a.ts" }),
    line("response_item", { type: "custom_tool_call", name: "exec", call_id: "call_3", input: "const r = await tools.exec_command({cmd:\"npm test -- --run\",\"workdir\":\"/srv/app\"});text(r.output)" }),
    line("response_item", { type: "custom_tool_call_output", call_id: "call_3", output: [{ type: "input_text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" }, { type: "input_text", text: "Process exited with code 0\nall passed" }] }),
    line("event_msg", { type: "token_count", info: {} }),
    line("response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: "Tests pass now." }] }),
  ];
}
