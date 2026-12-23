import { useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";
import { terminalAgent } from "../../../shared/agent-catalog";
import type { Language } from "../../../shared/contracts";
import { AgentGlyph } from "../shell/icons";
import { copyAgentCliUpdateCommand } from "./AgentCliUpdateInlineButton";
import type { AgentCliUpdateFailure } from "./useAgentCliUpdates";

export interface AgentCliUpdateFailedDialogProps {
  language: Language;
  failure: AgentCliUpdateFailure | null;
  onRetry(hostId: string, agent: AgentCliUpdateFailure["agent"], installId: string): void;
  onClose(): void;
  onCopy?(text: string): void | Promise<void>;
}

export function AgentCliUpdateFailedDialog({ language, failure, onRetry, onClose, onCopy = copyAgentCliUpdateCommand }: AgentCliUpdateFailedDialogProps): React.JSX.Element | null {
  const card = useRef<HTMLElement>(null);
  const titleId = useId();
  const summaryId = useId();
  const open = failure !== null;
  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement;
    card.current?.focus();
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, [open]);

  if (!failure) return null;
  const zh = language === "zh-CN";
  const { agent, hostName, phase, diagnostic } = failure;
  const command = failure.command ?? diagnostic.command;
  const title = phase === "failed" ? (zh ? "CLI 更新失败" : "CLI update failed") : (zh ? "CLI 状态待核验" : "CLI status needs verification");

  return createPortal(
    <div className="dialog-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <section
        ref={card}
        className="dialog-card agent-cli-update__dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={summaryId}
        tabIndex={-1}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }}
      >
        <header>
          <h2 id={titleId}>{title}</h2>
          <p className="agent-cli-update__dialog-agent"><AgentGlyph agent={agent} /> {terminalAgent(agent).label} <span>· {hostName}</span></p>
        </header>
        <p className="agent-cli-update__summary" id={summaryId}>{diagnostic.summary}</p>
        {command && (
          <div className="agent-cli-update__dialog-command">
            <code className="agent-cli-update__command">{command}</code>
            <button type="button" className="agent-cli-update__button" onClick={() => void Promise.resolve(onCopy(command)).catch(() => undefined)}>
              {zh ? "复制命令" : "Copy command"}
            </button>
          </div>
        )}
        {diagnostic.lines.length > 0 && (
          <pre tabIndex={0} className="agent-cli-update__excerpt" aria-label={zh ? "错误摘录" : "Error excerpt"}>{diagnostic.lines.join("\n")}</pre>
        )}
        <footer className="agent-cli-update__footer">
          <button type="button" className="button-secondary" onClick={onClose}>{zh ? "关闭" : "Close"}</button>
          {phase === "failed" && (
            <button type="button" className="button-primary" onClick={() => {
              onClose();
              onRetry(failure.hostId, agent, failure.installId);
            }}>{zh ? "重试" : "Retry"}</button>
          )}
        </footer>
      </section>
    </div>,
    document.body,
  );
}
