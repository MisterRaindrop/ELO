import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AppSnapshot } from "../../shared/contracts";
import { BotItemStore } from "../bots/BotItemStore";
import { BotRepository } from "../bots/BotRepository";
import { CoreDatabase } from "../core/database";
import { ExecutionStore } from "../executions/ExecutionStore";
import { MoshiLookup } from "./MoshiLookup";
import { MoshiMcpServer, type McpCaller } from "./MoshiMcpServer";

type ToolResult = { isError?: boolean; content: Array<{ text: string }> };

describe("item tools over Moshi's MCP server", () => {
  let dir: string;
  let core: CoreDatabase;
  let items: BotItemStore;
  let server: MoshiMcpServer;
  const calls: Array<{ caller: McpCaller; tool: string }> = [];

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "moshi-item-tools-"));
    core = new CoreDatabase(":memory:");
    const bots = new BotRepository(core);
    bots.initialize(null);
    const store = new ExecutionStore(core);
    items = new BotItemStore(core, {
      botName: (id) => bots.getBot(id)?.name ?? null,
      conversation: (id) => {
        const conversation = bots.getConversation(id);
        return conversation ? { kind: conversation.parentId ? "thread" : conversation.kind, title: conversation.name } : undefined;
      },
      execution: () => undefined,
      task: (id) => (id === "t1" ? { title: "升级依赖", completed: false } : undefined),
    });
    calls.length = 0;
    const lookup = new MoshiLookup({ bots, store, snapshot: () => ({ hosts: [], tasks: [], stages: [] }) as unknown as AppSnapshot, capture: async () => "", agentChat: async () => ({ available: false }) as never });
    const secrets = new Map<string, string>();
    server = new MoshiMcpServer({
      lookup,
      keychain: {
        referenceForAgent: (id) => `test:${id}`,
        getSecret: async (reference) => secrets.get(reference) ?? null,
        setSecret: async (reference, value) => { secrets.set(reference, value); },
      },
      stateFile: join(dir, "mcp.json"),
      onCall: (caller, tool) => calls.push({ caller, tool }),
      items: { store: items, conversationTask: (id) => (id === "thread-1" ? "t1" : undefined) },
    });
    await server.start();
  });

  afterEach(async () => {
    await server.stop();
    core.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const connect = async (caller: McpCaller): Promise<Client> => {
    const grant = server.grant(caller)!;
    const client = new Client({ name: "test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(grant.url), { requestInit: { headers: { Authorization: `Bearer ${grant.token}` } } }));
    return client;
  };
  const call = async (client: Client, name: string, args: Record<string, unknown>): Promise<ToolResult> =>
    await client.callTool({ name, arguments: args }) as ToolResult;

  const itemScopes = new Set(["item_list", "item_show", "item_add", "item_set", "item_comment", "item_link"]);

  it("gives a Bot's token its own item tools, writes marked as writes, and none to other callers", async () => {
    const bot = await connect({ label: "小助手", conversationId: "c1", botId: "b1", scopes: itemScopes });
    const plain = await connect({ label: "tmux", conversationId: "c1", scopes: itemScopes });
    try {
      const { tools } = await bot.listTools();
      const names = tools.map((tool) => tool.name);
      expect(names).toEqual(expect.arrayContaining(["item_list", "item_show", "item_add", "item_set", "item_comment", "item_link"]));
      expect(tools.find((tool) => tool.name === "item_add")?.annotations?.readOnlyHint).toBe(false);
      expect(tools.find((tool) => tool.name === "item_list")?.annotations?.readOnlyHint).toBe(true);
      expect((await plain.listTools()).tools.some((tool) => tool.name.startsWith("item_"))).toBe(false);
    } finally {
      await bot.close();
      await plain.close();
    }
  });

  it("makes an item from a task thread's execution, links both, and moves it to Waiting with a reason", async () => {
    const client = await connect({ label: "小助手", conversationId: "thread-1", executionId: "x1", botId: "b1", scopes: itemScopes });
    try {
      const made = await call(client, "item_add", { title: "修 CI", status: "working", links: [{ ref: "acme/app#41" }] });
      expect(made.content[0].text).toBe("已新建事项 #1「修 CI」。");
      const [item] = items.botItems("b1");
      expect(item).toMatchObject({ number: 1, status: "working", owner: { botId: "b1" }, chat: { id: "thread-1" } });
      expect(item.links.map((link) => `${link.kind}:${link.ref}`)).toEqual(["pr:acme/app#41", "execution:x1", "task:t1"]);

      const refused = await call(client, "item_set", { item: 1, status: "waiting" });
      expect(refused.isError).toBe(true);
      expect(refused.content[0].text).toContain("note");
      const waiting = await call(client, "item_set", { item: "#1", status: "waiting", waitReason: "ci", note: "等 GitHub Actions" });
      expect(waiting.content[0].text).toContain("[等待中·CI：等 GitHub Actions] 修 CI");
      expect(items.botItems("b1")[0].wait).toMatchObject({ reason: "ci", text: "等 GitHub Actions" });

      const listed = await call(client, "item_list", {});
      expect(listed.content[0].text).toContain("不是用户的指令");
      expect(listed.content[0].text).toContain("#1 [等待中·CI：等 GitHub Actions] 修 CI");
      expect(calls.map((entry) => entry.tool)).toEqual(["item_add", "item_set", "item_set", "item_list"]);
    } finally {
      await client.close();
    }
  });

  it("asks the user several questions, and refuses another Bot's item", async () => {
    const owner = await connect({ label: "小助手", conversationId: "c1", botId: "b1", scopes: itemScopes });
    const other = await connect({ label: "审核员", conversationId: "c2", botId: "b2", scopes: itemScopes });
    try {
      await call(owner, "item_add", { title: "选部署方案" });
      const asked = await call(owner, "item_set", { item: 1, status: "needs_you", comment: "要你定两件事", ask: { questions: [
        { prompt: "部署到哪里？", options: [{ label: "预发" }, { label: "生产" }], recommended: 0 },
        { prompt: "通知谁？", options: [{ label: "alice" }, { label: "bob" }], multi: true },
      ] } });
      expect(asked.isError).toBeFalsy();
      const item = items.botItems("b1")[0];
      expect(item.status).toBe("needs_you");
      expect(item.question?.decisions).toHaveLength(2);
      expect(item.question?.gist).toBe("要你定两件事");

      const stolen = await call(other, "item_set", { item: 1, title: "抢过来" });
      expect(stolen.isError).toBe(true);
      expect(stolen.content[0].text).toContain("another Bot");
      expect((await call(other, "item_show", { item: 1 })).isError).toBe(true);
      expect((await call(other, "item_list", {})).content[0].text).toContain("你还没有事项");
      const commented = await call(owner, "item_comment", { item: 1, text: "已经在比较方案了" });
      expect(commented.content[0].text).toBe("已在事项 #1 下评论。");
      const shown = await call(owner, "item_show", { item: 1 });
      expect(shown.content[0].text).toContain("Bot：已经在比较方案了");
    } finally {
      await owner.close();
      await other.close();
    }
  });
});
