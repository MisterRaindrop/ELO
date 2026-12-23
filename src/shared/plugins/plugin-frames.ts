/*
 * From Orca (https://github.com/stablyai/orca) 0f25432f, src/shared/plugins/frames/plugin-frame-guest.ts,
 * plugin-frame-bridge.ts and plugin-panel-message-budget.ts: a panel runs as a `<webview>` guest,
 * one partition per plugin, served from `moshi-plugin://<frameKey>/<path>`; its messages to the
 * Hub are bounded in size and rate on the host side.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */

export const PLUGIN_FRAME_SCHEME = "moshi-plugin";
export const PLUGIN_FRAME_PARTITION_PREFIX = "persist:moshi-plugin-";
/** `sendToHost` / `webview.send` channel carrying the `{moshi:1, …}` envelopes. */
export const PLUGIN_FRAME_IPC_CHANNEL = "moshi-plugin-frame";
/** One-shot main-world handoff from the guest preload to the shell Moshi injects into panel HTML. */
export const PLUGIN_FRAME_TRANSPORT_GLOBAL = "__moshiPluginFrameTransport";
/** Frame events private to the shell: `ready` (frame → host), `plugin.push` (host → frame). */
export const FRAME_EVENTS = { ready: "ready", push: "plugin.push", language: "shell.language" } as const;

/** Per-plugin budget for what panels send to the Hub (Orca's PANEL_MESSAGE_*). */
export const PANEL_MESSAGE_MAX_BYTES = 64 * 1024;
export const PANEL_MESSAGE_RATE_LIMIT = { maxMessages: 120, perMs: 10_000 };

const FRAME_KEY_PATTERN = /^[0-9a-f]{16}$/u;

export function isPluginFrameKey(value: string): boolean {
  return FRAME_KEY_PATTERN.test(value);
}

export function pluginFramePartition(frameKey: string): string {
  return `${PLUGIN_FRAME_PARTITION_PREFIX}${frameKey}`;
}

/** The frame key of a `moshi-plugin-` partition, or null for any other partition. */
export function readPluginFramePartitionKey(partition: string): string | null {
  if (!partition.startsWith(PLUGIN_FRAME_PARTITION_PREFIX)) return null;
  const key = partition.slice(PLUGIN_FRAME_PARTITION_PREFIX.length);
  return isPluginFrameKey(key) ? key : null;
}

export function pluginFrameOrigin(frameKey: string): string {
  return `${PLUGIN_FRAME_SCHEME}://${frameKey}`;
}

/** `relativePath` is a manifest path inside the plugin root (`/` separated). */
export function pluginFrameUrl(frameKey: string, relativePath: string): string {
  const segments = relativePath.split("/").filter((segment) => segment.length > 0 && segment !== ".").map(encodeURIComponent);
  return `${pluginFrameOrigin(frameKey)}/${segments.join("/")}`;
}

/** The decoded path of a frame URL inside the plugin root, or null when it could name anything else. */
export function parsePluginFrameUrl(url: string): { frameKey: string; segments: string[] } | null {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return null; }
  if (parsed.protocol !== `${PLUGIN_FRAME_SCHEME}:` || !isPluginFrameKey(parsed.hostname) || parsed.username || parsed.password || parsed.port) return null;
  const segments: string[] = [];
  for (const encoded of parsed.pathname.split("/").slice(1)) {
    let segment: string;
    try { segment = decodeURIComponent(encoded); } catch { return null; }
    // Decoded checks: `%2F` or `%5C` must not smuggle a separator into one segment.
    if (!segment || segment === "." || segment === ".." || /[\\/\0:]/u.test(segment) || /[. ]$/u.test(segment) || segment.startsWith(".")) return null;
    segments.push(segment);
  }
  return segments.length ? { frameKey: parsed.hostname, segments } : null;
}

/** True when `url` is a document or resource of exactly this plugin's frame origin. */
export function isPluginFrameOriginUrl(url: string, frameKey: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === `${PLUGIN_FRAME_SCHEME}:` && parsed.hostname === frameKey;
  } catch {
    return false;
  }
}

/** The session is the network boundary: only the plugin's own origin and in-memory URLs load. */
export function isAllowedPluginFrameRequestUrl(url: string, frameKey: string): boolean {
  return url.startsWith(`${pluginFrameOrigin(frameKey)}/`) || url.startsWith("data:") || url.startsWith("blob:") || url.startsWith("devtools:");
}

/** Top-level documents stay on the plugin's origin; subframes may also be inert `about:` documents. */
export function isAllowedPluginFrameNavigation(url: string, frameKey: string, isMainFrame: boolean): boolean {
  if (isPluginFrameOriginUrl(url, frameKey)) return true;
  return !isMainFrame && (url === "about:blank" || url === "about:srcdoc");
}

export interface PanelMessageBudget {
  /** Null when the message may proceed, else why not. */
  admit(now: number, messageBytes: number): "oversized" | "rate_limited" | null;
  retryAfterMs(now: number): number;
}

export function createPanelMessageBudget(limits: { maxBytes?: number; maxMessages?: number; perMs?: number } = {}): PanelMessageBudget {
  const maxBytes = limits.maxBytes ?? PANEL_MESSAGE_MAX_BYTES;
  const maxMessages = limits.maxMessages ?? PANEL_MESSAGE_RATE_LIMIT.maxMessages;
  const perMs = limits.perMs ?? PANEL_MESSAGE_RATE_LIMIT.perMs;
  const timestamps: number[] = [];
  return {
    admit(now, messageBytes) {
      while (timestamps.length > 0 && timestamps[0]! <= now - perMs) timestamps.shift();
      // Oversized messages still spend rate budget, which bounds the cost of measuring them.
      if (timestamps.length >= maxMessages) return "rate_limited";
      timestamps.push(now);
      return messageBytes > maxBytes ? "oversized" : null;
    },
    retryAfterMs: (now) => Math.max(0, (timestamps[0] ?? now) + perMs - now),
  };
}

const textEncoder = new TextEncoder();

/** UTF-8 bytes of strings plus buffer bytes of a cloneable message; stops once over `stopAfter`. */
export function messageBytes(message: unknown, stopAfter: number, walk: { maxNodes: number; maxDepth: number } = { maxNodes: 10_000, maxDepth: 100 }): number {
  let total = 0;
  let nodes = 0;
  const seen = new WeakSet<object>();
  const stack: Array<{ value: unknown; depth: number }> = [{ value: message, depth: 0 }];
  for (let item = stack.pop(); item && total <= stopAfter; item = stack.pop()) {
    const { value, depth } = item;
    if (++nodes > walk.maxNodes || depth > walk.maxDepth) return stopAfter + 1;
    if (typeof value === "string") {
      total += value.length > stopAfter ? stopAfter + 1 : textEncoder.encode(value).byteLength;
    } else if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
      total += value.byteLength;
    } else if (typeof value === "function" || typeof value === "symbol") {
      return stopAfter + 1;
    } else if (typeof value === "object" && value !== null) {
      if (seen.has(value)) { total += 8; continue; }
      seen.add(value);
      if (Array.isArray(value)) {
        total += 8;
        for (const entry of value) stack.push({ value: entry, depth: depth + 1 });
      } else {
        for (const [key, entry] of Object.entries(value)) {
          total += key.length + 4;
          stack.push({ value: entry, depth: depth + 1 });
        }
      }
    } else {
      total += 8;
    }
  }
  return total;
}
