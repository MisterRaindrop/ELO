import { appendFile, link, mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { daemonStateKey, hookStateDir } from "../agent/hook-files";
import { createRequestRouter, type RouterContext } from "../server/daemon-request-router";
import { antigravityBrainRoot, type TerminalBrain } from "./antigravity-tasks";
import * as processInfo from "./process-info";
import { findNestedAgents, normaliseCommandName, parseDetailedPsRows, parsePsRows, terminalAgents, treeHasAgent } from "./process-info";

const processQuery = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async importOriginal => {
  const { promisify } = await import("node:util");
  return {
    ...(await importOriginal<typeof import("node:child_process")>()),
    execFile: Object.assign(vi.fn(), { [promisify.custom]: processQuery }),
  };
});

describe("normaliseCommandName (tmux parse_window_name)", () => {
  it("reports a login shell, a path and a quoted command the way tmux does", () => {
    expect(normaliseCommandName("-zsh")).toBe("zsh");
    expect(normaliseCommandName("/bin/bash")).toBe("bash");
    expect(normaliseCommandName("exec vim file.txt")).toBe("vim");
    expect(normaliseCommandName('"node" script.js')).toBe("node");
    expect(normaliseCommandName("")).toBe("");
  });

  it("keeps Claude Code's native build as its bare version, as BotSupervisor expects", () => {
    // ~/.local/share/claude/versions/2.0.14 runs as a process named after the file.
    expect(normaliseCommandName("2.0.14")).toMatch(/^\d+\.\d+\.\d+$/u);
    expect(normaliseCommandName("/Users/me/.local/share/claude/versions/2.0.14")).toBe("2.0.14");
  });
});

describe("findNestedAgents", () => {
  const discover = (ps: string, rootPid = 100) => findNestedAgents(parseDetailedPsRows(ps), rootPid);

  it("requires a strictly higher ancestor agent inside the terminal tree", () => {
    expect(discover("100 1 zsh\n110 100 codex\n120 100 claude\n130 110 sh -c tool\n140 130 agy\n150 1 gemini\n160 150 codex"))
      .toEqual([{ pid: 140, agent: "antigravity", command: "agy" }]);
    expect(discover("100 1 codex\n110 100 claude")).toEqual([{ pid: 110, agent: "claude", command: "claude" }]);
    expect(discover("90 1 claude\n100 90 zsh\n110 100 codex")).toEqual([]);
  });

  it.each([
    ["node /opt/@openai/codex/bin/codex.js", "/opt/bin/codex", "codex"],
    ["bun /opt/@google/gemini-cli/dist/index.js", "gemini", "gemini"],
    ["npx --yes @anthropic-ai/claude-code", "claude", "claude"],
    ["npm exec -- codex", "codex", "codex"],
    ["npm exec -p @openai/codex -- codex", "codex", "codex"],
    ["bun run /opt/@qwen-code/qwen-code/dist/index.js", "qwen", "qwen"],
    ["deno run /tools/qwen", "qwen", "qwen"],
  ])("collapses immediate %s wrappers without double counting", (wrapper, child, agent) => {
    expect(discover(`100 1 zsh\n110 100 ${wrapper}\n120 110 ${child}`)).toEqual([]);
    expect(discover(`100 1 agy\n110 100 ${wrapper}\n120 110 ${child}`))
      .toEqual([{ pid: 120, agent, command: child }]);
  });

  it("does not collapse a separately invoked agent of the same kind", () => {
    expect(discover("100 1 codex\n110 100 sh -c codex exec\n120 110 node /opt/@openai/codex/bin/codex.js\n130 120 codex exec task"))
      .toEqual([{ pid: 130, agent: "codex", command: "codex exec task" }]);
    expect(discover("100 1 claude\n110 100 claude nested")).toHaveLength(1);
    expect(discover("100 1 node /opt/@anthropic-ai/claude-code/cli.js\n110 100 sh -c claude\n120 110 claude nested"))
      .toEqual([{ pid: 120, agent: "claude", command: "claude nested" }]);
  });

  it("follows the agent-router launch into one dedicated stdio child under agy", () => {
    const router = "node /opt/homebrew/bin/agent-router run codex --session 2cd57db1-89ac-4d9a-a512-19dc193daa61";
    const ps = "100 1 zsh\n110 100 agy\n120 110 " + router;
    expect(discover(ps)).toEqual([{ pid: 120, agent: "codex", command: "agent-router run codex" }]);
    expect(discover(ps + "\n130 120 codex app-server --stdio"))
      .toEqual([{ pid: 130, agent: "codex", command: "codex app-server --stdio" }]);
    expect(discover("100 1 claude\n110 100 codex -c model=x app-server --stdio"))
      .toMatchObject([{ pid: 110, agent: "codex" }]);
    expect(discover("100 1 agy\n110 100 codex app-server --stdio")).toHaveLength(1);
    expect(discover(ps + "\n130 120 codex app-server --listen ws://localhost:8000")).toEqual([]);
  });

  it.each(["agent-router run claude", "bun /opt/agent-router run --quiet claude",
    "deno run /opt/agent-router run --session abc claude", "npx -y agent-router run --model=x claude"])
    ("recognizes %s and collapses its child", (router) => {
      const ps = "100 1 agy\n110 100 " + router;
      expect(discover(ps)).toMatchObject([{ pid: 110, agent: "claude" }]);
      expect(discover(ps + "\n120 110 claude")).toMatchObject([{ pid: 120, agent: "claude" }]);
    });

  it("ignores other router commands and agent names in unrelated arguments", () => {
    expect(discover("100 1 agy\n110 100 agent-router list codex\n120 100 agent-router run other claude\n130 100 node server.js agent-router run codex")).toEqual([]);
  });

  it.each(["codex app-server", "codex -c model=x app-server", "codex app-server --listen ws://localhost:8888",
    "codex app-server --stdio-extra", "node /opt/@openai/codex/bin/codex.js app-server"])
    ("excludes %s and the sessions served by it", (server) => {
      expect(discover(`100 1 claude\n110 100 ${server}\n120 110 codex exec task`)).toEqual([]);
      expect(discover(`100 1 ${server}\n110 100 claude`)).toEqual([]);
      expect(discover("100 1 claude\n110 100 codex exec app-server")).toHaveLength(1);
    });

  it("collapses package launchers across their intermediate shell", () => {
    const launch = "110 100 npm exec -- codex\n120 110 sh -c codex\n130 120 node /opt/@openai/codex/bin/codex.js\n140 130 codex";
    expect(discover(`100 1 zsh\n${launch}`)).toEqual([]);
    expect(discover(`100 1 claude\n${launch}`)).toEqual([{ pid: 140, agent: "codex", command: "codex" }]);
    expect(discover("100 1 claude\n110 100 sh -c codex\n120 110 codex")).toEqual([{ pid: 120, agent: "codex", command: "codex" }]);
  });

  it.each(["claude", "codex", "antigravity", "agy", "gemini", "opencode", "goose", "aider", "pi", "kimi", "qwen"])
    ("recognizes %s and bounds its command hint", (name) => {
      const result = discover(`100 1 claude\n110 100 /tools/${name} ${"x".repeat(100)}`);
      expect(result).toMatchObject([{ pid: 110, agent: name === "agy" ? "antigravity" : name }]);
      expect(result[0].command).toHaveLength(80);
    });

  it("matches package scripts and native Claude while ignoring agents mentioned in arguments", () => {
    expect(discover("100 1 claude\n110 100 node --no-warnings /opt/@mariozechner/pi-coding-agent/dist/cli.js\n120 100 /home/me/claude/versions/2.1.3"))
      .toMatchObject([{ agent: "pi" }, { agent: "claude" }]);
    expect(discover("100 1 claude\n110 100 echo codex\n120 100 cat /tmp/claude\n130 100 node server.js codex\n140 100 sh -c gemini\n150 100 /tools/2.1.3"))
      .toEqual([]);
  });

  it("deduplicates PIDs, handles unsorted rows and stops on malformed cyclic ancestry", () => {
    expect(discover("120 110 codex\n110 100 sh\n100 1 claude\n120 110 codex" )).toHaveLength(1);
    expect(discover("100 110 claude\n110 100 codex")).toHaveLength(1);
  });
});

describe("idle Antigravity terminal tasks", () => {
  const session = "11111111-1111-4111-8111-111111111111";
  const other = "22222222-2222-4222-8222-222222222222";
  const now = Date.parse("2026-12-30T10:00:00Z");
  const started = now - 30_000;
  const terminalId = "d0000000123";
  let scope: TerminalBrain;
  let meta: string, transcript: string;
  const tree = "100 1 Ss 01:45 -zsh\n110 100 S+ 01:30 /opt/homebrew/bin/agy\n";
  const child = "120 110 S 00:30 /bin/sleep 600";
  const discover = (ps = tree + child) => terminalAgents(parseDetailedPsRows(ps, now), 100, scope, now);
  const record = (step_index: number, fields: object) => JSON.stringify({
    step_index, source: "MODEL", created_at: new Date(started).toISOString(), ...fields,
  }) + "\n";
  const start = (command: unknown = "sleep 600", daemon?: boolean | string, overrides: object = {}) =>
    record(7, { type: "PLANNER_RESPONSE", tool_calls: [{ name: "update_steps" },
      { name: "run_command", args: { CommandLine: command, IsDaemon: daemon } }] })
    + record(9, { type: "GENERIC", status: "RUNNING", content: "Created At: 2026-12-30T09:59:30Z\n"
      + "Tool is running as a background task with task id: " + session + "/task-9\n"
      + "Task Description: token=privatevalue\nTask logs are available at: file:///private/log", ...overrides });
  const complete = (result: string, owner = session, source = "SYSTEM") => record(10, {
    type: "SYSTEM_MESSAGE", source, content: "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n"
      + "[Message] timestamp=2026-12-30T09:59:59Z sender=" + owner + "/task-9 priority=MESSAGE_PRIORITY_HIGH "
      + 'content=Task id "' + owner + '/task-9" ' + result,
  });
  const metadata = (overrides: object = {}) => JSON.stringify({
    panePid: 100, agent: "antigravity", payload: { session_id: session, transcript_path: transcript }, ...overrides,
  });
  beforeEach(async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "agy-terminal-"));
    const brainRoot = antigravityBrainRoot({ HOME: homeDir })!;
    scope = { homeDir, terminalId, brainRoot, createdAtMs: now - 120_000 };
    meta = join(hookStateDir(homeDir), daemonStateKey(terminalId) + ".transcript.json");
    transcript = join(brainRoot, session, ".system_generated", "logs", "transcript.jsonl");
    await mkdir(dirname(meta), { recursive: true });
    await mkdir(dirname(transcript), { recursive: true });
    await writeFile(meta, metadata());
    await writeFile(transcript, start());
  });
  afterEach(async () => {
    processQuery.mockReset();
    await rm(scope.homeDir, { recursive: true, force: true });
  });

  it("only probes Brain through processInfo for idle Antigravity terminals", async () => {
    const options = new Map<string, string>();
    const terminal = { id: terminalId, pid: 100, createdAtMs: scope.createdAtMs, foregroundName: "agy",
      getOption: (key: string) => options.get(key) };
    try {
      vi.stubEnv("ANTIGRAVITY_HOME", dirname(scope.brainRoot));
      vi.spyOn(Date, "now").mockReturnValue(now);
      processQuery.mockResolvedValue({ stdout: tree + child });
      vi.spyOn(processInfo, "foregroundProcessGroup").mockResolvedValue(110);
      vi.spyOn(processInfo, "processCwd").mockResolvedValue("/tmp");
      const probe = vi.spyOn(processInfo, "nestedAgentsInProcessTree");
      const route = createRequestRouter({
        homeDir: scope.homeDir, host: { get: () => terminal },
      } as unknown as RouterContext);
      const info = () => route("test", { type: "processInfo", id: "read", payload: { id: terminalId } });
      for (const [agent, state] of [["claude", "idle"], ["antigravity", "working"], ["antigravity", "ended"]]) {
        options.set("@moshi_agent", agent);
        options.set("@moshi_state", state);
        expect(await info()).not.toHaveProperty("nestedAgents");
        expect(probe).toHaveBeenLastCalledWith(100, undefined);
      }
      options.set("@moshi_state", "idle");
      expect(await info()).toMatchObject({ nestedAgents: [{ pid: 120, command: "task-9", agent: "antigravity" }] });
      expect(probe).toHaveBeenLastCalledWith(100, scope);
      expect(processQuery).toHaveBeenCalledTimes(4); // Two tree queries share a single ps per request.
      expect(processQuery).toHaveBeenLastCalledWith("ps", ["-A", "-ww", "-o", "pid=,ppid=,stat=,etime=,args="], expect.anything());
      await appendFile(transcript, complete("was cancelled."));
      expect(await info()).not.toHaveProperty("nestedAgents");
      processQuery.mockResolvedValueOnce({ stdout: tree + "125 110 S 00:26 codex app-server --stdio" });
      expect(await info()).toMatchObject({ agentInTree: true, nestedAgents: [{ pid: 125, agent: "codex" }] });
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  });

  it.each(["/opt/tools/agy", "sh /bin/agy", "node /pkg/antigravity-cli/dist/index.js", "npx -y antigravity-cli"])
    ("locates the actual agy parent through %s", async launcher => {
      const ps = tree.replace("/opt/homebrew/bin/agy", launcher);
      expect(await discover(ps + child)).toHaveLength(1);
      if (!launcher.startsWith("/")) {
        expect(await discover(ps + "115 110 S 00:50 /bin/agy\n120 115 S 00:30 sleep 600")).toEqual([
          { pid: 120, agent: "antigravity", command: "task-9" },
        ]);
      }
    });

  it("keeps a tmux pane identity separate from a daemon terminal and still requires its live root", async () => {
    scope = { ...scope, terminalId: "%7", tmux: true };
    expect(await discover()).toEqual([]);
    const paneMeta = join(hookStateDir(scope.homeDir), "pane-7.transcript.json");
    await writeFile(paneMeta, metadata({ panePid: 101 }));
    expect(await discover()).toEqual([]);
    await writeFile(paneMeta, metadata({ payload: { conversationId: session, transcriptPath: transcript } }));
    expect(await discover()).toEqual([{ agent: "antigravity", pid: 120, command: "task-9" }]);
    scope.terminalId = "%../7";
    expect(await discover()).toEqual([]);
  });

  it("preserves agent discovery on an older ps without attributing shell tasks from untimed rows", async () => {
    const unavailable = { code: 1 };
    processQuery.mockRejectedValueOnce(unavailable).mockResolvedValueOnce({ stdout: "100 1 agy\n120 100 sleep 600" });
    expect(await processInfo.nestedAgentsInProcessTree(100, scope)).toEqual([]);
    processQuery.mockRejectedValueOnce(unavailable).mockResolvedValueOnce({ stdout: "100 1 agy\n120 100 codex app-server --stdio" });
    expect(await processInfo.nestedAgentsInProcessTree(100, scope)).toMatchObject([{ pid: 120, agent: "codex" }]);
    processQuery.mockRejectedValueOnce({ code: "EPERM" });
    expect(await processInfo.nestedAgentsInProcessTree(100, scope)).toEqual([]);
    expect(processQuery).toHaveBeenCalledTimes(5);
  });

  it("matches a live command and returns only the task id until its authoritative completion", async () => {
    const expected = [{ agent: "antigravity", pid: 120, command: "task-9" }];
    expect(await discover()).toEqual(expected);
    await appendFile(transcript, complete("was canceled", other) + complete("finished with result:", session, "MODEL"));
    expect(await discover()).toEqual(expected);
    await appendFile(transcript, complete("finished with result:\nCommand exited with code 0."));
    expect(await discover()).toEqual([]);
    await writeFile(transcript, start() + complete("was canceled with result:"));
    expect(await discover()).toEqual([]);
  });

  it("keeps nested CLI arguments private before and after the parent Stop", async () => {
    const rows = parseDetailedPsRows(tree + "120 110 S 00:30 codex exec token=privatevalue /private/log", now);
    for (const brain of [undefined, scope]) {
      expect(await terminalAgents(rows, 100, brain, now)).toEqual([{ pid: 120, agent: "codex", command: "codex" }]);
    }
  });

  it.each(["npm run build", "/bin/zsh -lc 'npm run build'", "node /tools/npm-cli.js run build"])
    ("accepts a JSON-encoded CommandLine with a live %s", async command => {
      await writeFile(transcript, start(JSON.stringify("npm run build"), "false"));
      expect(await discover(tree + "120 110 S+ 00:30 " + command)).toEqual([{ agent: "antigravity", pid: 120, command: "task-9" }]);
    });

  it("never counts a daemon, a different session, a stale or incomplete call, or quoted tool output", async () => {
    for (const text of [
      start("sleep 600", true), start("sleep 600", "true"), start("sleep 600", false, { status: "DONE" }),
      start("sleep 600", false, { source: "USER" }), start().replace(session, other), start().replace("run_command", "other"),
      start().replace("Tool is running", "Output\nTool is running"), start().split("\n")[1], start() + '{"step_index":',
      start("sleep 600", false, { created_at: new Date(now + 1000).toISOString() }),
    ]) {
      await writeFile(transcript, text);
      expect(await discover()).toEqual([]);
    }
    scope.createdAtMs = now - 3_600_000;
    await writeFile(transcript, start("sleep 600", false, { created_at: new Date(now - 1_800_000).toISOString() }));
    expect(await discover(tree + "120 110 S 30:00 sleep 600")).toEqual([]);
  });

  it("requires a unique, contemporaneous child even when an old task log still exists", async () => {
    const dir = join(scope.brainRoot, session, ".system_generated", "tasks");
    await mkdir(dir);
    await writeFile(join(dir, "task-9.log"), "private output");
    for (const ps of [
      tree, tree + "120 100 S 00:30 sleep 600", tree + "120 110 S 00:30 sleep 601",
      tree + "120 110 Z 00:30 sleep 600", tree + "120 110 S 00:01 sleep 600",
      tree + "120 110 S 01:29 sleep 600", tree + child + "\n130 110 S 00:30 sleep 600",
      tree.replace("bin/agy", "bin/claude") + child, tree + "120 110 S 00:30 echo sleep 600",
      tree + "120 110 S 00:45 node mcp-stdio\n130 120 S 00:30 sleep 600",
    ]) expect(await discover(ps)).toEqual([]);
    expect(await terminalAgents(parseDetailedPsRows(tree + child, now), 100)).toEqual([]);
    expect(await terminalAgents(parseDetailedPsRows("100 1 agy\n120 100 sleep 600"), 100, scope, now)).toEqual([]);
    const second = start().replace('"step_index":7', '"step_index":10').replace('"step_index":9', '"step_index":12').replace("task-9", "task-12");
    await writeFile(transcript, start() + second);
    expect(await discover()).toEqual([]);
    await writeFile(transcript, start("sleep 600", true) + second);
    expect(await discover()).toEqual([]);
  });

  it("does not forward prompt arguments when a nested CLI wins over Brain evidence", async () => {
    expect(await discover(tree + "120 110 S 00:30 codex exec token=privatevalue /private/log"))
      .toEqual([{ pid: 120, agent: "codex", command: "codex" }]);
  });

  it("excludes MCP helpers even on a command match and never duplicates a nested agent", async () => {
    for (const command of ["node /tools/mcp-stdio", "node /tools/daemon-entry.js", "npx gemini-api-docs", "moshi-mcp-stdio"]) {
      await writeFile(transcript, start(command));
      expect(await discover(tree + "120 110 S 00:30 " + command)).toEqual([]);
      expect(await discover(tree + "120 110 S 00:30 " + command + "\n130 120 S 00:30 codex")).toEqual([]);
    }
    const router = "node /opt/homebrew/bin/agent-router run codex --session abc";
    await writeFile(transcript, start(router));
    expect(await discover(tree + "120 110 S 00:30 " + router + "\n130 120 S 00:29 codex app-server --stdio"))
      .toEqual([{ pid: 130, agent: "codex", command: "codex app-server --stdio" }]);
  });

  it("pins the hook to the terminal, user, session and exact transcript, rejecting missing and oversized metadata", async () => {
    for (const raw of [
      "invalid", metadata({ panePid: 101 }), metadata({ agent: "claude" }), metadata({ padding: "x".repeat(65_536) }),
      metadata({ payload: { session_id: other, transcript_path: transcript } }),
      metadata({ payload: { session_id: "../" + session, transcript_path: transcript } }),
      metadata({ payload: { session_id: session, transcript_path: transcript.replace("/logs/", "/logs/../logs/") } }),
    ]) {
      await writeFile(meta, raw);
      expect(await discover()).toEqual([]);
    }
    await rm(meta);
    expect(await discover()).toEqual([]);
  });

  it("refuses symlinked state, transcript files, hard links and linked path components", async () => {
    for (const path of [meta, transcript, dirname(transcript), join(scope.brainRoot, session), scope.brainRoot, dirname(scope.brainRoot)]) {
      await rename(path, path + ".real");
      await symlink(path + ".real", path);
      expect(await discover()).toEqual([]);
      await rm(path);
      await rename(path + ".real", path);
    }
    await link(transcript, transcript + ".other");
    expect(await discover()).toEqual([]);
  });

  it("accepts CLI 1.6.7 metadata, prefers compact logs and falls back only on absence", async () => {
    const full = join(dirname(transcript), "transcript_full.jsonl");
    const payload = { conversationId: session, rootConversationId: session, transcriptPath: full };
    await writeFile(meta, metadata({ payload }));
    await writeFile(full, start("sleep 600", true));
    expect(await discover()).toEqual([{ agent: "antigravity", pid: 120, command: "task-9" }]);
    await rm(transcript);
    await writeFile(full, start());
    expect(await discover()).toHaveLength(1);
    await symlink(full, transcript);
    expect(await discover()).toEqual([]);
    await rm(transcript);
    await link(full, transcript);
    expect(await discover()).toEqual([]);
    await rm(transcript);
    await link(full, full + ".link");
    expect(await discover()).toEqual([]);
    await rm(full + ".link");
    for (const fields of [
      { conversationId: "../" + session }, { session_id: other }, { rootConversationId: other },
      { transcriptPath: full.replace("/logs/", "/logs/./") }, { transcriptPath: "file://" + full },
      { transcript_path: "file://" + full }, { transcriptPath: full + ".old" },
    ]) {
      await writeFile(meta, metadata({ payload: { ...payload, ...fields } }));
      expect(await discover()).toEqual([]);
    }
    await writeFile(meta, metadata({ payload: { session_id: session, transcriptPath: transcript } }));
    expect(await discover()).toHaveLength(1);
    await rename(full, full + ".real");
    await symlink(full + ".real", full);
    expect(await discover()).toEqual([]);
  });

  it("matches long JSON-encoded heredocs, macOS ps escapes and literal backslashes without disclosing arguments", async () => {
    const command = "python3 - <<'PY'\n\tprint('token=privatevalue\\\\012')\r\n#" + "x".repeat(6000) + "\nPY";
    const escaped = command.replaceAll("\\", "\\\\").replaceAll("\n", "\\012").replaceAll("\t", "\\011").replaceAll("\r", "\\015");
    await writeFile(transcript, start(JSON.stringify(command)));
    const expected = [{ pid: 120, agent: "antigravity", command: "task-9" }];
    expect(await discover(tree + "120 110 S 00:30 /bin/zsh -c " + escaped)).toEqual(expected);
    const rows = parseDetailedPsRows(tree + child, now);
    rows[2].command = "bash -lc " + command;
    expect(await terminalAgents(rows, 100, scope, now)).toEqual(expected);
    for (const suffix of ["\0", "\x1b", "\u202e", "\u200b", "\x7f", "a".repeat(65_536)]) {
      const body = "sleep 600" + suffix;
      await writeFile(transcript, start(JSON.stringify(body)));
      expect(await discover(tree + "120 110 S 00:30 zsh -c " + body)).toEqual([]);
    }
  });

  it.each([
    "cargo test -p elo-connectors-mcp", "vitest run mcp.test.ts", "echo agent-router daemon-entry.js",
    '" /path with spaces/foo" "bar"', '"/usr/bin/foo" "bar"',
    "cd ios && FOO=1 xcodebuild -destination 'generic/platform=iOS' 2>&1 | tail -n 50",
    "(cd ios && env FOO=1 xcodebuild) | tail -50",
  ])("keeps the entire shell body %s", async command => {
    for (const encoded of [command, JSON.stringify(command)]) {
      await writeFile(transcript, start(encoded));
      expect(await discover(tree + "120 110 S 00:30 /bin/zsh -lc " + command)).toEqual([
        { pid: 120, agent: "antigravity", command: "task-9" },
      ]);
      expect(await discover(tree + "120 110 S 00:30 /bin/zsh -lc " + command + " && true")).toEqual([]);
    }
  });

  it("preserves parallel tool slots across checkpoint and system rows, time bounds and daemon flags", async () => {
    const task = (index: number) => record(index, { type: "GENERIC", status: "RUNNING",
      content: "Tool is running as a background task with task id: " + session + "/task-" + index });
    const command = (CommandLine: string, IsDaemon: unknown, WaitMsBeforeAsync?: unknown) =>
      ({ name: "run_command", args: { CommandLine, IsDaemon, WaitMsBeforeAsync } });
    for (const wait of ["10000", 10000]) {
      const planner = record(2, { type: "PLANNER_RESPONSE", tool_calls: [{ name: "call_mcp_tool" },
        command("sleep 100", true), command("sleep 600", null, wait), command("sleep 900", "false")] });
      await writeFile(transcript, planner + record(3, { type: "GENERIC", status: "DONE" })
        + record(4, { type: "SYSTEM_MESSAGE", source: "SYSTEM" }) + task(5)
        + record(6, { type: "CHECKPOINT", source: "SYSTEM" }) + task(7) + task(8));
      const ps = tree + "120 110 S 00:43 sleep 600\n121 110 S 00:30 sleep 100\n122 110 S 00:30 sleep 900";
      expect(await discover(ps)).toEqual([
        { agent: "antigravity", pid: 120, command: "task-7" }, { agent: "antigravity", pid: 122, command: "task-8" },
      ]);
      for (const elapsed of ["00:44", "00:26"]) expect(await discover(tree + child.replace("00:30", elapsed))).toEqual([]);
    }
    await writeFile(transcript, record(5, { type: "PLANNER_RESPONSE", tool_calls: [command("sleep 600", false)] }) + task(9));
    expect(await discover()).toHaveLength(1);
    await writeFile(transcript, record(5, { type: "PLANNER_RESPONSE", tool_calls: [command("sleep 600", false), command("sleep 60", true)] }) + task(9));
    expect(await discover()).toEqual([]);
  });

  it("backfills a large output and still respects later completion and cancellation", async () => {
    await writeFile(transcript, start() + record(10, { type: "GENERIC", content: "x".repeat(280_000) }) + record(11, { type: "PLANNER_RESPONSE" }));
    expect(await discover()).toHaveLength(1);
    await appendFile(transcript, complete("was cancelled."));
    expect(await discover()).toEqual([]);
  });

  it("looks only at the bounded tail and skips a cut first row", async () => {
    const large = record(44, { content: "x".repeat(1_100_000) });
    await writeFile(transcript, start() + large);
    expect(await discover()).toEqual([]);
    await writeFile(transcript, large + start());
    expect(await discover()).toEqual([{ agent: "antigravity", pid: 120, command: "task-9" }]);
    await rm(transcript);
    expect(await discover()).toEqual([]);
  });
});

describe("treeHasAgent", () => {
  const ps = [
    "  100     1 -zsh",
    "  200   100 node /opt/homebrew/bin/codex --model x",
    "  300     1 /usr/local/bin/claude",
    "  400   100 node /srv/claude-notes/tool.js",
  ].join("\n");

  it("finds claude or codex by program name under the root only", () => {
    const rows = parsePsRows(ps);
    expect(treeHasAgent(rows, 100)).toBe(true);
    expect(treeHasAgent(rows, 400)).toBe(false);
    expect(treeHasAgent(parsePsRows("  100 1 -zsh\n  400 100 node /srv/claude-notes/tool.js"), 100)).toBe(false);
  });
});
