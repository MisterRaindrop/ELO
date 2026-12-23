/*
 * Follows Orca (https://github.com/stablyai/orca) 0f25432f, src/shared/plugins/frames/plugin-panel-shell.ts:
 * every HTML document served to a panel guest gets a CSP header and, first in its head, a shell
 * script that takes the preload's one-shot transport (deleting it before plugin code runs) and
 * exposes a frozen `window.moshi`. Cut to Moshi's panel API: plugin.request / plugin.on and
 * shell.openExternal / shell.openSettings.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */
import { FRAME_EVENTS, PLUGIN_FRAME_TRANSPORT_GLOBAL } from "../../shared/plugins/plugin-frames";
import type { PluginSettingsTarget } from "../../shared/plugins/plugin-host-methods";
import { PLUGIN_PROTOCOL_VERSION } from "../../shared/plugins/plugin-protocol";

/** CSP header for every response of a panel guest; the session, not CSP, denies the network. */
export const PLUGIN_GUEST_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; " +
  "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; " +
  "media-src 'self' data: blob:; connect-src 'self' data: blob:; worker-src 'self' blob:; " +
  "frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

/** Runs in the guest's main world before any plugin script. Must not reference anything outside itself. */
function frameShell(transportName: string, protocol: number, pushEvent: string, readyEvent: string, languageEvent: string): void {
  const holder = window as unknown as Record<string, unknown>;
  const transport = holder[transportName] as { send(message: unknown): void; subscribe(receive: (message: unknown) => void): void } | undefined;
  delete holder[transportName];
  if (!transport) return;
  let nextId = 1;
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  const languageListeners = new Set<(language: "zh-CN" | "en") => void>();
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  transport.subscribe((raw) => {
    const message = raw as { moshi?: unknown; kind?: unknown; id?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown }; event?: unknown; payload?: unknown } | null;
    if (!message || message.moshi !== protocol) return;
    if (message.kind === "res" && typeof message.id === "number") {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      if (message.error) entry.reject(Object.assign(new Error(String(message.error.message ?? "failed")), { code: String(message.error.code ?? "action_failed") }));
      else entry.resolve(message.result);
    } else if (message.kind === "evt" && message.event === languageEvent && (message.payload === "en" || message.payload === "zh-CN")) {
      for (const listener of [...languageListeners]) {
        try { listener(message.payload); } catch (error) { console.error(error); }
      }
    } else if (message.kind === "evt" && message.event === pushEvent) {
      const push = (message.payload ?? {}) as { event?: unknown; payload?: unknown };
      const set = typeof push.event === "string" ? listeners.get(push.event) : undefined;
      for (const listener of set ? [...set] : []) {
        try { listener(push.payload); } catch (error) { console.error(error); }
      }
    }
  });
  const call = (method: string, params: unknown): Promise<unknown> => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    transport.send({ moshi: protocol, kind: "req", id, method, params });
  });
  const api = Object.freeze({
    plugin: Object.freeze({
      /** Asks the plugin's worker (handlePanelRequest); input ≤ 64 KiB, answer ≤ 1 MiB. */
      request: (name: string, input?: unknown, options?: { timeoutMs?: number }) =>
        call("plugin.request", { name, ...(input === undefined ? {} : { input }), ...(options?.timeoutMs ? { timeoutMs: options.timeoutMs } : {}) }),
      /** Events the worker posts (`host.panels.post`); returns the unsubscribe. */
      on: (event: string, listener: (payload: unknown) => void): (() => void) => {
        let set = listeners.get(event);
        if (!set) { set = new Set(); listeners.set(event, set); }
        set.add(listener);
        return () => { set!.delete(listener); };
      },
    }),
    shell: Object.freeze({
      /** Read-only UI language, answered by the host without any plugin permission. */
      getLanguage: () => call("shell.getLanguage", undefined),
      onLanguageChanged: (listener: (language: "zh-CN" | "en") => void): (() => void) => {
        languageListeners.add(listener);
        return () => { languageListeners.delete(listener); };
      },
      /** http(s) only, and only right after the user clicked in the panel. */
      openExternal: (url: string) => call("shell.openExternal", { url }),
      /** Opens an allowed settings page after a user gesture. */
      openSettings: (target: PluginSettingsTarget) => call("shell.openSettings", { target }),
    }),
  });
  Object.defineProperty(window, "moshi", { value: api, writable: false, configurable: false, enumerable: true });
  transport.send({ moshi: protocol, kind: "evt", event: readyEvent, payload: { protocol } });
}

/** The panel's HTML with the shell first in its head. */
export function buildPluginGuestHtml(pluginHtml: string): string {
  const script = `<script>(${frameShell.toString()})(${JSON.stringify(PLUGIN_FRAME_TRANSPORT_GLOBAL)}, ${PLUGIN_PROTOCOL_VERSION}, ${JSON.stringify(FRAME_EVENTS.push)}, ${JSON.stringify(FRAME_EVENTS.ready)}, ${JSON.stringify(FRAME_EVENTS.language)});</script>`;
  const head = /<head(?:\s[^>]*)?>/iu.exec(pluginHtml);
  if (head) return pluginHtml.slice(0, head.index + head[0].length) + script + pluginHtml.slice(head.index + head[0].length);
  const html = /<html(?:\s[^>]*)?>/iu.exec(pluginHtml);
  if (html) return `${pluginHtml.slice(0, html.index + html[0].length)}<head>${script}</head>${pluginHtml.slice(html.index + html[0].length)}`;
  return `<!doctype html><head>${script}</head>${pluginHtml}`;
}
