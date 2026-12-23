import { useCallback, useEffect, useRef, useState } from "react";
import type { Language } from "../../../shared/contracts";
import { SyncIcon, WarnIcon } from "../shell/icons";
import { AgentCliUpdatePopover, agentCliUpdateRows } from "./AgentCliUpdatePopover";
import type { AgentCliUpdatesController } from "./useAgentCliUpdates";

export interface AgentCliUpdateStatusSegmentProps extends Pick<AgentCliUpdatesController, "snapshot" | "checkHost" | "runUpdate" | "runAll" | "openFailure"> {
  language: Language;
  onCopy?(text: string): void | Promise<void>;
}

export function AgentCliUpdateStatusSegment({ snapshot, language, checkHost, runUpdate, runAll, openFailure, onCopy }: AgentCliUpdateStatusSegmentProps): React.JSX.Element | null {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const groups = snapshot.hosts.map((host) => ({ host, rows: agentCliUpdateRows(host) })).filter(({ rows }) => rows.length > 0);
  const visible = groups.length > 0;
  const close = useCallback(() => setOpen(false), []);
  useEffect(() => {
    if (!visible) close();
  }, [visible, close]);
  if (!visible) return null;

  const zh = language === "zh-CN";
  const rows = groups.flatMap((group) => group.rows);
  const running = rows.some(({ run }) => run?.phase === "running" || run?.phase === "queued");
  const failed = rows.some(({ run }) => run?.phase === "failed");
  const unknown = rows.some(({ run }) => run?.phase === "unknown");
  const warn = !running && (failed || unknown);
  let label = zh ? `${rows.length} 个 CLI 更新` : `${rows.length} CLI ${rows.length === 1 ? "update" : "updates"}`;
  if (running) label = zh ? "正在更新 CLI" : "Updating CLIs";
  else if (failed) label = zh ? "CLI 更新失败" : "CLI update failed";
  else if (unknown) label = zh ? "CLI 状态待核验" : "CLI status needs verification";

  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={`status-bar__item${open ? " status-bar__agent--active" : ""}${warn ? " status-bar__item--warn" : ""}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          if (open) close();
          else {
            setOpen(true);
            for (const { host } of groups) void checkHost(host.hostId, { shortCooldown: true });
          }
        }}
      >
        {warn ? <WarnIcon size={13} /> : <SyncIcon size={13} className={running ? "agent-cli-update__spinner" : undefined} />}
        {label}
      </button>
      {open && (
        <AgentCliUpdatePopover
          hosts={groups.map(({ host }) => host)}
          language={language}
          checkHost={checkHost}
          runUpdate={runUpdate}
          runAll={runAll}
          onClose={close}
          onCopy={onCopy}
          triggerRef={trigger}
          openFailure={(hostId, agent) => {
            trigger.current?.focus();
            close();
            openFailure(hostId, agent);
          }}
        />
      )}
    </>
  );
}
