import { useId, type ReactNode } from "react";
import type { Language } from "../../../shared/contracts";
import type {
  AgentHubLocalSnapshot,
  InstructionTargetStatus,
  LocalMcpTargetStatus,
  LocalSkillAssetStatus,
  RemoteHostShareStatus,
} from "../../../shared/settings/agent-hub-channels";
import {
  StatusBadge,
  formatTargetKey,
  keeperLabel,
  pendingBuiltinSkills,
  readable,
  type Tone,
} from "./RemoteMcpSharingSection";

const zh = {
  table: "主机总览",
  colHost: "主机",
  colStatus: "状态",
  colMcp: "MCP",
  colSkills: "Skills",
  colInstructions: "全局指令",
  colAction: "快捷操作",
  thisMac: "本机 Mac",
  localTag: "本机私有通道",
  channelUp: "运行中",
  channelDown: "异常",
  channelOff: "不支持",
  channelUpHint: "免 NO_PROXY、免明文令牌",
  channelDownHint: "Agent 暂时连不上本地核心，刷新后仍异常请重启 ELO",
  channelOffHint: "当前平台暂不支持自动接入",
  offline: "离线",
  relayConnected: "中继已连通",
  relayConnecting: "中继连接中",
  relayUpgrade: "需升级后台",
  relayUnsupported: "暂不支持",
  relayError: "中继异常",
  relayEnabledIdle: "已开启 · 待连中继",
  relayOff: "未开启共享",
  reconnect: "重连中继",
  unchecked: "未检查",
  uncheckedHint: "检查环境或运行装配向导后显示",
  held: (count: number) => `${count} 项需要你确认`,
  mcpReadyLocal: (count: number) => `${count} 个可一键接入`,
  mcpReadyRemote: (count: number) => `${count} 个可写入配置`,
  mcpAllSet: "全部已接入",
  mcpNoneLocal: "未检测到 CLI，安装 Claude Code、Codex 或 Antigravity 后刷新",
  mcpNoneRemote: "未检测到 Claude Code、Codex 或 Antigravity",
  skillsStuck: (count: number) => `${count} 个需要你处理`,
  skillsReady: (count: number) => `${count} 个可同步`,
  skillsAllSet: "均为最新版本",
  skillsRest: (count: number) => `另有 ${count} 个可选 Skill 未安装`,
  skillsNone: "暂无可分发的 Skill",
  instructionsHeld: (count: number) => `${count} 个文件需要你处理`,
  instructionsReady: (count: number) => `${count} 个文件可同步`,
  instructionsAllSet: "全部已同步",
  instructionsEmpty: "还没有填写指令内容",
  instructionsNone: "没有可同步的指令文件",
  instructionsUnknown: "尚未读取到指令文件的状态",
  provision: "装配主机…",
  provisionOffline: "主机离线，连接 SSH 后才能装配",
  noRemote: "在「远程主机 › SSH 主机」添加的 Linux 服务器会出现在这里。",
};

type MatrixCopy = typeof zh;

const en: MatrixCopy = {
  table: "Hosts at a glance",
  colHost: "Host",
  colStatus: "Status",
  colMcp: "MCP",
  colSkills: "Skills",
  colInstructions: "Instructions",
  colAction: "Quick action",
  thisMac: "This Mac",
  localTag: "Private local channel",
  channelUp: "Running",
  channelDown: "Unavailable",
  channelOff: "Not supported",
  channelUpHint: "No NO_PROXY, no plaintext token",
  channelDownHint: "Agents cannot reach ELO right now. If a refresh does not help, restart ELO",
  channelOffHint: "Automatic setup is not available on this platform",
  offline: "Offline",
  relayConnected: "Relay connected",
  relayConnecting: "Relay connecting",
  relayUpgrade: "Upgrade needed",
  relayUnsupported: "Unsupported",
  relayError: "Relay error",
  relayEnabledIdle: "Enabled · Relay idle",
  relayOff: "Sharing off",
  reconnect: "Reconnect",
  unchecked: "Not checked",
  uncheckedHint: "Shown after an environment check or the provisioning wizard",
  held: (count) => `${count} ${count === 1 ? "needs" : "need"} your review`,
  mcpReadyLocal: (count) => `${count} ready to connect`,
  mcpReadyRemote: (count) => `${count} ready to install`,
  mcpAllSet: "All connected",
  mcpNoneLocal: "No CLI found. Install Claude Code, Codex, or Antigravity, then refresh",
  mcpNoneRemote: "No Claude Code, Codex, or Antigravity found",
  skillsStuck: (count) => `${count} ${count === 1 ? "needs" : "need"} your attention`,
  skillsReady: (count) => `${count} ready to sync`,
  skillsAllSet: "All up to date",
  skillsRest: (count) => `${count} optional ${count === 1 ? "Skill is" : "Skills are"} not installed`,
  skillsNone: "No Skills to distribute yet",
  instructionsHeld: (count) => `${count} ${count === 1 ? "file needs" : "files need"} your attention`,
  instructionsReady: (count) => `${count} ${count === 1 ? "file is" : "files are"} ready to sync`,
  instructionsAllSet: "All synced",
  instructionsEmpty: "No instructions written yet",
  instructionsNone: "No instruction files to sync",
  instructionsUnknown: "Instruction file status has not been read yet",
  provision: "Provision…",
  provisionOffline: "This host is offline. Connect it over SSH to provision it.",
  noRemote: "Linux servers you add under Remote hosts › SSH hosts appear here.",
};

const copy: Record<Language, MatrixCopy> = { "zh-CN": zh, en };

/** What this Mac's own lists add up to; the page's bulk actions and the first row of the matrix read the same sums. */
export function summarizeHub(snapshot: AgentHubLocalSnapshot) {
  const defaults = snapshot.mcpTargets.filter((target) => target.isDefaultAccount);
  const detected = defaults.filter((target) => target.state !== "cli_missing");
  return {
    defaults,
    managed: snapshot.mcpTargets.filter((target) => !target.isDefaultAccount),
    detected,
    connected: detected.filter((target) => target.state === "installed"),
    /** What 一键全部接入 would act on. */
    ready: detected.filter((target) => target.state === "not_installed" || target.state === "outdated"),
    held: detected.filter((target) => target.state === "conflict" || target.state === "other_profile" || target.state === "parse_error"),
    synced: snapshot.skills.filter((skill) => skill.state === "installed"),
    /** What 一键同步全部 would act on. */
    pending: snapshot.skills.filter((skill) => skill.state === "not_installed" || skill.state === "update_available"),
    stuck: snapshot.skills.filter((skill) => skill.state === "modified" || skill.state === "conflict"),
  };
}

/** One figure of the matrix: `2/2`, or the word that stands in when there is nothing to count yet. */
interface Cell {
  text: string;
  tone: Tone;
  /** What the figure leaves out: read in the tooltip and by a screen reader. */
  hint: string;
}

function mcpCell(targets: readonly LocalMcpTargetStatus[], words: { none: string; ready(count: number): string }, t: MatrixCopy): Cell {
  const detected = targets.filter((target) => target.state !== "cli_missing");
  if (detected.length === 0) return { text: "—", tone: "off", hint: words.none };
  const done = detected.filter((target) => target.state === "installed").length;
  const held = detected.filter((target) => target.state === "conflict" || target.state === "other_profile" || target.state === "parse_error").length;
  const ready = detected.filter((target) => target.state === "not_installed" || target.state === "outdated").length;
  return {
    text: `${done}/${detected.length}`,
    tone: held ? "warn" : ready ? "info" : "ok",
    hint: held ? t.held(held) : ready ? words.ready(ready) : t.mcpAllSet,
  };
}

function skillsCell(skills: readonly LocalSkillAssetStatus[], ready: number, t: MatrixCopy): Cell {
  if (skills.length === 0) return { text: "—", tone: "off", hint: t.skillsNone };
  const done = skills.filter((skill) => skill.state === "installed").length;
  const stuck = skills.filter((skill) => skill.state === "modified" || skill.state === "conflict").length;
  return {
    text: `${done}/${skills.length}`,
    tone: stuck ? "warn" : ready ? "info" : done ? "ok" : "off",
    hint: stuck ? t.skillsStuck(stuck) : ready ? t.skillsReady(ready) : done === skills.length ? t.skillsAllSet : t.skillsRest(skills.length - done),
  };
}

function instructionsCell(targets: readonly InstructionTargetStatus[], t: MatrixCopy): Cell {
  if (targets.length === 0) return { text: "—", tone: "off", hint: t.instructionsNone };
  const done = targets.filter((target) => target.state === "installed").length;
  const held = targets.filter((target) =>
    target.state === "drift" || target.state === "other_profile" || target.state === "malformed_fence" || target.state === "git_repo_blocked").length;
  const ready = targets.filter((target) => target.state === "not_installed" || target.state === "update_available").length;
  return {
    text: `${done}/${targets.length}`,
    tone: held ? "warn" : ready ? "info" : done === targets.length ? "ok" : "off",
    hint: held ? t.instructionsHeld(held) : ready ? t.instructionsReady(ready) : done === targets.length ? t.instructionsAllSet : t.instructionsEmpty,
  };
}

function remoteStatus(host: RemoteHostShareStatus, t: MatrixCopy): { tone: Tone; label: string } {
  if (!host.connected) return { tone: "off", label: t.offline };
  switch (host.relayState) {
    case "connected": return { tone: "ok", label: t.relayConnected };
    case "connecting": return { tone: "info", label: t.relayConnecting };
    case "upgrade_required": return { tone: "warn", label: t.relayUpgrade };
    case "unsupported": return { tone: "off", label: t.relayUnsupported };
    case "error": return { tone: "error", label: t.relayError };
    default: return host.enabled
      ? { tone: "info", label: t.relayEnabledIdle }
      : { tone: "off", label: t.relayOff };
  }
}

export interface HostOverviewMatrixProps {
  language: Language;
  /** Undefined while the first snapshot is on its way: the table then holds its place with a skeleton. */
  hub: AgentHubLocalSnapshot | undefined;
  /** Currently selected host ID (`"local"` or remote `hostId`) whose MCP/Skills/Instructions are shown below. */
  selectedHostId?: string;
  /** Another action is running, so the wizard waits its turn. */
  busy: boolean;
  /** Host currently reconnecting its relay bridge, if any. */
  reconnectingHostId?: string;
  /** This Mac's own quick action (一键全部接入). The page owns it, because the page runs it. */
  localAction: ReactNode;
  onSelectHost?(hostId: string): void;
  onProvision(host: RemoteHostShareStatus): void;
  onReconnect?(host: RemoteHostShareStatus): void;
}

/**
 * This Mac and every remote Linux host on one grid: how each is reached, and how much of the MCP
 * setup, the Skills and the global instructions is in place there. Clicking any row focuses the
 * host-bound tabs below on that host.
 */
export function HostOverviewMatrix({ language, hub, selectedHostId, busy, reconnectingHostId, localAction, onSelectHost, onProvision, onReconnect }: HostOverviewMatrixProps): React.JSX.Element {
  const t = copy[language];
  const offlineId = useId();
  const remotes = hub?.remoteHosts ?? [];
  const unchecked: Cell = { text: t.unchecked, tone: "off", hint: t.uncheckedHint };

  const local = hub ? {
    status: !hub.supported ? { tone: "off" as const, label: t.channelOff }
      : hub.localSocketReady ? { tone: "ok" as const, label: t.channelUp }
      : { tone: "error" as const, label: t.channelDown },
    hint: !hub.supported ? t.channelOffHint
      : hub.localSocketReady ? t.channelUpHint
      : readable(hub.localSocketError, language) ?? t.channelDownHint,
    mcp: mcpCell(hub.mcpTargets.filter((target) => target.isDefaultAccount), { none: t.mcpNoneLocal, ready: t.mcpReadyLocal }, t),
    skills: skillsCell(hub.skills, summarizeHub(hub).pending.length, t),
    instructions: hub.localInstructions
      ? instructionsCell(hub.localInstructions.filter((target) => target.isDefaultAccount), t)
      : { text: "—", tone: "off" as const, hint: t.instructionsUnknown },
  } : undefined;

  return (
    <div className="agent-access-settings__hosts">
      <div className="agent-access-settings__hosts-grid" role="table" aria-label={t.table}>
        <div className="agent-access-settings__hosts-head" role="row">
          <span role="columnheader">{t.colHost}</span>
          <span role="columnheader">{t.colStatus}</span>
          <span role="columnheader">{t.colMcp}</span>
          <span role="columnheader">{t.colSkills}</span>
          <span role="columnheader">{t.colInstructions}</span>
          <span role="columnheader"><span className="agent-access-settings__sr">{t.colAction}</span></span>
        </div>

        <div
          className="agent-access-settings__host"
          role="row"
          aria-selected={onSelectHost ? selectedHostId === "local" : undefined}
          aria-current={onSelectHost && selectedHostId === "local" ? "true" : undefined}
          data-kind="local"
          data-selectable={onSelectHost ? "true" : undefined}
          data-selected={selectedHostId === "local" ? "true" : undefined}
          tabIndex={onSelectHost ? 0 : undefined}
          onClick={onSelectHost ? () => onSelectHost("local") : undefined}
          onKeyDown={onSelectHost ? (event) => {
            if (event.key === "Enter" || event.key === " ") {
              if (event.target === event.currentTarget) {
                event.preventDefault();
                onSelectHost("local");
              }
            }
          } : undefined}
        >
          <div className="agent-access-settings__host-id" role="rowheader">
            <HostMark kind="local" />
            <div className="agent-access-settings__host-copy">
              <div className="agent-access-settings__host-title">
                <strong className="agent-access-settings__host-name">{t.thisMac}</strong>
                <span className="settings-chip">{t.localTag}</span>
              </div>
              {local ? (
                <span className="agent-access-settings__host-sub" data-tone={local.status.tone} title={hub?.localSocketPath ?? undefined}>{local.hint}</span>
              ) : (
                <span className="agent-access-settings__bone agent-access-settings__bone--hint" aria-hidden="true" />
              )}
            </div>
          </div>
          {local ? (
            <>
              <div className="agent-access-settings__host-status" role="cell"><StatusBadge tone={local.status.tone}>{local.status.label}</StatusBadge></div>
              <CountCell cell={local.mcp} />
              <CountCell cell={local.skills} />
              <CountCell cell={local.instructions} />
            </>
          ) : (
            <>
              <div className="agent-access-settings__host-status" role="cell"><span className="agent-access-settings__bone agent-access-settings__bone--figure" aria-hidden="true" /></div>
              <div className="agent-access-settings__host-count" role="cell"><span className="agent-access-settings__bone agent-access-settings__bone--figure" aria-hidden="true" /></div>
              <div className="agent-access-settings__host-count" role="cell"><span className="agent-access-settings__bone agent-access-settings__bone--figure" aria-hidden="true" /></div>
              <div className="agent-access-settings__host-count" role="cell"><span className="agent-access-settings__bone agent-access-settings__bone--figure" aria-hidden="true" /></div>
            </>
          )}
          <div className="agent-access-settings__host-action" role="cell" onClick={(event) => event.stopPropagation()}>{localAction}</div>
        </div>

        {remotes.map((host) => {
          const status = remoteStatus(host, t);
          const eligible = host.skills?.filter((skill) => skill.remoteSupported);
          return (
            <div
              key={host.hostId}
              className="agent-access-settings__host"
              role="row"
              aria-selected={onSelectHost ? selectedHostId === host.hostId : undefined}
              aria-current={onSelectHost && selectedHostId === host.hostId ? "true" : undefined}
              data-kind="remote"
              data-offline={!host.connected || undefined}
              data-selectable={onSelectHost ? "true" : undefined}
              data-selected={selectedHostId === host.hostId ? "true" : undefined}
              tabIndex={onSelectHost ? 0 : undefined}
              onClick={onSelectHost ? () => onSelectHost(host.hostId) : undefined}
              onKeyDown={onSelectHost ? (event) => {
                if (event.key === "Enter" || event.key === " ") {
                  if (event.target === event.currentTarget) {
                    event.preventDefault();
                    onSelectHost(host.hostId);
                  }
                }
              } : undefined}
            >
              <div className="agent-access-settings__host-id" role="rowheader">
                <HostMark kind="remote" />
                <div className="agent-access-settings__host-copy">
                  <div className="agent-access-settings__host-title">
                    <HostName name={host.hostName} />
                    <span className="settings-chip">{keeperLabel(host, language)}</span>
                  </div>
                  <span className="agent-access-settings__host-sub agent-access-settings__host-sub--mono" title={host.targetKey}>{formatTargetKey(host.targetKey)}</span>
                </div>
              </div>
              <div className="agent-access-settings__host-status" role="cell"><StatusBadge tone={status.tone}>{status.label}</StatusBadge></div>
              <CountCell
                cell={host.mcpTargets.length === 0 && !host.probe
                  ? unchecked
                  : mcpCell(host.mcpTargets, { none: t.mcpNoneRemote, ready: t.mcpReadyRemote }, t)}
              />
              <CountCell cell={eligible ? skillsCell(eligible, pendingBuiltinSkills(eligible).length, t) : unchecked} />
              <CountCell cell={host.instructions ? instructionsCell(host.instructions, t) : unchecked} />
              <div className="agent-access-settings__host-action" role="cell" onClick={(event) => event.stopPropagation()}>
                {onReconnect && host.enabled && host.connected && (host.relayState === "disabled" || host.relayState === "error" || host.relayState === "upgrade_required") ? (
                  <button
                    type="button"
                    className="settings-button settings-button--small settings-button--ghost agent-access-settings__action"
                    aria-label={`${t.reconnect} · ${host.hostName}`}
                    aria-busy={reconnectingHostId === host.hostId || undefined}
                    data-running={reconnectingHostId === host.hostId || undefined}
                    disabled={busy && reconnectingHostId !== host.hostId}
                    onClick={() => { if (reconnectingHostId !== host.hostId) onReconnect(host); }}
                  >
                    {reconnectingHostId === host.hostId ? <span className="agent-access-settings__spinner" aria-hidden="true" /> : null}
                    <span className="agent-access-settings__action-label">{t.reconnect}</span>
                  </button>
                ) : null}
                <button
                  type="button"
                  className="settings-button settings-button--small"
                  aria-label={`${t.provision} · ${host.hostName}`}
                  aria-describedby={host.connected ? undefined : offlineId}
                  title={host.connected ? undefined : t.provisionOffline}
                  disabled={busy || !host.connected}
                  onClick={() => onProvision(host)}
                >
                  {t.provision}
                </button>
              </div>
            </div>
          );
        })}
      </div>
      {remotes.some((host) => !host.connected) ? <span className="agent-access-settings__sr" id={offlineId}>{t.provisionOffline}</span> : null}
      {hub && remotes.length === 0 ? <p className="agent-access-settings__hosts-note">{t.noRemote}</p> : null}
    </div>
  );
}

function CountCell({ cell }: { cell: Cell }): React.JSX.Element {
  return (
    <div className="agent-access-settings__host-count" role="cell" data-tone={cell.tone} title={cell.hint}>
      <i className="agent-access-settings__dot" data-tone={cell.tone} aria-hidden="true" />
      <strong>{cell.text}</strong>
      <span className="agent-access-settings__sr">{cell.hint}</span>
    </div>
  );
}

/**
 * A long name gives up its middle, never its ending: servers of one fleet are named alike and
 * differ in the last segment (gpu-train-01, gpu-train-02), which an end ellipsis would hide first.
 */
function HostName({ name }: { name: string }): React.JSX.Element {
  const cut = name.search(/[-_. ][^-_. ]{1,8}$/u);
  return (
    <strong className="agent-access-settings__host-name" title={name}>
      <span>{cut > 0 ? name.slice(0, cut) : name}</span>
      {cut > 0 ? <span>{name.slice(cut)}</span> : null}
    </strong>
  );
}

function HostMark({ kind }: { kind: "local" | "remote" }): React.JSX.Element {
  return (
    <span className="agent-access-settings__host-mark" aria-hidden="true">
      <svg viewBox="0 0 24 24" width={16} height={16} fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
        {kind === "local" ? (
          <><rect x="4.5" y="5" width="15" height="10.5" rx="2" /><path d="M2.5 19h19" /></>
        ) : (
          <><rect x="4" y="4.5" width="16" height="6.5" rx="2" /><rect x="4" y="13" width="16" height="6.5" rx="2" /><path d="M7.5 7.75h.01M7.5 16.25h.01" /></>
        )}
      </svg>
    </span>
  );
}
