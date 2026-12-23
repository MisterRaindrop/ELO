import {
  isAgentCliUpdateAgent,
  type AgentCliUpdateAgent,
  type AgentCliUpdateItem,
  type AgentCliUpdateRunState,
  type AgentCliUpdateSnapshot,
} from "../../../shared/agent-cli-update";
import type { TerminalAgentId } from "../../../shared/agent-catalog";
import { ipcChannels, type Language } from "../../../shared/contracts";
import { SyncIcon } from "../shell/icons";
import type { AgentCliUpdatesController } from "./useAgentCliUpdates";
import "./agent-cli-update.css";

export interface AgentCliUpdateInlineButtonProps {
  hostId: string;
  agent: TerminalAgentId;
  snapshot: AgentCliUpdateSnapshot;
  language: Language;
  onRun(hostId: string, agent: AgentCliUpdateAgent, installId: string): void;
  onCopy(text: string): void | Promise<void>;
  onOpenFailure: AgentCliUpdatesController["openFailure"];
}

export async function copyAgentCliUpdateCommand(text: string): Promise<void> {
  if (window.moshi?.invoke) {
    await window.moshi.invoke(ipcChannels.clipboardWriteText, { text });
  } else {
    await navigator.clipboard?.writeText(text);
  }
}

export function AgentCliUpdateVersions({ item }: { item: AgentCliUpdateItem }): React.JSX.Element {
  const version = (value: string): string => /^\d/u.test(value) ? `v${value}` : value;
  return <span className="agent-cli-update__versions">{version(item.installedVersion)} → {version(item.latestVersion)}</span>;
}

export function AgentCliUpdateActions({ language, item, run, onRun, onCopy, onOpenFailure, onRecheck, checking, inline }: {
  language: Language;
  item?: AgentCliUpdateItem;
  run?: AgentCliUpdateRunState;
  onRun(installId: string): void;
  onCopy(command: string): void;
  onOpenFailure(): void;
  onRecheck?(): void;
  checking?: boolean;
  inline?: boolean;
}): React.JSX.Element | null {
  const zh = language === "zh-CN";
  const button = "agent-cli-update__button";
  const chip = "agent-cli-update__chip";
  if (run?.phase === "queued") return <span className={chip}>{zh ? "排队中" : "Queued"}</span>;
  if (run?.phase === "running") return (
    <span className={chip}>
      <SyncIcon className="agent-cli-update__spinner" size={13} />
      {zh ? "更新中…" : "Updating…"}
    </span>
  );
  if (run?.phase === "pending-restart") return <span className={chip} title={run.message}>{zh ? "重启后生效" : "Applies after restart"}</span>;
  if (run?.phase === "unknown" || run?.phase === "failed") {
    const failed = run.phase === "failed";
    return (
      <>
        <button type="button" className={`${chip} ${chip}--${run.phase}`} title={zh ? "查看详情" : "View details"} onClick={onOpenFailure}>
          {failed ? (inline ? (zh ? "失败详情" : "Failure details") : (zh ? "更新失败" : "Update failed")) : (zh ? "状态未知" : "Status unknown")}
          <span className="agent-cli-update__chip-caret" aria-hidden="true">›</span>
        </button>
        {failed ? (
          <button type="button" className={button} onClick={() => onRun(run.installId)}>{zh ? "重试" : "Retry"}</button>
        ) : onRecheck && (
          <button type="button" className={button} disabled={checking} onClick={onRecheck}>
            {checking ? (zh ? "核验中…" : "Verifying…") : (zh ? "重新核验" : "Verify again")}
          </button>
        )}
      </>
    );
  }
  if (!item) return null;
  return item.runnable ? (
    <button type="button" className={`${button} ${button}--accent`} onClick={() => onRun(item.installId)}>{zh ? "更新" : "Update"}</button>
  ) : (
    <button type="button" className={button} onClick={() => onCopy(item.command)}>{zh ? "复制" : "Copy"}</button>
  );
}

export function AgentCliUpdateInlineButton({ hostId, agent, snapshot, language, onRun, onCopy, onOpenFailure }: AgentCliUpdateInlineButtonProps): React.JSX.Element | null {
  if (!isAgentCliUpdateAgent(agent)) return null;
  const host = snapshot?.hosts?.find((entry) => entry.hostId === hostId);
  const item = host?.updates.find((entry) => entry.agent === agent);
  const run = host?.runs[agent];
  if (!item && !run) return null;
  return (
    <span className="agent-cli-update__inline">
      {item && <AgentCliUpdateVersions item={item} />}
      <AgentCliUpdateActions
        inline
        language={language}
        item={item}
        run={run}
        onRun={(installId) => onRun(hostId, agent, installId)}
        onCopy={(text) => void onCopy(text)}
        onOpenFailure={() => onOpenFailure(hostId, agent)}
      />
    </span>
  );
}
