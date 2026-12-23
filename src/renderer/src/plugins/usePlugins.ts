import type { Language } from "../../../shared/contracts";
import { localizePlugin } from "../../../shared/plugins/plugin-language";
import { useCallback, useEffect, useState } from "react";
import { pluginChannels, type PluginSummary } from "../../../shared/plugins/plugin-ipc";

/** The bundled plugins as main reports them, kept current by its change events. */
export function usePlugins(): { plugins: PluginSummary[]; refresh(): void; apply(next: unknown): void } {
  const [plugins, setPlugins] = useState<PluginSummary[]>([]);
  const accept = useCallback((next: unknown): void => { if (Array.isArray(next)) setPlugins(next as PluginSummary[]); }, []);
  const refresh = useCallback((): void => {
    if (!window.moshi) return;
    void Promise.resolve(window.moshi.invoke<PluginSummary[]>(pluginChannels.list)).then(accept).catch(() => undefined);
  }, [accept]);
  useEffect(() => {
    refresh();
    return window.moshi?.onPluginsChanged?.(accept);
  }, [accept, refresh]);
  return { plugins, refresh, apply: accept };
}

/** The global sidebar entries: one per panel of each enabled, runnable plugin. */
export function pluginSidebarEntries(plugins: readonly PluginSummary[], language: Language = "zh-CN"): Array<{ pluginKey: string; panelId: string; title: string; icon?: string; badge: number }> {
  return plugins.map((plugin) => localizePlugin(plugin, language)).filter((plugin) => plugin.enabled && !plugin.error)
    .flatMap((plugin) => plugin.panels.map((panel) => ({ pluginKey: plugin.key, panelId: panel.id, title: panel.title, ...(panel.icon ? { icon: panel.icon } : {}), badge: plugin.badge })));
}
