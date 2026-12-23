import { describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import { AgentBackendRegistry, type AgentBackend, type AgentLocation, type AgentRunInput } from "../agents/agent-backend";
import { inspectConclusion, parseVerdict } from "./ConclusionInspector";

describe("inspector account environment", () => {
  it.each([false, true])("forwards account fields only for local runs (SSH: %s)", async (remote) => {
    const run = vi.fn(async (_input: AgentRunInput) => ({ sessionId: "inspection", text: '{"verdict":"confirmed","evidence":"read files"}' }));
    const backend: AgentBackend = {
      id: "claude", label: "Claude", run, availability: async () => ({ ok: true }),
      capabilities: { enforcesReadOnly: true, resume: true, approvals: true, questions: true, locations: ["local", "ssh"] },
    };
    const location: AgentLocation = remote ? { kind: "ssh", host: { id: "remote" } as HostRecord } : { kind: "local" };
    const accountEnv = { env: { CLAUDE_CONFIG_DIR: "/managed/claude" }, unset: ["ANTHROPIC_API_KEY"] };
    const onSession = vi.fn();
    const result = await inspectConclusion(backend, {
      location, cwd: "/repo", sessionId: "previous", accountEnv, accountLabel: "Work account",
      goal: "read", item: { title: "check", instruction: "read" }, claim: "done", signal: new AbortController().signal, onSession,
    });
    expect(result).toMatchObject({ verdict: "confirmed", sessionId: "inspection" });
    expect(run).toHaveBeenCalledTimes(1);
    const input = run.mock.calls[0][0];
    expect(input).toMatchObject({ location, sessionId: "previous", readOnly: true, onSession });
    if (remote) {
      expect(input).not.toHaveProperty("accountEnv");
      expect(input).not.toHaveProperty("accountLabel");
    } else expect(input).toMatchObject({ accountEnv, accountLabel: "Work account" });
  });

  it("omits account fields when the caller has no managed account", async () => {
    const run = vi.fn(async (_input: AgentRunInput) => ({ sessionId: "inspection", text: "unsure" }));
    const backend = new AgentBackendRegistry([{
      id: "codex", label: "Codex", run, availability: async () => ({ ok: true }),
      capabilities: { enforcesReadOnly: true, resume: true, approvals: true, questions: true, locations: ["local"] },
    }]).get("codex")!;
    await inspectConclusion(backend, { location: { kind: "local" }, cwd: "/repo", goal: "read", item: { title: "check", instruction: "read" }, claim: "done", signal: new AbortController().signal });
    expect(run.mock.calls[0][0]).not.toHaveProperty("accountEnv");
    expect(run.mock.calls[0][0]).not.toHaveProperty("accountLabel");
  });
});

describe("inspector verdict parsing", () => {
  it("reads the last JSON line after free text", () => {
    expect(parseVerdict('先看了文件。\n{"verdict":"refuted","evidence":"末行不符"}')).toEqual({ verdict: "refuted", evidence: "末行不符" });
  });

  it("ignores earlier JSON-looking lines and takes the final verdict", () => {
    expect(parseVerdict('{"verdict":"refuted","evidence":"旧"}\n再查一遍后：\n{"verdict":"confirmed","evidence":"新"}')).toMatchObject({ verdict: "confirmed", evidence: "新" });
  });

  it("never turns an unknown verdict, missing evidence or plain text into a confirmation", () => {
    expect(parseVerdict('{"verdict":"yes"}').verdict).toBe("unsure");
    expect(parseVerdict("看起来没问题").verdict).toBe("unsure");
    expect(parseVerdict('{"verdict":"confirmed"}')).toEqual({ verdict: "confirmed", evidence: "（核查员没有给出证据）" });
  });
});
