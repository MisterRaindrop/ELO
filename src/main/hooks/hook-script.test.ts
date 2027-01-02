import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ANTIGRAVITY_HOOK_STDOUT,
  ANTIGRAVITY_TOOL_DETAIL,
  ANTIGRAVITY_TRANSCRIPT_EVENTS,
  ANTIGRAVITY_WORKING_EVENTS,
  DAEMON_BINDING,
  DAEMON_BINDING_DIR,
  DAEMON_HANDOFF,
  DAEMON_INPUT_KEPT,
  DAEMON_MARK_LOOKUP,
  HOOK_SCRIPT,
  HOOK_SUBAGENT_FILTER,
  HOOK_NESTED_AGENT_FILTER,
  HOOK_ROOT_AGENT_FILTER,
  HOOK_SHARED_CODEX_FILTER,
  TMUX_CHILD_UPDATE,
  MOSHI_PANE_BRANCH,
} from "./hook-script";
import { createHash } from "node:crypto";
import { tmuxStateKey } from "../sessions/tmux-ids";
import { listPanesCommand, paneForTarget, parsePaneStates } from "./pane-state";

const hasTmux = spawnSync("tmux", ["-V"]).status === 0;

// Runs the real hook script against a private tmux server, the same way an
// agent would invoke it from inside a pane.
describe.skipIf(!hasTmux)("moshi-hook script with tmux", () => {
  const home = mkdtempSync(join(tmpdir(), "moshi-hook-home-"));
  const socket = `moshi-hook-test-${process.pid}`;
  const script = join(home, "moshi-hook");
  const tmux = (...args: string[]): string => execFileSync("tmux", ["-L", socket, ...args], { encoding: "utf8" });
  let paneId = "";
  let tmuxEnv = "";

  beforeAll(() => {
    writeFileSync(script, HOOK_SCRIPT);
    chmodSync(script, 0o700);
    tmux("-f", "/dev/null", "new-session", "-d", "-s", "hooktest", "-x", "80", "-y", "20");
    paneId = tmux("display-message", "-p", "-t", "hooktest", "#{pane_id}").trim();
    const pid = tmux("display-message", "-p", "#{pid}").trim();
    const path = tmux("display-message", "-p", "#{socket_path}").trim();
    tmuxEnv = `${path},${pid},0`;
  });

  afterAll(() => {
    spawnSync("tmux", ["-L", socket, "kill-server"]);
    rmSync(home, { recursive: true, force: true });
  });

  const fire = (agent: string, event: string, payload: object, pane = paneId): void => {
    execFileSync(script, [agent, event], {
      input: JSON.stringify(payload),
      env: { ...process.env, HOME: home, TMUX: tmuxEnv, TMUX_PANE: pane, MOSHI_HOOK_ANY_PROCESS: "1" },
    });
  };
  const panes = () => parsePaneStates(execFileSync("sh", ["-c", listPanesCommand.replaceAll("tmux list-panes", `tmux -L ${socket} list-panes`)], { encoding: "utf8" }));

  it("records state transitions, a sequence number, and payload files", () => {
    fire("claude", "SessionStart", { session_id: "s1" });
    expect(paneForTarget(panes(), "hooktest")).toMatchObject({ state: "idle", agent: "claude", seq: 1, event: "SessionStart" });

    fire("claude", "UserPromptSubmit", { prompt: "hi" });
    expect(paneForTarget(panes(), "hooktest")).toMatchObject({ state: "working", seq: 2 });

    fire("claude", "PermissionRequest", { tool_name: "Bash", tool_input: { command: "rm -rf build" } });
    expect(paneForTarget(panes(), "hooktest")).toMatchObject({ state: "waiting_permission", detail: "rm -rf build", seq: 3 });

    fire("claude", "Stop", { last_assistant_message: "完成了" });
    expect(paneForTarget(panes(), "hooktest")).toMatchObject({ state: "idle", event: "Stop", seq: 4 });

    const paneNumber = paneId.replace("%", "");
    const stop = JSON.parse(readFileSync(join(home, ".moshi/state", `pane-${paneNumber}.stop.json`), "utf8"));
    expect(stop.last_assistant_message).toBe("完成了");
    expect(existsSync(join(home, ".moshi/state", `pane-${paneNumber}.permission.json`))).toBe(true);
    // The tmux backend reads exactly the files the hook writes.
    expect(existsSync(join(home, ".moshi/state", `${tmuxStateKey(paneId)}.stop.json`))).toBe(true);

    fire("claude", "SessionEnd", {});
    expect(paneForTarget(panes(), "hooktest")?.state).toBe("ended");
  });

  it("does nothing outside tmux and ignores unknown events", () => {
    const before = paneForTarget(panes(), "hooktest")?.seq;
    execFileSync(script, ["codex", "Stop"], { input: "{}", env: { ...process.env, HOME: home, TMUX: "", TMUX_PANE: "" } });
    fire("codex", "Notification", {});
    expect(paneForTarget(panes(), "hooktest")?.seq).toBe(before);
  });

  it.each(["SubagentStart", "SubagentStop"])("leaves parent tmux state untouched for Claude %s", (event) => {
    fire("claude", "PermissionRequest", { tool_name: "Bash", tool_input: { command: "parent command" } });
    const before = paneForTarget(panes(), "hooktest");
    fire("claude", event, { agent_id: "reviewer", agent_type: "Explore" });
    const after = paneForTarget(panes(), "hooktest")!;
    expect({ ...after, subagents: undefined }).toEqual({ ...before, subagents: undefined });
    if (event === "SubagentStart") expect(after.subagents).toMatchObject([{ agent: "claude", state: "working" }]);
    else expect(after.subagents).toBeUndefined();
  });

  it("keeps the tmux path in a pane even when daemon terminal variables leak into it", () => {
    // A stand-in moshi-pane that leaves a trace if it ever runs.
    const tool = join(home, "fake-moshi-pane.js");
    const trace = join(home, "moshi-pane-ran");
    writeFileSync(tool, `require("fs").writeFileSync(${JSON.stringify(trace)}, process.argv.slice(2).join(" "))`);
    const daemonVars = { MOSHI_PANE: "d0123456789", MOSHI_DAEMON: join(home, "no.sock"), MOSHI_NODE: process.execPath, MOSHI_PANE_TOOL: tool };
    const before = paneForTarget(panes(), "hooktest")!.seq;
    execFileSync(script, ["claude", "Stop"], {
      input: JSON.stringify({ last_assistant_message: "tmux still" }),
      env: { ...process.env, HOME: home, TMUX: tmuxEnv, TMUX_PANE: paneId, MOSHI_HOOK_ANY_PROCESS: "1", ...daemonVars },
    });
    expect(paneForTarget(panes(), "hooktest")).toMatchObject({ state: "idle", event: "Stop", seq: before + 1 });
    expect(existsSync(trace)).toBe(false);
    // Without a tmux pane the same hook goes to moshi-pane and leaves tmux alone.
    execFileSync(script, ["claude", "Stop"], {
      input: "{}",
      env: { ...process.env, HOME: home, TMUX: tmuxEnv, TMUX_PANE: "", MOSHI_HOOK_ANY_PROCESS: "1", ...daemonVars },
    });
    expect(readFileSync(trace, "utf8")).toMatch(/^hook claude Stop \d+$/u);
    expect(paneForTarget(panes(), "hooktest")?.seq).toBe(before + 1);
  });

  it("ignores child hooks before replacing parent state or saved Stop payload", () => {
    fire("antigravity", "PreInvocation", {});
    const before = paneForTarget(panes(), "hooktest");
    fire("codex", "Stop", { agent_id: "child", last_assistant_message: "child finished" });
    fire("claude", "Stop", { subagent: true });
    expect(paneForTarget(panes(), "hooktest")).toEqual(before);
  });

  it("prints nothing so agents never read hook output as instructions", () => {
    const output = execFileSync(script, ["codex", "Stop"], {
      input: "{}",
      env: { ...process.env, HOME: home, TMUX: tmuxEnv, TMUX_PANE: paneId, MOSHI_HOOK_ANY_PROCESS: "1" },
      encoding: "utf8",
    });
    expect(output).toBe("");
  });

  it("records Antigravity hook transitions and emits Antigravity's required stdout JSON", () => {
    const runAgy = (event: string, payload: object, inTmux = true): string =>
      execFileSync(script, ["antigravity", event], {
        input: JSON.stringify(payload),
        env: {
          ...process.env,
          HOME: home,
          TMUX: inTmux ? tmuxEnv : "",
          TMUX_PANE: inTmux ? paneId : "",
          MOSHI_HOOK_ANY_PROCESS: "1",
        },
        encoding: "utf8",
      });

    expect(runAgy("SessionStart", { conversationId: "c1" })).toBe("{}\n");
    expect(paneForTarget(panes(), "hooktest")).toMatchObject({ state: "idle", agent: "antigravity", event: "SessionStart" });

    expect(runAgy("PreInvocation", { invocationNum: 1 })).toBe("{}\n");
    expect(paneForTarget(panes(), "hooktest")).toMatchObject({ state: "working", agent: "antigravity", event: "PreInvocation" });

    expect(runAgy("PreToolUse", { toolCall: { id: "t1", name: "ask_question", args: {} } })).toBe("");
    expect(paneForTarget(panes(), "hooktest")).toMatchObject({ state: "working", agent: "antigravity", event: "PreToolUse", detail: "ask_question" });

    expect(runAgy("PostToolUse", { toolCall: { id: "t1", name: "ask_question", args: {} } })).toBe("{}\n");
    expect(paneForTarget(panes(), "hooktest")).toMatchObject({ state: "working", agent: "antigravity", event: "PostToolUse" });

    expect(runAgy("Stop", { terminationReason: "NO_TOOL_CALL" })).toBe('{"decision":""}\n');
    expect(paneForTarget(panes(), "hooktest")).toMatchObject({ state: "idle", agent: "antigravity", event: "Stop" });

    // Outside tmux/Moshi, Antigravity still receives its required stdout contract.
    expect(runAgy("Stop", {}, false)).toBe('{"decision":""}\n');
    expect(runAgy("PreInvocation", {}, false)).toBe("{}\n");
    expect(runAgy("PreToolUse", {}, false)).toBe("");
  });
});

describe("moshi-hook script for tmux panes", () => {
  it("writes the pane's Antigravity transcript identity at start, invocation, and stop", () => {
    const home = mkdtempSync(join(tmpdir(), "moshi-agt-transcript-"));
    const script = join(home, "moshi-hook");
    const transcript = join(home, ".moshi/state/pane-12.transcript.json");
    try {
      writeFileSync(script, HOOK_SCRIPT);
      writeFileSync(join(home, "tmux"), '#!/bin/sh\ncase "$*" in *"#{pane_pid}") printf "100\\n" ;; esac\n', { mode: 0o700 });
      for (const event of ["SessionStart", "PreInvocation", "Stop"]) {
        const payload = { conversationId: "00000000-0000-4000-8000-000000000001", transcriptPath: "/work/app/transcript_full.jsonl", event };
        execFileSync("sh", [script, "antigravity", event], { input: JSON.stringify(payload), env: {
          ...process.env, HOME: home, PATH: `${home}:${process.env.PATH}`, TMUX_PANE: "%12", MOSHI_HOOK_ANY_PROCESS: "1",
        } });
        expect(JSON.parse(readFileSync(transcript, "utf8"))).toEqual({ panePid: 100, agent: "antigravity", payload });
      }
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it.each(["SubagentStart", "SubagentStop"])("ignores Claude %s in the tmux fallback before calling tmux", (event) => {
    const home = mkdtempSync(join(tmpdir(), "moshi-subagent-tmux-"));
    const script = join(home, "moshi-hook");
    const tmux = join(home, "tmux");
    try {
      writeFileSync(script, HOOK_SCRIPT);
      writeFileSync(tmux, '#!/bin/sh\nprintf called > "$HOME/tmux-called"\n');
      chmodSync(tmux, 0o700);
      expect(execFileSync("sh", [script, "claude", event], { input: "{}", encoding: "utf8", env: {
        ...process.env, HOME: home, PATH: `${home}:${process.env.PATH}`, TMUX_PANE: "%1",
      } })).toBe("");
      expect(existsSync(join(home, "tmux-called"))).toBe(false);
      expect(existsSync(join(home, ".moshi/state/pane-1.transcript.json"))).toBe(false);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it.each(["SubagentStart", "SubagentStop"])("forwards Claude %s and its payload to moshi-pane before tmux event filtering", (event) => {
    const home = mkdtempSync(join(tmpdir(), "moshi-subagent-handoff-"));
    const script = join(home, "moshi-hook");
    const tool = join(home, "moshi-pane.cjs");
    const trace = join(home, "trace.json");
    const payload = { agent_id: "reviewer", agent_type: "Explore", session_id: "parent" };
    try {
      writeFileSync(script, HOOK_SCRIPT);
      writeFileSync(tool, `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(trace)}, JSON.stringify({ args: process.argv.slice(2), payload: JSON.parse(fs.readFileSync(0, "utf8")) }));`);
      const output = execFileSync("sh", [script, "claude", event], { input: JSON.stringify(payload), encoding: "utf8", env: {
        ...process.env, HOME: home, TMUX_PANE: "", MOSHI_PANE: "d0123456789", MOSHI_DAEMON: join(home, "daemon.sock"),
        MOSHI_NODE: process.execPath, MOSHI_PANE_TOOL: tool,
      } });
      expect(output).toBe("");
      const forwarded = JSON.parse(readFileSync(trace, "utf8"));
      expect(forwarded.args).toEqual(["hook", "claude", event, expect.stringMatching(/^\d+$/u)]);
      expect(forwarded.payload).toEqual(payload);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  const rootFilter = (command: string) => execFileSync("sh", ["-c", `
    ps() { printf '%s' "$command"; }
    command=$1; panepid=100; p=100; served=0; tmp=unused
    ${HOOK_ROOT_AGENT_FILTER}
    printf '%s:%s' "$served" "$p"
  `, "sh", command], { encoding: "utf8" });

  it.each([
    "codex app-server", "codex -c model=x app-server --listen stdio://", "node /opt/codex.js app-server",
    "sh /tmp/server-wrapper.sh app-server", "/bin/sh /tmp/daemon-server.sh UserPromptSubmit app-server",
    "sh /tmp/codex Stop app-server", "sh /tmp/codex -c model=x app-server --listen stdio://",
  ])("recognizes a shared Codex server at the pane root for %s", command => {
    expect(rootFilter(command)).toBe("1:");
  });

  it.each([
    "codex app-server --stdio", "codex -c model=x app-server --stdio", "codex exec app-server", "echo app-server",
    "codex exec review app-server", "sh /tmp/codex Stop app-server --stdio", "sh /tmp/codex exec app-server",
    "sh /tmp/server.sh exec review app-server", "sh -c echo app-server", "sh /tmp/codex -c model=x exec review app-server",
  ])("keeps %s in its original pane", command => {
    expect(rootFilter(command)).toBe("0:100");
  });

  it("tracks concurrent native children separately from parent options and transcript", () => {
    const home = mkdtempSync(join(tmpdir(), "moshi-tmux-roster-"));
    try {
      const script = join(home, "moshi-hook");
      writeFileSync(script, HOOK_SCRIPT);
      writeFileSync(join(home, "tmux"), `#!/bin/sh
case "$1:$5" in
  display-message:*moshi_children*) cat "$HOME/roster" ;;
  display-message:*) printf '111' ;;
  set-option:@moshi_children) printf '%s' "$6" > "$HOME/roster" ;;
  *) echo changed >> "$HOME/parent" ;;
esac
`, { mode: 0o700 });
      const fire = (agent: string, event: string, input: object) => execFileSync("sh", [script, agent, event], {
        input: JSON.stringify(input), env: { ...process.env, PATH: home + ":" + process.env.PATH, HOME: home, TMUX_PANE: "%1", MOSHI_HOOK_ANY_PROCESS: "1" },
      });
      const children = () => parsePaneStates("__MOSHI_PANES_BEGIN_V4__\n%1\ts\t0\t0\t1\t1\tagy\t/tmp\tidle\tantigravity\tStop\t7\t100\t\t111\t0\t"
        + readFileSync(join(home, "roster"), "utf8") + "\t\n__MOSHI_PANES_END_V4__")[0].subagents;
      const child = { conversationId: "child", rootConversationId: "parent", lastUserInput: "token=secret" };
      fire("antigravity", "PreInvocation", child);
      fire("claude", "SubagentStart", { agent_id: "reviewer" });
      fire("codex", "PermissionRequest", { subagent_id: "helper" });
      expect(children()?.map(c => [c.agent, c.state])).toEqual([["codex", "waiting"], ["claude", "working"], ["antigravity", "working"]]);
      expect(readFileSync(join(home, "roster"), "utf8")).not.toContain("secret");
      fire("codex", "Interrupt", { subagent_id: "helper" });
      fire("antigravity", "Stop", child);
      expect(children()?.map(c => c.agent)).toEqual(["claude"]);
      fire("claude", "SubagentStop", { agent_id: "reviewer" });
      expect(children()).toBeUndefined();
      expect(existsSync(join(home, "parent"))).toBe(false);
      expect(existsSync(join(home, ".moshi/state/pane-1.transcript.json"))).toBe(false);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it("binds remote Codex hooks through a four-line Rust registry", () => {
    const home = mkdtempSync(join(tmpdir(), "moshi-rust-hook-"));
    const script = join(home, "moshi-hook");
    const daemon = join(home, "remote runtime", "moshi-daemon");
    const shim = join(home, "remote runtime", "moshi-pane.shim");
    const socket = join(home, "remote runtime", "daemon.sock");
    const token = join(home, "remote runtime", "daemon.token");
    const registry = "moshi-v1-remote-12345678";
    const mark = "1234567890ab";
    const sessionId = "c5e6276a-6d40-421d-aca4-601d5d25b89b";
    try {
      mkdirSync(join(home, ".moshi", "daemons"), { recursive: true });
      mkdirSync(join(home, "remote runtime"));
      writeFileSync(join(home, ".moshi", "daemons", registry), [daemon, shim, socket, token, ""].join("\n"));
      writeFileSync(script, HOOK_SCRIPT);
      writeFileSync(shim, "moshi-daemon pane\n");
      writeFileSync(daemon, `#!/bin/sh
[ "$1" = "$EXPECTED_SHIM" ] && [ "$MOSHI_DAEMON" = "$EXPECTED_SOCKET" ] &&
  [ "$MOSHI_DAEMON_TOKEN_FILE" = "$EXPECTED_TOKEN" ] || exit 1
shift
case "$1" in
  find-bind) [ "$2" = ${mark} ] && printf 'remote-pane 1234\\n' ;;
  hook) printf '%s\\n' "$@" > "$HOME/args"; cat > "$HOME/payload" ;;
esac
`, { mode: 0o700 });
      writeFileSync(join(home, "ps"), "#!/bin/sh\nprintf 'codex app-server\\n'\n", { mode: 0o700 });
      writeFileSync(join(home, "tmux"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
      const fire = (event: string, payload: object) => execFileSync("sh", [script, "codex", event], {
        input: JSON.stringify(payload),
        encoding: "utf8",
        env: {
          ...process.env, HOME: home, PATH: `${home}:${process.env.PATH}`, TMUX: "", TMUX_PANE: "",
          MOSHI_PANE: "", MOSHI_HOOK_ANY_PROCESS: "0",
          EXPECTED_SHIM: shim, EXPECTED_SOCKET: socket, EXPECTED_TOKEN: token,
        },
      });
      expect(fire("UserPromptSubmit", { session_id: sessionId, prompt: `[moshi:${mark}]` })).toBe("");
      expect(readFileSync(join(home, ".moshi", "state", `session-${sessionId}`), "utf8"))
        .toBe(`moshi ${registry} remote-pane 1234\n`);
      const payload = { session_id: sessionId, last_assistant_message: "remote reply" };
      expect(fire("Stop", payload)).toBe("");
      expect(readFileSync(join(home, "args"), "utf8").trimEnd().split("\n"))
        .toEqual(["hook", "codex", "Stop", expect.stringMatching(/^\d+$/u), "--bound", "remote-pane", "1234"]);
      expect(readFileSync(join(home, "payload"), "utf8")).toBe(JSON.stringify(payload));
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
  it.each([
    [{ tool_input: { agent_id: "child", subagent: true } }, "applied"],
    [{ prompt: 'literal "agent_id": "child"', subagent: false }, "applied"],
    [{ agent_id: "   " }, "applied"],
    [{ agent_id: " child " }, ""],
    [{ subagent_id: "child" }, ""],
    [{ conversationId: "child", rootConversationId: "root" }, ""],
    [{ conversationId: "root", rootConversationId: "root" }, "applied"],
    [{ conversationId: "root", tool_input: { rootConversationId: "other" } }, "applied"],
    [{ tool_input: { safe: true }, subagent: true }, ""],
  ])("filters only top-level child conversation facts: %j", (payload, expected) => {
    const root = mkdtempSync(join(tmpdir(), "moshi-child-filter-"));
    const file = join(root, "input.json");
    writeFileSync(file, JSON.stringify(payload));
    try {
      const output = execFileSync("sh", ["-c", `tmp=$1\n${HOOK_SUBAGENT_FILTER}\nprintf applied`, "sh", file], { encoding: "utf8" });
      expect(output).toBe(expected);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.each(["echo codex", "/tools/2.1.3", "cat /tmp/antigravity.log"])("does not confuse %s with an outer Agent", (command) => {
    const output = execFileSync("sh", ["-c", `
      ps() { printf '%s' "$command"; }
      command=$1
      moshi_seen=codex; moshi_previous=codex; p=100; tmp=unused
      ${HOOK_NESTED_AGENT_FILTER}
      printf applied
    `, "sh", command], { encoding: "utf8" });
    expect(output).toBe("applied");
  });
  it.each(["agy", "claude", "codex"])("filters a nested codex hook inside %s before applying it", (parent) => {
    const output = execFileSync("sh", ["-c", `
      ps() { case "$*" in *130) printf 'codex exec task';; *120) printf 'sh -c task';; *110) printf '${parent}';; esac; }
      rm() { :; }
      tmp=unused-test-payload
      n=0
      for p in 130 120 110; do
        ${HOOK_NESTED_AGENT_FILTER}
        n=$((n + 1))
      done
      printf applied
    `], { encoding: "utf8" });
    expect(output).toBe("");
  });

  it("does not consult a different daemon runtime sharing the same hook home", () => {
    const home = mkdtempSync(join(tmpdir(), "moshi-hook-runtime-"));
    try {
      const dir = join(home, ".moshi", "daemons");
      mkdirSync(dir, { recursive: true });
      const tool = join(home, "probe");
      writeFileSync(tool, "printf '%s\\n' \"$MOSHI_DAEMON_TOKEN_FILE\"\n");
      for (const name of ["one", "two"]) {
        writeFileSync(join(dir, name), ["/bin/sh", tool, "/short/daemon.sock", join(home, name, "new.token"), ""].join("\n"));
      }
      const run = (name: string) => execFileSync("/bin/sh", ["-c",
        MOSHI_PANE_BRANCH + '\nmoshi_in=retained; moshi_tool "$1" find-bind 1234567890ab || :', "hook", name,
      ], { encoding: "utf8", env: { HOME: home, MOSHI_DAEMON_TOKEN_FILE: join(home, "one", "old.token") } });
      expect(run("one").trim()).toBe(join(home, "one", "new.token"));
      expect(run("two")).toBe("");
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it("isolates daemon-originated binding creation, expiry and removal across a shared HOME", () => {
    const home = mkdtempSync(join(tmpdir(), "binding-"));
    try {
      const script = join(home, "hook");
      writeFileSync(script, HOOK_SCRIPT);
      writeFileSync(join(home, "tool"), "cat >/dev/null; exit 3\n");
      writeFileSync(join(home, "ps"), "#!/bin/sh\necho 'codex app-server'\n", { mode: 0o700 });
      writeFileSync(join(home, "tmux"), "#!/bin/sh\necho 'abc123abc123 %4 5432'\n", { mode: 0o700 });
      for (const rt of ["a", "b"]) mkdirSync(join(home, rt));
      const fire = (rt: string, event: string, mark?: string) => execFileSync("/bin/sh", [script, "codex", event], {
        input: JSON.stringify({ session_id: "same", prompt: mark && "[moshi:" + mark + "]" }),
        env: { HOME: home, PATH: home + ":/usr/bin:/bin", MOSHI_PANE: "test", MOSHI_DAEMON: join(home, rt, "daemon"),
          MOSHI_NODE: "/bin/sh", MOSHI_PANE_TOOL: join(home, "tool"), MOSHI_DAEMON_TOKEN_FILE: join(home, rt, "daemon.token") },
      });
      const binding = (rt: string) => join(home, rt, "hook-bindings", "session-same");
      fire("a", "UserPromptSubmit", "abc123abc123");
      expect(readFileSync(binding("a"), "utf8")).toBe("%4 5432\n");
      fire("b", "SessionStart");
      fire("b", "UserPromptSubmit", "000000000000");
      fire("b", "UserPromptSubmit", "abc123abc123");
      fire("b", "UserPromptSubmit");
      expect(existsSync(binding("b"))).toBe(false);
      expect(readFileSync(binding("a"), "utf8")).toBe("%4 5432\n");
      expect(existsSync(join(home, ".moshi/state/session-same"))).toBe(false);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it("is pinned: any change bumps HOOK_SCRIPT_VERSION (v21) and this hash together", () => {
    expect(HOOK_SCRIPT).toContain("agent hook v21.");
    expect(createHash("sha256").update(HOOK_SCRIPT).digest("hex")).toBe("e208dfaeb89d1e47df926d61bd496ed632b0ac0a600fa2af645deee7385d0181");
  });

  it("is the v11 tmux script plus only its Moshi daemon and Antigravity parts", () => {
    // v12 added the MOSHI_PANE hand-off; v13 the session binding across tmux panes and daemon
    // terminals; v15 Antigravity stdout/events/toolCall detail; v17 its transcript events, v18 the tmux child roster,
    // v19 shared app-server shell wrappers, v20 runtime-scoped registry lookups, v21 isolated bindings.
    // Strip those parts and restore the old version line to get the v11 script byte for byte.
    let v11 = HOOK_SCRIPT.replace("agent hook v21. Usage: moshi-hook <codex|claude|antigravity>", "agent hook v11. Usage: moshi-hook <codex|claude>");
    v11 = v11.replace(HOOK_ROOT_AGENT_FILTER, "")
      .replace(HOOK_NESTED_AGENT_FILTER + HOOK_SHARED_CODEX_FILTER + '    [ "$served" = 1 ] && break\n',
        '    case "$(ps -o command= -p "$p" 2>/dev/null)" in *" app-server"*) served=1; p=""; break ;; esac\n' + HOOK_NESTED_AGENT_FILTER)
      .replace('    [ -z "$moshi_child" ] || { rm -f "$tmp"; exit 0; }\n', "")
      .replace("  SubagentStart|SubagentStop) state=child ;;\n", "")
      .replace('if [ -z "$moshi_child" ]; then\n', "")
      .replace('else\n  rm -f "$tmp"\nfi\nnow=$(date +%s)', 'now=$(date +%s)')
      .replace(TMUX_CHILD_UPDATE, "");
    for (const part of [
      HOOK_SUBAGENT_FILTER,
      HOOK_NESTED_AGENT_FILTER,
      MOSHI_PANE_BRANCH,
      DAEMON_INPUT_KEPT,
      DAEMON_MARK_LOOKUP,
      DAEMON_BINDING,
      DAEMON_BINDING_DIR,
      DAEMON_HANDOFF,
      ANTIGRAVITY_HOOK_STDOUT,
      ANTIGRAVITY_WORKING_EVENTS,
      ANTIGRAVITY_TRANSCRIPT_EVENTS,
      ANTIGRAVITY_TOOL_DETAIL,
    ]) {
      expect(v11.split(part)).toHaveLength(2);
      v11 = v11.replace(part, "");
    }
    v11 = v11.replaceAll("$binddir", "$dir");
    expect(createHash("sha256").update(v11).digest("hex")).toBe("c58c09bbdefc630c613f6fb257e30ac4d87ee679559a41c44b6cada76ba26c13");
    // The hand-off only runs without a tmux pane; the daemon parts of the tmux path only act on a
    // marker no tmux pane has, or on a binding to a daemon terminal ("moshi ...").
    expect(MOSHI_PANE_BRANCH).toContain('\nif [ -z "$TMUX_PANE" ] && [ -n "$MOSHI_PANE" ] && [ -n "$MOSHI_DAEMON" ]; then\n');
    expect(DAEMON_MARK_LOOKUP).toContain('if [ -z "$target" ]; then');
    expect(DAEMON_BINDING.trim().startsWith('[ "$bpane" = moshi ] &&')).toBe(true);
    expect(DAEMON_HANDOFF).toContain('[ -z "$TMUX_PANE" ] && [ -n "$moshi_name" ] &&');
  });

  it("names a pane's state files the way the tmux backend reads them", () => {
    expect(HOOK_SCRIPT).toContain(`pane=$(printf '%s' "$TMUX_PANE" | tr -cd '0-9')\nbase="$dir/pane-$pane"`);
    expect(tmuxStateKey("%12")).toBe("pane-12");
    expect(() => tmuxStateKey("pane-12")).toThrow("Invalid tmux pane id");
  });
});
