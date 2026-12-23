import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { botChannels } from "../../shared/bot-contracts";
import { executionChannels } from "../../shared/execution-contracts";
import { BotItemStore } from "../bots/BotItemStore";
import { BotRepository } from "../bots/BotRepository";
import { BudgetStore } from "../bots/runtime/budget-store";
import { ChannelGateway } from "../bots/runtime/channel-gateway";
import { TurnSecurityContextStore, type CreateContextInput } from "../bots/runtime/turn-security-context";
import { WorkerDispatcher } from "../bots/runtime/worker-dispatcher";
import { ConnectorOfferService } from "../connectors/connector-offer-service";
import { CoreDatabase } from "../core/database";
import type { BotSupervisor } from "../executions/BotSupervisor";
import { ExecutionStore } from "../executions/ExecutionStore";
import { connectorOfferHandlers, executionHandlers, publicExecution } from "../executions/register-execution-ipc";
import { createRuntimeTools, MOSHI_RUNTIME_TOOLS } from "./connector-and-worker-tools";
import { MoshiLookup } from "./MoshiLookup";
import { MoshiMcpServer, type McpCaller } from "./MoshiMcpServer";

const github = "https://github.com/moshi/hub/pull/11";
const gitlab = "https://code.example/team/repo/-/merge_requests/22";
const worker = { operationId: "op-1", repoCwd: "/work/repo", prompt: "Run tests" };
const denied = { jsonrpc: "2.0", id: 1, error: { code: -32001, message: "SCOPE_DENIED_THIS_TURN" } };

function fixture() {
  const core = new CoreDatabase(":memory:");
  const bots = new BotRepository(core);
  bots.initialize(null);
  const chat = bots.setConversationOptions(bots.snapshot().conversations[0].id, { approvalLevel: "full" });
  const conversationId = chat.id;
  const botId = chat.memberIds[0]!;
  const source = bots.appendMessage({ conversationId, sender: "me", text: `Review ${github} and ${gitlab}` }).message;
  const store = new ExecutionStore(core);
  const items = new BotItemStore(core, {
    botName: (id) => bots.getBot(id)?.name ?? null,
    conversation: () => ({ kind: "direct", title: chat.name }),
    execution: (id) => store.get(id), task: () => undefined,
  });
  const budgetStore = new BudgetStore(core);
  const workerDispatcher = new WorkerDispatcher(core, new ChannelGateway(core));
  const securityContexts = new TurnSecurityContextStore(core);
  function turn(overrides: Partial<CreateContextInput> = {}): McpCaller {
    const context = securityContexts.createContext({
      turnId: "turn", sessionId: "session", generation: 2, principalId: "owner", principalKind: "owner",
      source: "app", sessionSlot: "workspace", botId, conversationId, grantEpoch: 2,
      readOnly: false, hasUntrustedContext: false, allowedTools: MOSHI_RUNTIME_TOOLS,
      readableScopes: [`conversation:${conversationId}`], ...overrides,
    });
    return {
      label: "Bot", botId, conversationId, turnId: context.turnId, grantEpoch: context.grantEpoch,
      scopes: new Set(MOSHI_RUNTIME_TOOLS), mayWrite: !context.readOnly,
    };
  }
  const owner = turn();
  const saveGitLabHost = vi.fn(async (_url: string, _token: string) => ({ username: "alice" }));
  const verifyGitHubAccount = vi.fn(async (_host: string, user: string) => ({ username: user }));
  const connectorOfferService = new ConnectorOfferService({ db: core.db, saveGitLabHost, verifyGitHubAccount });
  const connectorHints = vi.fn(() => ({
    detectedCliAccounts: [{ host: "github.com", user: "alice", source: "keyring" as const }],
  }));
  const runtimeTools = createRuntimeTools({ core, bots, items, budgetStore, workerDispatcher, connectorOfferService, connectorHints });
  const onCall = vi.fn();
  const server = new MoshiMcpServer({
    securityContexts, runtimeTools, onCall, stateFile: ":memory:",
    lookup: new MoshiLookup({ bots, store, snapshot: vi.fn(), capture: vi.fn() }),
    keychain: { referenceForAgent: (id) => id, getSecret: vi.fn(), setSecret: vi.fn() },
  });
  const supervisor = {
    pausedAll: false, validateUserMessage: vi.fn(), submitUserMessage: vi.fn<BotSupervisor["submitUserMessage"]>(),
  };
  const handlers = connectorOfferHandlers(core, bots, connectorOfferService, supervisor);
  // handleJsonRpc uses a linked InMemoryTransport pair and exposes the unmodified JSON-RPC error.
  const call = (name: string, args: Record<string, unknown>, caller = owner) => server.handleJsonRpc({
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
  }, caller);
  const cards = () => bots.messages(conversationId).filter((row) => row.meta?.kind === "connector_offer");
  const offer = { sourceMessageId: source.id, linkIndex: 0 };
  async function issue(linkIndex: number) {
    await call("connector_offer", { ...offer, linkIndex });
    const message = cards()[0];
    if (message?.meta?.kind !== "connector_offer") throw new Error("Missing offer");
    return { conversationId, messageId: message.id, offerId: message.meta.offerId };
  }
  return { core, bots, items, store, server, botId, conversationId, source, owner, turn, offer, call, cards, issue,
    budgetStore, workerDispatcher, onCall, connectorHints, saveGitLabHost, verifyGitHubAccount, supervisor, handlers };
}

let f: ReturnType<typeof fixture>;
beforeEach(() => { f = fixture(); });
afterEach(async () => {
  await f.server.stop();
  f.core.close();
});

describe("connector_offer", () => {
  it("selects a link from the stored owner message and persists the native card", async () => {
    const mcp = f.server["mcp"](f.owner);
    const client = new Client({ name: "bot", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await mcp.connect(serverTransport);
      await client.connect(clientTransport);
      const tools = (await client.listTools()).tools;
      expect(tools.map(({ name }) => name)).toEqual(MOSHI_RUNTIME_TOOLS);
      expect(tools[0].inputSchema.additionalProperties).toBe(false);
      const result = await client.callTool({ name: "connector_offer", arguments: { ...f.offer, linkIndex: 1, writeAccess: true } });
      expect(result.content).toMatchObject([{ type: "text", text: expect.stringContaining("connector_offer") }]);
      const cards = f.cards();
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject({
        sender: "bot", senderBotId: f.botId, conversationId: f.conversationId,
        meta: { kind: "connector_offer", state: "open", sourceMessageId: f.source.id,
          provider: "gitlab", subjectUrl: gitlab, hostDisplay: "code.example", scopes: ["api"] },
      });
      expect(f.core.db.prepare("SELECT * FROM pending_connector_intents").get()).toMatchObject({
        source_message_id: f.source.id, source_link_index: 1, state: "pending", principal_id: "owner",
      });
      expect(JSON.stringify(result)).not.toContain("personal_access_tokens");
    } finally {
      await client.close();
      await mcp.close();
    }
  });

  it("rejects undeclared or missing fields and invalid indices before dispatch", async () => {
    const invalid = [
      { linkIndex: 0 }, { sourceMessageId: f.source.id }, { ...f.offer, writeAccess: "yes" },
      ...[-1, 0.5, "0"].map((linkIndex) => ({ ...f.offer, linkIndex })),
      ...["url", "rawUrl", "host", "token", "pat", "principalId", "sourceMessageText"].map((key) => ({ ...f.offer, [key]: "fake" })),
    ];
    for (const args of invalid) {
      expect(await f.call("connector_offer", args)).toMatchObject({ result: { isError: true } });
    }
    expect(f.onCall).not.toHaveBeenCalled();
    expect(await f.call("connector_offer", { ...f.offer, linkIndex: 2 })).toMatchObject({ result: { isError: true } });
    expect(f.cards()).toHaveLength(0);
    expect(f.core.db.prepare("SELECT 1 FROM pending_connector_intents").get()).toBeUndefined();
  });

  it("rejects cross-conversation and bot-authored sources", async () => {
    const other = f.bots.createThread(f.conversationId, { id: "t", title: "other" }).thread;
    const foreign = f.bots.appendMessage({ conversationId: other.id, sender: "me", text: github }).message;
    const bot = f.bots.appendMessage({ conversationId: f.conversationId, sender: "bot", text: github }).message;
    f.core.db.prepare("UPDATE messages SET session_slot = 'ext:slack' WHERE id = ?").run(f.source.id);
    for (const sourceMessageId of [foreign.id, bot.id, f.source.id, "missing"]) {
      expect(await f.call("connector_offer", { sourceMessageId, linkIndex: 0 })).toMatchObject({ result: { isError: true } });
    }
    expect(f.connectorHints).not.toHaveBeenCalled();
    expect(f.cards()).toHaveLength(0);
  });

  it("escalates a scoped external turn without creating an intent or exposing local accounts", async () => {
    const guest = f.turn({ turnId: "guest", principalId: "guest", principalKind: "external", source: "slack", readOnly: true });
    const external = f.bots.appendMessage({ conversationId: f.conversationId, sender: "system", text: github }).message;
    const result = await f.call("connector_offer", { sourceMessageId: external.id, linkIndex: 0 }, guest);
    expect(result).toMatchObject({ result: { content: [{ text: expect.stringContaining("escalate_needs_you") }] } });
    expect(JSON.stringify(result)).not.toContain("alice");
    expect(f.connectorHints).not.toHaveBeenCalled();
    expect(f.cards()).toHaveLength(0);
    expect(f.core.db.prepare("SELECT 1 FROM pending_connector_intents").get()).toBeUndefined();
  });

  it("requires a live grant and the exact scope even to request a card", async () => {
    for (const change of [{ scopes: new Set<string>() }, { turnId: undefined }, { grantEpoch: 1 }, { isAuthorized: () => false }]) {
      expect(await f.call("connector_offer", f.offer, { ...f.owner, ...change })).toEqual(denied);
    }
    expect(f.onCall).not.toHaveBeenCalled();
    expect(f.cards()).toHaveLength(0);
  });

  it("rolls back the pending intent if appending the native card fails", async () => {
    vi.spyOn(f.bots, "appendMessage").mockImplementationOnce(() => { throw new Error("could not persist"); });
    expect(await f.call("connector_offer", f.offer)).toMatchObject({ result: { isError: true } });
    expect(f.core.db.prepare("SELECT 1 FROM pending_connector_intents").get()).toBeUndefined();
    await f.issue(0);
    expect(f.cards()).toHaveLength(1);
  });
});

describe("native connector actions", () => {
  it("requires a matching card, trusted host and strict native input, then consumes the original message once", async () => {
    const ref = await f.issue(1);
    const token = "glpat-test-only";
    const save = f.handlers[botChannels.connectorOfferSavePat];
    const retry = f.handlers[botChannels.connectorOfferRetry];
    const input = { ...ref, token, hostTrusted: true };
    for (const change of [{ messageId: f.source.id }, { conversationId: "other" }, { offerId: "other" },
      { hostTrusted: "yes" }, { hostTrusted: false }, { host: "other" }, { token: "" }, { token: 123 }]) {
      await expect(save({ ...input, ...change })).rejects.toThrow();
    }
    expect(f.saveGitLabHost).not.toHaveBeenCalled();
    const result = await save(input);
    expect(f.saveGitLabHost).toHaveBeenCalledExactlyOnceWith("https://code.example", token);
    expect(f.cards()[0].meta).toMatchObject({ state: "connected", connectedUsername: "alice" });
    expect(JSON.stringify([result, f.cards(), f.onCall.mock.calls])).not.toContain(token);
    f.supervisor.pausedAll = true;
    await expect(retry(ref)).rejects.toThrow();
    expect(f.cards()[0].meta).toMatchObject({ state: "connected" });
    f.supervisor.pausedAll = false;
    await expect(retry(ref)).resolves.toMatchObject({ consumed: true, sourceMessageId: f.source.id });
    expect(f.cards()[0].meta).toMatchObject({ state: "consumed" });
    await expect(retry(ref)).rejects.toThrow();
    expect(f.supervisor.submitUserMessage).toHaveBeenCalledExactlyOnceWith({
      conversationId: f.conversationId, text: f.source.text, replyToMessageId: ref.messageId,
      clientMessageId: `connector-retry:${ref.offerId}`,
    });
  });

  it("checks the detected CLI account before updating the card", async () => {
    const ref = await f.issue(0);
    await f.handlers[botChannels.connectorOfferAdoptCli]({ ...ref, hostTrusted: true });
    expect(f.verifyGitHubAccount).toHaveBeenCalledExactlyOnceWith("github.com", "alice");
    expect(f.cards()[0].meta).toMatchObject({ state: "connected", connectedUsername: "alice" });
  });

  it("dismisses once without permitting any further confirmation", async () => {
    const ref = await f.issue(0);
    const dismiss = f.handlers[botChannels.connectorOfferDismiss];
    expect(() => dismiss({ ...ref, token: "unexpected" })).toThrow();
    expect(dismiss(ref)).toMatchObject({ dismissed: true });
    expect(f.cards()[0].meta).toMatchObject({ state: "dismissed" });
    await expect(f.handlers[botChannels.connectorOfferAdoptCli]({ ...ref, hostTrusted: true })).rejects.toThrow();
    expect(f.verifyGitHubAccount).not.toHaveBeenCalled();
  });
});

describe("worker_start", () => {
  it("only grants runtime tools to scoped Bot turns and keeps them out of hosted sessions", async () => {
    const owner = { ...f.owner, principalKind: "owner" as const };
    expect([...f.server["botTools"](owner)]).toEqual(MOSHI_RUNTIME_TOOLS);
    expect([...f.server["botTools"]({ ...owner, principalKind: "external" })]).toEqual(["connector_offer"]);
    expect([...f.server["botTools"]({ ...owner, readOnly: true })]).toEqual([]);
    expect(await f.server.listToolsForCaller({ ...owner, turnId: undefined })).toEqual([]);
    for (const tool of MOSHI_RUNTIME_TOOLS) expect(f.server.hostedToolScopes().has(tool)).toBe(false);
  });

  it("enqueues once per operation, shares the turn budget and never starts an attempt", async () => {
    const args = { ...worker, hostId: "build", lockedProvider: "codex", lockedModel: "model", lockedEffort: "high" };
    const first = await f.call("worker_start", args);
    const second = await f.call("worker_start", { ...args, prompt: "changed" });
    const rows = f.core.db.prepare("SELECT job_id FROM worker_jobs").all();
    expect(rows).toHaveLength(1);
    const jobId = String(rows[0].job_id);
    const job = f.workerDispatcher.getJob(jobId)!;
    expect(job).toMatchObject({ ...args, parentTurnId: f.owner.turnId, parentConversationId: f.conversationId,
      botId: f.botId, state: "requested", activeAttemptId: null });
    expect(f.budgetStore.get(job.budgetId)).toMatchObject({ rootKind: "owner_turn", rootId: f.owner.turnId });
    for (const [result, created] of [[first, true], [second, false]] as const) {
      expect(result).toMatchObject({ result: { content: [{ text: JSON.stringify({ jobId, state: "requested", created }) }] } });
    }
    expect(f.core.db.prepare("SELECT * FROM worker_attempts").all()).toHaveLength(0);
    const otherTurn = f.turn({ turnId: "other" });
    expect(await f.call("worker_start", args, otherTurn)).toMatchObject({ result: { isError: true } });
    expect(f.core.db.prepare("SELECT * FROM bot_action_budgets").all()).toHaveLength(1);
  });

  it("binds the budget to an item owned by this Bot in this conversation", async () => {
    const { uid } = f.items.add({ ownerBotId: f.botId, conversationId: f.conversationId, title: "Check" },
      { kind: "bot", botId: f.botId, conversationId: f.conversationId });
    await f.call("worker_start", { ...worker, itemUid: uid });
    expect(f.core.db.prepare(`SELECT b.root_kind, b.root_id FROM worker_jobs j JOIN bot_action_budgets b ON j.budget_id = b.id`).get())
      .toMatchObject({ root_kind: "item", root_id: uid });
    expect(await f.call("worker_start", { ...worker, operationId: "op-2", itemUid: "missing" })).toMatchObject({ result: { isError: true } });
  });

  it("denies missing or revoked write access, non-owners, out-of-scope tools and stale grants at the RPC boundary", async () => {
    const guest = f.turn({ turnId: "guest", principalKind: "teammate", principalId: "someone" });
    const readOnly = f.turn({ turnId: "read", readOnly: true });
    const noTool = f.turn({ turnId: "restricted", allowedTools: ["connector_offer"] });
    for (const change of [guest, { ...guest, principalKind: "owner" as const }, { ...readOnly, mayWrite: true }, noTool,
      { mayWrite: false }, { readOnly: true }, { isReadOnly: () => true }, { isAuthorized: () => false },
      { grantEpoch: 1 }, { grantEpoch: undefined }, { scopes: new Set<string>() }, { turnId: undefined }]) {
      expect(await f.call("worker_start", worker, { ...f.owner, ...change })).toEqual(denied);
    }
    f.bots.setConversationOptions(f.conversationId, { approvalLevel: "readonly" });
    expect(await f.call("worker_start", worker)).toEqual(denied);
    expect(f.onCall).not.toHaveBeenCalled();
    expect(f.core.db.prepare("SELECT 1 FROM worker_jobs").get()).toBeUndefined();
    expect(f.core.db.prepare("SELECT 1 FROM bot_action_budgets").get()).toBeUndefined();
  });

  it("rechecks the persisted epoch immediately before enqueue", async () => {
    f.onCall.mockImplementationOnce(() => {
      f.core.db.prepare("UPDATE turn_security_contexts SET grant_epoch = grant_epoch + 1 WHERE turn_id = ?").run("turn");
    });
    expect(await f.call("worker_start", worker)).toEqual(denied);
    expect(f.core.db.prepare("SELECT 1 FROM worker_jobs").get()).toBeUndefined();
  });
});

it("projects supervised and chat executions at the IPC boundary without altering legacy rows or explicit kinds", () => {
  const input = { conversationId: f.conversationId, botId: f.botId, hostId: "host", target: "session", goal: "Check" };
  const task = f.store.create({ ...input, mode: "supervised" });
  const chat = f.store.create({ ...input, mode: "chat" });
  const rows = () => f.core.db.prepare("SELECT id, mode, state, waiting_for FROM executions ORDER BY id").all();
  const before = rows();
  const handlers = executionHandlers(f.store, {} as BotSupervisor);
  const records = handlers[executionChannels.list]({ conversationId: f.conversationId });
  expect(records).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: task.id, mode: "supervised", runKind: "task" }),
    expect.objectContaining({ id: chat.id, mode: "chat", runKind: "chat" }),
  ]));
  expect(publicExecution({ ...chat, runKind: "worker" })).toMatchObject({ runKind: "worker" });
  expect(publicExecution(task)).not.toHaveProperty("runtime");
  expect(rows()).toEqual(before);
});
