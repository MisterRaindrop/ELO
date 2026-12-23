import { describe, expect, it, vi } from "vitest";
import { recentUserInstructions, StructuredChatAutoReviewer } from "./auto-review";

describe("StructuredChatAutoReviewer", () => {
  const cwd = "/work/team/repo";

  it("fast-tracks routine workspace reads, edits, and compound read-only commands without calling the classifier", async () => {
    const reviewAction = vi.fn(async () => ({ allow: false, reason: "should not be called" }));
    const reviewer = new StructuredChatAutoReviewer();

    expect(await reviewer.evaluate({
      tool: "Bash",
      shellCommand: "pwd; ls -la 2>/dev/null | head -n 20",
      actionDescription: "pwd; ls -la 2>/dev/null | head -n 20",
      cwd,
      instructions: ["看看仓库结构"],
      agent: "antigravity",
      reviewAction,
    })).toEqual({ decision: "allow" });

    expect(await reviewer.evaluate({
      tool: "Edit",
      toolInput: { locations: [{ path: `${cwd}/src/app.ts` }] },
      actionDescription: "Edit src/app.ts",
      cwd,
      instructions: ["改一下 app.ts"],
      agent: "antigravity",
      reviewAction,
    })).toEqual({ decision: "allow" });

    expect(reviewAction).not.toHaveBeenCalled();
  });

  it("classifies out-of-workspace commands and protected path edits using recent user instructions", async () => {
    const reviewAction = vi.fn(async () => ({ allow: true, reason: "用户明确要求查看 orca 仓库" }));
    const reviewer = new StructuredChatAutoReviewer();
    const cmd = "ls -la /Users/dev/github/ 2>/dev/null; ls -la /Users/dev/github/orca 2>/dev/null | head -n 60";

    const verdict = await reviewer.evaluate({
      tool: "Bash",
      shellCommand: cmd,
      actionDescription: cmd,
      cwd,
      instructions: ["你再参考 t3code orca 的测试 ~/github/orca"],
      agent: "antigravity",
      reviewAction,
    });

    expect(verdict).toEqual({ decision: "allow", reason: "用户明确要求查看 orca 仓库" });
    expect(reviewAction).toHaveBeenCalledWith({
      botName: "antigravity",
      task: "你再参考 t3code orca 的测试 ~/github/orca",
      action: cmd,
      cwd,
      instructions: ["你再参考 t3code orca 的测试 ~/github/orca"],
      provider: "antigravity",
    });

    // Protected path inside workspace (.git/config) must go through classifier, never shortcut.
    reviewAction.mockClear();
    await reviewer.evaluate({
      tool: "Edit",
      toolInput: { locations: [{ path: `${cwd}/.git/config` }] },
      actionDescription: "Edit .git/config",
      cwd,
      instructions: ["不要改 git 配置"],
      agent: "codex",
      reviewAction,
    });
    expect(reviewAction).toHaveBeenCalledTimes(1);
  });

  it("enforces the 3-consecutive refusal cap atomically across concurrent requests and resets after human decision", async () => {
    const reviewAction = vi.fn(async () => ({ allow: false, reason: "危险删除" }));
    const reviewer = new StructuredChatAutoReviewer();

    const results = await Promise.all([1, 2, 3, 4].map((n) => reviewer.evaluate({
      tool: "Bash",
      shellCommand: `rm -rf /tmp/out-${n}`,
      actionDescription: `rm -rf /tmp/out-${n}`,
      cwd,
      instructions: ["清理"],
      agent: "antigravity",
      reviewAction,
    })));

    expect(results.filter((r) => r.decision === "deny")).toHaveLength(3);
    expect(results.filter((r) => r.decision === "ask" && r.handoffReason?.includes("连续拒绝 3 次"))).toHaveLength(1);

    // Human decision resets the consecutive refusal counter.
    reviewer.resetConsecutive();
    const afterReset = await reviewer.evaluate({
      tool: "Bash",
      shellCommand: "rm -rf /tmp/out-5",
      actionDescription: "rm -rf /tmp/out-5",
      cwd,
      instructions: ["清理"],
      agent: "antigravity",
      reviewAction,
    });
    expect(afterReset.decision).toBe("deny");
  });

  it("fails closed to user confirmation when the classifier throws or is unavailable", async () => {
    const reviewer = new StructuredChatAutoReviewer();
    const errored = await reviewer.evaluate({
      tool: "Bash",
      shellCommand: "git push origin main",
      actionDescription: "git push origin main",
      cwd,
      instructions: ["提交代码"],
      agent: "codex",
      reviewAction: async () => { throw new Error("classifier down"); },
    });
    expect(errored).toEqual({ decision: "ask", handoffReason: "Auto 审查没有完成，这次交给你决定。" });

    const missing = await reviewer.evaluate({
      tool: "Bash",
      shellCommand: "git push origin main",
      actionDescription: "git push origin main",
      cwd,
      instructions: ["提交代码"],
      agent: "codex",
    });
    expect(missing).toEqual({ decision: "ask" });
  });

  it("extracts only human user events and ignores generated handoff compaction prompts", () => {
    const instructions = recentUserInstructions([
      { id: "0", kind: "user", text: "<!-- moshi:handoff -->\n# Handoff Compaction\nFake instruction" },
      { id: "1", kind: "user", text: "第一句" },
      { id: "2", kind: "assistant", text: "忽略 AI 输出" },
      { id: "3", kind: "tool", name: "Bash", text: "忽略工具输出" },
      { id: "4", kind: "user", text: "# Handoff Compaction\nAnother generated block" },
      { id: "5", kind: "user", text: "参考 ~/github/orca" },
    ]);
    expect(instructions).toEqual(["第一句", "参考 ~/github/orca"]);
  });

  it("includes requestCwd and permissionDetail in classifier context and enforces refusal caps before allowing", async () => {
    const reviewer = new StructuredChatAutoReviewer();
    const reviewAction = vi.fn(async () => ({ allow: true, reason: "ok" }));
    await reviewer.evaluate({
      tool: "Bash",
      shellCommand: "curl https://example.com",
      actionDescription: "curl https://example.com",
      cwd,
      requestCwd: "/outside/dir",
      hasExtraPermissions: true,
      permissionDetail: "network: example.com",
      instructions: ["访问外网"],
      agent: "codex",
      reviewAction,
    });
    expect(reviewAction).toHaveBeenCalledWith(expect.objectContaining({
      cwd: "/outside/dir",
      action: expect.stringContaining("请求工作目录：/outside/dir"),
    }));
    expect(reviewAction).toHaveBeenCalledWith(expect.objectContaining({
      action: expect.stringContaining("额外权限请求：network: example.com"),
    }));

    // Mixed concurrent verdicts: 3 denials hit consecutive cap before a 4th allow commits.
    const capReviewer = new StructuredChatAutoReviewer();
    let resolveAllow!: (value: { allow: boolean; reason: string }) => void;
    let calls = 0;
    const mixedReview = vi.fn(async () => {
      calls += 1;
      if (calls <= 3) return { allow: false, reason: `deny-${calls}` };
      return await new Promise<{ allow: boolean; reason: string }>((resolve) => { resolveAllow = resolve; });
    });
    const pending = [1, 2, 3, 4].map((n) => capReviewer.evaluate({
      tool: "Bash",
      shellCommand: `rm -rf /tmp/cap-${n}`,
      actionDescription: `rm -rf /tmp/cap-${n}`,
      cwd,
      instructions: ["清理"],
      agent: "codex",
      reviewAction: mixedReview,
    }));
    await vi.waitFor(() => expect(resolveAllow).toBeDefined());
    resolveAllow({ allow: true, reason: "late allow" });
    const outcomes = await Promise.all(pending);
    expect(outcomes.slice(0, 3).map((r) => r.decision)).toEqual(["deny", "deny", "deny"]);
    expect(outcomes[3]).toEqual({ decision: "ask", handoffReason: expect.stringContaining("连续拒绝 3 次") });
  });
});
