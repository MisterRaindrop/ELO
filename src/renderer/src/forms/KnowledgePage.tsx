import type { HostSnapshot, Language } from "../../../shared/contracts";
import { localizePlugin } from "../../../shared/plugins/plugin-language";
import type { PluginSummary } from "../../../shared/plugins/plugin-ipc";
import { PluginsSettingsPage } from "../plugins/PluginsSettingsPage";

export const KNOWLEDGE_PLUGIN_ID = "knowledge";

/** 设置 › 知识库: the knowledge plugin's own card (on or off, settings, schedules) and a way into it. */
export function KnowledgePage({ language, plugins, hosts, onChange, onOpenPanel }: {
  language: Language;
  plugins: readonly PluginSummary[];
  hosts: readonly HostSnapshot[];
  onChange(plugins: PluginSummary[]): void;
  onOpenPanel?(pluginKey: string, panelId: string): void;
}): React.JSX.Element {
  const zh = language === "zh-CN";
  const plugin = plugins.find((candidate) => candidate.id === KNOWLEDGE_PLUGIN_ID);
  if (!plugin) return <p className="settings-hint">{zh ? "没有找到知识库插件。" : "The knowledge plugin is not installed."}</p>;
  const panel = localizePlugin(plugin, language).panels[0];
  const openable = Boolean(panel && onOpenPanel && plugin.enabled && !plugin.error);
  return (
    <>
      <div className="settings-box">
        <div className="settings-row">
          <span>
            <strong>{zh ? "打开知识库" : "Open the knowledge base"}</strong>
            <small>
              {openable
                ? zh ? "经验、工作总结、skill 和待审核的条目都在这里。" : "Experience, reports, skills and entries waiting for review."
                : zh ? "插件启用后才能打开。" : "Turn the plugin on to open it."}
            </small>
          </span>
          {plugin.badge > 0 ? <span className="settings-chip settings-chip--blue">{zh ? `${plugin.badge} 条待审核` : `${plugin.badge} to review`}</span> : null}
          <button type="button" className="settings-button" disabled={!openable} onClick={() => panel && onOpenPanel?.(plugin.key, panel.id)}>
            {panel?.title ?? (zh ? "知识库" : "Knowledge base")}
          </button>
        </div>
      </div>
      <PluginsSettingsPage language={language} plugins={[plugin]} hosts={hosts} onChange={onChange} singlePlugin />
    </>
  );
}
