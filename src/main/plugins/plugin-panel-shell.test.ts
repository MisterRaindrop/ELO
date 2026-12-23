import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import {
  createPanelMessageBudget,
  FRAME_EVENTS,
  isAllowedPluginFrameNavigation,
  isAllowedPluginFrameRequestUrl,
  messageBytes,
  parsePluginFrameUrl,
  pluginFrameUrl,
  PLUGIN_FRAME_IPC_CHANNEL,
  PLUGIN_FRAME_TRANSPORT_GLOBAL,
  readPluginFramePartitionKey,
} from "../../shared/plugins/plugin-frames";
import { PLUGIN_PROTOCOL_VERSION } from "../../shared/plugins/plugin-protocol";
import { GUEST_IPC_CHANNEL, GUEST_TRANSPORT_GLOBAL } from "../../preload/plugin-frame-guest";
import { hardenPluginGuestPreferences, pluginFrameKey } from "./plugin-frame-host";
import { buildPluginGuestHtml, PLUGIN_GUEST_CSP } from "./plugin-panel-shell";

vi.mock("electron", () => ({ protocol: {}, session: {}, webContents: {} }));

const key = pluginFrameKey("moshi.knowledge");

describe("plugin frame URLs and fences", () => {
  it("derives a stable 16-hex key and the partition from it", () => {
    expect(key).toMatch(/^[0-9a-f]{16}$/u);
    expect(readPluginFramePartitionKey(`persist:moshi-plugin-${key}`)).toBe(key);
    expect(readPluginFramePartitionKey("persist:moshi-plugin-zz")).toBeNull();
    expect(readPluginFramePartitionKey("persist:browser")).toBeNull();
  });

  it("parses only paths that stay inside the plugin", () => {
    expect(parsePluginFrameUrl(pluginFrameUrl(key, "dist/wiki/index.html"))).toEqual({ frameKey: key, segments: ["dist", "wiki", "index.html"] });
    // The URL parser resolves dot segments, even encoded ones, before we see them: still inside the root.
    expect(parsePluginFrameUrl(`moshi-plugin://${key}/dist/%2e%2e/../../x`)).toEqual({ frameKey: key, segments: ["x"] });
    expect(parsePluginFrameUrl(`moshi-plugin://${key}/dist%2F..%2Fx`)).toBeNull();
    expect(parsePluginFrameUrl(`moshi-plugin://${key}/.env`)).toBeNull();
    expect(parsePluginFrameUrl(`moshi-plugin://user:pw@${key}/a`)).toBeNull();
    expect(parsePluginFrameUrl(`https://${key}/a`)).toBeNull();
  });

  it("lets a guest reach only its own origin and in-memory URLs", () => {
    expect(isAllowedPluginFrameRequestUrl(`moshi-plugin://${key}/dist/a.js`, key)).toBe(true);
    expect(isAllowedPluginFrameRequestUrl("data:text/plain,x", key)).toBe(true);
    expect(isAllowedPluginFrameRequestUrl("http://127.0.0.1:8080/mcp", key)).toBe(false);
    expect(isAllowedPluginFrameRequestUrl(`moshi-plugin://${"0".repeat(16)}/a`, key)).toBe(false);
    expect(isAllowedPluginFrameNavigation("https://evil.example/", key, true)).toBe(false);
    expect(isAllowedPluginFrameNavigation("about:blank", key, true)).toBe(false);
    expect(isAllowedPluginFrameNavigation("about:blank", key, false)).toBe(true);
  });

  it("pins the guest's preferences whatever the markup asked for", () => {
    const preferences: Record<string, unknown> = { nodeIntegration: true, contextIsolation: false, sandbox: false, preload: "/evil.js", webviewTag: true, zoomFactor: 1.2, experimentalFeatures: true };
    hardenPluginGuestPreferences(preferences, "/app/plugin-frame-guest.cjs", `persist:moshi-plugin-${key}`);
    expect(preferences).toMatchObject({ nodeIntegration: false, contextIsolation: true, sandbox: true, preload: "/app/plugin-frame-guest.cjs", webviewTag: false, zoomFactor: 1.2, disablePopups: true });
    expect(preferences.experimentalFeatures).toBeUndefined();
  });

  it("bounds panel messages by size and rate", () => {
    const budget = createPanelMessageBudget({ maxBytes: 10, maxMessages: 2, perMs: 100 });
    expect(budget.admit(0, 5)).toBeNull();
    expect(budget.admit(1, 50)).toBe("oversized");
    expect(budget.admit(2, 5)).toBe("rate_limited");
    expect(budget.retryAfterMs(2)).toBe(98);
    expect(budget.admit(100, 5)).toBeNull();
    expect(messageBytes({ text: "编译" }, 1000)).toBe(4 + 4 + 6);
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    expect(messageBytes(cycle, 1000)).toBeLessThan(1000);
    expect(messageBytes(() => 1, 1000)).toBe(1001);
  });

  it("keeps the preload's constants equal to the shared ones", () => {
    expect(GUEST_IPC_CHANNEL).toBe(PLUGIN_FRAME_IPC_CHANNEL);
    expect(GUEST_TRANSPORT_GLOBAL).toBe(PLUGIN_FRAME_TRANSPORT_GLOBAL);
  });
});

describe("panel shell", () => {
  it("puts the shell first in the head and sends a CSP without network", () => {
    const html = buildPluginGuestHtml("<!doctype html><html><head><script src=\"./a.js\"></script></head><body></body></html>");
    expect(html.indexOf("<script>(")).toBeLessThan(html.indexOf("./a.js"));
    expect(buildPluginGuestHtml("<p>x</p>")).toMatch(/^<!doctype html><head><script>/u);
    expect(PLUGIN_GUEST_CSP).toContain("connect-src 'self' data: blob:");
    expect(PLUGIN_GUEST_CSP).toContain("frame-src 'none'");
  });

  it("takes the transport away from page script and exposes a frozen moshi API", async () => {
    const html = buildPluginGuestHtml("<html><head></head></html>");
    const script = /<script>([\s\S]*?)<\/script>/u.exec(html)![1]!;
    const sent: any[] = [];
    let receive!: (message: unknown) => void;
    const window: Record<string, unknown> = {
      [PLUGIN_FRAME_TRANSPORT_GLOBAL]: { send: (message: unknown) => sent.push(message), subscribe: (fn: (message: unknown) => void) => { receive = fn; } },
    };
    runInNewContext(script, { window, console, Promise, Map, Set, Object, Error, JSON });
    expect(PLUGIN_FRAME_TRANSPORT_GLOBAL in window).toBe(false);
    expect(sent[0]).toMatchObject({ moshi: 1, kind: "evt", event: "ready" });
    const api = window.moshi as { plugin: { request(name: string, input?: unknown): Promise<unknown>; on(event: string, fn: (payload: unknown) => void): () => void } };
    expect(Object.isFrozen(api)).toBe(true);
    const answer = api.plugin.request("recent", { days: 7 });
    expect(sent[1]).toMatchObject({ kind: "req", method: "plugin.request", params: { name: "recent", input: { days: 7 } } });
    receive({ moshi: 1, kind: "res", id: sent[1].id, result: ["a"] });
    await expect(answer).resolves.toEqual(["a"]);
    const failing = api.plugin.request("x");
    receive({ moshi: 1, kind: "res", id: sent[2].id, error: { code: "too_large", message: "big" } });
    await expect(failing).rejects.toMatchObject({ code: "too_large", message: "big" });
    const seen: unknown[] = [];
    const off = api.plugin.on("pending", (payload) => seen.push(payload));
    receive({ moshi: 1, kind: "evt", event: "plugin.push", payload: { event: "pending", payload: 3 } });
    off();
    receive({ moshi: 1, kind: "evt", event: "plugin.push", payload: { event: "pending", payload: 4 } });
    expect(seen).toEqual([3]);
  });
});

it("exposes only a read-only language query and host language notifications", async () => {
  const script = /<script>([\s\S]*?)<\/script>/u.exec(buildPluginGuestHtml("<head></head>"))![1];
  const sent: any[] = [];
  let receive!: (message: unknown) => void;
  const window: any = { [PLUGIN_FRAME_TRANSPORT_GLOBAL]: { send: (value: unknown) => sent.push(value), subscribe: (fn: typeof receive) => { receive = fn; } } };
  runInNewContext(script, { window, console, Promise, Map, Set, Object, Error, JSON });
  const language = window.moshi.shell.getLanguage();
  expect(sent.at(-1)).toMatchObject({ method: "shell.getLanguage" });
  receive({ moshi: 1, kind: "res", id: sent.at(-1).id, result: "en" });
  await expect(language).resolves.toBe("en");
  const listener = vi.fn();
  const off = window.moshi.shell.onLanguageChanged(listener);
  receive({ moshi: 1, kind: "evt", event: "shell.language", payload: "zh-CN" });
  receive({ moshi: 1, kind: "evt", event: "shell.language", payload: "invalid" });
  expect(listener).toHaveBeenCalledExactlyOnceWith("zh-CN");
  off();
  receive({ moshi: 1, kind: "evt", event: "shell.language", payload: "en" });
  expect(listener).toHaveBeenCalledTimes(1);
  expect(window.moshi.shell.setLanguage).toBeUndefined();
  expect(Object.isFrozen(window.moshi.shell)).toBe(true);
});

type InstallShell = (transport: string, protocol: number, push: string, ready: string, language: string) => void;
type ShellWindow = {
  moshi?: {
    plugin: {
      request(name: string, input?: unknown, options?: { timeoutMs: number }): Promise<unknown>;
      on(event: string, listener: (value: unknown) => void): () => void;
    };
    shell: {
      getLanguage(): Promise<unknown>;
      onLanguageChanged(listener: (value: unknown) => void): () => void;
      openExternal(url: string): Promise<unknown>;
      openSettings(target: string): Promise<unknown>;
    };
  };
};

function installInPage(page: ShellWindow): void {
  // Capture the original initializer when the HTML builder serializes it. The VM tests
  // above also exercise the generated HTML, whose dynamically compiled code has no source map.
  const originalToString = Function.prototype.toString;
  let install: InstallShell | undefined;
  const serialize = vi.spyOn(Function.prototype, "toString").mockImplementationOnce(function (this: InstallShell) {
    install = this;
    return originalToString.call(this);
  });
  try {
    expect(buildPluginGuestHtml('<html lang="en"><body>Panel</body></html>')).toMatch(/<html lang="en"><head><script>/u);
  } finally {
    serialize.mockRestore();
  }
  if (!install) throw new Error("Panel HTML did not serialize a shell initializer");
  vi.stubGlobal("window", page);
  try {
    install(PLUGIN_FRAME_TRANSPORT_GLOBAL, PLUGIN_PROTOCOL_VERSION, FRAME_EVENTS.push, FRAME_EVENTS.ready, FRAME_EVENTS.language);
  } finally {
    vi.unstubAllGlobals();
  }
}

it("does not install an API when the preload has no transport", () => {
  const page = {};
  installInPage(page);
  expect(page).not.toHaveProperty("moshi");
});

it("exposes settings navigation on the frozen shell and forwards the host's decision", async () => {
  const sent = vi.fn();
  const subscribe = vi.fn<(receive: (message: unknown) => void) => void>();
  const page = { [PLUGIN_FRAME_TRANSPORT_GLOBAL]: { send: sent, subscribe } } as ShellWindow;
  installInPage(page);
  const shell = page.moshi!.shell;
  const receive = subscribe.mock.calls[0][0];
  expect(Object.isFrozen(shell)).toBe(true);
  const opened = shell.openSettings("knowledge");
  expect(sent).toHaveBeenLastCalledWith({ moshi: 1, kind: "req", id: 1, method: "shell.openSettings", params: { target: "knowledge" } });
  receive({ moshi: 1, kind: "res", id: 1 });
  await expect(opened).resolves.toBeUndefined();
  const refused = shell.openSettings("agents");
  receive({ moshi: 1, kind: "res", id: 2, error: { code: "not_permitted", message: "no gesture" } });
  await expect(refused).rejects.toMatchObject({ code: "not_permitted" });
});

it("correlates requests and isolates listeners on the actual guest initializer", async () => {
  const sent = vi.fn();
  const subscribe = vi.fn<(receive: (message: unknown) => void) => void>();
  const page = { [PLUGIN_FRAME_TRANSPORT_GLOBAL]: { send: sent, subscribe } } as ShellWindow;
  installInPage(page);
  const api = page.moshi!;
  const receive = subscribe.mock.calls[0][0];
  expect(Object.getOwnPropertyDescriptor(page, "moshi")).toMatchObject({ writable: false, configurable: false });
  expect(page).not.toHaveProperty(PLUGIN_FRAME_TRANSPORT_GLOBAL);
  expect(sent).toHaveBeenCalledExactlyOnceWith({ moshi: 1, kind: "evt", event: "ready", payload: { protocol: 1 } });
  const data = api.plugin.request("recent", { days: 7 }, { timeoutMs: 1200 });
  const external = api.shell.openExternal("https://example.test/guide");
  const language = api.shell.getLanguage();
  expect(sent.mock.calls.slice(1).map(([message]) => message)).toEqual([
    { moshi: 1, kind: "req", id: 1, method: "plugin.request", params: { name: "recent", input: { days: 7 }, timeoutMs: 1200 } },
    { moshi: 1, kind: "req", id: 2, method: "shell.openExternal", params: { url: "https://example.test/guide" } },
    { moshi: 1, kind: "req", id: 3, method: "shell.getLanguage", params: undefined },
  ]);
  receive(null);
  receive({ moshi: 2, kind: "res", id: 1, result: "wrong version" });
  receive({ moshi: 1, kind: "res", id: "1", result: "wrong ID type" });
  receive({ moshi: 1, kind: "res", id: 90, result: "unmatched ID" });
  receive({ moshi: 1, kind: "res", id: 3, result: "en" });
  receive({ moshi: 1, kind: "res", id: 2, error: {} });
  receive({ moshi: 1, kind: "res", id: 1, result: ["panel"] });
  await expect(data).resolves.toEqual(["panel"]);
  await expect(external).rejects.toMatchObject({ code: "action_failed", message: "failed" });
  await expect(language).resolves.toBe("en");

  const failure = new Error("panel listener failed");
  const broken = () => { throw failure; };
  const push = vi.fn();
  const updateLanguage = vi.fn();
  const removeBrokenPush = api.plugin.on("recent", broken);
  api.plugin.on("recent", push);
  const removeBrokenLanguage = api.shell.onLanguageChanged(broken);
  api.shell.onLanguageChanged(updateLanguage);
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    receive({ moshi: 1, kind: "evt", event: "plugin.push" });
    receive({ moshi: 1, kind: "evt", event: "plugin.push", payload: { event: "other" } });
    receive({ moshi: 1, kind: "evt", event: "plugin.push", payload: { event: "recent", payload: 5 } });
    receive({ moshi: 1, kind: "evt", event: "shell.language", payload: "zh-CN" });
    removeBrokenPush();
    removeBrokenLanguage();
    receive({ moshi: 1, kind: "evt", event: "plugin.push", payload: { event: "recent", payload: 6 } });
    receive({ moshi: 1, kind: "evt", event: "shell.language", payload: "en" });
    expect(push.mock.calls).toEqual([[5], [6]]);
    expect(updateLanguage.mock.calls).toEqual([["zh-CN"], ["en"]]);
    expect(log.mock.calls).toEqual([[failure], [failure]]);
  } finally {
    log.mockRestore();
  }
});
