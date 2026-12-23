import { useState } from "react";
import type { HostSnapshot, Language } from "../../../shared/contracts";
import { localizePlugin } from "../../../shared/plugins/plugin-language";
import type { PluginSummary } from "../../../shared/plugins/plugin-ipc";
import { keyLabel, readThreadPrefs, threadKeyNames, type ThreadShortcut } from "../bot/TaskThreads";
import type { DisplaySettings } from "../display-settings";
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

/** One shortcut: what it does and its keys. */
type Shortcut = readonly [string, string];

const shortcuts: Record<Language, ReadonlyArray<{ title: string; hint?: string; keys: readonly Shortcut[] }>> = {
  "zh-CN": [
    { title: "全局", keys: [["命令面板", "⌘K"], ["对话搜索", "⇧⌘F"], ["运行中心", "⌥⌘R"]] },
    { title: "终端分屏", hint: "焦点在终端里时", keys: [["左右拆分", "⌘D"], ["上下拆分", "⇧⌘D"], ["关闭分屏", "⌘W"], ["切换到旁边的分屏", "⌥⌘ + 方向键"], ["放大 / 还原分屏", "⇧⌘⏎"], ["在聊天和终端之间切换", "⇧⌘J"]] },
    { title: "菜单", keys: [["上一项 / 下一项", "↑ / ↓"], ["第一项 / 最后一项", "Home / End"], ["选中", "⏎ / 空格"], ["关闭", "Esc"]] },
    { title: "设置", keys: [["搜索设置", "⌘F"], ["返回应用", "Esc"]] },
  ],
  en: [
    { title: "Everywhere", keys: [["Command palette", "⌘K"], ["Session search", "⇧⌘F"], ["Runtime center", "⌥⌘R"]] },
    { title: "Terminal panes", hint: "With the focus in a terminal", keys: [["Split side by side", "⌘D"], ["Split top and bottom", "⇧⌘D"], ["Close pane", "⌘W"], ["Move to the next pane", "⌥⌘ + arrow"], ["Expand / restore pane", "⇧⌘⏎"], ["Switch between chat and terminal", "⇧⌘J"]] },
    { title: "Menus", keys: [["Previous / next item", "↑ / ↓"], ["First / last item", "Home / End"], ["Choose", "⏎ / Space"], ["Close", "Esc"]] },
    { title: "Settings", keys: [["Search settings", "⌘F"], ["Back to the app", "Esc"]] },
  ],
};

const threadKeyNamesEn: Record<ThreadShortcut, string> = {
  tasks: "Open linked tasks",
  next: "Next task",
  prev: "Previous task",
  accept: "Main action (allow, confirm, close)",
  revise: "Second action (deny, revise)",
};

/**
 * 设置 › 快捷键: the keys Moshi Hub answers to. Back / forward come first with the mouse and the
 * trackpad ways to do it (the trackpad swipe can be turned off). The task switcher's keys are the
 * user's, read from where it keeps them.
 */
export function ShortcutsPage({ language, value, onChange }: {
  language: Language;
  value?: Pick<DisplaySettings, "trackpadSwipeNavigation">;
  onChange?(next: Pick<DisplaySettings, "trackpadSwipeNavigation">): void;
}): React.JSX.Element {
  const zh = language === "zh-CN";
  const swipeLabel = zh ? "触控板两指左右滑动" : "Two-finger swipe on the trackpad";
  const [threadKeys] = useState(() => readThreadPrefs().keys);
  const groups = [
    ...shortcuts[language],
    {
      title: zh ? "Bot 对话里的任务切换" : "Task switcher in Bot conversations",
      hint: zh ? "在输入框外按；在对话的 ⌘ 菜单「任务切换设置」里改" : "Outside the text field; change them in the conversation's ⌘ menu, Task switcher settings",
      keys: (Object.keys(threadKeyNames) as ThreadShortcut[]).map((name): Shortcut => [zh ? threadKeyNames[name] : threadKeyNamesEn[name], zh ? keyLabel(threadKeys[name]) : keyLabel(threadKeys[name]).replace("空格", "Space")]),
    },
  ];
  return (
    <>
      <section className="settings-shortcuts" aria-label={zh ? "后退和前进" : "Back and forward"}>
        <h3 className="settings-section-title">{zh ? "后退和前进" : "Back and forward"}<small> · {zh ? "在终端、Bot 对话、看板之间来回" : "Between terminals, Bot conversations and the board"}</small></h3>
        <div className="settings-box">
          <div className="settings-row">
            <span><strong>{zh ? "键盘" : "Keyboard"}</strong></span>
            <kbd className="settings-kbd">⌘[ / ⌘]</kbd>
          </div>
          <div className="settings-row">
            <span><strong>{zh ? "鼠标侧键" : "Mouse side buttons"}</strong></span>
            <kbd className="settings-kbd">{zh ? "后退键 / 前进键" : "Back / Forward button"}</kbd>
          </div>
          <label className="settings-row settings-row--switch settings-shortcuts__switch">
            <span>
              <strong>{swipeLabel}</strong>
              <small>{zh ? "手指向右滑后退、向左滑前进，像 Safari。能左右滚动的地方先滚动。" : "Fingers right to go back, left to go forward, as in Safari. Anything that scrolls sideways scrolls first."}</small>
            </span>
            <input type="checkbox" role="switch" aria-label={swipeLabel} disabled={!onChange}
              checked={value?.trackpadSwipeNavigation !== false}
              onChange={(event) => onChange?.({ trackpadSwipeNavigation: event.target.checked })} />
          </label>
        </div>
      </section>
      {groups.map((group) => (
        <section key={group.title} className="settings-shortcuts" aria-label={group.title}>
          <h3 className="settings-section-title">{group.title}{group.hint ? <small> · {group.hint}</small> : null}</h3>
          <div className="settings-box">
            {group.keys.map(([action, keys]) => (
              <div key={action} className="settings-row">
                <span><strong>{action}</strong></span>
                <kbd className="settings-kbd">{keys}</kbd>
              </div>
            ))}
          </div>
        </section>
      ))}
    </>
  );
}
