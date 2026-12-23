import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  createMockPluginHost,
  createPanelBridge,
  defineMcpTool,
  definePlugin,
  runPluginWorker,
  validatePluginManifest,
  type PanelBridgeTransport,
  type PanelLanguage,
  type PluginEnvelope,
  type PluginManifestInput,
} from "./index.js";

const manifest = {
  manifestVersion: 1, publisher: "example", id: "hello", name: "Hello",
  version: "0.1.0", engines: { moshi: ">=0.18.0" },
  execution: "trusted-worker", pluginApi: 1, main: "dist/worker.mjs",
  contributes: {}, capabilities: [],
} satisfies PluginManifestInput;

const caller = { label: "Test", scope: "local-full" } as const;

afterEach(() => vi.unstubAllGlobals());

describe("plugin SDK", () => {
  it("adds contribution defaults and prepares a serializable manifest", () => {
    const activate = () => ({});
    const plugin = definePlugin({ manifest, activate });
    expect(plugin.activate).toBe(activate);
    expect(plugin.manifest.contributes).toEqual({ panels: [], commands: [], settings: [], schedules: [], mcpTools: [], skills: [] });
    expect(validatePluginManifest(JSON.parse(JSON.stringify(plugin.manifest)))).toEqual({ ok: true, manifest: plugin.manifest });
  });

  it.each([
    { ...manifest, main: "../worker.mjs" },
    { ...manifest, unexpected: true },
    { ...manifest, pluginApi: 2 },
    { ...manifest, capabilities: [{ kind: "remote:read", paths: ["relative"] }] },
    { ...manifest, capabilities: [{ kind: "hosts:read" }, { kind: "hosts:read" }] },
    { ...manifest, contributes: { schedules: [{ kind: "daily", id: "daily", title: "Daily", command: "missing", misfire: "skip", localTime: "12:00" }] } },
    { ...manifest, contributes: { settings: [{ key: "enabled", title: "Enabled", type: "boolean", default: true }] } },
  ])("rejects invalid manifests (%j)", (input) => {
    expect(validatePluginManifest(input)).toMatchObject({ ok: false, error: expect.any(String) });
  });

  it("builds a tool with typed required and optional arguments, and validates dispatch", async () => {
    const tool = defineMcpTool({
      name: "hello_agent", description: "Says hello", readOnly: true,
      inputSchema: {
        type: "object", required: ["name"],
        properties: { name: { type: "string", maxLength: 8 }, style: { type: "string", enum: ["short", "long"] }, count: { type: "integer", minimum: 1 } },
      },
    }, ({ name, style, count }, context, signal) => {
      expectTypeOf(name).toEqualTypeOf<string>();
      expectTypeOf(style).toEqualTypeOf<"short" | "long" | undefined>();
      expectTypeOf(count).toEqualTypeOf<number | undefined>();
      expect(context).toBe(caller);
      expect(signal).toBeInstanceOf(AbortSignal);
      return { text: `Hello ${name} (${style}, ${count})` };
    });
    const signal = new AbortController().signal;
    await expect(tool.call({ name: "Pat", style: "short", count: 1 }, caller, signal)).resolves.toEqual({ text: "Hello Pat (short, 1)" });
    await expect(tool.call({ style: "short" }, caller)).rejects.toHaveProperty("code", "invalid_params");
    await expect(tool.call({ name: "Pat", style: "other" }, caller)).rejects.toHaveProperty("code", "invalid_params");
    await expect(tool.call({ name: "Pat", count: 0 }, caller)).rejects.toHaveProperty("code", "invalid_params");
    await expect(tool.call({ name: "Too long a name" }, caller)).rejects.toHaveProperty("code", "invalid_params");
    await expect(tool.call({ name: "Pat" }, caller, AbortSignal.abort())).rejects.toHaveProperty("name", "AbortError");
    const contributes = { mcpTools: [tool.contribution] };
    expect(validatePluginManifest({ ...manifest, contributes })).toMatchObject({ ok: false, error: expect.stringContaining("mcp:provide") });
    expect(validatePluginManifest({ ...manifest, contributes, capabilities: [{ kind: "mcp:provide" }] })).toMatchObject({ ok: true });
    expect(() => defineMcpTool({
      ...tool.contribution,
      inputSchema: { type: "object", properties: {}, required: ["constructor"] },
    }, () => ({ text: "invalid" }))).toThrow(/required argument/);
  });

  it("wraps the injected panel bridge and keeps events, options, and errors intact", async () => {
    expect(() => createPanelBridge()).toThrow("bridge is unavailable");
    const listeners = new Map<string, (payload: unknown) => void>();
    const request = vi.fn<PanelBridgeTransport["plugin"]["request"]>().mockResolvedValue({ count: 3 });
    const openExternal = vi.fn<PanelBridgeTransport["shell"]["openExternal"]>().mockRejectedValue(Object.assign(new Error("click first"), { code: "not_permitted" }));
    const transport: PanelBridgeTransport = {
      plugin: {
        request,
        on(event, listener) { listeners.set(event, listener); return () => { listeners.delete(event); }; },
      },
      shell: {
        getLanguage: async () => "en",
        onLanguageChanged: (listener) => { listener("zh-CN"); return () => undefined; },
        openExternal,
        openSettings: async () => undefined,
      },
    };
    vi.stubGlobal("window", { moshi: transport });
    const bridge = createPanelBridge();
    const handler = vi.fn<(payload: { count: number }) => void>();
    const unsubscribe = bridge.plugin.on("updated", handler);
    listeners.get("updated")?.({ count: 3 });
    expect(handler).toHaveBeenCalledWith({ count: 3 });
    unsubscribe();
    expect(listeners.size).toBe(0);
    expect(await bridge.plugin.request<{ count: number }>("total", { from: 1 }, { timeoutMs: 2_000 })).toEqual({ count: 3 });
    expect(request).toHaveBeenCalledExactlyOnceWith("total", { from: 1 }, { timeoutMs: 2_000 });
    expect(await bridge.shell.getLanguage()).toBe("en");
    const languageChanged = vi.fn<(language: PanelLanguage) => void>();
    bridge.shell.onLanguageChanged(languageChanged);
    expect(languageChanged).toHaveBeenCalledWith("zh-CN");
    await expect(bridge.shell.openExternal("https://example.com")).rejects.toHaveProperty("code", "not_permitted");
  });

  it("provides an isolated mock host with state, capability checks, and observable effects", async () => {
    const { host, calls, posts, logs } = createMockPluginHost({
      settings: { greeting: "Hello" },
      capabilities: ["storage:own", "secrets:own", "settings:own", "model:complete"],
      handlers: { "model.complete": (params) => (params as { prompt: string }).prompt.toUpperCase() },
    });
    expect((await host.settings.get()).greeting).toBe("Hello");
    const value = { count: 4 };
    await host.storage.set("counter", value);
    value.count = 5;
    expect(await host.storage.get("counter")).toEqual({ count: 4 });
    expect(await createMockPluginHost().host.storage.get("counter")).toBeUndefined();
    await host.secrets.set("test", "value");
    expect(await host.secrets.get("test")).toBe("value");
    await host.secrets.delete("test");
    expect(await host.secrets.get("test")).toBeUndefined();
    expect(await host.model.complete({ system: "", prompt: "hello" })).toBe("HELLO");
    await expect(host.hosts.list()).rejects.toHaveProperty("code", "capability_denied");
    expect(calls.at(-1)).toEqual({ method: "hosts.list", params: {} });
    host.panels.post("counter.changed", value);
    host.log("info", "updated");
    expect(posts).toEqual([{ event: "counter.changed", payload: { count: 5 } }]);
    expect(logs).toEqual([{ level: "info", message: "updated" }]);
  });

  it("speaks version 1 worker RPC and propagates cancellation to host calls", async () => {
    const wire: PluginEnvelope[] = [];
    const dispose = vi.fn();
    const exit = vi.fn();
    const { handleMessage } = runPluginWorker((host) => ({
      handlePanelRequest(name) { return { name }; },
      callMcpTool(tool, args, context) { return { text: `${tool} ${args.name} ${context.label}` }; },
      invokeCommand() { return host.storage.get("demo"); },
      dispose,
    }), { send: (message) => { wire.push(message); }, receive: () => undefined, exit });
    await handleMessage({ moshi: 1, kind: "evt", event: "init", payload: { pluginId: "example.hello", dataDir: "/data" } });
    expect(wire.shift()).toMatchObject({ moshi: 1, kind: "evt", event: "ready" });
    await handleMessage({ moshi: 1, kind: "req", id: 10, method: "panel.request", params: { name: "show" } });
    expect(wire.shift()).toEqual({ moshi: 1, kind: "res", id: 10, result: { name: "show" } });
    await handleMessage({ moshi: 1, kind: "req", id: 11, method: "mcp.call", params: { tool: "hello_agent", args: { name: "Pat" }, caller } });
    expect(wire.shift()).toEqual({ moshi: 1, kind: "res", id: 11, result: { text: "hello_agent Pat Test" } });
    const pending = handleMessage({ moshi: 1, kind: "req", id: 12, method: "command.invoke", params: { commandId: "go" } });
    await Promise.resolve();
    expect(wire.shift()).toEqual({ moshi: 1, kind: "req", id: 0, method: "storage.get", params: { key: "demo" } });
    await handleMessage({ moshi: 1, kind: "req", id: 13, method: "worker.canIdleExit" });
    expect(wire.shift()).toMatchObject({ id: 13, result: { ok: false } });
    await handleMessage({ moshi: 1, kind: "cancel", id: 12 });
    await pending;
    expect(wire).toEqual([{ moshi: 1, kind: "cancel", id: 0 }]);
    await handleMessage({ moshi: 1, kind: "evt", event: "shutdown" });
    expect(dispose).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  });
});
