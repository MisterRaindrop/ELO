import { useCallback, useEffect, useState } from "react";
import { botChannels } from "../../../shared/bot-contracts";
import type { BotClient } from "./bot-client";
import type { CoreSettingsPageProps } from "./core-settings-page-props";

type RuntimeSwitchSnapshot = Record<string, boolean>;
interface RuntimeDiagnosticsSnapshot {
  generatedAt?: string;
  runtimeOwners?: Array<{ profile_key?: string; owner_engine?: string; owner_epoch?: number }>;
  checkoutWriters?: unknown[];
  workspaceLeases?: unknown[];
  scheduleBreakers?: Array<{ id?: string; breaker_state?: string }>;
  recentLogs?: Array<{ timestamp?: string; level?: string; module?: string; message?: string }>;
}

const RUNTIME_SWITCH_ITEMS: ReadonlyArray<{ key: string; labelZh: string; labelEn: string; detailZh: string; detailEn: string }> = [
  { key: "bot.runtime.leases", labelZh: "工作区租约（Workspace Leases）", labelEn: "Workspace leases", detailZh: "为对话/任务持久化独立 worktree 租约与所有权标识", detailEn: "Persist worktree leases and ownership nonces for conversations and tasks" },
  { key: "bot.runtime.checkoutWriters", labelZh: "同仓写互斥锁（Checkout Writers）", labelEn: "Checkout writer mutex", detailZh: "防止多个 Agent/回合同时写入同一工作区目录", detailEn: "Prevent concurrent Agent turns from writing the same checkout" },
  { key: "bot.runtime.strictFifo", labelZh: "严格队头顺序（Strict FIFO）", labelEn: "Strict FIFO queue", detailZh: "未确认或暂停的队头消息阻塞后续消息，避免乱序回复", detailEn: "Block queued follow-ups behind paused or unconfirmed head messages" },
  { key: "bot.runtime.turnSecurityContext", labelZh: "回合级权限上下文（Turn Security Context）", labelEn: "Turn security context", detailZh: "在 MCP 调用前与审批后双重校验当前回合权限与授权代际", detailEn: "Enforce per-turn scope and grant epoch checks before and after approval" },
  { key: "bot.runtime.scheduleBreaker", labelZh: "计划任务持久熔断（Schedule Breaker）", labelEn: "Schedule circuit breaker", detailZh: "连续失败后自动熔断计划并发送单次告警，支持一键复位", detailEn: "Trip schedules on repeated failures with one-shot alerts and manual reset" },
  { key: "bot.runtime.capabilitySwitching", labelZh: "模型切换与能力路由（Capability Switching）", labelEn: "Capability switching", detailZh: "切换模型/思考深度时自动判定原地热切、新会话或用户确认", detailEn: "Route model or effort switches across in-place, clean-session, or confirmed transitions" },
];

export function BotSettingSwitch({ label, detail, checked, onChange }: { label: string; detail: string; checked: boolean; onChange(value: boolean): void }): React.JSX.Element {
  return <label className="display-settings__skin-switch"><span><strong>{label}</strong><small>{detail}</small></span><input type="checkbox" role="switch" aria-label={label} checked={checked} onChange={(event) => onChange(event.target.checked)} /></label>;
}

export function BotRuntimeSettingsPage({
  draft,
  set,
  statusLine,
  language = "zh-CN",
  client,
}: CoreSettingsPageProps & { client?: BotClient }): React.JSX.Element {
  const en = language === "en";
  const [switches, setSwitches] = useState<RuntimeSwitchSnapshot | undefined>();
  const [diagnostics, setDiagnostics] = useState<RuntimeDiagnosticsSnapshot | undefined>();
  const [diagLoading, setDiagLoading] = useState(false);
  const [copied, setCopied] = useState(false);

  const loadRuntimeState = useCallback(async () => {
    if (!client) return;
    setDiagLoading(true);
    try {
      const [switchResult, diagResult] = await Promise.all([
        client.invoke(botChannels.runtimeSwitchesGet).catch(() => undefined),
        client.invoke(botChannels.runtimeDiagnostics).catch(() => undefined),
      ]);
      if (switchResult && typeof switchResult === "object") setSwitches(switchResult as RuntimeSwitchSnapshot);
      if (diagResult && typeof diagResult === "object") setDiagnostics(diagResult as RuntimeDiagnosticsSnapshot);
    } finally {
      setDiagLoading(false);
    }
  }, [client]);

  useEffect(() => {
    void loadRuntimeState();
  }, [loadRuntimeState]);

  const toggleSwitch = (key: string, enabled: boolean): void => {
    if (!client) return;
    setSwitches((current) => (current ? { ...current, [key]: enabled } : { [key]: enabled }));
    void client.invoke(botChannels.runtimeSwitchesSet, { key, enabled })
      .then((updated) => {
        if (updated && typeof updated === "object") setSwitches(updated as RuntimeSwitchSnapshot);
      })
      .catch(() => {
        void loadRuntimeState();
      });
  };

  const copyDiagnostics = (): void => {
    if (!diagnostics || !navigator.clipboard?.writeText) return;
    void navigator.clipboard.writeText(JSON.stringify(diagnostics, null, 2)).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1_500);
    }).catch(() => undefined);
  };

  const openBreakers = (diagnostics?.scheduleBreakers ?? []).filter((entry) => entry.breaker_state === "open").length;
  const primaryOwner = diagnostics?.runtimeOwners?.[0];

  return <div className="settings-core">
    <section className="display-settings__section">
      <div><strong>{en ? "While running" : "运行期间"}</strong></div>
      <BotSettingSwitch label={en ? "Keep Mac awake" : "保持 Mac 唤醒"} detail={en ? "Prevent automatic sleep while tasks run. Closing the lid still sleeps." : "有任务推进时阻止自动睡眠，合盖仍会睡眠"} checked={draft.preventSleep} onChange={(value) => set("preventSleep", value)} />
      <BotSettingSwitch label={en ? "Start Bot Core at login" : "登录后启动 Bot Core"} detail={en ? "Continue the queue and automations without opening a window. Quitting ELO stops them." : "无需打开窗口也能继续队列和自动推进；退出 ELO 会停止"} checked={draft.launchAtLogin} onChange={(value) => set("launchAtLogin", value)} />
    </section>
    <section className="display-settings__section">
      <div><strong>{en ? "Continue after interruptions" : "中断后继续"}</strong><p>{en ? "Continue once per interruption and record it in chat. When off, work waits for you to continue." : "每次中断只自动继续一次，聊天里会写明；关掉后，聊天和任务停在原处，点“继续”再接着做。"}</p></div>
      <BotSettingSwitch label={en ? "Resume work after restart" : "重启后继续工作"} detail={en ? "Resume structured chats interrupted by quitting, a crash or an update. Chats and Bot tasks waiting for usage resets continue at their scheduled time." : "ELO 退出、崩溃或更新时正在进行的结构化聊天，重新打开后自动接着做；等用量上限的聊天和 Bot 任务也照常到点继续"} checked={draft.resumeWorkOnRestart} onChange={(value) => set("resumeWorkOnRestart", value)} />
      <BotSettingSwitch label={en ? "Continue after usage limits reset" : "用量上限重置后自动继续"} detail={en ? "Continue chats or Bot tasks interrupted by Claude or Codex usage limits when the reset time is known and reached." : "聊天或 Bot 任务被 Claude、Codex 的用量上限打断时，到重置时间自动发送“从中断的地方继续”；只对知道重置时间的中断生效"} checked={draft.autoContinueAfterUsageLimit} onChange={(value) => set("autoContinueAfterUsageLimit", value)} />
    </section>
    {switches ? (
      <section className="display-settings__section" aria-label={en ? "Bot Runtime switches" : "Bot 运行时灰度开关"}>
        <div>
          <strong>{en ? "Bot Runtime switches" : "Bot 运行时灰度开关"}</strong>
          <p>{en ? "Toggle RFC 0004 runtime safeguards independently. Environment variables take precedence when set." : "独立控制 RFC 0004 运行时保护机制；若设置了对应环境变量则以环境变量为准。"}</p>
        </div>
        {RUNTIME_SWITCH_ITEMS.map((item) => (
          <BotSettingSwitch
            key={item.key}
            label={en ? item.labelEn : item.labelZh}
            detail={en ? item.detailEn : item.detailZh}
            checked={Boolean(switches[item.key])}
            onChange={(value) => toggleSwitch(item.key, value)}
          />
        ))}
      </section>
    ) : null}
    {diagnostics ? (
      <section className="display-settings__section" aria-label={en ? "Runtime diagnostics" : "运行时诊断快照"}>
        <div>
          <strong>{en ? "Runtime diagnostics" : "运行时诊断快照"}</strong>
          <p>{en ? "Sanitized runtime ownership, locks, leases, and breaker status (no prompts or tokens)." : "脱敏后的运行时归属、写锁、租约与熔断器状态（不含 Prompt 与凭据）。"}</p>
        </div>
        <div className="bot-runtime-center__summary">
          <span><strong>{primaryOwner?.owner_epoch ?? 0}</strong> {en ? "Owner epoch" : "所有者代际"}</span>
          <span><strong>{diagnostics.checkoutWriters?.length ?? 0}</strong> {en ? "Active writers" : "活跃写锁"}</span>
          <span><strong>{diagnostics.workspaceLeases?.length ?? 0}</strong> {en ? "Leases" : "工作区租约"}</span>
          <span><strong>{openBreakers}</strong> {en ? "Open breakers" : "熔断计划"}</span>
          <span><strong>{diagnostics.recentLogs?.length ?? 0}</strong> {en ? "Recent logs" : "近期日志"}</span>
        </div>
        <div className="bot-runtime-row__actions">
          <button type="button" disabled={diagLoading} onClick={() => void loadRuntimeState()}>{diagLoading ? (en ? "Refreshing…" : "刷新中…") : (en ? "Refresh diagnostics" : "刷新诊断")}</button>
          <button type="button" onClick={copyDiagnostics}>{copied ? (en ? "Copied JSON" : "已复制 JSON") : (en ? "Copy diagnostics JSON" : "复制诊断 JSON")}</button>
        </div>
      </section>
    ) : null}
    {statusLine}
  </div>;
}
