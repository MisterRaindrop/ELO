import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { build } from "vite";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createGestureTracker, createGuestSendBudget, GUEST_IPC_CHANNEL, GUEST_TRANSPORT_GLOBAL, measureGuestMessageBytes } from "./plugin-frame-guest";

type Listener = (event: { isTrusted: boolean }) => void;

let source: string;

/** The preload as Electron runs it: CommonJS in a sandbox with only `require("electron")`. */
function runPreload(isMainFrame: boolean, contentType = "text/html") {
  const sendToHost = vi.fn();
  const ipcListeners: Array<(event: unknown, message: unknown) => void> = [];
  const domListeners = new Map<string, Listener>();
  const activation = { isActive: false };
  const pageWindow: Record<string, unknown> = { addEventListener: (name: string, listener: Listener) => domListeners.set(name, listener) };
  const module = { exports: {} };
  runInNewContext(source, {
    module, exports: module.exports, window: pageWindow, document: { contentType }, Object, ArrayBuffer, Array, Date, Number, String, TextEncoder, queueMicrotask,
    navigator: { userActivation: activation }, process: { isMainFrame, type: "renderer" },
    require: (name: string) => {
      expect(name).toBe("electron");
      return {
        ipcRenderer: { sendToHost, on: (channel: string, listener: (event: unknown, message: unknown) => void) => { expect(channel).toBe(GUEST_IPC_CHANNEL); ipcListeners.push(listener); } },
        contextBridge: { executeInMainWorld: (script: { func: (...args: unknown[]) => void; args: unknown[] }) => script.func(...script.args) },
      };
    },
  });
  const transport = (): { send(message: unknown): void; subscribe(receive: (message: unknown) => void): void } =>
    Object.getOwnPropertyDescriptor(pageWindow, GUEST_TRANSPORT_GLOBAL)?.value;
  const input = (event: { isTrusted: boolean }): void => {
    activation.isActive = activation.isActive || event.isTrusted;
    domListeners.get("pointerdown")?.(event);
  };
  return { sendToHost, ipcListeners, pageWindow, transport, input };
}

describe("plugin frame guest preload", () => {
  beforeAll(async () => {
    const bundle = await build({
      configFile: false,
      logLevel: "warn",
      build: {
        ssr: join(import.meta.dirname, "plugin-frame-guest.ts"),
        target: "node24",
        write: false,
        rolldownOptions: {
          external: ["electron"],
          output: { format: "cjs", codeSplitting: false },
        },
      },
    });
    if (!("output" in bundle)) throw new Error("Expected one preload bundle");
    expect(bundle.output).toHaveLength(1);
    source = bundle.output[0].code;
  });

  it("installs a transport only in the top HTML document", () => {
    expect(GUEST_TRANSPORT_GLOBAL in runPreload(false).pageWindow).toBe(false);
    expect(GUEST_TRANSPORT_GLOBAL in runPreload(true, "image/svg+xml").pageWindow).toBe(false);
    expect(GUEST_TRANSPORT_GLOBAL in runPreload(true).pageWindow).toBe(true);
  });

  it("relays to the embedding window with the latest real gesture, and delivers one subscriber's messages", () => {
    const guest = runPreload(true);
    const transport = guest.transport();
    transport.send({ moshi: 1, kind: "req", id: 1, method: "plugin.request", params: { name: "x" } });
    expect(guest.sendToHost).toHaveBeenLastCalledWith(GUEST_IPC_CHANNEL, expect.objectContaining({ id: 1 }), { gesture: 0 });
    guest.input({ isTrusted: false });
    guest.input({ isTrusted: true });
    transport.send({ moshi: 1, kind: "req", id: 2, method: "shell.openExternal", params: { url: "https://x" } });
    expect(guest.sendToHost).toHaveBeenLastCalledWith(GUEST_IPC_CHANNEL, expect.objectContaining({ id: 2 }), { gesture: 1 });
    const first: unknown[] = [];
    const second: unknown[] = [];
    transport.subscribe((message) => first.push(message));
    transport.subscribe((message) => second.push(message));
    guest.ipcListeners[0]!(undefined, { moshi: 1, kind: "res", id: 1, result: 2 });
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(0);
  });

  it("answers an oversized request itself instead of sending it", async () => {
    const guest = runPreload(true);
    const received: unknown[] = [];
    guest.transport().subscribe((message) => received.push(message));
    guest.transport().send({ moshi: 1, kind: "req", id: 9, method: "plugin.request", params: { input: "x".repeat(70 * 1024) } });
    await Promise.resolve();
    expect(guest.sendToHost).not.toHaveBeenCalled();
    expect(received).toEqual([{ moshi: 1, kind: "res", id: 9, error: { code: "too_large", message: "message too large", retryable: false } }]);
  });
});

describe("guest send budget", () => {
  it("measures UTF-8 like the host and refuses floods with a retry hint", () => {
    expect(measureGuestMessageBytes("é", 100)).toBe(2);
    let clock = 0;
    const admit = createGuestSendBudget(() => clock, { maxMessages: 2, maxBytes: 1_000_000, perMs: 100 });
    expect(admit({ a: 1 })).toBeNull();
    clock = 40;
    expect(admit({ a: 1 })).toBeNull();
    expect(admit({ a: 1 })).toEqual({ code: "rate_limited", retryAfterMs: 60 });
    clock = 100;
    expect(admit({ a: 1 })).toBeNull();
  });

  it("counts a gesture only for trusted input while activation lasts", () => {
    let clock = 0;
    const gestures = createGestureTracker(() => clock);
    gestures.note({ isTrusted: false });
    expect(gestures.current(true)).toBe(0);
    gestures.note({ isTrusted: true });
    expect(gestures.current(true)).toBe(1);
    expect(gestures.current(false)).toBe(0);
    clock = 6_000;
    expect(gestures.current(true)).toBe(0);
  });
});
