import { commandNotifyChoices } from "../display-settings";
import type { DisplayPageProps } from "./display-page-props";

const copy = {
  "zh-CN": {
    terminalCommandNotify: "长命令跑完提醒",
    terminalCommandNotifyHint: "终端不在前台时，跑了这么久的命令结束后弹通知，带退出码。只对 ELO 新开的 shell 有效。",
    terminalCommandNotifyOff: "不提醒",
    seconds: (value: number) => value >= 60 ? `${value / 60} 分钟` : `${value} 秒`,
    terminalBellNotify: "响铃时也弹通知",
    terminalBellNotifyHint: "终端不在前台时，程序响铃会在侧栏标出；打开这项还会弹通知。",
    agentSessionNotify: "Agent 完成或等你确认时通知",
    agentSessionNotifyHint: "Agent 完成一轮、请求批准或等你回答时提醒。正在看的终端不提醒；Bot 接管的会话由 Bot 提醒。点通知打开会话。",
    sessionDoneNotify: "会话停下来时提醒",
    sessionDoneNotifyHint: "没有 Agent 钩子的 tmux 会话里有了输出、随后安静下来时，提示「Session 已完成」。点通知打开那个会话。",
    dockBadge: "程序坞图标显示待处理数",
    dockBadgeHint: "默认关闭。开启后，和侧栏铃铛上的数字一样：等你处理的，加上没看过的完成、响过铃的会话。",
    sessionNotices: "会话通知",
    terminalReminders: "终端提醒",
    alwaysSent: "总会发的通知",
    alwaysSentHint: "这些通知没有开关；macOS「系统设置 › 通知」里可以整体关掉 ELO 的通知。",
    always: [
      ["Bot 任务需要你时", "方案等你确认、Agent 请求批准或等你选择、Bot 需要你决定、群聊预算用完时。点通知打开那个对话。"],
      ["插件的通知", "有通知权限的插件（例如知识库）在有事要你看时发。"],
    ] as const,
    phonePush: "推到手机",
    phonePushHint: "iPhone 锁屏上的会话状态和推送，在 iPhone 的 ELO 里按会话打开。",
  },
  en: {
    terminalCommandNotify: "Notify when a long command ends",
    terminalCommandNotifyHint: "When the terminal is not in front, a command that ran this long sends a notification with its exit code when it ends. Shells ELO starts only.",
    terminalCommandNotifyOff: "Never",
    seconds: (value: number) => value >= 60 ? `${value / 60} min` : `${value} s`,
    terminalBellNotify: "Notify on the bell too",
    terminalBellNotifyHint: "A bell in a terminal not in front is marked in the sidebar; this also sends a notification.",
    agentSessionNotify: "Notify when an Agent finishes or needs you",
    agentSessionNotifyHint: "Notify when an Agent finishes a turn, requests approval or waits for an answer. Visible terminals stay quiet; a supervising Bot sends its own notifications. Click to open the session.",
    sessionDoneNotify: "Notify when a session stops",
    sessionDoneNotifyHint: "A tmux session without Agent hooks printed output and then went quiet: “Session completed”. Clicking opens that session.",
    dockBadge: "Show the count on the Dock icon",
    dockBadgeHint: "Off by default. When enabled, the same number as the sidebar's bell: what waits for you, plus sessions finished unseen or ringing.",
    sessionNotices: "Session notifications",
    terminalReminders: "Terminal reminders",
    alwaysSent: "Always sent",
    alwaysSentHint: "These have no switch; macOS System Settings › Notifications can turn off all of ELO's notifications.",
    always: [
      ["When a Bot task needs you", "A plan to confirm, an Agent asking for approval or a choice, a Bot needing your decision, a group budget used up. Clicking opens that conversation."],
      ["Plugin notifications", "Plugins allowed to notify (the knowledge base, for one) send them when something needs a look."],
    ] as const,
    phonePush: "Pushed to the phone",
    phonePushHint: "Lock-screen session status and pushes are turned on per session in ELO on the iPhone.",
  },
} as const;

export function NotificationsPage({ language, value, onChange }: DisplayPageProps): React.JSX.Element {
  const t = copy[language];
  return (
    <>
      <h3 className="settings-section-title">{t.terminalReminders}</h3>
      <div className="settings-box">
        <label className="settings-row">
          <span><strong>{t.terminalCommandNotify}</strong><small>{t.terminalCommandNotifyHint}</small></span>
          <select
            aria-label={t.terminalCommandNotify}
            value={value.terminalCommandNotifySeconds}
            onChange={(event) => onChange({ ...value, terminalCommandNotifySeconds: Number(event.currentTarget.value) })}
          >
            {commandNotifyChoices.map((seconds) => (
              <option key={seconds} value={seconds}>{seconds === 0 ? t.terminalCommandNotifyOff : t.seconds(seconds)}</option>
            ))}
          </select>
        </label>
        <label className="settings-row settings-row--switch">
          <span><strong>{t.terminalBellNotify}</strong><small>{t.terminalBellNotifyHint}</small></span>
          <input
            type="checkbox"
            role="switch"
            aria-label={t.terminalBellNotify}
            checked={value.terminalBellNotify}
            onChange={(event) => onChange({ ...value, terminalBellNotify: event.currentTarget.checked })}
          />
        </label>
      </div>

      <h3 className="settings-section-title">{t.sessionNotices}</h3>
      <div className="settings-box">
        <label className="settings-row settings-row--switch">
          <span><strong>{t.agentSessionNotify}</strong><small>{t.agentSessionNotifyHint}</small></span>
          <input
            type="checkbox"
            role="switch"
            aria-label={t.agentSessionNotify}
            checked={value.agentSessionNotify}
            onChange={(event) => onChange({ ...value, agentSessionNotify: event.currentTarget.checked })}
          />
        </label>
        <label className="settings-row settings-row--switch">
          <span><strong>{t.sessionDoneNotify}</strong><small>{t.sessionDoneNotifyHint}</small></span>
          <input
            type="checkbox"
            role="switch"
            aria-label={t.sessionDoneNotify}
            checked={value.sessionDoneNotify}
            onChange={(event) => onChange({ ...value, sessionDoneNotify: event.currentTarget.checked })}
          />
        </label>
        <label className="settings-row settings-row--switch">
          <span><strong>{t.dockBadge}</strong><small>{t.dockBadgeHint}</small></span>
          <input
            type="checkbox"
            role="switch"
            aria-label={t.dockBadge}
            checked={value.dockBadge}
            onChange={(event) => onChange({ ...value, dockBadge: event.currentTarget.checked })}
          />
        </label>
      </div>

      <h3 className="settings-section-title">{t.alwaysSent}</h3>
      <p className="settings-hint">{t.alwaysSentHint}</p>
      <div className="settings-box">
        {t.always.map(([title, detail]) => (
          <div key={title} className="settings-row">
            <span><strong>{title}</strong><small>{detail}</small></span>
          </div>
        ))}
        <div className="settings-row">
          <span><strong>{t.phonePush}</strong><small>{t.phonePushHint}</small></span>
        </div>
      </div>
    </>
  );
}
