import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { BotMessageRecord } from "../../shared/bot-contracts";
import { coreHostId } from "../../shared/execution-contracts";
import { AgentBackendRegistry, type AgentBackend } from "../agents/agent-backend";
import { TurnRunStore } from "../bots/runtime/turn-run-store";
import { TurnSecurityContextStore } from "../bots/runtime/turn-security-context";
import { CoreDatabase } from "../core/database";
import { BotSupervisor, RuntimeBotRepository, type BotSupervisorOptions } from "./BotSupervisor";
import { ExecutionStore } from "./ExecutionStore";

function fixture(approvalLevel: "auto" | "readonly" = "auto") {
  const core = new CoreDatabase(":memory:");
  const bots = new RuntimeBotRepository(core);
  bots.initialize(null);
  const { id: conversationId, memberIds: [botId] } = bots.setConversationOptions(bots.snapshot().conversations[0].id, { approvalLevel });
  const securityContexts = new TurnSecurityContextStore(core);
  const turnRuns = new TurnRunStore(core);
  const grant = vi.fn<NonNullable<BotSupervisorOptions["mcp"]>["grant"]>((caller) => ({
    url: "http://127.0.0.1:1/mcp", token: "test", tools: caller.scopes, revoke: vi.fn(),
  }));
  const run = vi.fn<AgentBackend["run"]>(async () => ({ sessionId: "test-session", text: "done" }));
  const directReply = vi.fn(async () => ({ reply: "received", work: "", workspace: "" }));
  const hook = vi.fn<NonNullable<BotSupervisorOptions["onOwnerMessageSubmitted"]>>();
  const supervisor = new BotSupervisor({
    store: new ExecutionStore(core), bots, runtime: { db: core.db, securityContexts, turnRuns },
    mcp: { grant }, onOwnerMessageSubmitted: hook,
    agentBackends: new AgentBackendRegistry([{
      id: "codex", label: "Codex", availability: async () => ({ ok: true }), run,
      capabilities: { enforcesReadOnly: true, resume: true, approvals: true, questions: true, locations: ["local"] },
    }]),
    hosts: { host: vi.fn(), session: vi.fn() }, checks: { runCheck: vi.fn() },
    terminal: {
      panes: vi.fn(), resolveTarget: vi.fn(), isTerminalId: vi.fn(), capture: vi.fn(), sendText: vi.fn(),
      startAgent: vi.fn(), sendApprovalKey: vi.fn(), sendChoiceKeys: vi.fn(), readPayload: vi.fn(),
      stateKey: vi.fn(), markIdle: vi.fn(), markState: vi.fn(), setBorder: vi.fn(), restoreBorder: vi.fn(),
    },
    brain: {
      directReply, chat: vi.fn(), proposePlan: vi.fn(), decide: vi.fn(), leadReply: vi.fn(),
      assignSessions: vi.fn(), judgeResult: vi.fn(), reviewAction: vi.fn(),
    },
  });
  onTestFinished(async () => {
    await supervisor.idle();
    await supervisor.stop();
    core.close();
  });
  async function nativeTurn(sessionId = "workspace") {
    const [execution] = supervisor.createExecutions({
      conversationId, mode: "chat", goal: "Check progress", clientMessageId: "native",
      targets: [{ hostId: coreHostId, sessionId, transport: "native", provider: "codex", cwd: "/tmp/project" }],
    });
    await supervisor.tick();
    await supervisor.idle();
    const [turn] = turnRuns.listByExecution(execution.id);
    return securityContexts.getContext(turn.turnId)!;
  }
  const input = { conversationId, clientMessageId: "owner", text: "Review https://github.com/example/repo/pull/42" };
  return { bots, supervisor, conversationId, botId, grant, run, nativeTurn, hook, directReply, input };
}

describe("BotSupervisor runtime scopes", () => {
  it.each(["auto", "readonly"] as const)("requests only the permitted runtime tools for a %s owner turn", async (level) => {
    const { nativeTurn, grant, run } = fixture(level);
    const context = await nativeTurn();
    const [[caller]] = grant.mock.calls;
    const readOnly = level === "readonly";
    expect(caller).toMatchObject({ turnId: context.turnId, principalKind: "owner", grantEpoch: context.grantEpoch });
    expect(Boolean(caller.mayWrite)).toBe(!readOnly);
    expect(Boolean(caller.readOnly)).toBe(readOnly);
    expect(caller.scopes.has("connector_offer")).toBe(true);
    expect(caller.scopes.has("worker_start")).toBe(!readOnly);
    expect(context.readOnly).toBe(readOnly);
    expect(new Set(context.allowedTools)).toEqual(caller.scopes);
    expect(run.mock.calls[0][0].mcp).toHaveProperty("tools", caller.scopes);
  });

  it("keeps an automation turn within its scopes even when the grant adapter adds runtime tools", async () => {
    const { nativeTurn, grant, run } = fixture();
    grant.mockReturnValueOnce({
      url: "http://127.0.0.1:1/mcp", token: "test", revoke: vi.fn(),
      tools: new Set(["read_session", "connector_offer", "worker_start"]),
    });
    const context = await nativeTurn("schedule-run:nightly");
    const [[caller]] = grant.mock.calls;
    expect(caller.principalKind).toBe("automation");
    expect(caller.scopes.has("connector_offer")).toBe(false);
    expect(caller.scopes.has("worker_start")).toBe(false);
    expect(context.allowedTools).toEqual(["read_session"]);
    expect(run.mock.calls[0][0].mcp).toHaveProperty("tools", new Set(["read_session"]));
  });

  it("never grants MCP access or triggers an owner hook for an external wake", async () => {
    const { supervisor, conversationId, botId, directReply, grant, hook } = fixture();
    supervisor.wakeForItem(conversationId, botId, "Review this PR", "Forge");
    await supervisor.idle();
    expect(directReply).toHaveBeenCalledOnce();
    expect(grant).not.toHaveBeenCalled();
    expect(hook).not.toHaveBeenCalled();
  });
});

describe("onOwnerMessageSubmitted", () => {
  it("notifies once after persistence without waiting for the hook or repeating it on retry", async () => {
    const { supervisor, input, conversationId, botId, bots, hook } = fixture();
    let persisted: BotMessageRecord | undefined;
    hook.mockImplementation(({ message }) => {
      persisted = bots.findMessage(message.id);
      return new Promise<void>(() => {});
    });
    const sending = supervisor.submitUserMessage(input);
    expect(hook).not.toHaveBeenCalled();
    const message = await sending;
    expect(persisted).toEqual(message);
    expect(hook).toHaveBeenCalledWith({ conversationId, botId, message });
    expect(await supervisor.submitUserMessage(input)).toEqual(message);
    expect(hook).toHaveBeenCalledOnce();
  });

  it.each(["throw", "reject"])("continues delivering messages when the hook fails via %s", async (failure) => {
    const { supervisor, input, directReply, hook } = fixture();
    hook.mockImplementation(() => {
      if (failure === "throw") throw new Error("hook failed");
      return Promise.reject(new Error("hook failed"));
    });
    await expect(supervisor.submitUserMessage(input)).resolves.toMatchObject({ sender: "me", text: input.text });
    await supervisor.idle();
    expect(hook).toHaveBeenCalledOnce();
    expect(directReply).toHaveBeenCalledOnce();
  });

  it("does not notify for group messages", async () => {
    const { supervisor, bots, botId, input, hook } = fixture();
    const { bot } = bots.createBot({ name: "Peer", avatar: "🤖", avatarKind: "emoji", responsibility: "Review", environment: "local" });
    const group = bots.createGroup({ memberIds: [botId, bot.id] });
    await supervisor.submitUserMessage({ ...input, conversationId: group.id });
    expect(hook).not.toHaveBeenCalled();
  });
});
