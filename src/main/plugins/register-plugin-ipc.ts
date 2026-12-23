import { ipcMain, type IpcMainInvokeEvent, type WebContents } from "electron";
import { z } from "zod";
import { pluginInstallChannels, type PluginInstallResult } from "../../shared/custom-agents";
import { PLUGIN_CAPABILITY_KINDS } from "../../shared/plugins/plugin-capabilities";
import { pluginChannels, type PluginPanelEntry } from "../../shared/plugins/plugin-ipc";
import { pluginFrameUrl } from "../../shared/plugins/plugin-frames";
import type { PluginFrameHost } from "./plugin-frame-host";
import { installThirdPartyPlugin, previewPluginInstall, uninstallThirdPartyPlugin } from "./plugin-installer";
import type { PluginService } from "./plugin-service";

const text = (value: unknown, label: string, max = 200): string => {
  if (typeof value !== "string" || !value || value.length > max) throw new Error(`${label}无效`);
  return value;
};
const input = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null ? value as Record<string, unknown> : {});
const sourcePath = z.string().min(1).max(4096);
const pluginId = z.string().min(1).max(129);
const previewRequest = z.union([sourcePath, z.strictObject({ sourcePath }).transform((request) => request.sourcePath)]);
const installRequest = z.strictObject({ sourcePath, approvedCapabilities: z.array(z.enum(PLUGIN_CAPABILITY_KINDS)).max(PLUGIN_CAPABILITY_KINDS.length) });
const uninstallRequest = z.union([pluginId, z.strictObject({ pluginId }).transform((request) => request.pluginId)]);

/**
 * The plugin channels of Moshi's window (设置 → 插件, the sidebar entry, panels). Only Moshi's own
 * window may call them; a panel guest never reaches main directly, its messages come through the
 * window that embeds it, and the token issued here decides which plugin a call speaks for.
 */
export function registerPluginIpc(
  service: PluginService,
  frames: PluginFrameHost,
  trustedSender: (event: IpcMainInvokeEvent) => boolean,
  installer?: { targetRoot: string; onPluginsChanged?: () => Promise<void> | void },
): () => void {
  const handlers: Record<string, (event: IpcMainInvokeEvent, value: unknown) => unknown> = {
    [pluginChannels.list]: () => service.list(),
    [pluginChannels.setEnabled]: (_event, value) => {
      const { key, enabled } = input(value);
      if (typeof enabled !== "boolean") throw new Error("无效的请求");
      return service.setEnabled(text(key, "插件"), enabled);
    },
    [pluginChannels.resetWorker]: (_event, value) => service.resetWorker(text(input(value).key, "插件")),
    [pluginChannels.saveSettings]: (_event, value) => service.saveSettings(text(input(value).key, "插件"), input(value).values),
    [pluginChannels.invokeCommand]: (_event, value) => service.invokeCommand(text(input(value).key, "插件"), text(input(value).commandId, "命令", 128)),
    [pluginChannels.runSchedule]: async (_event, value) => {
      await service.scheduler.runNow(text(input(value).key, "插件"), text(input(value).scheduleId, "定时任务", 128));
      return service.list();
    },
    [pluginChannels.panelOpen]: async (event, value): Promise<PluginPanelEntry> => {
      const key = text(input(value).key, "插件");
      const panelId = text(input(value).panelId, "面板", 64);
      const { entry } = service.panelEntry(key, panelId);
      // The partition's session is locked down before the guest may attach.
      const { frameKey, partition } = await frames.prepare(key);
      return { token: service.openPanel(key, panelId, event.sender.id), partition, url: pluginFrameUrl(frameKey, entry) };
    },
    [pluginChannels.panelCall]: (event, value) => {
      const call = input(value);
      const gesture = typeof call.gesture === "number" && Number.isSafeInteger(call.gesture) && call.gesture >= 0 ? call.gesture : 0;
      return service.panelCall(text(call.token, "面板令牌"), text(call.method, "方法", 128), call.params, gesture, event.sender.id);
    },
    [pluginChannels.panelClose]: (_event, value) => { service.closePanel(text(input(value).token, "面板令牌")); },
  };
  if (installer) {
    const { targetRoot } = installer;
    const onPluginsChanged = installer.onPluginsChanged ?? (() => service.refreshThirdPartyPlugins());
    let mutations: Promise<unknown> = Promise.resolve();
    const mutate = (operation: () => Promise<PluginInstallResult>): Promise<PluginInstallResult> => {
      const next = mutations.then(async () => {
        const result = await operation();
        if (result.ok) await onPluginsChanged();
        return result;
      });
      mutations = next.catch(() => undefined);
      return next;
    };
    const previews = new WeakMap<WebContents, { sourcePath: string; digest?: string }>();
    handlers[pluginInstallChannels.preview] = (event, value) => {
      const parsed = previewRequest.safeParse(value);
      if (!parsed.success) return { ok: false, error: "Invalid plugin preview request" };
      const preview: { sourcePath: string; digest?: string } = { sourcePath: parsed.data };
      previews.set(event.sender, preview);
      return previewPluginInstall(parsed.data, (digest) => { preview.digest = digest; });
    };
    handlers[pluginInstallChannels.install] = (event, value) => {
      const parsed = installRequest.safeParse(value);
      if (!parsed.success) return { ok: false, error: "Invalid plugin install request" };
      const preview = previews.get(event.sender);
      if (!preview?.digest || preview.sourcePath !== parsed.data.sourcePath) {
        return { ok: false, error: "Preview the plugin before installing it" };
      }
      // The renderer approves capability kinds. Bind them to the manifest whose scopes it showed.
      const expectedManifestDigest = preview.digest;
      return mutate(() => installThirdPartyPlugin({ ...parsed.data, targetRoot, expectedManifestDigest }));
    };
    handlers[pluginInstallChannels.uninstall] = (_event, value) => {
      const parsed = uninstallRequest.safeParse(value);
      return parsed.success ? mutate(() => uninstallThirdPartyPlugin({ pluginId: parsed.data, targetRoot })) : { ok: false, error: "Invalid plugin uninstall request" };
    };
  }
  const installChannels = new Set<string>(Object.values(pluginInstallChannels));
  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, (event, value, ...extra: unknown[]) => {
      const isInstallChannel = installChannels.has(channel);
      if (!trustedSender(event) || (isInstallChannel && (!event.senderFrame || event.senderFrame !== event.sender.mainFrame))) {
        throw new Error("Untrusted IPC request");
      }
      if (isInstallChannel && extra.length) return { ok: false, error: "Invalid plugin installation request" };
      return handler(event, value);
    });
  }
  return () => { for (const channel of Object.keys(handlers)) ipcMain.removeHandler(channel); };
}
