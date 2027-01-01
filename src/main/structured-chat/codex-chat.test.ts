// Codex structured chat against a fake `codex app-server` speaking JSON-RPC on stdio, replaying
// notifications Orca recorded from codex-cli 0.158.0.
import { afterEach, describe, expect, it, vi } from "vitest";
import { fstatSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostRecord } from "../../shared/contracts";
import { probeBubblewrapAsync } from "../sandbox/BubblewrapSandbox";
import { probeSeatbeltAsync } from "../sandbox/SeatbeltSandbox";
import { CodexChat, codexLaunchSettings } from "./codex-chat";
import type { ConnectionLaunch } from "./connection";
import { codexCase, FakeCodex, recordingSink, until } from "./structured-chat-test-support";

vi.mock("../sandbox/SeatbeltSandbox", async (importOriginal) => ({
  ...await importOriginal<typeof import("../sandbox/SeatbeltSandbox")>(),
  probeSeatbeltAsync: vi.fn(async () => false),
}));
vi.mock("../sandbox/BubblewrapSandbox", async (importOriginal) => ({
  ...await importOriginal<typeof import("../sandbox/BubblewrapSandbox")>(),
  probeBubblewrapAsync: vi.fn(),
}));

const HOST = { id: "box", displayName: "Box", address: "10.0.0.2", sshPort: 22, username: "dev" } as HostRecord;
const open: CodexChat[] = [];
afterEach(() => { for (const chat of open.splice(0)) chat.close(0); });

function startCodex(launch: Partial<ConnectionLaunch> = {}, configure?: (fake: FakeCodex) => void, fakeOptions: { stalled?: boolean } = {}) {
  const sink = recordingSink();
  const fakes: FakeCodex[] = [];
  const chat = new CodexChat({
    host: HOST, local: true, cwd: "/srv/app", executable: "/opt/bin/codex", env: { PATH: "/usr/bin" },
    ...launch,
    process: { spawnLocal: (command, args) => {
      const fake = new FakeCodex(command, args, fakeOptions);
      if (launch.dailyPolicy) {
        const onFrame = fake.onFrame;
        fake.onFrame = (frame) => {
          if (frame.method === "config/read") {
            fake.send({ id: frame.id, result: { config: { mcp_servers: { fixture: { enabled: true } } } } });
          } else if (frame.method === "thread/start" || frame.method === "thread/resume") {
            fake.send({ id: frame.id, result: {
              thread: { id: frame.params.threadId ?? fake.threadId },
              model: "gpt-fake",
              sandbox: { type: frame.params.sandbox === "danger-full-access" ? "dangerFullAccess"
                : frame.params.sandbox === "workspace-write" ? "workspaceWrite" : "readOnly" },
              approvalPolicy: frame.params.approvalPolicy,
              approvalsReviewer: frame.params.approvalsReviewer,
            } });
          } else onFrame?.(frame);
        };
      }
      configure?.(fake);
      fakes.push(fake);
      return fake.asChild();
    } },
  }, sink);
  open.push(chat);
  return { chat, sink, fake: () => fakes[0] };
}

const rows = (sink: ReturnType<typeof recordingSink>) => sink.timeline.events;

describe("Codex OS sandbox launch", () => {
  const get = async () => ({ mode: "read-only", networkAccess: "none", autoApplyProjectContract: false }) as const;

  it.each([true, false])("ends before spawning when the required sandbox is unavailable (local=%s)", async (local) => {
    const sink = recordingSink();
    const spawnLocal = vi.fn();
    const spawnStream = vi.fn();
    const chat = new CodexChat({
      host: HOST, local, cwd: process.cwd(), process: { spawnLocal, remote: { spawnStream } },
    }, sink, { sandboxSettingsStore: { get } });
    await until(() => chat.ended);
    expect(sink.endings).toEqual([expect.stringContaining(local ? "No compatible OS sandbox backend" : "Required OS sandbox is unavailable")]);
    expect(spawnLocal).not.toHaveBeenCalled();
    expect(spawnStream).not.toHaveBeenCalled();
  });

  it("uses wrapped argv, environment, and inherited seccomp FD, and releases the FD on exit", async ({ onTestFinished }) => {
    const cwd = mkdtempSync(join(tmpdir(), "elo-codex-sandbox-"));
    onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
    vi.mocked(probeSeatbeltAsync).mockResolvedValueOnce(false);
    vi.mocked(probeBubblewrapAsync).mockResolvedValueOnce("/trusted/bwrap");
    const sink = recordingSink();
    const fake = new FakeCodex("/trusted/bwrap", []);
    const spawnLocal = vi.fn<NonNullable<ConnectionLaunch["process"]["spawnLocal"]>>(() => fake.asChild());
    const chat = new CodexChat({
      host: HOST, local: true, cwd, executable: "/opt/bin/codex", env: { PATH: "/usr/bin" }, process: { spawnLocal },
    }, sink, { sandboxSettingsStore: { get } });
    open.push(chat);
    await until(() => spawnLocal.mock.calls.length > 0);
    const [command, args, options] = spawnLocal.mock.calls[0];
    expect(command).toBe("/trusted/bwrap");
    expect(args.slice(-5)).toEqual(["--seccomp", "3", "--", "/opt/bin/codex", "app-server"]);
    expect(options.env).toEqual({ PATH: "/usr/bin", TMPDIR: "/tmp" });
    expect(options.stdio).toEqual(["pipe", "pipe", "pipe", expect.any(Number)]);
    const fd = (options.stdio as unknown[])[3] as number;
    expect(fstatSync(fd).isFile()).toBe(true);
    await until(() => sink.starts === 1);
    fake.exit(1);
    await until(() => chat.ended);
    expect(() => fstatSync(fd)).toThrow("EBADF");
  });
});

describe("Codex V2 interactions", () => {
  async function connected(launch: Partial<ConnectionLaunch> = {}) {
    const { chat, sink, fake } = startCodex(launch);
    await until(() => sink.sessions.length === 1);
    const server = fake();
    async function prompt(method: string, params: Record<string, unknown>) {
      const response = server.request(method, params);
      await until(() => sink.prompts.size === 1);
      return { pending: sink.prompts.current!, response };
    }
    return { chat, server, sink, prompt };
  }

  it.each([
    { availableDecisions: [] },
    { availableDecisions: ["futureDecision"] },
    { availableDecisions: [{ unknown: {} }] },
  ])("never restores approval for an unsupported offer %#", async ({ availableDecisions }) => {
    const { prompt } = await connected();
    const { pending, response } = await prompt("item/commandExecution/requestApproval", {
      command: "ls", availableDecisions,
    });
    expect(pending.prompt.options.map((opt) => opt.id)).toEqual(["decline"]);
    expect(() => pending.answer(["accept"], undefined)).toThrow();
    expect(pending.answer(["decline"], undefined)).toMatchObject({ effect: "deny" });
    expect((await response).result).toEqual({ decision: "decline" });
  });

  it("cannot forge a one-time grant in full access or by switching back to it", async () => {
    const { chat, prompt } = await connected({ permission: "full" });
    const { pending, response } = await prompt("item/commandExecution/requestApproval", { command: "ls", availableDecisions: ["acceptForSession", "decline"] });
    await chat.setPermission("full");
    expect(() => pending.answer([], undefined, { kind: "permission", decisionId: "accept" })).toThrow();
    pending.answer(["decline"], undefined);
    expect((await response).result).toEqual({ decision: "decline" });
  });

  it("restricts permissions even when the connection would normally auto-approve", async () => {
    const { prompt } = await connected({ permission: "full" });
    const { pending, response } = await prompt("item/permissions/requestApproval", { permissions: { network: true }, availableDecisions: [] });
    expect(pending.prompt.options.map((opt) => opt.id)).toEqual(["decline"]);
    pending.answer(["decline"], undefined);
    expect((await response).result).toEqual({ permissions: {}, scope: "turn" });
  });

  it("round trips the exact server rule selected by id and rejects forged choices", async () => {
    const { prompt } = await connected();
    const exec = { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["npm", "test"] } };
    const network = { applyNetworkPolicyAmendment: { network_policy_amendment: { host: "example.org", action: "deny" } } };
    for (const [index, raw] of [exec, network].entries()) {
      const { pending, response } = await prompt("item/commandExecution/requestApproval", {
        command: "npm test", cwd: "/tmp", reason: "test", itemId: "cmd", availableDecisions: [exec, network],
        additionalPermissions: { network: true }, networkApprovalContext: { host: "example.org" },
      });
      expect(pending.prompt).toMatchObject({
        toolCallId: "cmd", interaction: {
          kind: "permission", category: "command",
          command: { display: "npm test", cwd: "/tmp", reason: "test", networkHost: "example.org", extraPermissions: expect.any(Array) },
        },
      });
      expect(() => pending.answer(["accept"], undefined)).toThrow();
      const decisionId = pending.prompt.options[index].id;
      expect(pending.answer([], undefined, { kind: "permission", decisionId })).toMatchObject({
        effect: index ? "deny" : "allow", scope: "persistent", answerLabel: expect.any(String),
      });
      expect((await response).result).toEqual({ decision: raw });
    }
  });

  it("uses one-time approval when switching to full access", async () => {
    const { chat, prompt } = await connected();
    const { response } = await prompt("item/commandExecution/requestApproval", { command: "ls" });
    await chat.setPermission("full");
    expect((await response).result).toEqual({ decision: "accept" });
  });

  it("submits a complete batch by question id, preserving long labels and secret whitespace", async () => {
    const { prompt } = await connected();
    const label = "x".repeat(700);
    const { pending, response } = await prompt("item/tool/requestUserInput", { itemId: "ask", questions: [
      { id: "many", header: "Pick", question: "Which?", isMultiSelect: true, isOther: true,
        options: Array.from({ length: 22 }, (_, i) => ({ label: i === 21 ? label : String(i) })) },
      { id: "token", question: "Token?", isSecret: true },
    ] });
    expect(pending.prompt.interaction).toMatchObject({
      kind: "question", submission: "batch", questions: [
        { id: "many", header: "Pick", selection: "multiple", allowOther: true }, { id: "token", isSecret: true },
      ],
    });
    const many = { questionId: "many", optionIds: ["option-21", "option-1"] };
    const token = { questionId: "token", optionIds: [], otherText: "  key  " };
    expect(() => pending.answer([], undefined, { kind: "question", answers: [many, many] })).toThrow();
    expect(() => pending.answer([], undefined, { kind: "question", answers: [many, { ...token, otherText: "" }] })).toThrow();
    expect(pending.answer([], undefined, { kind: "question", answers: [token, many] })).toEqual({
      effect: "continue", isSecret: true, answerLabel: "已填写敏感回答",
    });
    expect((await response).result).toEqual({ answers: { many: { answers: [label, "1"] }, token: { answers: ["  key  "] } } });
  });

  it("preserves a whitespace-only legacy secret and masks the receipt", async () => {
    const { prompt } = await connected();
    const { pending, response } = await prompt("item/tool/requestUserInput", { questions: [{ id: "k", question: "Key?", isSecret: true }] });
    expect(pending.answer([], "   ")).toMatchObject({ isSecret: true, answerLabel: "已填写敏感回答" });
    expect((await response).result.answers.k.answers).toEqual(["   "]);
  });

  it.each(["cancel", "decline"] as const)("settles a question batch on %s", async (action) => {
    const { prompt } = await connected();
    const { pending, response } = await prompt("item/tool/requestUserInput", { questions: [{ id: "q", question: "?" }] });
    expect(pending.answer([], undefined, { kind: "question", action, answers: [] })).toMatchObject({ effect: action === "cancel" ? "cancel" : "deny" });
    expect((await response).result).toEqual({ answers: {} });
  });

  it("previews the latest patch in ordinary chat and forgets completed items", async () => {
    const { server, prompt } = await connected();
    const item = { type: "fileChange", id: "edit", changes: [{ path: "a", kind: { type: "update" }, diff: "old" }] };
    server.notify("item/started", { item });
    server.notify("item/fileChange/patchUpdated", {
      itemId: item.id, changes: [{ path: "a", kind: { type: "update", move_path: "b" }, diff: "@@\n-a\n+b" }],
    });
    const first = await prompt("item/fileChange/requestApproval", { itemId: item.id });
    expect(first.pending.prompt).toMatchObject({
      toolCallId: item.id, interaction: {
        category: "fileChange", diffs: [{ path: "a", newPath: "b", kind: "rename", unifiedDiff: "@@\n-a\n+b" }],
      },
    });
    first.pending.answer(["decline"], undefined);
    await first.response;
    server.notify("item/completed", { item });
    const next = await prompt("item/fileChange/requestApproval", { itemId: item.id });
    expect(next.pending.prompt.interaction).toMatchObject({ diffs: [] });
    next.pending.answer(["decline"], undefined);
    await next.response;
  });

  it("groups permissions and warns before granting an abbreviated request", async () => {
    const { prompt } = await connected();
    const permissions = { fileSystem: { read: ["/a"], write: ["/b"] }, network: { enabled: true }, extra: "x".repeat(5000) };
    const { pending, response } = await prompt("item/permissions/requestApproval", { permissions });
    expect(pending.prompt.detail).toContain("截断");
    expect(pending.prompt.interaction).toMatchObject({
      category: "permissions", truncated: true, permissionsSummary: [
        { scope: "读取" }, { scope: "写入" }, { scope: "网络" }, { scope: "其他" },
      ],
    });
    pending.answer(["accept"], undefined);
    expect((await response).result).toEqual({ permissions, scope: "turn" });
  });

  it("rejects URL mode even with tool metadata in full access", async () => {
    const { server, sink } = await connected({ permission: "full" });
    const result = await server.request("mcpServer/elicitation/request", { mode: "url", _meta: { codex_approval_kind: "mcp_tool_call" } });
    expect(result.result.action).toBe("decline");
    expect(sink.notices.at(-1)).toContain("URL");
    expect(sink.prompts.size).toBe(0);
  });

  it("distinguishes persistent MCP grants from session grants", async () => {
    const { prompt } = await connected();
    const { pending, response } = await prompt("mcpServer/elicitation/request", {
      _meta: { codex_approval_kind: "mcp_tool_call", persist: ["always"] },
    });
    expect(pending.prompt.options.map((o) => o.id)).not.toContain("acceptForSession");
    expect(pending.answer(["always"], undefined)).toMatchObject({ effect: "allow", scope: "persistent" });
    expect((await response).result._meta).toEqual({ persist: "always" });
  });

  it("streams steps, publishes one Markdown plan and replaces net diffs per turn", async () => {
    const { server, sink } = await connected();
    const plan = vi.fn();
    const diff = vi.fn();
    sink.plan = plan;
    sink.turnDiff = diff;
    const turnId = server.turnId;
    server.notify("turn/started", { turn: { id: turnId } });
    server.notify("turn/plan/updated", { turnId, plan: [{ step: "Read", status: "completed" }, { step: "Edit", status: "inProgress" }] });
    server.notify("item/plan/delta", { turnId, itemId: "p", delta: "# " });
    server.notify("item/plan/delta", { turnId, itemId: "p", delta: "Plan" });
    await until(() => sink.timeline.get("codex:p")?.text === "# Plan");
    server.notify("item/completed", { turnId, item: { id: "p", type: "plan" } });
    server.notify("turn/diff/updated", { turnId, diff: "a" });
    server.notify("turn/diff/updated", { turnId, diff: "b" });
    server.notify("turn/completed", { turn: { id: turnId, status: "completed" } });
    await until(() => sink.activities.at(-1) === "idle" && diff.mock.calls.length === 3);
    expect(plan).toHaveBeenLastCalledWith([{ title: "Read", status: "completed" }, { title: "Edit", status: "in_progress" }]);
    expect(sink.timeline.get("codex:p")?.artifacts).toMatchObject([{ kind: "markdown", userFacing: true, inlineContent: "# Plan" }]);
    expect(diff).toHaveBeenLastCalledWith({ turnId, revision: 2, unifiedDiff: "b", updatedAt: expect.any(String) });
    server.notify("turn/started", { turn: { id: "next" } });
    server.notify("turn/diff/updated", { turnId, diff: "late" });
    server.notify("turn/plan/updated", { turnId, plan: [{ step: "Late", status: "completed" }] });
    server.notify("item/agentMessage/delta", { turnId: "next", itemId: "sentinel", delta: "ok" });
    await until(() => sink.timeline.has("codex:sentinel"));
    expect(diff).toHaveBeenCalledTimes(4);
    expect(diff).toHaveBeenLastCalledWith(undefined);
    expect(plan).toHaveBeenLastCalledWith([]);
  });

  it("uses native thread anchors and falls back for method-not-found", async () => {
    const { chat, server } = await connected();
    const anchor = { eventId: "e", turnId: "t" };
    expect(await chat.forkAtTurn(anchor)).toBeUndefined();
    expect(await chat.revertBeforeTurn(anchor)).toBe(false);
    server.onFrame = (frame) => {
      if (frame.method === "thread/fork") server.send({ id: frame.id, result: { thread: { id: "forked" } } });
      if (frame.method === "thread/revert") server.send({ id: frame.id, result: { success: true } });
    };
    expect(await chat.forkAtTurn(anchor)).toEqual({ sessionId: "forked" });
    expect(await chat.revertBeforeTurn(anchor)).toBe(true);
    expect(server.received.at(-2)?.params).toEqual({ threadId: server.threadId, lastTurnId: "t" });
    expect(server.received.at(-1)?.params).toEqual({ threadId: server.threadId, beforeTurnId: "t" });
  });
});

describe("Codex structured chat", () => {
  it("sends a host path and a vision block in the same request", async () => {
    const { chat, fake } = startCodex();
    const text = "<elo_attachments>\n- a.png (image): /host/a.png\n</elo_attachments>";
    await chat.send(text, [{ name: "a.png", mimeType: "image/png", data: "AA==" }]);
    const frame = await fake().next((frame) => frame.method === "turn/start");
    expect(frame.params.input).toMatchObject([{ type: "text", text }, { type: "image", url: "data:image/png;base64,AA==" }]);
  });

  it("starts app-server and a thread with the new-session page's options", async () => {
    const { sink, fake } = startCodex({ model: "gpt-5.5", effort: "high", permission: "read-only" });
    await until(() => !!fake());
    expect(fake().command).toBe("/opt/bin/codex");
    expect(fake().args).toEqual(["app-server", "-c", "model_reasoning_effort=high"]);
    const initialize = await fake().next((frame) => frame.method === "initialize");
    expect(initialize.params.clientInfo).toMatchObject({ name: "ELO", title: "ELO" });
    await fake().next((frame) => frame.method === "initialized");
    const start = await fake().next((frame) => frame.method === "thread/start");
    expect(start.params).toEqual({
      cwd: "/srv/app", sandbox: "read-only", approvalPolicy: "on-request", approvalsReviewer: "user", model: "gpt-5.5",
    });
    await until(() => sink.activities.at(-1) === "idle");
    expect(sink.activities).toEqual(["starting", "idle"]);
    expect(sink.sessions).toEqual([fake().threadId]);
    expect(sink.models).toEqual(["gpt-fake"]);
  });

  it("says it is running once app-server has opened the thread", async () => {
    const { sink, fake } = startCodex();
    await until(() => !!fake());
    await until(() => sink.starts === 1);
    expect(sink.sessions).toEqual([fake().threadId]);
  });

  it("refuses a message while Codex has not read the ones before past the limit", async () => {
    // app-server stopped reading before it even answered the handshake.
    const { chat, sink, fake } = startCodex({ maxPendingInputBytes: 10_000 }, undefined, { stalled: true });
    await until(() => !!fake());
    const first = chat.send("x".repeat(6_000), []).catch((error: unknown) => error);
    await expect(chat.send("y".repeat(6_000), [])).rejects.toThrow("还没读完前面的消息");
    expect(sink.starts).toBe(0);
    chat.close(0);
    await first;
  });

  it("maps every permission to the thread's sandbox and approval policy", () => {
    expect(codexLaunchSettings({ permission: "auto" }).thread).toEqual({ sandbox: "workspace-write", approvalPolicy: "on-request" });
    expect(codexLaunchSettings({ permission: "full" }).thread).toEqual({ sandbox: "danger-full-access", approvalPolicy: "never" });
    expect(codexLaunchSettings({ permission: "default" })).toEqual({
      args: ["app-server"],
      thread: { sandbox: "workspace-write", approvalPolicy: "untrusted" },
    });
  });

  it("overrides user config when switching live from auto to default permission", async () => {
    const { chat, fake } = startCodex({ permission: "auto" });
    await until(() => !!fake());
    const start = await fake().next((frame) => frame.method === "thread/start");
    expect(start.params).toMatchObject({ sandbox: "workspace-write", approvalPolicy: "on-request", approvalsReviewer: "user" });
    await chat.setPermission("default");
    await chat.send("run curl", []);
    const turn = await fake().next((frame) => frame.method === "turn/start");
    expect(turn.params).toMatchObject({
      approvalPolicy: "untrusted",
      sandboxPolicy: { type: "workspaceWrite" },
      approvalsReviewer: "user",
    });
  });

  it("queues disconnected project selections on resume and honors a pending reset", async () => {
    const resume = "00000000-0000-7000-8000-000000000050";
    const { chat, fake } = startCodex({ resume, model: "gpt-new", effort: "high" });
    await chat.send("go", []);
    expect((await fake().next((frame) => frame.method === "thread/resume")).params).not.toHaveProperty("model");
    expect((await fake().next((frame) => frame.method === "turn/start")).params).toMatchObject({ model: "gpt-new", effort: "high" });

    const cleared = startCodex({ resume, model: "gpt-old" });
    await cleared.chat.setOptions({ model: "other" });
    expect((await cleared.chat.setOptions({ model: "", effort: "auto" })).optionState).toEqual({ model: "next_turn", effort: "next_turn" });
    await cleared.chat.send("go", []);
    const turn = await cleared.fake().next((frame) => frame.method === "turn/start");
    expect(turn.params).not.toHaveProperty("model");
    expect(turn.params.effort).toBeNull();
  });

  it("uses read-only and never on a resumed daily thread and declines unexpected approvals", async () => {
    const resume = "00000000-0000-7000-8000-000000000050";
    const { sink, fake } = startCodex({ dailyPolicy: "read-only", permission: "full", resume });
    await until(() => !!fake());
    const request = await fake().next((frame) => frame.method === "thread/resume");
    expect(request.params).toMatchObject({
      threadId: resume, sandbox: "read-only", approvalPolicy: "never", approvalsReviewer: "user",
      config: { mcp_servers: { fixture: { enabled: false } } },
    });
    const command = await fake().request("item/commandExecution/requestApproval", { command: "ls", availableDecisions: ["accept", "decline"] });
    const files = await fake().request("item/fileChange/requestApproval", { changes: [{ path: "notes.md" }] });
    const permissions = await fake().request("item/permissions/requestApproval", { permissions: { network: true } });
    const mcp = await fake().request("mcpServer/elicitation/request", { _meta: { codex_approval_kind: "mcp_tool_call" } });
    expect([command.result, files.result, permissions.result, mcp.result]).toEqual([
      { decision: "decline" }, { decision: "decline" }, { permissions: {}, scope: "turn" }, { action: "decline", content: null, _meta: null },
    ]);
    expect(sink.prompts.size).toBe(0);
  });

  it("resumes full-access daily threads without sandbox restrictions and still asks for user input", async () => {
    const resume = "00000000-0000-7000-8000-000000000050";
    const { chat, sink, fake } = startCodex({ dailyPolicy: "full", permission: "read-only", resume });
    await chat.send("go", []);
    expect(fake().args).toEqual(["app-server", "-c", "features.hooks=false", "-c", "features.plugins=false", "-c", "features.remote_plugin=false"]);
    const request = await fake().next((frame) => frame.method === "thread/resume");
    expect(request.params).toMatchObject({
      threadId: resume, sandbox: "danger-full-access", approvalPolicy: "never", approvalsReviewer: "user",
      config: { mcp_servers: { fixture: { enabled: false } } },
    });
    const command = await fake().request("item/commandExecution/requestApproval", { command: "ls", cwd: "/tmp" });
    const files = await fake().request("item/fileChange/requestApproval", { changes: [{ path: "../notes.md" }] });
    const permissions = await fake().request("item/permissions/requestApproval", { permissions: { network: true } });
    expect([command.result, files.result, permissions.result]).toEqual([
      { decision: "accept" }, { decision: "accept" }, { permissions: { network: true }, scope: "turn" },
    ]);
    expect(sink.prompts.size).toBe(0);
    const answer = fake().request("item/tool/requestUserInput", { itemId: "ask", questions: [
      { id: "q1", question: "Which?", options: [{ label: "A" }] },
    ] });
    await until(() => sink.prompts.size === 1);
    expect(sink.prompts.current!.prompt).toMatchObject({ kind: "question", title: "Which?" });
    sink.prompts.current!.answer(["option-0"], undefined);
    expect((await answer).result).toEqual({ answers: { q1: { answers: ["A"] } } });
  });

  it("uses workspace-write and on-request, offering only single-action daily approvals", async () => {
    const cwd = process.cwd();
    const { sink, fake } = startCodex({ dailyPolicy: "approve-each", permission: "full", cwd });
    await until(() => !!fake());
    const request = await fake().next((frame) => frame.method === "thread/start");
    expect(request.params).toMatchObject({
      sandbox: "workspace-write", approvalPolicy: "on-request", approvalsReviewer: "user", runtimeWorkspaceRoots: [cwd],
    });
    expect(fake().args).toEqual(expect.arrayContaining([
      "sandbox_workspace_write.writable_roots=[]", "sandbox_workspace_write.exclude_tmpdir_env_var=true", "sandbox_workspace_write.exclude_slash_tmp=true",
    ]));

    const approval = fake().request("item/commandExecution/requestApproval", {
      command: "touch notes.md", cwd, availableDecisions: ["accept", "acceptForSession", "decline", "cancel"],
    });
    await until(() => sink.prompts.size === 1);
    expect(sink.prompts.current!.prompt.options.map(({ id }) => id)).toEqual(["accept", "decline", "cancel"]);
    expect(() => sink.prompts.current!.answer(["acceptForSession"], undefined)).toThrow("请选择一项");
    sink.prompts.current!.answer(["accept"], undefined);
    expect((await approval).result).toEqual({ decision: "accept" });

    const sessionOnly = await fake().request("item/commandExecution/requestApproval", { command: "ls", cwd, availableDecisions: ["acceptForSession"] });
    expect(sessionOnly.result).toEqual({ decision: "decline" });
    expect(sink.prompts.size).toBe(0);

    fake().notify("item/started", { item: { id: "patch-local", type: "fileChange", changes: [{ path: "notes.md", kind: { type: "add" } }] } });
    const patch = fake().request("item/fileChange/requestApproval", { itemId: "patch-local" });
    await until(() => sink.prompts.size === 1);
    expect(sink.prompts.current!.prompt.detail).toBe("notes.md");
    sink.prompts.current!.answer(["decline"], undefined);
    expect((await patch).result).toEqual({ decision: "decline" });
  });

  it("declines daily approvals for external paths, symlinks and expanded permissions", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "moshi-codex-daily-"));
    try {
      symlinkSync(process.cwd(), join(cwd, "outside"), "dir");
      const { sink, fake } = startCodex({ dailyPolicy: "approve-each", cwd });
      await until(() => !!fake());
      await fake().next((frame) => frame.method === "thread/start");
      const approvals = [
        ["item/commandExecution/requestApproval", { cwd: `${cwd}-sibling`, command: "ls" }],
        ["item/commandExecution/requestApproval", { cwd, command: "cat file", commandActions: [{ type: "read", path: join(process.cwd(), "file") }] }],
        ["item/commandExecution/requestApproval", { cwd, command: "ls", additionalPermissions: { fileSystem: { write: [process.cwd()] } } }],
        ["item/fileChange/requestApproval", { changes: [{ path: "../notes.md" }] }],
        ["item/fileChange/requestApproval", { changes: [{ path: "outside/new.md" }] }],
        ["item/fileChange/requestApproval", { changes: [{ path: "in.md", kind: { type: "update", move_path: join(process.cwd(), "out.md") } }] }],
        ["item/fileChange/requestApproval", { grantRoot: cwd, changes: [{ path: "notes.md" }] }],
        ["item/fileChange/requestApproval", { itemId: "unknown" }],
      ] as const;
      for (const [method, params] of approvals) {
        expect((await fake().request(method, params)).result).toEqual({ decision: "decline" });
      }
      const permissions = await fake().request("item/permissions/requestApproval", { permissions: { fileSystem: { write: [process.cwd()] } } });
      expect(permissions.result).toEqual({ permissions: {}, scope: "turn" });
      expect(sink.prompts.size).toBe(0);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("refuses to send a daily turn when Codex reports a broader sandbox", async () => {
    const { chat, fake } = startCodex({ dailyPolicy: "read-only" }, (server) => {
      const onFrame = server.onFrame;
      server.onFrame = (frame) => {
        if (frame.method === "thread/start") {
          server.send({ id: frame.id, result: { thread: { id: server.threadId }, sandbox: { type: "dangerFullAccess" }, approvalPolicy: "never" } });
        } else onFrame?.(frame);
      };
    });
    await expect(chat.send("hello", [])).rejects.toThrow("Codex 没有应用日常 Chat 的权限策略");
    expect(fake().received.some((frame) => frame.method === "turn/start")).toBe(false);
  });

  it("shows a recorded turn and a streamed reply, without repeating the user's message", async () => {
    const { chat, sink, fake } = startCodex();
    await until(() => !!fake());
    fake().onTurn = () => {
      for (const frame of codexCase("0.158.0-control")) {
        if (frame.method === "item/completed" && frame.params.item.type === "agentMessage") {
          // As it streams before the item completes.
          fake().notify("item/agentMessage/delta", { turnId: fake().turnId, itemId: "msg_5", delta: "po" });
          fake().notify("item/agentMessage/delta", { turnId: fake().turnId, itemId: "msg_5", delta: "ng" });
        }
        fake().send({ method: frame.method, params: { ...frame.params, threadId: fake().threadId } });
      }
    };
    await chat.send("ping", []);
    const turn = await fake().next((frame) => frame.method === "turn/start");
    expect(turn.params).toEqual({ threadId: fake().threadId, input: [{ type: "text", text: "ping", text_elements: [] }] });
    await until(() => sink.activities.at(-1) === "idle" && rows(sink).length > 0);
    expect(rows(sink)).toEqual([{ id: "codex:msg_5", kind: "assistant", text: "pong" }]);
  });

  it("says how each turn ended, with the usage limit's reset from the last rate-limit update", async () => {
    const { chat, sink, fake } = startCodex();
    await until(() => !!fake());
    const endings = [
      { status: "completed" },
      { status: "failed", error: { message: "You've hit your usage limit.", codexErrorInfo: "usageLimitExceeded" } },
      { status: "failed", error: { message: "stream disconnected" } },
      { status: "interrupted" },
    ];
    fake().onTurn = () => {
      const turn = { id: fake().turnId, ...endings.shift() };
      fake().send({ method: "account/rateLimits/updated", params: { rateLimits: { primary: { usedPercent: 100, resetsAt: 1_800_000_000 } } } });
      fake().notify("turn/completed", { turn });
    };
    for (const text of ["a", "b", "c", "d"]) {
      await chat.send(text, []);
      await until(() => sink.outcomes.length === ["a", "b", "c", "d"].indexOf(text) + 1);
    }
    expect(sink.outcomes).toEqual([
      { kind: "completed" },
      { kind: "usage_limit", message: "You've hit your usage limit.", resetsAt: 1_800_000_000_000 },
      { kind: "failed", message: "stream disconnected" },
      { kind: "interrupted" },
    ]);
  });

  it("keeps streamed output live until completion and times reasoning and standalone tools", async () => {
    const { sink, fake } = startCodex();
    await until(() => !!fake());
    const turnId = "turn";
    const items = [
      { id: "cmd", type: "commandExecution", command: "ls" },
      { id: "file", type: "fileChange", changes: [] },
      { id: "view", type: "imageView", path: "a.png" },
      { id: "search", type: "webSearch", query: "hello" },
      { id: "thought", type: "reasoning" },
    ];
    for (const item of items) fake().notify("item/started", { item, turnId });
    for (const item of items.slice(0, 2)) {
      fake().notify(`item/${item.type}/outputDelta`, { itemId: item.id, turnId, delta: "partial" });
    }
    fake().notify("item/reasoning/summaryTextDelta", { itemId: "thought", turnId, delta: "idea" });
    await until(() => sink.timeline.get("codex:thought")?.text === "idea");
    const starts = items.map((item) => sink.timeline.get(`codex:${item.id}`)!.startedAt);
    for (const item of items.slice(0, 4)) {
      expect(sink.timeline.get(`codex:${item.id}`)?.toolStatus).toBe("running");
      expect(sink.timeline.get(`codex:${item.id}`)?.endedAt).toBeUndefined();
    }
    for (const item of items) fake().notify("item/completed", { item: { ...item, status: "completed" }, turnId });
    await until(() => sink.timeline.get("codex:thought")?.endedAt !== undefined);
    items.forEach((item, index) => {
      const event = sink.timeline.get(`codex:${item.id}`)!;
      expect(event).toMatchObject({ startedAt: starts[index], endedAt: expect.any(Number), turnId });
      if (item.type !== "reasoning") expect(event.toolStatus).toBe("completed");
    });
    expect(sink.timeline.get("codex:thought")?.text).toBe("idea");
    expect(sink.timeline.get("codex:file:result")?.text).toBe("partial");
  });

  it("pairs a command with its output, and a file change with its diff", async () => {
    const { chat, sink, fake } = startCodex();
    const receipts = vi.fn();
    sink.turnActivity = receipts;
    await until(() => !!fake());
    fake().onTurn = () => {
      const turnId = fake().turnId;
      const command = { type: "commandExecution", id: "exec-1", command: "/bin/zsh -lc 'ls'", cwd: "/srv/app", status: "inProgress", aggregatedOutput: null, exitCode: null };
      fake().notify("turn/started", { turn: { id: turnId, status: "inProgress" } });
      fake().notify("item/started", { turnId, item: command });
      fake().notify("item/commandExecution/outputDelta", { turnId, itemId: "exec-1", delta: "a.txt\n" });
      fake().notify("item/completed", { turnId, item: { ...command, status: "failed", aggregatedOutput: "a.txt\nls: b: No such file\n", exitCode: 1 } });
      const change = { type: "fileChange", id: "patch-1", status: "inProgress", changes: [{ path: "/srv/app/a.txt", kind: { type: "update" }, diff: "@@ -1 +1 @@\n-a\n+b" }] };
      fake().notify("item/started", { turnId, item: change });
      fake().notify("item/completed", { turnId, item: { ...change, status: "completed" } });
      fake().notify("turn/completed", { turn: { id: turnId, status: "completed" } });
    };
    await chat.send("list", []);
    await until(() => sink.activities.at(-1) === "idle" && rows(sink).length === 4);
    expect(rows(sink).map((row) => [row.kind, row.name ?? "", row.callID, row.failed ?? false])).toEqual([
      ["tool", "shell", "exec-1", false], ["result", "", "exec-1", true],
      ["tool", "apply_patch", "patch-1", false], ["result", "", "patch-1", false],
    ]);
    expect(rows(sink)[0]).toMatchObject({ toolKind: "execute", toolStatus: "failed", turnId: fake().turnId, startedAt: expect.any(Number), endedAt: expect.any(Number) });
    expect(rows(sink)[2]).toMatchObject({ toolKind: "edit", toolStatus: "completed" });
    expect(JSON.parse(rows(sink)[0].text)).toEqual({ command: "/bin/zsh -lc 'ls'", cwd: "/srv/app" });
    expect(rows(sink)[1].text).toBe("a.txt\nls: b: No such file\n");
    expect(rows(sink)[3].text).toContain("+b");
    expect(receipts).toHaveBeenCalledWith(`codex:${fake().turnId}`, expect.objectContaining({ edits: [
      { path: "a.txt", patch: "@@ -1 +1 @@\n-a\n+b", added: 1, removed: 1 },
    ] }));
  });

  it("answers an approval with the decision chosen, to the request that asked", async () => {
    const { chat, sink, fake } = startCodex({ permission: "auto" });
    await until(() => !!fake());
    let answer: Record<string, any> | undefined;
    fake().onTurn = async () => {
      fake().notify("turn/started", { turn: { id: fake().turnId, status: "inProgress" } });
      answer = await fake().request("item/commandExecution/requestApproval", {
        itemId: "exec-2", command: "rm -rf build", cwd: "/srv/app", reason: "clean the build", availableDecisions: ["accept", "acceptForSession", "decline", "cancel"],
      });
    };
    await chat.send("clean", []);
    await until(() => sink.prompts.size === 1);
    const prompt = sink.prompts.current!.prompt;
    expect(prompt).toMatchObject({ kind: "permission", title: "运行这条命令？" });
    expect(prompt.detail).toContain("rm -rf build");
    expect(prompt.options.map((option) => option.id)).toEqual(["accept", "acceptForSession", "decline", "cancel"]);
    expect(() => sink.prompts.current!.answer(["maybe"], undefined)).toThrow();
    sink.prompts.current!.answer(["acceptForSession"], undefined);
    await until(() => answer !== undefined);
    expect(answer).toEqual({ id: "req-1", result: { decision: "acceptForSession" } });
    expect(sink.prompts.size).toBe(0);
  });

  it("in 完全访问 approves what Codex still asks, but never answers its questions", async () => {
    const { chat, sink, fake } = startCodex({ permission: "full" });
    await until(() => !!fake());
    const start = await fake().next((frame) => frame.method === "thread/start");
    expect(start.params).toMatchObject({ sandbox: "danger-full-access", approvalPolicy: "never" });
    const answers: Array<Record<string, any>> = [];
    fake().onTurn = async () => {
      answers.push(await fake().request("item/commandExecution/requestApproval", { itemId: "e", command: "rm -rf build", availableDecisions: ["accept", "decline"] }));
      answers.push(await fake().request("item/permissions/requestApproval", { itemId: "p", permissions: { network: true } }));
      answers.push(await fake().request("item/tool/requestUserInput", { itemId: "q", questions: [{ id: "q1", question: "Which?", options: [{ label: "A" }] }] }));
    };
    await chat.send("go", []);
    await until(() => answers.length === 2 && sink.prompts.size === 1);
    expect(answers.map((answer) => answer.result)).toEqual([{ decision: "accept" }, { permissions: { network: true }, scope: "turn" }]);
    expect(sink.prompts.current!.prompt).toMatchObject({ kind: "question", title: "Which?" });
    sink.prompts.current!.answer(["option-0"], undefined);
    await until(() => answers.length === 3);
    expect(answers[2].result).toEqual({ answers: { q1: { answers: ["A"] } } });
  });

  it("asks requestUserInput questions in turn and replies once with every answer", async () => {
    const { chat, sink, fake } = startCodex();
    await until(() => !!fake());
    let answer: Record<string, any> | undefined;
    fake().onTurn = async () => {
      answer = await fake().request("item/tool/requestUserInput", { itemId: "ask-1", questions: [
        { id: "env", header: "Env", question: "Which environment?", options: [{ label: "staging" }, { label: "prod" }] },
        { id: "note", header: "Note", question: "Anything else?", isOther: true, options: [] },
      ] });
    };
    await chat.send("deploy", []);
    await until(() => sink.prompts.size === 1);
    expect(sink.prompts.current!.prompt).toMatchObject({ kind: "question", title: "Which environment?", allowsText: false });
    expect(() => sink.prompts.current!.answer([], "qa")).toThrow();
    sink.prompts.current!.answer(["option-1"], undefined);
    expect(sink.prompts.current!.prompt).toMatchObject({ title: "Anything else?", allowsText: true });
    sink.prompts.current!.answer([], "after lunch");
    await until(() => answer !== undefined);
    expect(answer!.result).toEqual({ answers: { env: { answers: ["prod"] }, note: { answers: ["after lunch"] } } });
  });

  it("withdraws its prompts when closing, so no answer is taken that could not reach Codex", async () => {
    const { chat, sink, fake } = startCodex();
    await until(() => !!fake());
    fake().onTurn = () => {
      fake().send({ id: 5, method: "item/commandExecution/requestApproval", params: { threadId: fake().threadId, turnId: fake().turnId, itemId: "x", command: "ls" } });
    };
    await chat.send("go", []);
    await until(() => sink.prompts.size === 1);
    const pending = sink.prompts.current!;
    chat.close(5_000);
    expect(sink.prompts.size).toBe(0);
    expect(() => pending.answer(["accept"], undefined)).toThrow("没有送到");
    // Server requests and our outgoing calls (including skills/list) have independent ID spaces.
    expect(fake().received.some((frame) => frame.id === 5 && !frame.method)).toBe(false);
    // Quitting while it closes: the signal goes now.
    chat.close(0);
    await until(() => fake().signals.includes("SIGTERM"));
  });

  it("drops a prompt Codex settled on its own", async () => {
    const { chat, sink, fake } = startCodex();
    await until(() => !!fake());
    fake().onTurn = () => {
      fake().send({ id: 77, method: "item/fileChange/requestApproval", params: { threadId: fake().threadId, turnId: fake().turnId, itemId: "p", changes: [{ path: "/srv/app/x" }] } });
      setTimeout(() => fake().notify("serverRequest/resolved", { requestId: 77 }), 20);
    };
    await chat.send("edit", []);
    await until(() => sink.prompts.size === 1);
    await until(() => sink.prompts.size === 0);
  });

  it("interrupts the running turn and says so", async () => {
    const { chat, sink, fake } = startCodex();
    await until(() => !!fake());
    const recorded = codexCase("0.158.0-interrupt");
    fake().onTurn = () => {
      for (const frame of recorded.filter((entry) => entry.method !== "turn/completed")) fake().send({ method: frame.method, params: { ...frame.params, threadId: fake().threadId } });
    };
    fake().onInterrupt = () => {
      const end = recorded.find((entry) => entry.method === "turn/completed")!;
      fake().notify("turn/completed", { turn: { ...end.params.turn } });
    };
    fake().turnId = recorded.find((entry) => entry.method === "turn/started")!.params.turn.id;
    await chat.send("long task", []);
    await until(() => sink.activities.at(-1) === "working");
    await chat.interrupt();
    const interrupt = await fake().next((frame) => frame.method === "turn/interrupt");
    expect(interrupt.params).toEqual({ threadId: fake().threadId, turnId: fake().turnId });
    await until(() => sink.activities.at(-1) === "idle");
    expect(sink.notices).toEqual(["已中断这一轮。"]);
  });

  it("steers the running turn with a message sent while it works", async () => {
    const { chat, sink, fake } = startCodex();
    await until(() => !!fake());
    fake().onTurn = () => fake().notify("turn/started", { turn: { id: fake().turnId, status: "inProgress" } });
    await chat.send("first", []);
    await until(() => sink.activities.at(-1) === "working");
    await chat.send("and also this", [{ name: "a.png", mimeType: "image/png", data: "iVBORw0KGgo=" }]);
    const steer = await fake().next((frame) => frame.method === "turn/steer");
    expect(steer.params).toEqual({ threadId: fake().threadId, expectedTurnId: fake().turnId, input: [
      { type: "text", text: "and also this", text_elements: [] }, { type: "image", url: "data:image/png;base64,iVBORw0KGgo=" },
    ] });
  });

  it("sends two quick messages as one turn and a steer, not two turns", async () => {
    const { chat, fake } = startCodex();
    await until(() => !!fake());
    // The steered one says so: no turn of its own ends (the chat's running-turn mark counts on it).
    expect(await Promise.all([chat.send("one", []), chat.send("two", [])])).toEqual([undefined, "steer"]);
    expect(fake().received.filter((frame) => frame.method === "turn/start" || frame.method === "turn/steer").map((frame) => frame.method)).toEqual(["turn/start", "turn/steer"]);
  });

  it("matches a steer to its owner and ignores duplicate turn ids while a different turn runs", async () => {
    const { chat, sink, fake } = startCodex();
    sink.turnAccepted = vi.fn();
    sink.turnEnded = vi.fn();
    await chat.send("A", [], 1);
    await chat.send("steer", [], 2);
    expect(sink.turnAccepted).toHaveBeenCalledWith(2, 1);
    const first = { id: fake().turnId, status: "completed" };
    fake().notify("turn/completed", { turn: first });
    await until(() => sink.activities.at(-1) === "idle");
    fake().turnId = "next";
    await chat.send("B", [], 3);
    fake().notify("turn/completed", { turn: first });
    fake().notify("turn/completed", { turn: { id: "unrelated", status: "completed" } });
    expect(await chat.send("more", [], 4)).toBe("steer");
    expect(sink.turnAccepted).toHaveBeenCalledWith(4, 3);
    expect(sink.turnEnded).toHaveBeenCalledExactlyOnceWith({ kind: "completed" }, 1);
    expect(sink.activities.at(-1)).toBe("working");
  });

  it("holds completion until the turn/start response identifies its owner", async () => {
    const { chat, sink } = startCodex({}, (server) => {
      const respond = server.onFrame;
      server.onFrame = (frame) => {
        if (frame.method === "turn/start") {
          server.notify("turn/completed", { turn: { id: server.turnId, status: "completed" } });
        }
        respond?.(frame);
      };
    });
    sink.turnEnded = vi.fn();
    await chat.send("fast", [], 7);
    expect(sink.turnEnded).toHaveBeenCalledExactlyOnceWith({ kind: "completed" }, 7);
    expect(sink.activities.at(-1)).toBe("idle");
  });

  it("shows a recorded failure once, from the error and the failed turn", async () => {
    const { chat, sink, fake } = startCodex();
    await until(() => !!fake());
    fake().onTurn = () => {
      for (const frame of codexCase("0.158.0-bad-model")) fake().send({ method: frame.method, params: { ...frame.params, threadId: fake().threadId } });
    };
    await chat.send("hi", []);
    await until(() => sink.activities.at(-1) === "idle" && sink.notices.length > 0);
    expect(sink.notices).toHaveLength(1);
    expect(sink.notices[0]).toContain("model is not supported");
  });

  it("resumes the thread it was given, and refuses a different one", async () => {
    const resumed = startCodex({ resume: "019a0000-0000-7000-8000-000000000001" });
    await until(() => !!resumed.fake());
    const resume = await resumed.fake().next((frame) => frame.method === "thread/resume");
    expect(resume.params).toMatchObject({ threadId: "019a0000-0000-7000-8000-000000000001", cwd: "/srv/app", excludeTurns: true });
    await until(() => resumed.sink.sessions.length === 1);
    expect(resumed.sink.sessions).toEqual(["019a0000-0000-7000-8000-000000000001"]);

    const missing = startCodex({ resume: "019a0000-0000-7000-8000-000000000002" }, (fake) => {
      fake.resumeError = "no rollout found for thread id 019a0000-0000-7000-8000-000000000002";
    });
    await until(() => !!missing.fake());
    await until(() => missing.sink.endings.length === 1, 4_000);
    expect(missing.sink.endings[0]).toContain("没能接着这段对话");
    expect(missing.fake().received.some((frame) => frame.method === "thread/start")).toBe(false);
  });

  it("starts a new thread when the one to resume was never saved", async () => {
    const { sink, fake } = startCodex({ resume: "019a0000-0000-7000-8000-000000000003", resumeOptional: true }, (fake) => {
      fake.resumeError = "no rollout found for thread id 019a0000-0000-7000-8000-000000000003";
    });
    await until(() => !!fake());
    await fake().next((frame) => frame.method === "thread/start");
    await until(() => sink.sessions.length === 1);
    expect(sink.sessions).toEqual([fake().threadId]);
  });

  it("ends with the reason when app-server exits, and refuses to send afterwards", async () => {
    const { chat, sink, fake } = startCodex();
    await until(() => !!fake());
    await until(() => sink.activities.at(-1) === "idle");
    fake().stderr.write("thread panicked\n");
    fake().exit(101);
    await until(() => sink.endings.length === 1);
    expect(sink.endings[0]).toContain("状态 101");
    expect(sink.endings[0]).toContain("thread panicked");
    await expect(chat.send("x", [])).rejects.toThrow("Codex 已停止");
  });

  it("notices a malformed line and keeps going", async () => {
    const { chat, sink, fake } = startCodex();
    await until(() => !!fake());
    await until(() => sink.activities.at(-1) === "idle");
    fake().stdout.write("{not json\n");
    fake().onTurn = () => fake().notify("item/completed", { turnId: fake().turnId, item: { type: "agentMessage", id: "m", text: "still here" } });
    await chat.send("hi", []);
    await until(() => rows(sink).some((row) => row.text === "still here"));
    expect(sink.notices.some((text) => text.includes("{not json"))).toBe(true);
  });

  it("does not resurrect an Auto approval prompt if the classifier resolves after turn completion", async () => {
    let resolveReview!: (value: { allow: boolean; reason: string }) => void;
    const reviewAction = vi.fn(() => new Promise<{ allow: boolean; reason: string }>((resolve) => {
      resolveReview = resolve;
    }));
    const { chat, sink, fake } = startCodex({
      permission: "auto",
      reviewAutoAction: reviewAction,
    });
    await until(() => !!fake());
    fake().onTurn = () => {
      fake().notify("turn/started", { turn: { id: fake().turnId, status: "inProgress" } });
      fake().send({
        id: 88,
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: fake().threadId,
          turnId: fake().turnId,
          itemId: "exec-stale",
          command: "rm -rf /tmp/stale",
          cwd: "/srv/app",
          availableDecisions: ["accept", "decline"],
        },
      });
    };
    await chat.send("clean up", []);
    await until(() => reviewAction.mock.calls.length === 1);
    expect(sink.prompts.size).toBe(0);

    // Turn finishes before the classifier returns.
    fake().notify("turn/completed", { turn: { id: fake().turnId, status: "completed" } });
    await until(() => sink.activities.at(-1) === "idle");

    // Classifier later resolves with a refusal / handoff — must NOT resurface a stale prompt.
    resolveReview({ allow: false, reason: "late deny" });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(sink.prompts.size).toBe(0);
    expect(fake().received.some((frame) => frame.id === 88)).toBe(false);
  });

  it.each(["item", "turn"])("waits for the matching compact %s and reports the new window", async (finish) => {
    const { chat, fake, sink } = startCodex({}, (child) => {
      const original = child.onFrame;
      child.onFrame = (frame) => {
        if (frame.method === "thread/compact/start") {
          child.send({ id: frame.id, result: {} });
          child.notify("turn/started", { turn: { id: "compact-turn" } });
        } else original?.(frame);
      };
    });
    const usage = vi.fn();
    sink.contextUsage = usage;
    const done = vi.fn();
    const pending = chat.compact().then(done);
    await until(() => sink.activities.at(-1) === "working");
    const request = await fake().next((frame) => frame.method === "thread/compact/start");
    expect(request.params).toEqual({ threadId: fake().threadId });
    fake().notify("item/completed", { turnId: "old", item: { id: "old", type: "contextCompaction" } });
    fake().notify("thread/tokenUsage/updated", { tokenUsage: { last: { totalTokens: 1250 } } });
    await until(() => usage.mock.calls.length > 0);
    expect(usage).toHaveBeenCalledWith({ usedTokens: 1250, maxTokens: 258400 });
    expect(done).not.toHaveBeenCalled();
    if (finish === "item") fake().notify("item/completed", { turnId: "compact-turn", item: { id: "c", type: "contextCompaction" } });
    else fake().notify("turn/completed", { turn: { id: "compact-turn", status: "completed" } });
    await pending;
    expect(done).toHaveBeenCalledWith(true);
  });

  it("falls back for unsupported RPCs and custom focus, keeping the built-ins on older servers", async () => {
    const { chat, sink } = startCodex();
    const commands = vi.fn();
    sink.commands = commands;
    await expect(chat.compact()).resolves.toBe(false);
    await expect(chat.compact("retain tasks")).resolves.toBe(false);
    expect(commands).toHaveBeenCalledWith([expect.objectContaining({ name: "compact" }), expect.objectContaining({ name: "review" })]);
  });

  it("merges enabled skills/list entries with compact and review without duplicates", async () => {
    const { sink, fake } = startCodex({}, (child) => {
      const original = child.onFrame;
      child.onFrame = (frame) => {
        if (frame.method === "skills/list") {
          child.send({ id: frame.id, result: { data: [{ skills: [
            { name: "/kb-lookup", description: "Lookup" }, { name: "off", enabled: false }, { name: "review" },
          ] }, { skills: [{ name: "kb-lookup" }, { name: "orca-cli" }] }] } });
        } else original?.(frame);
      };
    });
    const commands = vi.fn();
    sink.commands = commands;
    await until(() => commands.mock.calls.length > 0);
    expect((await fake().next((frame) => frame.method === "skills/list")).params.cwds).toEqual(["/srv/app"]);
    expect(commands).toHaveBeenCalledWith([
      expect.objectContaining({ name: "compact" }), expect.objectContaining({ name: "review" }),
      { name: "kb-lookup", description: "Lookup" }, { name: "orca-cli" },
    ]);
  });

  it("queries model/list after opening and emits per-model supportedEfforts in liveOptions", async () => {
    const liveUpdates: Array<{ models?: readonly unknown[]; efforts?: readonly unknown[] }> = [];
    const { sink, fake } = startCodex({}, (child) => {
      const original = child.onFrame;
      child.onFrame = (frame) => {
        if (frame.method === "model/list") {
          child.send({
            id: frame.id,
            result: {
              data: [
                { model: "gpt-5.4", displayName: "GPT-5.4", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }, { reasoningEffort: "high" }, { reasoningEffort: "xhigh" }] },
                { model: "gpt-5.4-mini", displayName: "GPT-5.4 Mini", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }, { reasoningEffort: "high" }] },
              ],
              nextCursor: null,
            },
          });
          return;
        }
        original?.(frame);
      };
    });
    sink.liveOptions = (live) => { liveUpdates.push(live); };
    await until(() => !!fake());
    await until(() => liveUpdates.length >= 1);
    expect(liveUpdates.at(-1)).toEqual({
      models: [
        { id: "gpt-5.4", label: "GPT-5.4", supportedEfforts: ["low", "medium", "high", "xhigh"] },
        { id: "gpt-5.4-mini", label: "GPT-5.4 Mini", supportedEfforts: ["low", "medium", "high"] },
      ],
    });
  });
});
