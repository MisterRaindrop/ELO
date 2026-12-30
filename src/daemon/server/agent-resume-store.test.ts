import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as pty from "node-pty";
import { AgentResumeStore } from "./agent-resume-store";
import { sessionFactsFromPayload } from "../agent/agent-resume";
import { createNoopDaemonLog } from "../shared/daemon-log";

const SESSION = "bd3d8348-3362-4ee0-802e-ec44cfe628a3";
const ID = "d0123456789";

describe("the resume records' files", () => {
  let root: string;
  let home: string;
  let state: string;
  const store = () => new AgentResumeStore({ home, log: createNoopDaemonLog(), processAlive: () => true });
  const report = (target: AgentResumeStore) =>
    target.onHookEvent(ID, "claude", "SessionStart", 4242, { sessionId: SESSION, cwd: "/home/dev", source: "startup" });
  const validRecord = JSON.stringify({ version: 2, agent: "claude", pid: 4242, running: true, session: { id: SESSION }, updatedAt: 1 });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "zzr-"));
    home = join(root, "home");
    state = join(home, ".moshi", "state");
    mkdirSync(home);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("creates ~/.moshi/state private, and writes and reads a record there", () => {
    report(store());
    expect(store().read(ID)).toMatchObject({ agent: "claude", pid: 4242, running: true, session: { id: SESSION } });
    expect(readdirSync(state)).toEqual([`moshi-${ID}.resume.json`]);
  });

  it("refuses a state directory that is a symlink: nothing is written where it points, nothing read from it", () => {
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    mkdirSync(join(home, ".moshi"), { mode: 0o700 });
    symlinkSync(elsewhere, state, "junction");
    report(store());
    expect(readdirSync(elsewhere)).toEqual([]);
    writeFileSync(join(elsewhere, `moshi-${ID}.resume.json`), validRecord, { mode: 0o600 });
    expect(store().read(ID)).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")("refuses a POSIX state directory others can write to", () => {
    mkdirSync(state, { recursive: true, mode: 0o700 });
    chmodSync(state, 0o777);
    report(store());
    expect(readdirSync(state)).toEqual([]);
    writeFileSync(join(state, `moshi-${ID}.resume.json`), validRecord, { mode: 0o600 });
    expect(store().read(ID)).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")("never follows a POSIX record that is a symlink, nor reads one others may have written", () => {
    mkdirSync(state, { recursive: true, mode: 0o700 });
    const victim = join(root, "victim.json");
    writeFileSync(victim, validRecord, { mode: 0o600 });
    symlinkSync(victim, join(state, `moshi-${ID}.resume.json`));
    expect(store().read(ID)).toBeUndefined();
    rmSync(join(state, `moshi-${ID}.resume.json`));
    writeFileSync(join(state, `moshi-${ID}.resume.json`), validRecord, { mode: 0o644 });
    chmodSync(join(state, `moshi-${ID}.resume.json`), 0o644);
    expect(store().read(ID)).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")("writes through a temporary file no one can plant beforehand", () => {
    mkdirSync(state, { recursive: true, mode: 0o700 });
    const victim = join(root, "victim.txt");
    writeFileSync(victim, "keep me");
    // The name an earlier version used for its temporary file.
    symlinkSync(victim, join(state, `moshi-${ID}.resume.json.${process.pid}.tmp`));
    report(store());
    expect(readFileSync(victim, "utf8")).toBe("keep me");
    expect(store().read(ID)).toMatchObject({ session: { id: SESSION } });
    expect(readdirSync(state).filter((name) => name.endsWith(".tmp") && !name.includes(String(process.pid)))).toEqual([]);
  });

  it("rejects a record that is not one", () => {
    mkdirSync(state, { recursive: true, mode: 0o700 });
    writeFileSync(join(state, `moshi-${ID}.resume.json`), JSON.stringify({ version: 2, agent: "claude", pid: 4242, running: true, session: { id: "x; reboot" }, updatedAt: 1 }), { mode: 0o600 });
    expect(store().read(ID)).toBeUndefined();
    expect(existsSync(join(state, `moshi-${ID}.resume.json`))).toBe(true);
  });
});

/** The parts of a restored terminal's Session the store uses. */
function fakeSession(id: string, over: Partial<Record<string, unknown>> = {}) {
  const writes: string[] = [];
  const createdAtMs = Date.now() - 5_000;
  const session = {
    id,
    pid: 9001,
    startCwd: "/home/dev",
    isAlive: true,
    createdAtMs,
    lastActivityAtMs: createdAtMs + 100,
    foregroundName: "zsh",
    bracketedPaste: false,
    // The restored shell drew its prompt (Moshi's shell integration) and nothing was typed since.
    shellMarks: { last: "A", lastPromptAtMs: createdAtMs + 50, lastPromptSeq: 1 },
    lastInputAtMs: 0,
    lastInputSeq: 0,
    activitySeq: 1,
    writes,
    write(data: string) {
      writes.push(data);
      return true;
    },
    serializeGuardedWrite<T>(run: () => Promise<T>) {
      return run();
    },
    ...over,
  };
  return session;
}

describe("resuming a restored terminal", () => {
  let root: string;
  let home: string;
  const self = { pid: process.pid, nonce: "daemon-b", startedAtMs: 1 };
  const other = { pid: 4321, nonce: "daemon-a", startedAtMs: 1 };
  const make = (over: Record<string, unknown> = {}) =>
    new AgentResumeStore({
      home, log: createNoopDaemonLog(), processAlive: () => false, quietMs: 10, maxWaitMs: 300, self, claimantAlive: async () => false,
      processState: async (pid: number) => ({ foregroundGroup: pid, shellGroup: pid }), ...over,
    } as never);
  const seed = () => make({ processAlive: () => true }).onHookEvent(ID, "claude", "SessionStart", 4242, { sessionId: SESSION, cwd: "/home/dev", source: "startup" });
  const recordFile = () => JSON.parse(readFileSync(join(home, ".moshi", "state", `moshi-${ID}.resume.json`), "utf8")) as Record<string, unknown>;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "zzr-"));
    home = join(root, "home");
    mkdirSync(home);
    seed();
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("reports pending until a hook proves the resumed conversation, then exposes that identity", async () => {
    const target = make();
    const ready = fakeSession(ID);
    expect(await target.resumeRestored(ready as never)).toBe("sent");
    expect(target.status(ID)).toMatchObject({ resume: { state: "pending", sessionId: SESSION } });
    target.onHookEvent(ID, "claude", "SessionStart", 7777, { sessionId: SESSION, cwd: "/home/dev", source: "resume" });
    expect(target.status(ID)).toMatchObject({ agentSession: { agent: "claude", sessionId: SESSION }, resume: { state: "resumed", sessionId: SESSION } });
  });

  it("restores agy from disk, waits for the parent hook, and stops restoring after its PID exits", async () => {
    const first = make();
    const launchId = "0123456789abcdef";
    const recipe = { agent: "antigravity" as const, args: ["--mode", "plan", "--sandbox"], env: { PRIVATE: "hidden" } };
    const facts = (conversationId: string) => sessionFactsFromPayload(JSON.stringify({
      conversationId, rootConversationId: SESSION, cwd: "/home/dev", transcriptPath: "/home/dev/transcript_full.jsonl",
    }));
    const child = facts("5eb280f2-7bdb-4fb0-983a-f6e2227ee6a7");
    first.noteLaunch(ID, recipe, launchId);
    first.onHookEvent(ID, "antigravity", "SessionStart", 5001, facts(SESSION), launchId);
    first.onHookEvent(ID, "antigravity", "PreInvocation", 5001, child, launchId);
    first.onHookEvent(ID, "antigravity", "Stop", 5001, facts(SESSION), launchId);
    expect(recordFile()).toMatchObject({ running: true, pid: 5001, session: { id: SESSION }, launch: recipe });
    const restored = make();
    const shell = fakeSession(ID);
    const recovering = restored.resumeRestored(shell as never);
    // A hook before the command reaches the shell cannot take over the claimed record.
    restored.onHookEvent(ID, "antigravity", "SessionStart", 6000, { sessionId: "5eb280f2-7bdb-4fb0-983a-f6e2227ee6a7" });
    expect(recordFile()).toMatchObject({ pid: 0, claim: self, session: { id: SESSION }, launch: recipe });
    expect(await recovering).toBe("sent");
    const nextId = /MOSHI_LAUNCH_ID=([a-f0-9]{16})/u.exec(shell.writes[0])?.[1];
    expect(nextId).toBeDefined();
    expect(nextId).not.toBe(launchId);
    expect(shell.writes).toEqual(['env PRIVATE="${MOSHI_AGENT_ENV_PRIVATE}" ' +
      `env MOSHI_LAUNCH_ID=${nextId} agy --mode plan --sandbox --resume ${SESSION}\r`]);
    restored.onHookEvent(ID, "antigravity", "SessionStart", 5002, child, nextId);
    const identity = { agent: "antigravity", sessionId: SESSION };
    expect(restored.status(ID)).toEqual({ resume: { ...identity, state: "pending" } });
    restored.onHookEvent(ID, "antigravity", "SessionStart", 5002, facts(SESSION), nextId);
    expect(restored.status(ID)).toEqual({ agentSession: identity, resume: { ...identity, state: "resumed" } });
    expect(recordFile()).toMatchObject({ running: true, pid: 5002, launch: recipe });
    restored.onOutput(shell as never, ["D", "A"]);
    expect(recordFile().running).toBe(false);
    const next = fakeSession(ID);
    expect(await make().resumeRestored(next as never)).toBe("none");
    expect(next.writes).toEqual([]);
  });

  it.each(["elo-cloud-session", "elo-required-os-sandbox"])("never types a local agy for %s", async (marker) => {
    const store = make();
    const launchId = "0123456789abcdef";
    const launch = { agent: "antigravity" as const, args: [], env: {}, command: ["/usr/bin/false", marker] };
    store.noteLaunch(ID, launch, launchId);
    store.onHookEvent(ID, "antigravity", "SessionStart", 5001, { sessionId: SESSION }, launchId);
    store.onHookEvent(ID, "antigravity", "Stop", 5001, { sessionId: SESSION });
    expect(recordFile()).toMatchObject({ running: true, session: { id: SESSION }, launch });
    const shell = fakeSession(ID);
    expect(await make().resumeRestored(shell as never)).toBe("none");
    expect(shell.writes).toEqual([]);
  });

  it("reports why a restore cannot resume, including an exited Agent and a shell deadline", async () => {
    const missing = make();
    await missing.resumeRestored(fakeSession("dmissing") as never);
    expect(missing.status("dmissing")).toMatchObject({ resume: { state: "failed", reason: "No agent recovery record was found." } });
    const exited = make();
    exited.onHookEvent(ID, "claude", "SessionEnd", 4242, { reason: "prompt_input_exit" });
    await exited.resumeRestored(fakeSession(ID) as never);
    expect(exited.status(ID)).toMatchObject({ resume: { state: "failed", reason: "The agent has already exited." } });
    seed();
    const timeout = make();
    await timeout.resumeRestored(fakeSession(ID, { shellMarks: {} }) as never);
    expect(timeout.status(ID)).toMatchObject({ resume: { state: "failed", reason: "Timed out waiting for the shell prompt." } });
  });

  it("never reports success for another conversation or an Agent that exits during resume", async () => {
    const target = make();
    await target.resumeRestored(fakeSession(ID) as never);
    target.onHookEvent(ID, "claude", "SessionStart", 7777, { sessionId: "11111111-1111-1111-1111-111111111111", cwd: "/home/dev" });
    expect(target.status(ID)).toMatchObject({ resume: { state: "failed", reason: expect.stringContaining("resumed a different conversation") } });
    seed();
    const exited = make();
    await exited.resumeRestored(fakeSession(ID) as never);
    // A hook without conversation facts may establish the process but cannot confirm the resume.
    exited.onHookEvent(ID, "claude", "PreToolUse", 7777, undefined);
    expect(exited.status(ID)).toMatchObject({ resume: { state: "pending" } });
    exited.onHookEvent(ID, "claude", "SessionEnd", 7777, { reason: "prompt_input_exit" });
    expect(exited.status(ID)).toMatchObject({ resume: { state: "failed", reason: expect.stringContaining("exited during recovery") } });
  });

  it("keeps a resume that was never typed resumable: refused, gone or out of time", async () => {
    // Something else already runs in the restored terminal: nothing is typed, the claim goes.
    expect(await make().resumeRestored(fakeSession(ID, { foregroundName: "vim" }) as never)).toBe("timeout");
    expect(recordFile()).toMatchObject({ running: true });
    expect(recordFile()).not.toHaveProperty("claim");
    expect(recordFile()).not.toHaveProperty("launchedAt");
    expect(await make().resumeRestored(fakeSession(ID, { isAlive: false }) as never)).toBe("gone");
    expect(recordFile()).not.toHaveProperty("claim");
    // The next restore of the terminal still resumes it.
    const ready = fakeSession(ID);
    expect(await make().resumeRestored(ready as never)).toBe("sent");
    expect(ready.writes.join("")).toContain(`claude --resume ${SESSION}`);
  });

  it("marks the resume launched only once its bytes are written, and once only", async () => {
    const ready = fakeSession(ID);
    expect(await make().resumeRestored(ready as never)).toBe("sent");
    expect(recordFile()).toMatchObject({ running: true, launchedAt: expect.any(Number) });
    expect(recordFile()).not.toHaveProperty("claim");
    // Another restore before the resumed Agent reported: it failed; not typed again.
    expect(await make().resumeRestored(fakeSession(ID) as never)).toBe("none");
    // The resumed Agent reports: the record is its own again.
    make({ processAlive: () => true }).onHookEvent(ID, "claude", "SessionStart", 7777, { sessionId: SESSION, cwd: "/home/dev", source: "resume" });
    expect(recordFile()).toMatchObject({ pid: 7777, running: true });
    expect(recordFile()).not.toHaveProperty("launchedAt");
  });

  it("leaves a terminal another live daemon is resuming to it, and takes over a dead one's claim", async () => {
    const path = join(home, ".moshi", "state", `moshi-${ID}.resume.json`);
    writeFileSync(path, JSON.stringify({ ...recordFile(), claim: other }), { mode: 0o600 });
    const first = fakeSession(ID);
    expect(await make({ claimantAlive: async () => true }).resumeRestored(first as never)).toBe("none");
    expect(first.writes).toEqual([]);
    const second = fakeSession(ID);
    expect(await make({ claimantAlive: async () => false }).resumeRestored(second as never)).toBe("sent");
    expect(second.writes.join("")).toContain(`--resume ${SESSION}`);
  });
});

describe("when a restored shell is ready for the resume", () => {
  let root: string;
  let home: string;
  const make = (over: Record<string, unknown> = {}) =>
    new AgentResumeStore({
      home, log: createNoopDaemonLog(), processAlive: () => false, quietMs: 10, maxWaitMs: 400,
      self: { pid: process.pid, nonce: "daemon-b", startedAtMs: 1 }, claimantAlive: async () => false,
      processState: async (pid: number) => ({ foregroundGroup: pid, shellGroup: pid }), ...over,
    } as never);

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "zzr-"));
    home = join(root, "home");
    mkdirSync(home);
    make({ processAlive: () => true }).onHookEvent(ID, "claude", "SessionStart", 4242, { sessionId: SESSION, cwd: "/home/dev", source: "startup" });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("waits for the shell's own prompt: a quiet shell still in a startup `read` gets nothing", async () => {
    const reading = fakeSession(ID, { shellMarks: { last: null, lastPromptAtMs: 0 } });
    expect(await make().resumeRestored(reading as never)).toBe("timeout");
    expect(reading.writes).toEqual([]);
    // A command started after the prompt (C) is not a prompt either.
    const running = fakeSession(ID, { shellMarks: { last: "C", lastPromptAtMs: Date.now() - 4_000 } });
    expect(await make().resumeRestored(running as never)).toBe("timeout");
    expect(running.writes).toEqual([]);
  });

  it("types only into the restored shell itself: not a nested shell or a program in front, not over typed input", async () => {
    const nested = fakeSession(ID);
    expect(await make({ processState: async () => ({ foregroundGroup: 31337, shellGroup: 9001 }) }).resumeRestored(nested as never)).toBe("timeout");
    const typedAt = fakeSession(ID);
    typedAt.lastInputAtMs = (typedAt.shellMarks as { lastPromptAtMs: number }).lastPromptAtMs + 1;
    typedAt.lastInputSeq = 2;
    typedAt.activitySeq = 2;
    expect(await make().resumeRestored(typedAt as never)).toBe("timeout");
    expect([nested, typedAt].flatMap((session) => session.writes)).toEqual([]);
  });

  it("resumes at the shell's prompt while an rc file's background child is still running", async () => {
    const session = fakeSession(ID);
    expect(await make({ processState: async (pid: number) => ({ foregroundGroup: pid, shellGroup: pid, children: 1 }) })
      .resumeRestored(session as never)).toBe("sent");
    expect(session.writes).toEqual([`claude --resume ${SESSION}\r`]);
  });

  it.skipIf(process.platform === "win32")("allows a real bash prompt with sleep running in the background from its rc file", async () => {
    const rc = join(root, "bashrc");
    writeFileSync(rc, 'sleep 30 &\nchild=$!\ntrap \'kill "$child" 2>/dev/null; wait "$child" 2>/dev/null\' EXIT\nprintf "child:%s\\n" "$child"\nPS1="background-ready> "\n');
    const terminal = pty.spawn("/bin/bash", ["--noprofile", "--rcfile", rc, "-i"], {
      cwd: home, env: { HOME: home, PATH: "/usr/bin:/bin", TERM: "xterm-256color" }, cols: 80, rows: 24,
    });
    const exited = new Promise<void>((resolve) => terminal.onExit(() => resolve()));
    try {
      let output = "";
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`bash never prompted: ${output}`)), 3_000);
        terminal.onData((data) => {
          output += data;
          if (output.includes("background-ready> ")) { clearTimeout(timer); resolve(); }
        });
      });
      const child = Number(/child:(\d+)/u.exec(output)?.[1]);
      expect(child).toBeGreaterThan(1);
      expect(() => process.kill(child, 0)).not.toThrow();
      const session = fakeSession(ID, { pid: terminal.pid, foregroundName: "bash" });
      expect(await make({ processState: undefined, maxWaitMs: 2_000 }).resumeRestored(session as never)).toBe("sent");
      expect(session.writes).toEqual([`claude --resume ${SESSION}\r`]);
    } finally {
      terminal.write("exit\r");
      await exited;
    }
  });

  it("compares the foreground group to the shell's own group rather than assuming its PID", async () => {
    const session = fakeSession(ID);
    expect(await make({ processState: async () => ({ foregroundGroup: 8000, shellGroup: 8000, children: 0 }) })
      .resumeRestored(session as never)).toBe("sent");
  });

  it("never resumes over input after the prompt even when both have the same millisecond timestamp", async () => {
    const session = fakeSession(ID, { lastInputSeq: 2, activitySeq: 2 });
    session.lastInputAtMs = session.shellMarks.lastPromptAtMs;
    expect(await make().resumeRestored(session as never)).toBe("timeout");
    expect(session.writes).toEqual([]);
  });

  it("rechecks input queued ahead of the resume write, including input in the prompt's millisecond", async () => {
    const session = fakeSession(ID);
    let first = true;
    session.serializeGuardedWrite = async (run) => {
      if (first) {
        first = false;
        session.activitySeq += 1;
        Object.assign(session, { lastInputSeq: session.activitySeq, lastInputAtMs: session.shellMarks.lastPromptAtMs });
        session.writes.push("fresh input");
      }
      return run();
    };
    expect(await make().resumeRestored(session as never)).toBe("timeout");
    expect(session.writes).toEqual(["fresh input"]);
  });

  it("types nothing once this daemon no longer holds the terminal's restore claim", async () => {
    const session = fakeSession(ID);
    expect(await make().resumeRestored(session as never, () => false)).toBe("busy");
    expect(session.writes).toEqual([]);
    expect(JSON.parse(readFileSync(join(home, ".moshi", "state", `moshi-${ID}.resume.json`), "utf8"))).not.toHaveProperty("claim");
  });

  it("checks again when anything came in or out meanwhile, and writes the command with its Enter at once", async () => {
    const session = fakeSession(ID);
    let calls = 0;
    const store = make({
      processState: async (pid: number) => {
        calls += 1;
        // Output arrives while the process table is read: the first readiness does not hold.
        if (calls === 1) session.activitySeq += 1;
        return { foregroundGroup: pid, shellGroup: pid };
      },
    });
    expect(await store.resumeRestored(session as never)).toBe("sent");
    expect(calls).toBe(2);
    expect(session.writes).toEqual([`claude --resume ${SESSION}\r`]);
  });
});

describe("knowing an Agent exited from what its terminal shows", () => {
  let root: string;
  let home: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "zzr-"));
    home = join(root, "home");
    mkdirSync(home);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("checks the Agent's process the moment the shell is back at its prompt, and other output now and then", () => {
    let alive = true;
    let checks = 0;
    const store = new AgentResumeStore({ home, log: createNoopDaemonLog(), processAlive: () => { checks += 1; return alive; } });
    store.onHookEvent(ID, "codex", "UserPromptSubmit", 4242, { sessionId: SESSION, transcriptPath: "/home/dev/.codex/sessions/r.jsonl", cwd: "/home/dev" });
    const session = fakeSession(ID);
    checks = 0;
    store.onOutput(session as never, []);
    store.onOutput(session as never, []);
    expect(checks).toBe(1);
    alive = false;
    // Codex has no exit hook: the shell's prompt mark right after it is the first sign.
    store.onOutput(session as never, ["D", "A"]);
    expect(checks).toBe(2);
    expect(store.read(ID)).toMatchObject({ running: false });
    expect(new AgentResumeStore({ home, log: createNoopDaemonLog() }).read(ID)).toMatchObject({ running: false });
  });
});

describe("which Agent gets the flags Moshi started an Agent with", () => {
  let root: string;
  let home: string;
  const LAUNCH = "1a2b3c4d5e6f7a8b";
  const bypass = { agent: "claude" as const, args: ["--dangerously-skip-permissions"], env: {} };
  const make = (over: Record<string, unknown> = {}) =>
    new AgentResumeStore({
      home, log: createNoopDaemonLog(), processAlive: () => false, quietMs: 10, maxWaitMs: 200,
      self: { pid: process.pid, nonce: "daemon-b", startedAtMs: 1 }, claimantAlive: async () => false,
      processState: async (pid: number) => ({ foregroundGroup: pid, shellGroup: pid }), ...over,
    } as never);
  const recordFile = () => JSON.parse(readFileSync(join(home, ".moshi", "state", `moshi-${ID}.resume.json`), "utf8")) as Record<string, unknown>;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "zzr-"));
    home = join(root, "home");
    mkdirSync(home);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("restores environment privately without typing its values or publishing them in status", async () => {
    const store = make();
    const recipe = { ...bypass, env: { API_KEY: "private-api-key" } };
    store.noteLaunch(ID, recipe, LAUNCH);
    store.onHookEvent(ID, "claude", "SessionStart", 5003, { sessionId: SESSION, cwd: "/home/dev" }, LAUNCH);
    const restored = make();
    expect(restored.launchEnvironment(ID)).toEqual({ MOSHI_AGENT_ENV_API_KEY: "private-api-key" });
    const session = fakeSession(ID);
    expect(await restored.resumeRestored(session as never)).toBe("sent");
    expect(session.writes.join("")).not.toContain("private-api-key");
    expect(JSON.stringify(restored.status(ID))).not.toContain("private-api-key");
  });

  it("gives a recipe only to an Agent of the very launch Moshi noted it for", () => {
    const store = make();
    (store.noteLaunch as (...args: unknown[]) => void)(ID, bypass, LAUNCH);
    // A Claude the user starts by hand (no launch id), or of another launch: no recipe.
    (store.onHookEvent as (...args: unknown[]) => void)(ID, "claude", "SessionStart", 5001, { sessionId: SESSION, cwd: "/home/dev" });
    expect(recordFile()).not.toHaveProperty("launch");
    (store.onHookEvent as (...args: unknown[]) => void)(ID, "claude", "SessionStart", 5002, { sessionId: SESSION, cwd: "/home/dev" }, "ffffffffffffffff");
    expect(recordFile()).not.toHaveProperty("launch");
    // The Agent Moshi typed (its hook carries the launch id): it does.
    (store.onHookEvent as (...args: unknown[]) => void)(ID, "claude", "SessionStart", 5003, { sessionId: SESSION, cwd: "/home/dev" }, LAUNCH);
    expect(recordFile()).toMatchObject({ pid: 5003, launch: bypass });
  });

  it("withdraws a resume's recipe when the resume was not typed: a Claude started by hand afterwards gets no elevated flags", async () => {
    const store = make();
    (store.noteLaunch as (...args: unknown[]) => void)(ID, bypass, LAUNCH);
    (store.onHookEvent as (...args: unknown[]) => void)(ID, "claude", "SessionStart", 5003, { sessionId: SESSION, cwd: "/home/dev" }, LAUNCH);
    expect(recordFile()).toMatchObject({ launch: bypass });
    // Restored, but the shell never gets ready: nothing typed.
    const restore = make();
    expect(await restore.resumeRestored(fakeSession(ID, { shellMarks: { last: null, lastPromptAtMs: 0 } }) as never)).toBe("timeout");
    // The user starts Claude by hand within minutes, on another conversation.
    const other = "4d4d4d4d-0000-4000-8000-00000000000e";
    (restore.onHookEvent as (...args: unknown[]) => void)(ID, "claude", "SessionStart", 6001, { sessionId: other, cwd: "/home/dev" });
    expect(recordFile()).toMatchObject({ pid: 6001, session: { id: other } });
    expect(recordFile()).not.toHaveProperty("launch");
  });

  it("types a resume that carries its own launch id, which the resumed Agent's hook needs to keep the recipe", async () => {
    const store = make();
    (store.noteLaunch as (...args: unknown[]) => void)(ID, bypass, LAUNCH);
    (store.onHookEvent as (...args: unknown[]) => void)(ID, "claude", "SessionStart", 5003, { sessionId: SESSION, cwd: "/home/dev" }, LAUNCH);
    const restore = make();
    const session = fakeSession(ID);
    expect(await restore.resumeRestored(session as never)).toBe("sent");
    const typed = session.writes.join("");
    const launchId = /env MOSHI_LAUNCH_ID=([0-9a-f]{16}) claude --dangerously-skip-permissions --resume /u.exec(typed)?.[1];
    expect(launchId).toBeDefined();
    expect(launchId).not.toBe(LAUNCH);
    (restore.onHookEvent as (...args: unknown[]) => void)(ID, "claude", "SessionStart", 7001, { sessionId: SESSION, cwd: "/home/dev" }, LAUNCH);
    expect(recordFile()).not.toHaveProperty("launch");
    (restore.onHookEvent as (...args: unknown[]) => void)(ID, "claude", "SessionStart", 7002, { sessionId: SESSION, cwd: "/home/dev" }, launchId);
    expect(recordFile()).toMatchObject({ pid: 7002, launch: bypass });
  });
});
