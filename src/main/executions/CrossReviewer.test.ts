import { describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import type { AgentBackend, AgentLocation, AgentRunInput } from "../agents/agent-backend";
import { defaultCoreSettings, reviewRoundLimit, reviewSpecTemplates } from "../../shared/execution-contracts";
import { parseReview, reviewChanges, reviewPrompt } from "./CrossReviewer";

describe("cross review", () => {
  it.each([false, true])("forwards account fields only for local runs (SSH: %s)", async (remote) => {
    const run = vi.fn(async (_input: AgentRunInput) => ({ sessionId: "review", text: '{"verdict":"approve","findings":"read diff"}' }));
    const backend: AgentBackend = {
      id: "codex", label: "Codex", run, availability: async () => ({ ok: true }),
      capabilities: { enforcesReadOnly: true, resume: true, approvals: true, questions: true, locations: ["local", "ssh"] },
    };
    const location: AgentLocation = remote ? { kind: "ssh", host: { id: "remote" } as HostRecord } : { kind: "local" };
    const accountEnv = { env: { CODEX_HOME: "/managed/codex" }, unset: ["OPENAI_API_KEY"] };
    const onSession = vi.fn();
    const result = await reviewChanges(backend, {
      location, cwd: "/repo", sessionId: "previous", accountEnv, accountLabel: "Work account",
      goal: "fix", claim: "done", author: "Claude", signal: new AbortController().signal, onSession,
    });
    expect(result).toMatchObject({ verdict: "approve", sessionId: "review" });
    expect(run).toHaveBeenCalledTimes(1);
    const input = run.mock.calls[0][0];
    expect(input).toMatchObject({ location, sessionId: "previous", readOnly: true, onSession });
    if (remote) {
      expect(input).not.toHaveProperty("accountEnv");
      expect(input).not.toHaveProperty("accountLabel");
    } else expect(input).toMatchObject({ accountEnv, accountLabel: "Work account" });
  });

  it("omits account fields when the caller has no managed account", async () => {
    const run = vi.fn(async (_input: AgentRunInput) => ({ sessionId: "review", text: "unsure" }));
    const backend: AgentBackend = {
      id: "claude", label: "Claude", run, availability: async () => ({ ok: true }),
      capabilities: { enforcesReadOnly: true, resume: true, approvals: true, questions: true, locations: ["local"] },
    };
    await reviewChanges(backend, { location: { kind: "local" }, cwd: "/repo", goal: "fix", claim: "done", author: "Codex", signal: new AbortController().signal });
    expect(run.mock.calls[0][0]).not.toHaveProperty("accountEnv");
    expect(run.mock.calls[0][0]).not.toHaveProperty("accountLabel");
  });

  it("reads the verdict from the last JSON line and never approves what it cannot read", () => {
    expect(parseReview('看了\n{"verdict":"approve","findings":"ok"}')).toEqual({ verdict: "approve", findings: "ok" });
    expect(parseReview('{"verdict":"approve","findings":"旧"}\n结论：{"verdict":"changes_requested","findings":"a.ts:3"}')).toEqual({ verdict: "changes_requested", findings: "a.ts:3" });
    expect(parseReview("看起来不错").verdict).toBe("unsure");
    expect(parseReview('{"verdict":"lgtm"}').verdict).toBe("unsure");
  });

  it("points the reviewer at the worktree's starting commit when there is one", () => {
    expect(reviewPrompt({ goal: "g", claim: "c", author: "Codex", base: "abc123" })).toContain("git diff abc123");
    expect(reviewPrompt({ goal: "g", claim: "c", author: "Codex" })).toContain("先运行 `git status` 和 `git diff`");
  });

  it("grades by the user's spec when there is one", () => {
    const prompt = reviewPrompt({ goal: "g", claim: "c", author: "Codex", spec: "只修 P0。" });
    expect(prompt).toContain("用户的交叉审核规范");
    expect(prompt).toContain("只修 P0。");
    expect(prompt).toContain("没有规范要求必须修的问题");
    expect(reviewPrompt({ goal: "g", claim: "c", author: "Codex" })).not.toContain("交叉审核规范");
  });

  it("reads the round limit the spec states, within 1–10, and 3 when it states none", () => {
    expect(reviewRoundLimit(defaultCoreSettings.reviewSpec)).toBe(3);
    expect(reviewSpecTemplates.map((template) => reviewRoundLimit(template.text))).toEqual([3, 5, 1]);
    expect(reviewRoundLimit("最多 50 轮")).toBe(10);
    expect(reviewRoundLimit("最多0轮")).toBe(1);
    expect(reviewRoundLimit("没写轮数")).toBe(3);
    expect(reviewSpecTemplates[2].text).not.toContain("P1：");
    expect(reviewSpecTemplates[1].text).toContain("P2（可读性、命名、重复代码）也要修");
  });
});
