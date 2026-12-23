import { describe, expect, it, vi } from "vitest";
import type { KnowledgeHost } from "../../../plugins/knowledge/src/host-api";
import { pluginCancel, pluginEvent, pluginRequest, pluginResult, pluginFailure, pluginError, WORKER_METHODS, type PluginEnvelope } from "./plugin-protocol";
import { runPluginWorker, type PluginWorkerImplementation, type TrackBackground } from "./worker-runtime";

function harness(factory: (host: KnowledgeHost, track: TrackBackground) => PluginWorkerImplementation) {
  const sent: PluginEnvelope[] = [];
  const exit = vi.fn();
  const runtime = runPluginWorker(factory, { send: (message) => sent.push(message), receive: () => undefined, exit });
  return { sent, exit, runtime };
}

const worker = (overrides: Partial<PluginWorkerImplementation> = {}): PluginWorkerImplementation => ({
  invokeCommand: async (commandId, args) => ({ commandId, args }),
  callMcpTool: async (tool, args, caller) => ({ text: `${tool}:${JSON.stringify(args)}:${caller.label}` }),
  handlePanelRequest: async (name, input) => ({ name, input }),
  ...overrides,
});

describe("worker runtime", () => {
  it("builds the host on init, reports ready, and dispatches the Hub's requests", async () => {
    let host!: KnowledgeHost;
    const { sent, runtime } = harness((given) => { host = given; return worker(); });
    await runtime.handleMessage(pluginEvent("init", { pluginId: "moshi.knowledge", dataDir: "/data" }));
    expect(sent.at(-1)).toMatchObject({ kind: "evt", event: "ready" });
    expect(await host.storage.dataDir()).toBe("/data");
    await runtime.handleMessage(pluginRequest(1, "command.invoke", { commandId: "collect.now", args: { scheduleId: "collect" } }));
    expect(sent.at(-1)).toMatchObject({ kind: "res", id: 1, result: { commandId: "collect.now", args: { scheduleId: "collect" } } });
    await runtime.handleMessage(pluginRequest(2, "mcp.call", { tool: "kb_search", args: { query: "x" }, caller: { label: "Agent", scope: "local-full" } }));
    expect(sent.at(-1)).toMatchObject({ id: 2, result: { text: 'kb_search:{"query":"x"}:Agent' } });
    await runtime.handleMessage(pluginRequest(3, "panel.request", { name: "list", input: { page: 1 } }));
    expect(sent.at(-1)).toMatchObject({ id: 3, result: { name: "list", input: { page: 1 } } });
    await runtime.handleMessage(pluginRequest(4, "hook.run", {}));
    expect(sent.at(-1)).toMatchObject({ id: 4, error: { code: "unknown_method" } });
  });

  it("strictly validates MCP requests and delivers the complete caller and request signal", async () => {
    let received!: (signal: AbortSignal) => void;
    const started = new Promise<AbortSignal>((resolve) => { received = resolve; });
    const handle = vi.fn<PluginWorkerImplementation["callMcpTool"]>(async (_tool, _args, _caller, signal) => {
      received(signal!);
      await new Promise<void>((done) => signal!.addEventListener("abort", () => done(), { once: true }));
      return { text: "late reply" };
    });
    const { sent, runtime } = harness(() => worker({ callMcpTool: handle }));
    await runtime.handleMessage(pluginEvent("init", { pluginId: "p", dataDir: "/d" }));
    const caller = { label: "Agent", scope: "kb-remote", hostId: "host-a", allowCrossHostRaw: true, macLabel: "Mac" };
    const request = { tool: "kb_save_document", args: { name: "handoff", content: "text" }, caller };
    for (const [index, params] of [
      { ...request, caller: { label: "missing scope" } },
      { ...request, caller: { ...caller, scope: "unknown" } },
      { ...request, caller: { ...caller, mayWrite: true } },
      { ...request, signal: {} },
    ].entries()) {
      await runtime.handleMessage(pluginRequest(index, WORKER_METHODS.mcpCall, params));
      expect(sent.at(-1)).toMatchObject({ id: index, error: { code: "action_failed" } });
    }
    expect(handle).not.toHaveBeenCalled();
    const pending = runtime.handleMessage(pluginRequest(99, WORKER_METHODS.mcpCall, request));
    const signal = await started;
    expect(handle).toHaveBeenCalledExactlyOnceWith(request.tool, request.args, caller, signal);
    expect(signal.aborted).toBe(false);
    await runtime.handleMessage(pluginCancel(99));
    await pending;
    expect(signal.aborted).toBe(true);
    expect(sent.some((message) => message.kind === "res" && message.id === 99)).toBe(false);
  });

  it("turns host methods into requests and their answers into results or errors", async () => {
    let host!: KnowledgeHost;
    const { sent, runtime } = harness((given) => { host = given; return worker(); });
    await runtime.handleMessage(pluginEvent("init", { pluginId: "p", dataDir: "/d" }));
    const read = host.remote.readFile({ hostId: "h", path: "~/.claude/projects/x", offset: 5 });
    const request = sent.at(-1) as Extract<PluginEnvelope, { kind: "req" }>;
    expect(request).toMatchObject({ kind: "req", method: "remote.readFile", params: { hostId: "h", path: "~/.claude/projects/x", offset: 5 } });
    await runtime.handleMessage(pluginResult(request.id, { data: "x", bytesRead: 1, size: 6, mtimeMs: 1, eof: true }));
    await expect(read).resolves.toMatchObject({ data: "x" });
    const secret = host.secrets.get("token");
    const secretRequest = sent.at(-1) as Extract<PluginEnvelope, { kind: "req" }>;
    await runtime.handleMessage(pluginFailure(secretRequest.id, pluginError("capability_denied", "no")));
    await expect(secret).rejects.toMatchObject({ code: "capability_denied", message: "no" });
    host.panels?.post("updated", { n: 1 });
    expect(sent.at(-1)).toMatchObject({ kind: "evt", event: "panel.post", payload: { event: "updated", payload: { n: 1 } } });
    host.log("warn", "careful");
    expect(sent.at(-1)).toMatchObject({ kind: "evt", event: "log", payload: { level: "warn", message: "careful" } });
  });

  it("requests model and MCP status without passing parameters or starting a completion", async () => {
    let host!: KnowledgeHost;
    const { sent, runtime } = harness((given) => { host = given; return worker(); });
    await runtime.handleMessage(pluginEvent("init", { pluginId: "p", dataDir: "/d" }));
    const model = host.model.status!();
    const mcp = host.mcp!.status();
    expect(sent.slice(1)).toEqual([pluginRequest(0, "model.status"), pluginRequest(1, "mcp.status")]);
    const modelStatus = { ready: false, mode: "none", provider: "openai", model: "", reasonCode: "missing_model" };
    const mcpStatus = { running: true, configured: true, mayWrite: false, scope: "read-only" };
    await runtime.handleMessage(pluginResult(1, mcpStatus));
    await runtime.handleMessage(pluginResult(0, modelStatus));
    await expect(model).resolves.toEqual(modelStatus);
    await expect(mcp).resolves.toEqual(mcpStatus);
  });

  it("cancels a completion via a caller signal without sending the signal over IPC", async () => {
    let host!: KnowledgeHost;
    const { sent, runtime } = harness((given) => { host = given; return worker(); });
    await runtime.handleMessage(pluginEvent("init", { pluginId: "p", dataDir: "/d" }));
    const controller = new AbortController();
    const params = { system: "s", prompt: "p", purpose: "report" } as const;
    const done = expect(host.model.complete(params, { signal: controller.signal })).rejects.toMatchObject({ code: "cancelled" });
    expect(sent.at(-1)).toEqual(pluginRequest(0, "model.complete", params));
    controller.abort();
    expect(sent.at(-1)).toEqual(pluginCancel(0));
    await done;
    await runtime.handleMessage(pluginResult(0, "late result"));
    const sentCount = sent.length;
    await expect(host.model.complete(params, { signal: controller.signal })).rejects.toMatchObject({ code: "cancelled" });
    expect(sent).toHaveLength(sentCount);
  });

  it("cancels only the host calls of the cancelled Hub request and refuses later completions from it", async () => {
    const signals = [new AbortController(), new AbortController()];
    const cancelled = vi.fn();
    const { sent, runtime } = harness((host) => worker({
      handlePanelRequest: async (name) => {
        const request = { system: "s", prompt: name };
        try {
          return await host.model.complete(request, { signal: signals[Number(name)].signal });
        } catch (error) {
          cancelled(error);
          return host.model.complete(request);
        }
      },
    }));
    await runtime.handleMessage(pluginEvent("init", { pluginId: "p", dataDir: "/d" }));
    const first = runtime.handleMessage(pluginRequest(10, WORKER_METHODS.panelRequest, { name: "0", input: null }));
    const second = runtime.handleMessage(pluginRequest(11, WORKER_METHODS.panelRequest, { name: "1", input: null }));
    await Promise.resolve();
    expect(sent.slice(1)).toEqual([
      pluginRequest(0, "model.complete", { system: "s", prompt: "0" }),
      pluginRequest(1, "model.complete", { system: "s", prompt: "1" }),
    ]);
    await runtime.handleMessage(pluginCancel(10));
    await first;
    expect(cancelled).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: "cancelled" }));
    expect(sent.slice(3)).toEqual([pluginCancel(0)]);
    await runtime.handleMessage(pluginResult(1, "finished"));
    await second;
    expect(sent.at(-1)).toEqual(pluginResult(11, "finished"));
    signals[1].abort();
    expect(sent.at(-1)).toEqual(pluginResult(11, "finished"));
  });

  it("passes a handler's error code through and reports a worker that cannot start", async () => {
    const failing = harness(() => worker({ invokeCommand: async () => { throw Object.assign(new Error("busy"), { code: "rate_limited" }); } }));
    await failing.runtime.handleMessage(pluginEvent("init", { pluginId: "p", dataDir: "/d" }));
    await failing.runtime.handleMessage(pluginRequest(1, "command.invoke", { commandId: "x" }));
    expect(failing.sent.at(-1)).toMatchObject({ error: { code: "rate_limited", message: "busy", retryable: true } });
    const broken = harness(() => { throw new Error("no database"); });
    await broken.runtime.handleMessage(pluginEvent("init", { pluginId: "p", dataDir: "/d" }));
    expect(broken.sent.at(-1)).toMatchObject({ event: "fatal" });
    expect(broken.exit).toHaveBeenCalledWith(1);
  });

  it("disposes and exits on shutdown", async () => {
    const dispose = vi.fn();
    const { runtime, exit } = harness(() => worker({ dispose }));
    await runtime.handleMessage(pluginEvent("init", { pluginId: "p", dataDir: "/d" }));
    await runtime.handleMessage(pluginEvent("shutdown"));
    expect(dispose).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("keeps vetoing while cancelled handlers and tracked background promises settle", async () => {
    let finishCommand!: () => void;
    let failBackground!: (error: Error) => void;
    const background = new Promise<void>((_resolve, reject) => { failBackground = reject; });
    const active = new Promise<void>((resolve) => { finishCommand = resolve; });
    const { runtime, sent } = harness((_host, track) => worker({
      invokeCommand: async () => { track(background); track(background); await active; },
    }));
    await runtime.handleMessage(pluginEvent("init", { pluginId: "p", dataDir: "/d" }));
    const command = runtime.handleMessage(pluginRequest(1, WORKER_METHODS.invokeCommand, { commandId: "run" }));
    await Promise.resolve();
    await runtime.handleMessage(pluginCancel(1));
    const check = async (id: number, result: unknown) => {
      await runtime.handleMessage(pluginRequest(id, WORKER_METHODS.canIdleExit, {}));
      expect(sent.at(-1)).toEqual(pluginResult(id, result));
    };
    await check(2, { ok: false, retryAfterMs: 5000 });
    finishCommand();
    await command;
    await check(3, { ok: false, retryAfterMs: 5000 });
    failBackground(new Error("finished with an error"));
    await background.catch(() => undefined);
    await check(4, { ok: true });
  });

  it("does not start a handler cancelled before dispatch", async () => {
    const invokeCommand = vi.fn(async () => undefined);
    const { runtime, sent } = harness(() => worker({ invokeCommand }));
    await runtime.handleMessage(pluginEvent("init", { pluginId: "p", dataDir: "/d" }));
    const command = runtime.handleMessage(pluginRequest(1, WORKER_METHODS.invokeCommand, { commandId: "run" }));
    await runtime.handleMessage(pluginCancel(1));
    await command;
    expect(invokeCommand).not.toHaveBeenCalled();
    expect(sent).toHaveLength(1);
  });
});
