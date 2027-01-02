import type { DisplayPageProps } from "./display-page-props";

const copy = {
  "zh-CN": {
    deleteTitle: "删除确认",
    deleteSession: "删除会话前询问确认",
    deleteWorktree: "删除干净的工作树前询问确认",
    deleteHint: "关闭后会直接结束干净工作树内的会话并删除；有未提交改动、未推送提交或 Git 锁时始终询问确认。",
    revealTitle: "从别处打开时，在侧栏展开并定位",
    revealHint: "从看板、终端链接或通知打开时，展开那一组并滚动到它。关掉后侧栏保持不动，只在收起的组标题后面写上当前打开的是哪个。在侧栏里自己点不受影响。",
    revealSessions: "终端会话",
    revealSessionsHint: "例如从看板任务打开它关联的终端",
    revealBots: "Bot 对话",
    revealBotsHint: "例如从通知打开 Bot 对话",
    workbenchTitle: "工作台",
    docking: "工作台多方向停靠与窗口磁吸（旧版）",
    dockingHint: "默认固定在右侧。开启后可拖到四边或在窗口内浮动。磁吸设置在下次弹出 Code 窗口时生效。",
  },
  en: {
    deleteTitle: "Delete confirmations",
    deleteSession: "Ask before deleting a session",
    deleteWorktree: "Ask before deleting a clean worktree",
    deleteHint: "When off, clean unlocked worktrees end their sessions and delete immediately; uncommitted changes, unpushed commits or Git locks always prompt.",
    revealTitle: "Reveal in the sidebar when opened elsewhere",
    revealHint: "Opening from the board, a terminal link, or a notification expands that group and scrolls to it. When off, the sidebar stays as it is and a collapsed group's title names what is open. Clicking in the sidebar is not affected.",
    revealSessions: "Terminal sessions",
    revealSessionsHint: "For example, the terminal linked to a board task",
    revealBots: "Bot conversations",
    revealBotsHint: "For example, a Bot conversation opened from a notification",
    workbenchTitle: "Workbench",
    docking: "Multi-edge workbench docking & window snap (legacy)",
    dockingHint: "Fixed on the right by default. Enable to dock on any edge or float inside the window. Snapping changes apply the next time you pop out Code.",
  },
} as const;

export function SidebarPage({ language, value, onChange }: DisplayPageProps): React.JSX.Element {
  const t = copy[language];
  return (
    <>
      <h3 className="settings-section-title">{t.revealTitle}</h3>
      <p className="settings-hint">{t.revealHint}</p>
      <div className="settings-box">
        <label className="settings-row settings-row--switch">
          <span><strong>{t.revealSessions}</strong><small>{t.revealSessionsHint}</small></span>
          <input
            type="checkbox"
            role="switch"
            aria-label={t.revealSessions}
            checked={value.revealSessions}
            onChange={(event) => onChange({ ...value, revealSessions: event.target.checked })}
          />
        </label>
        <label className="settings-row settings-row--switch">
          <span><strong>{t.revealBots}</strong><small>{t.revealBotsHint}</small></span>
          <input
            type="checkbox"
            role="switch"
            aria-label={t.revealBots}
            checked={value.revealBots}
            onChange={(event) => onChange({ ...value, revealBots: event.target.checked })}
          />
        </label>
      </div>
      <h3 className="settings-section-title">{t.workbenchTitle}</h3>
      <div className="settings-box">
        <label className="settings-row settings-row--switch">
          <span><strong>{t.docking}</strong><small>{t.dockingHint}</small></span>
          <input
            type="checkbox"
            role="switch"
            aria-label={t.docking}
            checked={value.surfaceDockingEnabled}
            onChange={(event) => onChange({ ...value, surfaceDockingEnabled: event.target.checked })}
          />
        </label>
      </div>
      <h3 className="settings-section-title">{t.deleteTitle}</h3>
      <div className="settings-box">
        {(["confirmDeleteSession", "confirmDeleteWorktree"] as const).map((key) => (
          <label key={key} className="settings-row settings-row--switch">
            <span><strong>{key === "confirmDeleteSession" ? t.deleteSession : t.deleteWorktree}</strong>{key === "confirmDeleteWorktree" ? <small>{t.deleteHint}</small> : null}</span>
            <input type="checkbox" role="switch" aria-label={key === "confirmDeleteSession" ? t.deleteSession : t.deleteWorktree} checked={value[key]} onChange={(event) => onChange({ ...value, [key]: event.target.checked })} />
          </label>
        ))}
      </div>
    </>
  );
}
