// moshi-pane's control handshake and routing, with a deterministic in-memory socket transport.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EXIT_NOT_PLACED, findBind, hookDetail, main, openControl, runHook, runsAgent, walkToRoot } from "./moshi-pane";
import { shortDaemonSocketDirPrefix } from "./endpoint/daemon-socket-endpoint-path";
import { daemonStateKey, hookStateDir } from "./agent/hook-files";
import { PROTOCOL_VERSION } from "./protocol/daemon-protocol";

const hookRows = vi.hoisted(() => new Map<number, { ppid: number; command: string }>());
vi.mock("node:net", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:net")>(), connect: vi.fn(),
}));
vi.mock("./agent/hook-owner", async (importOriginal) => ({
  ...await importOriginal<typeof import("./agent/hook-owner")>(),
  processTable: vi.fn(async () => hookRows),
}));

describe("moshi-pane control connection", () => {
  let root: string;
  let savedTmp: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "zmp-"));
    savedTmp = process.env.TMPDIR;
    process.env.TMPDIR = root;
    vi.mocked(connect).mockReset();
    hookRows.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    if (savedTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = savedTmp;
    rmSync(root, { recursive: true, force: true });
  });

  it.skipIf(process.platform === "win32")("never sends the token to a relocated socket in a directory that is not private", async () => {
    const dir = `${shortDaemonSocketDirPrefix()}${process.getuid!()}`;
    expect(dir.startsWith(root)).toBe(true);
    mkdirSync(join(dir, "abc"), { recursive: true });
    chmodSync(dir, 0o755);
    const socketPath = join(dir, "abc", "moshi-v1-x.sock");
    await expect(openControl(socketPath, "secret-token")).rejects.toThrow(/not a private directory/);
    expect(connect).not.toHaveBeenCalled();
  });

  function hookHarness(raw: string, options: {
    info?: { pid: unknown } | Error;
    ids?: string[];
    stdinError?: boolean;
    hookError?: string;
  } = {}) {
    const requests: { type: string; payload: Record<string, unknown> }[] = [];
    const socketPath = join(root, "hook.sock");
    const tokenFile = join(root, "token");
    writeFileSync(tokenFile, "  fixture-token\n");
    const hello = vi.fn();
    const closed = vi.fn();
    vi.mocked(connect).mockImplementation(() => {
      const socket = new EventEmitter() as Socket;
      socket.setEncoding = vi.fn(() => socket);
      socket.destroy = vi.fn(() => { closed(); socket.emit("close"); return socket; });
      socket.write = vi.fn((data: string) => {
        const frame = JSON.parse(data);
        const send = (response: object) => {
          const line = JSON.stringify(response) + "\n";
          queueMicrotask(() => {
            socket.emit("data", line.slice(0, 5));
            socket.emit("data", line.slice(5));
          });
        };
        if (frame.type === "hello") {
          hello(frame);
          send({ type: "hello", ok: true });
          return true;
        }
        requests.push(frame);
        const payload = frame.type === "info" ? options.info ?? { pid: 100 }
          : frame.type === "findByOption" ? options.ids ?? []
          : options.hookError ? new Error(options.hookError) : { applied: false, seq: 7 };
        send(payload instanceof Error
          ? { id: frame.id, ok: false, error: payload.message }
          : { id: frame.id, ok: true, payload });
        return true;
      }) as typeof socket.write;
      queueMicrotask(() => socket.emit("connect"));
      return socket;
    });
    vi.spyOn(process.stdin, "on").mockImplementation(((event: string, cb: (...args: unknown[]) => void) => {
      if (event === "data") {
        const bytes = Buffer.from(raw);
        const middle = Math.floor(bytes.length / 2);
        cb(bytes.subarray(0, middle));
        cb(bytes.subarray(middle));
      }
      if (event === "end" && !options.stdinError) queueMicrotask(() => cb());
      if (event === "error" && options.stdinError) queueMicrotask(() => cb(new Error("stdin closed")));
      return process.stdin;
    }) as typeof process.stdin.on);
    return { requests, closed, hello, env: { HOME: root, MOSHI_PANE: "d1", MOSHI_DAEMON: socketPath, MOSHI_DAEMON_TOKEN_FILE: tokenFile } };
  }

  it.each([
    ["PreToolUse", { agent_id: "child", agent_type: "Explore", tool_name: "Read" }, false],
    ["SessionStart", { subagent: true, session_id: "child" }, false],
    ["SubagentStart", {}, false], ["SubagentStop", {}, false],
    ["Stop", {}, true], ["PermissionRequest", { tool_name: "Bash" }, true], ["SessionStart", {}, true],
    ["PreToolUse", { subagent_id: "native", role: "Review" }, true],
  ])("routes child %s to the roster without writing parent payload or transcript files", async (event, payload, nested) => {
    hookRows.set(100, { ppid: 1, command: "zsh" });
    if (nested) hookRows.set(110, { ppid: 100, command: "agy" });
    hookRows.set(120, { ppid: nested ? 110 : 100, command: "codex exec task" });
    const t = hookHarness(JSON.stringify(payload));
    const dir = hookStateDir(root); mkdirSync(dir, { recursive: true });
    const files = ["transcript", "stop", "permission", "start"].map((kind) => join(dir, `${daemonStateKey("d1")}.${kind}.json`));
    for (const file of files) writeFileSync(file, "parent facts");
    expect(await runHook(["codex", event, "120"], t.env)).toBe(0);
    const hook = t.requests.find((request) => request.type === "hookEvent")!.payload;
    expect(hook).toMatchObject({ id: "d1", event, agentPid: 120, subagent: { kind: nested && !("subagent_id" in payload) ? "nested" : "subagent" } });
    if (nested) expect(hook.subagent).toHaveProperty("pid", 120);
    if (event === "SubagentStart" || event === "SubagentStop") expect(hook.subagent).toHaveProperty("id", "subagent:codex:default");
    expect(hook).not.toHaveProperty("payload");
    for (const file of files) expect(readFileSync(file, "utf8")).toBe("parent facts");
  });

  it("routes a dedicated agent-router Codex stdio hook to the nested roster without overwriting agy's transcript", async () => {
    hookRows.set(100, { ppid: 1, command: "zsh" });
    hookRows.set(110, { ppid: 100, command: "agy" });
    hookRows.set(120, { ppid: 110, command: "node /opt/homebrew/bin/agent-router run codex --session abc" });
    hookRows.set(130, { ppid: 120, command: "codex app-server --stdio" });
    const t = hookHarness(JSON.stringify({ session_id: "child" }));
    const dir = hookStateDir(root);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, daemonStateKey("d1") + ".transcript.json");
    writeFileSync(path, "parent facts");
    expect(await runHook(["codex", "SessionStart", "130"], t.env)).toBe(0);
    expect(t.requests.find(request => request.type === "hookEvent")?.payload).toMatchObject({
      id: "d1", agentPid: 130, subagent: { kind: "nested", pid: 130 },
    });
    expect(readFileSync(path, "utf8")).toBe("parent facts");
  });

  it.each(["outside", "served parent", "served child"])("keeps the process ownership check for %s hooks", async (kind) => {
    hookRows.set(120, { ppid: kind === "outside" ? 1 : 100, command: kind.startsWith("served") ? "codex app-server" : "codex" });
    const t = hookHarness(JSON.stringify(kind === "served child" ? { agent_id: "child" } : {}));
    expect(await runHook(["codex", "Stop", "120"], t.env)).toBe(kind === "served parent" ? EXIT_NOT_PLACED : 0);
    expect(t.requests.some((request) => request.type === "hookEvent")).toBe(false);
  });

  it("authenticates the control stream and persists the parent Stop payload with its transcript identity", async () => {
    const sessionId = "01234567-89ab-cdef-0123-456789abcdef";
    const launchId = "0123456789abcdef";
    const payload = { session_id: sessionId, transcript_path: "/workspace/run.jsonl", cwd: "/workspace", reply: "猫" };
    const raw = JSON.stringify(payload, null, 2);
    hookRows.set(120, { ppid: 100, command: "codex" });
    const t = hookHarness(raw);
    expect(await runHook(["codex", "Stop", "120"], { ...t.env, MOSHI_LAUNCH_ID: launchId })).toBe(0);

    expect(connect).toHaveBeenCalledWith(t.env.MOSHI_DAEMON);
    expect(t.hello).toHaveBeenCalledExactlyOnceWith({
      type: "hello", version: PROTOCOL_VERSION, role: "control",
      token: "fixture-token", clientId: `moshi-pane-${process.pid}`,
    });
    expect(t.requests).toMatchObject([
      { id: "p1", type: "info", payload: { id: "d1" } },
      { id: "p2", type: "info", payload: { id: "d1" } },
      { id: "p3", type: "hookEvent", payload: {
        id: "d1", event: "Stop", agent: "codex", detail: "", nowSec: expect.any(Number),
        agentPid: 120, launchId, session: { sessionId, transcriptPath: payload.transcript_path, cwd: payload.cwd }, payload: raw,
      } },
    ]);
    const base = join(hookStateDir(root), daemonStateKey("d1"));
    expect(readFileSync(`${base}.stop.json`, "utf8")).toBe(raw);
    expect(JSON.parse(readFileSync(`${base}.transcript.json`, "utf8"))).toEqual({ panePid: 100, agent: "codex", payload });
    expect(readdirSync(hookStateDir(root)).sort()).toEqual(["moshi-d1.stop.json", "moshi-d1.transcript.json"]);
    expect(t.closed).toHaveBeenCalledOnce();

    // Ending the session removes its transcript identity so a later Agent cannot inherit it.
    const end = hookHarness("{}");
    expect(await runHook(["codex", "SessionEnd", "120"], end.env)).toBe(0);
    expect(existsSync(`${base}.transcript.json`)).toBe(false);
  });

  it("reports the Antigravity process, launch and conversation while keeping children out of the parent's files", async () => {
    hookRows.set(120, { ppid: 100, command: "agy" });
    const sessionId = "1d35227f-1096-41f3-a511-331ef87bffd9";
    const launchId = "0123456789abcdef";
    const payload = { conversationId: sessionId, rootConversationId: sessionId, cwd: "/work/app", transcriptPath: "/work/app/transcript_full.jsonl" };
    const t = hookHarness(JSON.stringify(payload));
    const env = { ...t.env, MOSHI_LAUNCH_ID: launchId };
    expect(await runHook(["antigravity", "PreInvocation", "120"], env)).toBe(0);
    expect(t.requests.at(-1)).toMatchObject({ type: "hookEvent", payload: {
      agent: "antigravity", agentPid: 120, launchId, session: { sessionId, cwd: payload.cwd, transcriptPath: payload.transcriptPath },
    } });
    const base = join(hookStateDir(root), daemonStateKey("d1"));
    writeFileSync(`${base}.start.json`, JSON.stringify(payload));
    const childId = "5eb280f2-7bdb-4fb0-983a-f6e2227ee6a7";
    const child = hookHarness(JSON.stringify({ ...payload, conversationId: childId }));
    for (const event of ["SessionStart", "PreInvocation", "Stop"]) {
      expect(await runHook(["antigravity", event, "120"], env)).toBe(0);
      expect(child.requests.at(-1)).toMatchObject({ type: "hookEvent", payload: {
        event, agentPid: 120, session: { sessionId: childId, subagent: true },
        subagent: { kind: "subagent", id: `subagent:antigravity:${childId}` },
      } });
      expect(child.requests.at(-1)?.payload).not.toHaveProperty("launchId");
    }
    expect(JSON.parse(readFileSync(`${base}.start.json`, "utf8"))).toEqual(payload);
    expect(JSON.parse(readFileSync(`${base}.transcript.json`, "utf8"))).toEqual({ panePid: 100, agent: "antigravity", payload });
    expect(existsSync(`${base}.stop.json`)).toBe(false);
  });

  it("uses the bound terminal only when its root PID matches, and omits the app-server PID", async () => {
    const raw = JSON.stringify({ tool_name: "Bash", command: "echo ready" });
    const t = hookHarness(raw, { stdinError: true });
    expect(await runHook(["codex", "PermissionRequest", "120", "--bound", "other", "100"], t.env)).toBe(0);
    expect(t.requests).toMatchObject([
      { type: "info", payload: { id: "other" } },
      { type: "hookEvent", payload: {
        id: "other", agent: "codex", event: "PermissionRequest", detail: "echo ready", payload: raw,
      } },
    ]);
    expect(t.requests[1].payload).not.toHaveProperty("agentPid");
    expect(readFileSync(join(hookStateDir(root), "moshi-other.permission.json"), "utf8")).toBe(raw);

    t.requests.length = 0;
    expect(await runHook(["codex", "Stop", "120", "--bound", "other", "99"], t.env)).toBe(0);
    expect(t.requests).toMatchObject([{ type: "info", payload: { id: "other" } }]);
    expect(existsSync(join(hookStateDir(root), "moshi-other.stop.json"))).toBe(false);
  });

  it("records a valid daemon event even when the pane ID cannot name a state file", async () => {
    const t = hookHarness("{}");
    expect(await runHook(["antigravity", "SessionStart", "120"], {
      ...t.env, MOSHI_PANE: "pane.with.dots", MOSHI_HOOK_ANY_PROCESS: "1",
    })).toBe(0);
    expect(t.requests).toMatchObject([
      { type: "hookEvent", payload: { id: "pane.with.dots", agent: "antigravity", event: "SessionStart" } },
    ]);
    expect(readdirSync(hookStateDir(root))).toEqual([]);
  });

  it("cleans a failed atomic rename and still delivers the parent event", async () => {
    const t = hookHarness('{"tool_name":"Read"}');
    const blocked = join(hookStateDir(root), "moshi-d1.permission.json");
    mkdirSync(blocked, { recursive: true });
    writeFileSync(join(blocked, "keep"), "prior state");
    expect(await runHook(["claude", "PermissionRequest", "120"], { ...t.env, MOSHI_HOOK_ANY_PROCESS: "1" })).toBe(0);
    expect(readdirSync(hookStateDir(root))).toEqual(["moshi-d1.permission.json"]);
    expect(readFileSync(join(blocked, "keep"), "utf8")).toBe("prior state");
    expect(t.requests).toMatchObject([{ type: "hookEvent", payload: { detail: "Read" } }]);
  });

  it("keeps a large Stop payload on disk but omits it from the daemon protocol", async () => {
    const raw = JSON.stringify({ output: "x".repeat(4 * 1024 * 1024) });
    const t = hookHarness(raw);
    expect(await runHook(["claude", "Stop", "120"], { ...t.env, MOSHI_HOOK_ANY_PROCESS: "1" })).toBe(0);
    expect(readFileSync(join(hookStateDir(root), "moshi-d1.stop.json"), "utf8")).toBe(raw);
    expect(t.requests).toMatchObject([{ type: "info" }, { type: "hookEvent", payload: { event: "Stop" } }]);
    expect(t.requests[1].payload).not.toHaveProperty("payload");
    expect(t.requests[1].payload).not.toHaveProperty("session");
  });

  it("does not connect for unknown events, unsupported agents or absent hook configuration", async () => {
    const t = hookHarness("{}");
    expect(await runHook(["other", "Stop", "120"], t.env)).toBe(0);
    expect(await runHook(["codex", "UnknownEvent", "120"], t.env)).toBe(0);
    expect(await runHook(["codex", "Stop", "120"], {})).toBe(0);
    expect(connect).not.toHaveBeenCalled();
  });

  it("looks up the binding marker and prints only a terminal with a live numeric PID", async () => {
    const marker = "123456abcdef";
    const t = hookHarness("{}", { ids: ["other", "d1"] });
    expect(await findBind(["not-a-marker"], t.env)).toBeUndefined();
    expect(connect).not.toHaveBeenCalled();
    expect(await findBind([marker], t.env)).toBe("other 100");
    expect(t.requests).toMatchObject([
      { type: "findByOption", payload: { key: "@moshi_bind", value: marker } },
      { type: "info", payload: { id: "other" } },
    ]);
    expect(t.closed).toHaveBeenCalledOnce();
  });

  it.each([
    { ids: [], info: { pid: 100 }, requests: ["findByOption"] },
    { ids: ["stale"], info: { pid: "100" }, requests: ["findByOption", "info"] },
    { ids: ["stale"], info: new Error("terminal disappeared"), requests: ["findByOption", "info"] },
  ])("closes a binding lookup with no live terminal ($info)", async ({ ids, info, requests }) => {
    const t = hookHarness("{}", { ids, info });
    expect(await findBind(["123456abcdef"], t.env)).toBeUndefined();
    expect(t.requests.map(({ type }) => type)).toEqual(requests);
    expect(t.closed).toHaveBeenCalledOnce();
  });

  it("prints the binding response from main and exits successfully", async () => {
    vi.useFakeTimers();
    const t = hookHarness("{}", { ids: ["other"] });
    for (const [name, value] of Object.entries(t.env)) vi.stubEnv(name, value);
    const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    main(["find-bind", "123456abcdef"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(stdout).toHaveBeenCalledExactlyOnceWith("other 100\n");
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it("reports an unplaced shared-server hook through main's exit code", async () => {
    vi.useFakeTimers();
    const t = hookHarness("{}");
    hookRows.set(120, { ppid: 100, command: "codex app-server" });
    for (const [name, value] of Object.entries(t.env)) vi.stubEnv(name, value);
    vi.stubEnv("MOSHI_HOOK_ANY_PROCESS", undefined);
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    main(["hook", "codex", "Stop", "120"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(exit).toHaveBeenCalledExactlyOnceWith(EXIT_NOT_PLACED);
  });

  it.each([
    { name: "an event", argv: ["hook", "claude", "Stop", "120"], limit: 4_000 },
    { name: "an event placed by its binding", argv: ["hook", "codex", "Stop", "120", "--bound", "d1", "100"], limit: 3_000 },
    { name: "a lookup", argv: ["find-bind", "123456abcdef"], limit: 1_500 },
  ])("gives $name $limit ms when the daemon does not answer", async ({ argv, limit }) => {
    vi.useFakeTimers();
    const t = hookHarness("{}");
    vi.mocked(connect).mockImplementation(() => Object.assign(new EventEmitter(), {
      setEncoding: vi.fn(), setNoDelay: vi.fn(), write: vi.fn(), destroy: vi.fn(), end: vi.fn(), unref: vi.fn(),
    }) as unknown as Socket);
    for (const [name, value] of Object.entries(t.env)) vi.stubEnv(name, value);
    vi.stubEnv("MOSHI_HOOK_ANY_PROCESS", "1");
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    main(argv);
    await vi.advanceTimersByTimeAsync(limit - 1);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("exits successfully when the daemon refuses a hook event, keeping its local payload", async () => {
    vi.useFakeTimers();
    const raw = '{"tool_name":"Read"}';
    const t = hookHarness(raw, { hookError: "session ended" });
    for (const [name, value] of Object.entries(t.env)) vi.stubEnv(name, value);
    vi.stubEnv("MOSHI_HOOK_ANY_PROCESS", "1");
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    main(["hook", "claude", "PermissionRequest", "120"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.requests).toMatchObject([{ type: "hookEvent", payload: { event: "PermissionRequest", payload: raw } }]);
    expect(readFileSync(join(hookStateDir(root), "moshi-d1.permission.json"), "utf8")).toBe(raw);
    expect(t.closed).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  });
});

describe("moshi-pane Antigravity helpers", () => {
  it("recognizes agy/antigravity process commands", () => {
    expect(runsAgent("agy", "antigravity")).toBe(true);
    expect(runsAgent("/opt/homebrew/bin/agy --effort high", "antigravity")).toBe(true);
    expect(runsAgent("/usr/local/lib/antigravity-cli/bin/agy", "antigravity")).toBe(true);
    expect(runsAgent("node server.js", "antigravity")).toBe(false);
  });

  it("extracts toolCall.name from Antigravity PreToolUse payloads", () => {
    const payload = JSON.stringify({
      conversationId: "c1",
      toolCall: { id: "toolu_01", name: "ask_question", args: { questions: [] } },
      hookEventName: "PreToolUse",
    });
    expect(hookDetail("PreToolUse", payload)).toBe("ask_question");
    expect(hookDetail("Stop", payload)).toBe("");
  });

  it("caps shell commands and tool names by Unicode code point", () => {
    const command = "猫".repeat(299) + "🐈";
    const tool = "🧪".repeat(120);
    expect(hookDetail("PermissionRequest", `{\n"tool_name":"ignored","command":"${command}later"}`)).toBe(command);
    expect(hookDetail("PostToolUseFailure", `{"tool_name":"${tool}later"}`)).toBe(tool);
    expect(hookDetail("PreToolUse", "{}")).toBe("");
  });
});

describe("hook process ownership", () => {
  it("distinguishes executable identity from arguments, arbitrary versions and helper paths", () => {
    for (const [command, agent] of [["echo codex", "codex"], ["cat /tmp/antigravity.log", "antigravity"], ["/tools/2.1.3", "claude"], ["echo app-server", "codex"]]) {
      expect(runsAgent(command, agent)).toBe(false);
    }
    expect(runsAgent("/home/me/.local/share/claude/versions/2.1.3", "claude")).toBe(true);
    expect(runsAgent("node /opt/@anthropic-ai/claude-code/cli.js", "claude")).toBe(true);
    expect(runsAgent("/bin/sh /opt/claude", "claude")).toBe(true);
  });
  it("accepts a root Agent and its npm wrapper, while rejecting an Agent nested in the root", () => {
    const rows = new Map([[100, { ppid: 1, command: "codex" }], [110, { ppid: 100, command: "sh -c hook" }]]);
    expect(walkToRoot(rows, 100, 100, "codex")).toMatchObject({ inside: true, agent: 100 });
    expect(walkToRoot(rows, 110, 100, "codex")).not.toHaveProperty("nested");
    rows.set(110, { ppid: 100, command: "codex exec nested" });
    expect(walkToRoot(rows, 110, 100, "codex")).toMatchObject({ nested: true });
    rows.set(100, { ppid: 1, command: "node /opt/@openai/codex/bin/codex.js" });
    expect(walkToRoot(rows, 110, 100, "codex")).not.toHaveProperty("nested");
    rows.set(100, { ppid: 1, command: "codex app-server" });
    expect(walkToRoot(rows, 110, 100, "codex")).toEqual({ inside: false, served: true });
  });
  it("does not adopt a root shell as an Agent when a hook is invoked directly", () => {
    expect(walkToRoot(new Map([[100, { ppid: 1, command: "/bin/sh" }]]), 100, 100, "claude"))
      .toEqual({ inside: true, served: false });
  });
  it("does not treat a non-Codex app-server argument as a shared daemon", () => {
    expect(walkToRoot(new Map([[110, { ppid: 100, command: "echo app-server" }]]), 110, 100, "codex")).toMatchObject({ inside: true, served: false });
  });
  it.each(["agy", "claude"])("rejects codex exec hooks nested in %s", (parent) => {
    const rows = new Map([
      [100, { ppid: 1, command: "zsh" }],
      [110, { ppid: 100, command: parent }],
      [120, { ppid: 110, command: "sh -c codex exec task" }],
      [130, { ppid: 120, command: "codex exec task" }],
      [140, { ppid: 130, command: "sh -c moshi-hook" }],
    ]);
    expect(walkToRoot(rows, 140, 100, "codex")).toMatchObject({ inside: true, agent: 130, nested: true });
    expect(walkToRoot(rows, 110, 100, parent === "agy" ? "antigravity" : "claude")).not.toHaveProperty("nested");
  });
  it("accepts adjacent npm/native wrappers but rejects another same-agent invocation", () => {
    const rows = new Map([[110, { ppid: 100, command: "node /opt/@openai/codex/bin/codex.js" }], [120, { ppid: 110, command: "/opt/bin/codex" }]]);
    expect(walkToRoot(rows, 120, 100, "codex")).not.toHaveProperty("nested");
    rows.set(110, { ppid: 100, command: "codex" });
    expect(walkToRoot(rows, 120, 100, "codex")).toMatchObject({ nested: true });
    rows.set(120, { ppid: 115, command: "codex exec task" });
    rows.set(115, { ppid: 110, command: "sh -c codex exec task" });
    expect(walkToRoot(rows, 120, 100, "codex")).toMatchObject({ nested: true });
  });
});
