import type { Language } from "../../../shared/contracts";
/*
 * The host side of a panel guest follows Orca (https://github.com/stablyai/orca) 0f25432f,
 * src/renderer/src/components/plugins/frames/{plugin-frame-element.tsx,use-plugin-frame-host.ts}:
 * the guest's `ipc-message` can only come from that guest, every envelope is re-validated and
 * budgeted here, and host calls go to main with the panel's token, never the guest's own claims.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */
import { useEffect, useRef, useState } from "react";
import { pluginChannels, type PluginPanelCallOutcome, type PluginPanelEntry } from "../../../shared/plugins/plugin-ipc";
import { createPanelMessageBudget, FRAME_EVENTS, messageBytes, PANEL_MESSAGE_MAX_BYTES, PLUGIN_FRAME_IPC_CHANNEL } from "../../../shared/plugins/plugin-frames";
import { PLUGIN_HOST_METHODS, type PluginSettingsTarget } from "../../../shared/plugins/plugin-host-methods";
import { pluginError, pluginEvent, pluginFailure, pluginOutcomeResponse, readPluginEnvelope } from "../../../shared/plugins/plugin-protocol";
import "./plugins.css";

/** The part of Electron's <webview> element used here (the renderer has no Electron types). */
interface WebviewElement extends HTMLElement {
  send(channel: string, ...args: unknown[]): void;
  reload(): void;
}

interface IpcMessageEvent extends Event {
  channel: string;
  args: unknown[];
}

export interface PluginPanelViewProps {
  language?: Language;
  pluginKey: string;
  panelId: string;
  title: string;
  onOpenSettings?(target: PluginSettingsTarget): void;
}

/** One plugin panel in Moshi's main area: an isolated guest that talks to its plugin through main. */
export function PluginPanelView({ pluginKey, panelId, title, language = "zh-CN", onOpenSettings }: PluginPanelViewProps): React.JSX.Element {
  const currentLanguage = useRef(language);
  currentLanguage.current = language;
  const openSettings = useRef(onOpenSettings);
  openSettings.current = onOpenSettings;
  const en = language === "en";
  const [entry, setEntry] = useState<PluginPanelEntry>();
  const [failure, setFailure] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const webview = useRef<WebviewElement | null>(null);

  useEffect(() => {
    if (loaded) {
      try { webview.current?.send(PLUGIN_FRAME_IPC_CHANNEL, pluginEvent(FRAME_EVENTS.language, language)); } catch { /* guest closed */ }
    }
  }, [language]);

  useEffect(() => {
    let cancelled = false;
    let token: string | undefined;
    setEntry(undefined);
    setFailure(undefined);
    setLoaded(false);
    void window.moshi.invoke<PluginPanelEntry>(pluginChannels.panelOpen, { key: pluginKey, panelId }).then((opened) => {
      token = opened.token;
      if (cancelled) void window.moshi.invoke(pluginChannels.panelClose, { token }).catch(() => undefined);
      else setEntry(opened);
    }, (reason: unknown) => {
      if (!cancelled) setFailure(reason instanceof Error ? reason.message : String(reason));
    });
    return () => {
      cancelled = true;
      if (token) void window.moshi.invoke(pluginChannels.panelClose, { token }).catch(() => undefined);
    };
  }, [pluginKey, panelId, attempt]);

  useEffect(() => {
    const element = webview.current;
    if (!element || !entry) return;
    const budget = createPanelMessageBudget();
    let ready = false;
    let active = true;
    const reply = (message: unknown): void => {
      try { element.send(PLUGIN_FRAME_IPC_CHANNEL, message); } catch { /* the guest is gone */ }
    };
    // A guest's ipc-message can only come from this element's guest: the element is the sender check.
    const onMessage = (event: Event): void => {
      const { channel, args } = event as IpcMessageEvent;
      if (channel !== PLUGIN_FRAME_IPC_CHANNEL) return;
      const raw = args[0];
      const meta = args[1] as { gesture?: unknown } | undefined;
      const refused = budget.admit(Date.now(), messageBytes(raw, PANEL_MESSAGE_MAX_BYTES));
      const message = readPluginEnvelope(raw);
      if (!message) return;
      if (refused) {
        if (message.kind === "req") reply(pluginFailure(message.id, pluginError(refused === "oversized" ? "too_large" : "rate_limited", refused === "oversized" ? "message too large" : "too many messages", refused === "rate_limited" ? budget.retryAfterMs(Date.now()) : undefined)));
        return;
      }
      if (message.kind === "evt" && message.event === FRAME_EVENTS.ready) { ready = true; setLoaded(true); return; }
      if (message.kind !== "req") return;
      if (message.method === "shell.getLanguage") {
        reply({ moshi: 1, kind: "res", id: message.id, result: currentLanguage.current });
        return;
      }
      const gesture = typeof meta?.gesture === "number" && Number.isSafeInteger(meta.gesture) ? meta.gesture : 0;
      let settingsTarget: PluginSettingsTarget | undefined;
      if (message.method === "shell.openSettings") {
        const params = PLUGIN_HOST_METHODS["shell.openSettings"].params.safeParse(message.params);
        if (!params.success) {
          reply(pluginFailure(message.id, pluginError("invalid_params", "invalid settings target")));
          return;
        }
        if (gesture <= 0 || !openSettings.current) {
          reply(pluginFailure(message.id, gesture <= 0
            ? pluginError("not_permitted", "opening settings requires a user gesture")
            : pluginError("unavailable", "settings navigation is unavailable")));
          return;
        }
        settingsTarget = params.data.target;
      }
      void window.moshi.invoke<PluginPanelCallOutcome>(pluginChannels.panelCall, { token: entry.token, method: message.method, params: message.params, gesture })
        .then((outcome) => {
          if (!active || webview.current !== element) return;
          if (outcome.ok && settingsTarget) openSettings.current?.(settingsTarget);
          reply(pluginOutcomeResponse(message.id, outcome));
        })
        .catch((reason: unknown) => {
          if (active) reply(pluginFailure(message.id, pluginError("unavailable", reason instanceof Error ? reason.message : String(reason))));
        });
    };
    const onFail = (event: Event): void => {
      const detail = event as Event & { errorDescription?: string; isMainFrame?: boolean; errorCode?: number };
      // -3 is an aborted load (a reload in between), not a failure.
      if (detail.isMainFrame === false || detail.errorCode === -3) return;
      setFailure(currentLanguage.current === "en" ? `Panel failed to load${detail.errorDescription ? `: ${detail.errorDescription}` : ""}` : `面板加载失败${detail.errorDescription ? `：${detail.errorDescription}` : ""}`);
    };
    const onGone = (): void => setFailure(currentLanguage.current === "en" ? "Panel stopped" : "面板已停止");
    element.addEventListener("ipc-message", onMessage);
    element.addEventListener("did-fail-load", onFail);
    element.addEventListener("render-process-gone", onGone);
    element.addEventListener("destroyed", onGone);
    const offPush = window.moshi.onPluginPanelPush?.((push) => {
      if (push.pluginKey !== pluginKey || !ready) return;
      reply(pluginEvent(FRAME_EVENTS.push, { event: push.event, payload: push.payload }));
    });
    return () => {
      active = false;
      element.removeEventListener("ipc-message", onMessage);
      element.removeEventListener("did-fail-load", onFail);
      element.removeEventListener("render-process-gone", onGone);
      element.removeEventListener("destroyed", onGone);
      offPush?.();
    };
  }, [entry, pluginKey]);

  return (
    <section className="plugin-panel" aria-label={title}>
      {failure ? (
        <div className="plugin-panel__state" role="alert">
          <strong>{title}</strong>
          <p>{failure}</p>
          <button type="button" className="settings-core__button" onClick={() => setAttempt((value) => value + 1)}>{en ? "Reload" : "重新加载"}</button>
        </div>
      ) : null}
      {!failure && !loaded ? <div className="plugin-panel__state plugin-panel__state--loading">{en ? `Opening ${title}…` : `正在打开${title}…`}</div> : null}
      {entry && !failure ? (
        // Main admits only this plugin's partition at its own origin and pins the guest's
        // preferences and preload; these attributes are requests, not authority. partition goes first.
        <webview
          key={entry.token}
          ref={(element) => { webview.current = element as unknown as WebviewElement | null; }}
          partition={entry.partition}
          src={entry.url}
          title={title}
          className={`plugin-panel__guest${loaded ? "" : " plugin-panel__guest--hidden"}`}
        />
      ) : null}
    </section>
  );
}
