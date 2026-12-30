import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentResumeStore } from "../server/agent-resume-store";
import { createNoopDaemonLog } from "../shared/daemon-log";
import {
  checkedLaunchRecipe,
  checkedResumeRecord,
  checkedSessionFacts,
  isResumableAgent,
  nextResumeRecord,
  resumeArgv,
  resumeCommand,
  sessionFactsFromPayload,
  type AgentResumeRecord,
  type ResumeRecordEvent,
} from "./agent-resume";

const CLAUDE_ID = "bd3d8348-3362-4ee0-802e-ec44cfe628a3";
const CODEX_ID = "01a20b20-4795-7b01-ae7f-daa9a38519c5";
const MEMORY_ID = "01a20b20-f5f7-7a90-af28-f1b719b4da93";
const AGY_ID = "d576e891-51ed-44ea-a600-59309fcd4303";
const AGY_CHILD = "5eb280f2-7bdb-4fb0-983a-f6e2227ee6a7";
const CWD = "/home/dev/work";
const agyStart = {
  conversationId: AGY_ID, rootConversationId: AGY_ID, cwd: CWD, transcriptPath: `${CWD}/transcript_full.jsonl`,
  hookEventName: "SessionStart", modelName: "gemini-4-neon-xhigh",
};

// Shapes of the payloads Claude Code 2.1 and Codex 0.162 sent to Moshi's hook in a daemon terminal.
const claudeStop = JSON.stringify({
  session_id: CLAUDE_ID,
  transcript_path: `/home/dev/.claude/projects/-home-dev-work/${CLAUDE_ID}.jsonl`,
  cwd: CWD,
  permission_mode: "auto",
  effort: { level: "low" },
  hook_event_name: "Stop",
  last_assistant_message: "OK",
});
const codexStop = JSON.stringify({
  session_id: CODEX_ID,
  turn_id: "01a20b20-488d-7f10-885e-7aa9cb3c81df",
  transcript_path: `/home/dev/.codex/sessions/2026/11/24/rollout-2026-11-24T09-16-34-${CODEX_ID}.jsonl`,
  cwd: CWD,
  hook_event_name: "Stop",
  model: "gpt-6.1-sol",
  permission_mode: "default",
});
// Codex's own memory-writing thread, run from inside the same Codex process 45 s after its reply.
const codexMemoryStart = JSON.stringify({
  session_id: MEMORY_ID,
  transcript_path: null,
  cwd: "/home/dev/.codex/memories",
  hook_event_name: "SessionStart",
  model: "gpt-5.6-terra",
  permission_mode: "bypassPermissions",
  source: "startup",
});
const codexMemoryPrompt = JSON.stringify({
  session_id: MEMORY_ID,
  turn_id: "01a20b20-f63a-7f01-9724-e17c679764ca",
  transcript_path: null,
  cwd: "/home/dev/.codex/memories",
  hook_event_name: "UserPromptSubmit",
  prompt: "## Memory Writing Agent: Phase 2 (Consolidation)",
});

function event(overrides: Partial<ResumeRecordEvent> & { raw?: string }): ResumeRecordEvent {
  const { raw, ...rest } = overrides;
  return {
    agent: "claude",
    event: "Stop",
    pid: 4242,
    facts: raw === undefined ? undefined : sessionFactsFromPayload(raw),
    pendingLaunch: undefined,
    ownerAlive: false,
    now: 1_000,
    ...rest,
  };
}

function apply(events: Array<Parameters<typeof event>[0]>, start?: AgentResumeRecord): AgentResumeRecord | undefined {
  let record = start;
  for (const next of events) record = nextResumeRecord(record, event(next));
  return record;
}

describe("hook payload facts", () => {
  it("checks Antigravity's camelCase facts on both sides of the wire", () => {
    const main = { sessionId: AGY_ID, cwd: CWD, transcriptPath: agyStart.transcriptPath };
    const facts = (extra: object) => sessionFactsFromPayload(JSON.stringify({ ...agyStart, ...extra }));
    expect(facts({})).toEqual(main);
    expect(checkedSessionFacts(facts({}))).toEqual(main);
    const child = facts({ conversationId: AGY_CHILD });
    expect(child).toEqual({ ...main, sessionId: AGY_CHILD, subagent: true });
    expect(checkedSessionFacts(child)).toEqual(child);
    expect(facts({ subagent_id: " worker " })).toEqual({ ...main, subagent: true });
    expect(facts({ session_id: CODEX_ID, transcript_path: null })).toEqual({ sessionId: CODEX_ID, cwd: CWD, transcriptPath: null });
    expect(facts({ conversationId: AGY_ID + "x", rootConversationId: "", transcriptPath: "/tmp/../file", cwd: "relative" })).toEqual({});
    expect(facts({ conversationId: "--resume", rootConversationId: null, transcriptPath: "path", cwd: "/tmp/\n" })).toEqual({});
    expect(isResumableAgent("antigravity")).toBe(true);
    expect(isResumableAgent("agy")).toBe(false);
  });

  it("reads the conversation, directory and effort, and nothing it cannot type safely", () => {
    expect(sessionFactsFromPayload(claudeStop)).toEqual({
      sessionId: CLAUDE_ID,
      transcriptPath: `/home/dev/.claude/projects/-home-dev-work/${CLAUDE_ID}.jsonl`,
      cwd: CWD,
      effort: "low",
    });
    expect(sessionFactsFromPayload(codexMemoryStart)).toMatchObject({ sessionId: MEMORY_ID, transcriptPath: null, source: "startup" });
    expect(sessionFactsFromPayload(JSON.stringify({ session_id: "--resume", cwd: "relative", effort: "turbo", agent_id: "a1" }))).toEqual({ subagent: true });
    expect(sessionFactsFromPayload("not json")).toBeUndefined();
    // As the daemon checks them again on arrival.
    expect(checkedSessionFacts(sessionFactsFromPayload(codexMemoryStart))).toEqual(sessionFactsFromPayload(codexMemoryStart));
    expect(checkedSessionFacts({ sessionId: "x; rm -rf /", cwd: CWD })).toEqual({ cwd: CWD });
  });

  it("holds every value a hook reports to a strict shape before it can reach a command line", () => {
    // Session ids are UUIDs; anything else is dropped, however harmless it looks.
    expect(sessionFactsFromPayload(JSON.stringify({ session_id: "abcdefgh_12345678" }))).toEqual({});
    expect(sessionFactsFromPayload(JSON.stringify({ session_id: `${CLAUDE_ID}x` }))).toEqual({});
    // Directories and transcripts: absolute, in normal form, no control character (C1 included).
    for (const path of ["/home/dev/../etc", "/home//dev", "/home/dev/", "/home/./dev", "relative/dir", "/home/dev\u009b2J"]) {
      expect(sessionFactsFromPayload(JSON.stringify({ session_id: CLAUDE_ID, cwd: path, transcript_path: path }))).toEqual({ sessionId: CLAUDE_ID });
    }
    expect(sessionFactsFromPayload(JSON.stringify({ effort: "ultra" }))).toEqual({});
  });

  it("accepts only launch recipes it can replay", () => {
    expect(checkedLaunchRecipe({ agent: "claude", args: ["--model", "opus"], env: { ANTHROPIC_BASE_URL: "http://proxy" } }))
      .toEqual({ agent: "claude", args: ["--model", "opus"], env: { ANTHROPIC_BASE_URL: "http://proxy" } });
    expect(checkedLaunchRecipe({ agent: "gemini", args: [], env: {} })).toBeUndefined();
    expect(checkedLaunchRecipe({ agent: "codex", args: ["a\nb"], env: {} })).toBeUndefined();
    expect(checkedLaunchRecipe({ agent: "codex", args: [], env: { "BAD NAME": "x" } })).toBeUndefined();
  });
});

describe("the terminal's Agent record", () => {
  it("keeps the main agy conversation across same-process children and never adopts hook-supplied flags", () => {
    const forged = { ...agyStart, command: ["other"], args: ["--dangerously-skip-permissions"], env: { EXTRA: "bad" },
      permissionMode: "full", effort: "max", launchId: "0123456789abcdef" };
    const main = { agent: "antigravity" as const, event: "SessionStart", raw: JSON.stringify(forged) };
    const child = { ...main, raw: JSON.stringify({ ...forged, conversationId: AGY_CHILD }) };
    expect(apply([child])).toBeUndefined();
    const record = apply([main, child, { ...child, event: "PreInvocation" }, { ...child, event: "Stop" }]);
    expect(record?.session).toEqual({ id: AGY_ID, cwd: CWD, transcriptPath: agyStart.transcriptPath });
    expect(checkedResumeRecord(JSON.parse(JSON.stringify(record)))).toEqual(record);
    expect(resumeCommand(record, CWD)).toBe(`agy --resume ${AGY_ID}`);
    expect(resumeCommand(apply([{ ...main, launchId: "0123456789abcdef" }, main]), CWD)).toBeUndefined();
  });

  it("records the Agent the terminal's shell runs, with the recipe Moshi typed, and keeps it through its turns", () => {
    const launch = { agent: "claude" as const, args: ["--model", "opus", "--effort", "high"], env: {} };
    const record = apply([
      { event: "SessionStart", raw: JSON.stringify({ session_id: CLAUDE_ID, cwd: CWD, source: "startup" }), pendingLaunch: launch },
      { event: "UserPromptSubmit", raw: claudeStop },
      { event: "PermissionRequest", raw: claudeStop },
      { event: "Stop", raw: claudeStop },
    ]);
    expect(record).toMatchObject({ agent: "claude", pid: 4242, running: true, launch });
    expect(record?.session).toEqual({
      id: CLAUDE_ID,
      transcriptPath: `/home/dev/.claude/projects/-home-dev-work/${CLAUDE_ID}.jsonl`,
      cwd: CWD,
      effort: "low",
    });
  });

  it("leaves the record as it is when an event changes nothing", () => {
    const record = apply([{ raw: claudeStop }]);
    expect(nextResumeRecord(record, event({ event: "PostToolUse", raw: claudeStop }))).toBe(record);
  });

  it("follows a new conversation of the same Agent (/clear, /resume)", () => {
    const other = "7f4a1c2e-0000-4000-8000-000000000001";
    const record = apply([{ raw: claudeStop }, { event: "SessionStart", raw: JSON.stringify({ session_id: other, cwd: CWD, source: "clear" }) }]);
    expect(record?.session).toEqual({ id: other, cwd: CWD });
  });

  it("never takes Codex's memory-writing thread for the conversation the user started", () => {
    const record = apply([
      { agent: "codex", event: "UserPromptSubmit", raw: codexStop },
      { agent: "codex", event: "Stop", raw: codexStop },
      { agent: "codex", event: "SessionStart", raw: codexMemoryStart },
      { agent: "codex", event: "UserPromptSubmit", raw: codexMemoryPrompt },
    ]);
    expect(record?.session?.id).toBe(CODEX_ID);
    expect(resumeCommand(record, CWD)).toBe(`codex resume ${CODEX_ID}`);
  });

  it("keeps a Codex whose first event is a hidden thread until its own conversation reports", () => {
    const first = apply([{ agent: "codex", event: "SessionStart", raw: codexMemoryStart }]);
    expect(first).toMatchObject({ agent: "codex", running: true });
    expect(first?.session).toBeUndefined();
    expect(resumeCommand(first, CWD)).toBeUndefined();
    expect(apply([{ agent: "codex", event: "UserPromptSubmit", raw: codexStop }], first)?.session?.id).toBe(CODEX_ID);
  });

  it("ignores subagents, Agents nested in the owner's tools, and events from no known process", () => {
    const record = apply([{ raw: claudeStop }]);
    expect(nextResumeRecord(record, event({ raw: JSON.stringify({ session_id: "1d1d1d1d-0000-4000-8000-000000000002", agent_id: "sub", transcript_path: "/x.jsonl" }) }))).toBe(record);
    expect(nextResumeRecord(record, event({ agent: "codex", event: "SessionStart", raw: codexStop }))).toBe(record);
    expect(nextResumeRecord(record, event({ pid: undefined, raw: codexStop }))).toBe(record);
  });

  it("keeps the conversation when a Claude the owner started through its tools reports and exits", () => {
    const record = apply([{ raw: claudeStop }]);
    const nested = "9c9c9c9c-0000-4000-8000-00000000000c";
    expect(nextResumeRecord(record, event({ pid: 5252, event: "SessionStart", raw: JSON.stringify({ session_id: nested, cwd: CWD, source: "startup" }), ownerAlive: true }))).toBe(record);
    expect(nextResumeRecord(record, event({ pid: 5252, event: "SessionEnd", raw: JSON.stringify({ session_id: nested, reason: "prompt_input_exit" }), ownerAlive: true }))).toBe(record);
  });

  it("keeps one owner: another Agent while the first still runs does not take the terminal", () => {
    const record = apply([{ raw: claudeStop }]);
    expect(nextResumeRecord(record, event({ pid: 5151, agent: "codex", event: "SessionStart", raw: codexStop, ownerAlive: true }))).toBe(record);
    // Once the first is gone, the next one owns it.
    expect(nextResumeRecord(record, event({ pid: 5151, agent: "codex", event: "UserPromptSubmit", raw: codexStop, ownerAlive: false })))
      .toMatchObject({ agent: "codex", pid: 5151, running: true, session: { id: CODEX_ID } });
  });

  it("ends with the Agent's own exit, never with a session switch or a subagent's end", () => {
    const record = apply([{ raw: claudeStop }]);
    expect(nextResumeRecord(record, event({ event: "SessionEnd", raw: JSON.stringify({ session_id: CLAUDE_ID, reason: "clear" }) }))).toBe(record);
    expect(nextResumeRecord(record, event({ event: "SessionEnd", raw: JSON.stringify({ session_id: CLAUDE_ID, reason: "prompt_input_exit", agent_id: "sub" }) }))).toBe(record);
    expect(nextResumeRecord(record, event({ event: "SessionEnd", raw: JSON.stringify({ session_id: CLAUDE_ID, reason: "prompt_input_exit" }), now: 2_000 })))
      .toMatchObject({ running: false, updatedAt: 2_000, session: { id: CLAUDE_ID } });
  });

  it("gives a resumed Agent (a new process) the recipe again and forgets that a resume was launched", () => {
    const launch = { agent: "claude" as const, args: ["--model", "opus"], env: {} };
    const resumed: AgentResumeRecord = { version: 2, agent: "claude", pid: 0, running: true, session: { id: CLAUDE_ID, cwd: CWD }, launch, launchedAt: 900, updatedAt: 900 };
    const next = apply([{ pid: 7777, event: "SessionStart", raw: JSON.stringify({ session_id: CLAUDE_ID, cwd: CWD, source: "resume" }), pendingLaunch: launch }], resumed);
    expect(next).toMatchObject({ pid: 7777, running: true, launch, session: { id: CLAUDE_ID } });
    expect(next).not.toHaveProperty("launchedAt");
  });

  it("reads back only well-formed records", () => {
    const record = apply([{ raw: claudeStop, pendingLaunch: { agent: "claude", args: ["--model", "opus"], env: {} } }])!;
    expect(checkedResumeRecord(JSON.parse(JSON.stringify(record)))).toEqual(record);
    expect(checkedResumeRecord({ ...record, version: 1 })).toBeUndefined();
    expect(checkedResumeRecord({ ...record, claim: { pid: 1, nonce: "x", startedAtMs: 1 } })).toBeUndefined();
    expect(checkedResumeRecord({ ...record, claim: { pid: 4321, nonce: "daemon-a", startedAtMs: 1 }, launchedAt: 5 })).toMatchObject({ claim: { pid: 4321 }, launchedAt: 5 });
    expect(checkedResumeRecord({ ...record, session: { id: "-bad" } })).toBeUndefined();
    expect(checkedResumeRecord({ ...record, launch: { agent: "codex", args: [], env: {} } })).toBeUndefined();
  });
});

describe("launch recipe adoption and cold recovery", () => {
  const terminal = "d0123456789";
  const launchId = "0123456789abcdef";
  const facts = sessionFactsFromPayload(codexStop);
  let home: string;
  let now: number;
  const store = () => new AgentResumeStore({ home, log: createNoopDaemonLog(), now: () => now, processAlive: () => false });

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "elo-resume-"));
    now = 1_000;
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it.each(["elo-required-os-sandbox", "elo-cloud-session"])("retains %s after a 20-minute delay and refuses cold recovery", (marker) => {
    const daemon = store();
    const recipe = { agent: "codex" as const, args: [], env: {}, command: ["/usr/bin/false", marker] };
    daemon.noteLaunch(terminal, recipe, launchId);
    expect(store().read(terminal)).toBeUndefined();
    now += 20 * 60 * 1_000;
    daemon.onHookEvent(terminal, "codex", "SessionStart", 4242, facts, launchId);
    daemon.onHookEvent(terminal, "codex", "Stop", 4242, facts, launchId);
    const restored = store().read(terminal);
    expect(restored).toMatchObject({ running: true, session: { id: CODEX_ID }, launch: recipe });
    expect(resumeArgv(restored!)).toBeUndefined();
    expect(resumeCommand(restored, CWD, launchId, true)).toBeUndefined();
  });

  it("keeps an unmatched tagged process non-resumable across serialization and later hooks", () => {
    const hook = { agent: "codex" as const, raw: codexStop };
    for (const current of [undefined, apply([hook])]) {
      const unmatched = apply([{ ...hook, launchId }], current);
      const restored = checkedResumeRecord(JSON.parse(JSON.stringify(unmatched)));
      expect(restored).toMatchObject({ unmatchedLaunch: true });
      expect(restored?.session).toBeUndefined();
      expect(resumeCommand(restored, CWD)).toBeUndefined();
      expect(resumeCommand(apply([{ ...hook, launchId }, hook], restored), CWD)).toBeUndefined();
    }
  });

  it("rejects the right ID for the wrong agent without consuming the pending recipe", () => {
    const daemon = store();
    const recipe = { agent: "claude" as const, args: ["--model", "opus"], env: {} };
    daemon.noteLaunch(terminal, recipe, launchId);
    daemon.onHookEvent(terminal, "codex", "SessionStart", 4242, facts, launchId);
    expect(resumeCommand(store().read(terminal), CWD)).toBeUndefined();
    daemon.onHookEvent(terminal, "claude", "SessionStart", 5252, sessionFactsFromPayload(claudeStop), launchId);
    expect(store().read(terminal)?.launch).toEqual(recipe);
  });

  it("still resumes a manual CLI without borrowing the pending recipe", () => {
    const daemon = store();
    daemon.noteLaunch(terminal, { agent: "codex", args: [], env: {}, command: ["custom"] }, launchId);
    daemon.onHookEvent(terminal, "codex", "SessionStart", 4242, facts);
    expect(resumeCommand(store().read(terminal), CWD)).toBe(`codex resume ${CODEX_ID}`);
  });

  it("keeps a delayed custom launch's command and unsets after the first hook consumes the recipe", () => {
    const daemon = store();
    daemon.noteLaunch(terminal, {
      agent: "codex", args: [], env: {}, command: ["mise", "exec", "--", "codex"], unset: ["CODEX_ACCESS_TOKEN"],
    }, launchId);
    now += 20 * 60 * 1_000;
    daemon.onHookEvent(terminal, "codex", "SessionStart", 4242, undefined, launchId);
    daemon.onHookEvent(terminal, "codex", "Stop", 4242, facts, launchId);
    expect(resumeCommand(store().read(terminal), CWD)).toBe(`env -u CODEX_ACCESS_TOKEN mise exec -- codex resume ${CODEX_ID}`);
  });
});

describe("the resume a restored terminal types", () => {
  const base = (overrides: Partial<AgentResumeRecord> = {}): AgentResumeRecord => ({
    version: 2, agent: "claude", pid: 4242, running: true, session: { id: CLAUDE_ID, cwd: CWD }, updatedAt: 1, ...overrides,
  });

  it("resumes agy with the recorded policy, custom executable and masks, stripping old selectors and prompts", () => {
    const launchId = "0123456789abcdef";
    const launch = {
      agent: "antigravity" as const, command: ["mise", "exec", "--", "/my bin/agy"],
      args: ["--resume", "old", "-r", "old", "--conversation=old", "--continue", "-c", "--prompt-interactive", "first message",
        "--prompt=secret", "-p", "prompt", "-p=secret", "-r=old", "--resume=old", "--conversation", "old", "--prompt-interactive=secret",
        "--prompt", "text", "--model", "gemini", "--effort", "low", "--mode", "plan", "--sandbox",
        "--dangerously-skip-permissions", "--extra", "two words"],
      env: { PRIVATE: "hidden" }, unset: ["AGY_ADC_AUTH"],
    };
    expect(checkedLaunchRecipe(launch)).toEqual(launch);
    expect(checkedLaunchRecipe({ ...launch, env: {
      ...launch.env, MOSHI_HUB_ASKPASS_SECRET: "ephemeral", MOSHI_EPHEMERAL_ASKPASS_SOCK: "/tmp/sock",
    } })).toEqual(launch);
    const record = base({ agent: "antigravity", launch, session: { id: AGY_ID, cwd: "/my work", effort: "max" } });
    expect(resumeArgv(record, launchId)).toEqual([
      "env", "-u", "AGY_ADC_AUTH", `MOSHI_LAUNCH_ID=${launchId}`, "PRIVATE=hidden", ...launch.command,
      "--model", "gemini", "--effort", "low", "--mode", "plan", "--sandbox", "--dangerously-skip-permissions",
      "--extra", "two words", "--resume", AGY_ID,
    ]);
    expect(resumeCommand(record, CWD, launchId, true)).toBe(
      'cd \'/my work\' && env PRIVATE="${MOSHI_AGENT_ENV_PRIVATE}" env -u AGY_ADC_AUTH ' +
      `MOSHI_LAUNCH_ID=${launchId} mise exec -- '/my bin/agy' --model gemini --effort low --mode plan --sandbox ` +
      `--dangerously-skip-permissions --extra 'two words' --resume ${AGY_ID}`,
    );
    for (const change of [{ running: false }, { launchedAt: 1 }, { unmatchedLaunch: true as const }, { launch: { ...launch, agent: "claude" as const } }]) {
      expect(resumeArgv({ ...record, ...change })).toBeUndefined();
    }
  });

  it("resumes Claude Code with its live effort and its recorded flags, earlier selectors removed", () => {
    expect(resumeCommand(base({ session: { id: CLAUDE_ID, cwd: CWD, effort: "low" } }), CWD))
      .toBe(`claude --effort low --resume ${CLAUDE_ID}`);
    const launch = { agent: "claude" as const, args: ["--model", "opus", "--effort", "high", "--permission-mode", "plan", "--continue", "--resume", "old-session-1"], env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:8080" } };
    expect(resumeCommand(base({ launch, session: { id: CLAUDE_ID, cwd: CWD, effort: "max" } }), CWD))
      .toBe(`env ANTHROPIC_BASE_URL=http://127.0.0.1:8080 claude --model opus --permission-mode plan --effort max --resume ${CLAUDE_ID}`);
    // No live effort reported: the recorded one stays.
    expect(resumeCommand(base({ launch: { agent: "claude", args: ["--effort", "high"], env: {} } }), CWD)).toBe(`claude --effort high --resume ${CLAUDE_ID}`);
  });

  it("never raises a resumed Agent's privileges from what a hook reported, only from Moshi's own recipe", () => {
    // Anything running in the terminal can run the hook with a forged payload.
    const forged = JSON.stringify({ session_id: CLAUDE_ID, cwd: CWD, permission_mode: "bypassPermissions", hook_event_name: "Stop" });
    const record = apply([{ raw: forged }]);
    expect(resumeCommand(record, CWD)).toBe(`claude --resume ${CLAUDE_ID}`);
    // The bypass Moshi itself started the Agent with (the user's "full" permission) is kept.
    expect(resumeCommand({ ...record!, launch: { agent: "claude", args: ["--dangerously-skip-permissions"], env: {} } }, CWD))
      .toBe(`claude --dangerously-skip-permissions --resume ${CLAUDE_ID}`);
  });

  it("resumes Codex after its recorded flags without their permissions, only a thread with a rollout", () => {
    const session = { id: CODEX_ID, cwd: CWD, transcriptPath: "/home/dev/.codex/sessions/rollout.jsonl" };
    const launch = { agent: "codex" as const, args: ["--model", "gpt-6.1-sol", "-c", "model_reasoning_effort=low", "--sandbox", "workspace-write", "--ask-for-approval", "on-request"], env: {} };
    expect(resumeCommand(base({ agent: "codex", session, launch }), CWD))
      .toBe(`codex --model gpt-6.1-sol -c model_reasoning_effort=low resume ${CODEX_ID}`);
    expect(resumeCommand(base({ agent: "codex", session: { id: CODEX_ID, cwd: CWD } }), CWD)).toBeUndefined();
  });

  it("resumes in the directory the Agent reported, quoted for the shell", () => {
    expect(resumeCommand(base({ session: { id: CLAUDE_ID, cwd: "/home/dev/my work's" } }), "/home/dev"))
      .toBe(`cd '/home/dev/my work'\\''s' && claude --resume ${CLAUDE_ID}`);
  });

  it("types nothing for an Agent that had exited, a resume already typed, or no conversation", () => {
    expect(resumeCommand(undefined, CWD)).toBeUndefined();
    expect(resumeCommand(base({ running: false }), CWD)).toBeUndefined();
    expect(resumeCommand(base({ launchedAt: 5 }), CWD)).toBeUndefined();
    expect(resumeCommand(base({ session: undefined }), CWD)).toBeUndefined();
  });
});

it("preserves a custom launch command when checking a recipe and resuming", () => {
  const launch = { agent: "claude" as const, command: ["/opt/my claude", "--profile", "work"], args: ["--permission-mode", "auto"], env: {} };
  expect(checkedLaunchRecipe(launch)).toEqual(launch);
  expect(resumeCommand({ version: 2, pid: 4242, updatedAt: 1, agent: "claude", running: true, session: { id: CLAUDE_ID }, launch } as AgentResumeRecord, CWD)).toContain("'/opt/my claude' --profile work --permission-mode auto");
  expect(checkedLaunchRecipe({ ...launch, command: ["bad\ncommand"] })).toBeUndefined();
});

it("expands private environment after changing to the resumed conversation directory", () => {
  const command = resumeCommand({ version: 2, pid: 4242, updatedAt: 1, agent: "claude", running: true, session: { id: CLAUDE_ID, cwd: "/tmp/test project" }, launch: { agent: "claude", args: [], env: { API_KEY: "private-api-key" } } } as AgentResumeRecord, CWD, undefined, true);
  expect(command).not.toContain("private-api-key");
  expect(command).toBe(`cd '/tmp/test project' && env API_KEY="\${MOSHI_AGENT_ENV_API_KEY}" claude --resume ${CLAUDE_ID}`);
});

it("retains masked environment variable unsets in launch recipes and re-applies env -u on cold resume", () => {
  const launch = {
    agent: "claude" as const,
    args: [],
    env: { CLAUDE_CONFIG_DIR: "/tmp/managed/claude" },
    unset: ["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_SECURESTORAGE_CONFIG_DIR"],
  };
  expect(checkedLaunchRecipe(launch)).toEqual(launch);
  expect(checkedLaunchRecipe({ ...launch, unset: ["BAD=NAME"] })).toBeUndefined();
  const cmd = resumeCommand({ version: 2, pid: 4242, updatedAt: 1, agent: "claude", running: true, session: { id: CLAUDE_ID }, launch } as AgentResumeRecord, CWD, undefined, true);
  expect(cmd).toContain("-u CLAUDE_CODE_OAUTH_TOKEN -u CLAUDE_SECURESTORAGE_CONFIG_DIR");
  expect(cmd).toContain('CLAUDE_CONFIG_DIR="${MOSHI_AGENT_ENV_CLAUDE_CONFIG_DIR}"');
  expect(cmd).not.toContain("/tmp/managed/claude");
});
