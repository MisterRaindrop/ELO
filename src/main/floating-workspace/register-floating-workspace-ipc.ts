// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { ipcMain } from "electron";
import { floatingWorkspaceChannels as ch } from "../../shared/settings/floating-workspace-channels";
import type { FloatingTabKind } from "../../shared/floating-workspace";
import type { BrowserSessionRuntimeApi } from "../browser-cookies/contracts";
import type { FloatingBrowserHost, FloatingBrowserRect } from "./FloatingBrowserHost";
import type { FloatingTerminalRuntime } from "./FloatingTerminalRuntime";
import type { FloatingWorkspaceStore } from "./FloatingWorkspaceStore";

interface Dependencies {
  store: FloatingWorkspaceStore;
  runtime: FloatingTerminalRuntime;
  browser: FloatingBrowserHost;
  browserRuntime?: BrowserSessionRuntimeApi;
  trustedSender(event: Electron.IpcMainInvokeEvent): boolean;
}
export function registerFloatingWorkspaceIpc({ store, runtime, browser, browserRuntime, trustedSender }: Dependencies): () => void {
  const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" ? value as Record<string, unknown> : {};
  const text = (value: unknown): string => { if (typeof value !== "string") throw new Error("Invalid floating workspace input"); return value; };
  const connection = (input: Record<string, unknown>): string => { const id = text(input.connectionId); if (!runtime.owns(id)) throw new Error("Unknown floating connection"); return id; };
  const dimension = (value: unknown): number => typeof value === "number" && Number.isFinite(value) ? Math.max(1, Math.min(1000, Math.round(value))) : 80;
  const handlers: Record<string, (value: unknown) => unknown> = {
    [ch.get]: () => store.get(),
    [ch.settings]: (value) => store.updateSettings(value).then((snapshot) => { if (!snapshot.settings.enabled) browser.hide(); return snapshot; }),
    [ch.pickDirectory]: () => store.pickDirectory(),
    [ch.save]: (value) => store.saveWorkspace(value),
    [ch.create]: (value) => { const input = object(value); return store.createTab({ kind: input.kind as FloatingTabKind, agent: input.agent as "claude" | "codex" | undefined }); },
    [ch.close]: async (value) => {
      const id = text(object(value).id); const tab = (await store.get()).workspace.tabs.find((t) => t.id === id);
      if (tab?.kind === "terminal") await runtime.closeTab(id);
      browser.closeTab(id); return store.closeTab(id);
    },
    [ch.notes]: () => store.listNotes(),
    [ch.openNote]: (value) => store.openNote(text(object(value).id)),
    [ch.openDocument]: () => store.openDocument(),
    [ch.readNote]: (value) => store.readNote(text(object(value).id)),
    [ch.writeNote]: (value) => { const input = object(value); return store.writeNote(text(input.id), text(input.text)); },
    [ch.readAsset]: (value) => store.readDocumentAsset(text(object(value).path)),
    [ch.terminalOpen]: (value) => { const input = object(value); return runtime.open(text(input.id), dimension(input.columns), dimension(input.rows)); },
    [ch.terminalReady]: (value) => runtime.manager.ready(connection(object(value))),
    [ch.terminalWrite]: (value) => { const input = object(value); const data = text(input.data); if (data.length > 2_000_000) throw new Error("Floating input is too large"); runtime.manager.write(connection(input), data, { binary: input.binary === true }); },
    [ch.terminalResize]: (value) => { const input = object(value); runtime.manager.resize(connection(input), dimension(input.columns), dimension(input.rows)); },
    [ch.terminalDetach]: (value) => {
      const id = text(object(value).connectionId);
      if (runtime.owns(id)) runtime.detachConnection(id);
    },
    [ch.browserSync]: async (value) => {
      const snapshot = await store.get();
      const specs: FloatingBrowserRect[] = [];
      if (snapshot.settings.enabled) for (const raw of Array.isArray(value) ? value.slice(0, 96) : []) {
        const spec = object(raw); const tab = snapshot.workspace.tabs.find((t) => t.id === spec.id && t.kind === "browser");
        if (tab) specs.push({ id: tab.id, url: tab.url ?? "about:blank", bounds: spec.bounds as FloatingBrowserRect["bounds"] });
      }
      await browser.sync(specs);
    },
    [ch.browserAction]: async (value) => {
      const input = object(value); const id = text(input.id);
      if (!(await store.get()).workspace.tabs.some((t) => t.id === id && t.kind === "browser")) throw new Error("Unknown floating browser");
      const action = text(input.action);
      if (["navigate", "reload", "forward", "back"].includes(action)) browserRuntime?.offers.notifyDriverChanged(id, "user");
      return browser.action(id, action, typeof input.url === "string" ? input.url : undefined);
    },
  };
  // Separate registration, no commandRegistry: neither local files nor terminals reach the phone.
  for (const [channel, handler] of Object.entries(handlers)) ipcMain.handle(channel, (event, value) => {
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame || !trustedSender(event)) throw new Error("Untrusted floating workspace request");
    return handler(value);
  });
  return () => Object.keys(handlers).forEach((channel) => ipcMain.removeHandler(channel));
}
