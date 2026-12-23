/*
 * From Orca (https://github.com/stablyai/orca) 0f25432f, src/preload/plugin-frame-guest.ts and
 * src/preload/plugins/frames/{plugin-frame-guest-transport,plugin-frame-guest-send-budget}.ts:
 * the sandboxed preload of a plugin panel guest. It hands the shell Moshi injects into the panel's
 * HTML a one-shot transport, enforces a size and rate budget in the isolated world (page script
 * cannot reset it), stamps each message with the latest real user gesture, and relays to the
 * embedding renderer with `sendToHost`. It never talks to the main process directly.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 *
 * Self-contained on purpose: a sandboxed preload cannot load shared chunks. The constants below are
 * pinned to src/shared/plugins/plugin-frames.ts by a test.
 */
import type { ContextBridge, IpcRenderer } from "electron";

export const GUEST_IPC_CHANNEL = "moshi-plugin-frame";
export const GUEST_TRANSPORT_GLOBAL = "__moshiPluginFrameTransport";
/** Shared lane: the host's 64 KiB panel message cap plus the envelope. */
export const GUEST_MAX_BYTES = 64 * 1024 + 1024;
export const GUEST_RATE = { maxMessages: 600, maxBytes: 16 * 1024 * 1024, perMs: 10_000 };
const GESTURE_LIFETIME_MS = 5_000;

const textEncoder = new TextEncoder();

/** UTF-8 bytes of strings plus buffer bytes; stops (returning more than `stopAfter`) once over. */
export function measureGuestMessageBytes(message: unknown, stopAfter: number): number {
  let total = 0;
  let nodes = 0;
  const stack: Array<{ value: unknown; depth: number }> = [{ value: message, depth: 0 }];
  for (let item = stack.pop(); item && total <= stopAfter; item = stack.pop()) {
    const { value, depth } = item;
    if (++nodes > 10_000 || depth > 100) return stopAfter + 1;
    if (typeof value === "string") total += value.length > stopAfter ? stopAfter + 1 : textEncoder.encode(value).byteLength;
    else if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) total += value.byteLength;
    else if (Array.isArray(value)) { total += 8; for (const entry of value) stack.push({ value: entry, depth: depth + 1 }); }
    else if (typeof value === "object" && value !== null) { for (const [key, entry] of Object.entries(value)) { total += key.length; stack.push({ value: entry, depth: depth + 1 }); } }
    else total += 8;
  }
  return total;
}

export type GuestSendRefusal = { code: "too_large" } | { code: "rate_limited"; retryAfterMs: number };

export function createGuestSendBudget(now: () => number = () => Date.now(), rate = GUEST_RATE): (message: unknown) => GuestSendRefusal | null {
  const sent: Array<{ at: number; bytes: number }> = [];
  let windowBytes = 0;
  return (message) => {
    const at = now();
    for (let oldest = sent[0]; oldest && oldest.at <= at - rate.perMs; oldest = sent[0]) {
      sent.shift();
      windowBytes -= oldest.bytes;
    }
    const bytes = measureGuestMessageBytes(message, GUEST_MAX_BYTES);
    if (bytes > GUEST_MAX_BYTES) return { code: "too_large" };
    if (sent.length >= rate.maxMessages || windowBytes + bytes > rate.maxBytes) {
      return { code: "rate_limited", retryAfterMs: Math.max(0, (sent[0]?.at ?? at) + rate.perMs - at) };
    }
    sent.push({ at, bytes });
    windowBytes += bytes;
    return null;
  };
}

/** Every trusted pointerdown or keydown is one gesture with its own serial; 0 once activation lapses. */
export function createGestureTracker(now: () => number = () => Date.now()) {
  let serial = 0;
  let at = Number.NEGATIVE_INFINITY;
  return {
    note(event: { isTrusted: boolean }): void {
      if (event.isTrusted) { serial += 1; at = now(); }
    },
    current(activationActive: boolean): number {
      return activationActive && now() - at < GESTURE_LIFETIME_MS ? serial : 0;
    },
  };
}

/** Runs serialized in the guest's main world: must not reference anything outside its body. */
export function installGuestTransport(name: string, send: (message: unknown) => void, subscribe: (receive: (message: unknown) => void) => void): void {
  let subscribed = false;
  const transport = Object.freeze({
    send: (message: unknown): void => send(message),
    subscribe: (receive: (message: unknown) => void): void => {
      if (subscribed || typeof receive !== "function") return;
      subscribed = true;
      subscribe(receive);
    },
  });
  Object.defineProperty(window, name, { value: transport, configurable: true, enumerable: false, writable: false });
}

function install(): void {
  // Raw require keeps the sandboxed preload standalone in the CJS build.
  const electron = require("electron") as { contextBridge: ContextBridge; ipcRenderer: Pick<IpcRenderer, "sendToHost" | "on"> };
  const { contextBridge, ipcRenderer } = electron;
  const admit = createGuestSendBudget();
  const gestures = createGestureTracker();
  let receiver: ((message: unknown) => void) | null = null;
  // Capture listeners in the isolated world see real input first; page script cannot forge isTrusted.
  window.addEventListener("pointerdown", (event) => gestures.note(event), true);
  window.addEventListener("keydown", (event) => gestures.note(event), true);
  const refuse = (message: unknown, refusal: GuestSendRefusal): void => {
    const id = typeof message === "object" && message !== null && (message as { kind?: unknown }).kind === "req" ? (message as { id?: unknown }).id : null;
    if (typeof id !== "number" || !receiver) return;
    const deliver = receiver;
    const error = {
      code: refusal.code, message: refusal.code === "too_large" ? "message too large" : "too many messages",
      retryable: refusal.code === "rate_limited", ...(refusal.code === "rate_limited" ? { retryAfterMs: refusal.retryAfterMs } : {}),
    };
    queueMicrotask(() => deliver({ moshi: 1, kind: "res", id, error }));
  };
  // Only HTML in the top frame: the shell that takes the transport is injected only into HTML Moshi serves.
  if (!process.isMainFrame || document.contentType !== "text/html") return;
  contextBridge.executeInMainWorld({
    func: installGuestTransport,
    args: [
      GUEST_TRANSPORT_GLOBAL,
      (message: unknown) => {
        const refusal = admit(message);
        if (refusal) { refuse(message, refusal); return; }
        ipcRenderer.sendToHost(GUEST_IPC_CHANNEL, message, { gesture: gestures.current(navigator.userActivation?.isActive === true) });
      },
      (receive: (message: unknown) => void) => {
        receiver = receive;
        ipcRenderer.on(GUEST_IPC_CHANNEL, (_event, message: unknown) => receive(message));
      },
    ],
  });
}

if (typeof window !== "undefined" && typeof process !== "undefined" && (process as { type?: string }).type === "renderer") install();
