import { useEffect, useId, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { AGENT_CLI_UPDATE_AGENTS, type AgentCliUpdateHostState } from "../../../shared/agent-cli-update";
import { terminalAgent } from "../../../shared/agent-catalog";
import type { Language } from "../../../shared/contracts";
import { AgentGlyph } from "../shell/icons";
import { AgentCliUpdateActions, AgentCliUpdateVersions, copyAgentCliUpdateCommand } from "./AgentCliUpdateInlineButton";
import type { AgentCliUpdatesController } from "./useAgentCliUpdates";

type UpdateActions = Pick<AgentCliUpdatesController, "checkHost" | "runUpdate" | "runAll" | "openFailure">;

export interface AgentCliUpdatePopoverProps extends UpdateActions {
  hosts: AgentCliUpdateHostState[];
  language: Language;
  onClose(): void;
  onCopy?(text: string): void | Promise<void>;
  triggerRef?: React.RefObject<HTMLElement | null>;
}

export function agentCliUpdateRows(host: AgentCliUpdateHostState) {
  const updates = new Map(host.updates.map((item) => [item.agent, item]));
  return AGENT_CLI_UPDATE_AGENTS.flatMap((agent) => {
    const item = updates.get(agent);
    const run = host.runs[agent];
    return item || run ? [{ agent, item, run }] : [];
  });
}

export function AgentCliUpdatePopover({ hosts, language, checkHost, runUpdate, runAll, openFailure, onClose, onCopy = copyAgentCliUpdateCommand, triggerRef }: AgentCliUpdatePopoverProps): React.JSX.Element {
  const zh = language === "zh-CN";
  const card = useRef<HTMLElement>(null);
  const titleId = useId();
  const showHostHeading = hosts.length > 1 || !hosts[0]?.isLocal;
  const groups = hosts.map((host) => ({ host, rows: agentCliUpdateRows(host) }));
  const runnableCount = groups.reduce((total, { rows }) => total + rows.filter(({ item, run }) =>
    item?.runnable && run?.phase !== "queued" && run?.phase !== "running" && run?.phase !== "pending-restart",
  ).length, 0);

  useLayoutEffect(() => {
    const place = (): void => {
      const trigger = triggerRef?.current;
      const popover = card.current;
      if (!trigger || !popover) return;
      const { left, top } = trigger.getBoundingClientRect();
      popover.style.left = `${Math.max(8, Math.min(left, window.innerWidth - popover.offsetWidth - 8))}px`;
      popover.style.bottom = `${Math.max(8, window.innerHeight - top + 6)}px`;
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [hosts, triggerRef]);

  useEffect(() => {
    card.current?.focus();
  }, []);

  useEffect(() => {
    const outside = (event: PointerEvent): void => {
      const target = event.target;
      if (target instanceof Node && !card.current?.contains(target) && !triggerRef?.current?.contains(target)) onClose();
    };
    const escape = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      onClose();
      triggerRef?.current?.focus();
    };
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("keydown", escape, true);
    return () => {
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("keydown", escape, true);
    };
  }, [onClose, triggerRef]);

  const copy = (command: string): void => {
    void Promise.resolve(onCopy(command)).catch(() => undefined);
  };

  return createPortal(
    <section ref={card} className="agent-cli-update__popover" role="dialog" aria-labelledby={titleId} tabIndex={-1}>
      <header className="agent-cli-update__header">
        <h2 id={titleId}>CLIs</h2>
        {runnableCount > 1 && (
          <button type="button" className="agent-cli-update__button agent-cli-update__button--accent" onClick={() => void runAll()}>
            {zh ? "全部更新" : "Update all"}
          </button>
        )}
      </header>
      <div className="agent-cli-update__groups">
        {groups.map(({ host, rows }) => (
          <section className="agent-cli-update__host" key={host.hostId}>
            {showHostHeading && <h3>{host.hostName}</h3>}
            <ul className="agent-cli-update__list">
              {rows.map(({ agent, item, run }) => (
                <li className="agent-cli-update__row" key={agent}>
                  <div className="agent-cli-update__row-main">
                    <AgentGlyph agent={agent} />
                    <div className="agent-cli-update__identity">
                      <strong>{terminalAgent(agent).label}</strong>
                      {item && <AgentCliUpdateVersions item={item} />}
                      {(item?.stale || host.stale) && <span className="agent-cli-update__stale">{zh ? "缓存版本" : "Cached version"}</span>}
                    </div>
                    <div className="agent-cli-update__actions">
                      <AgentCliUpdateActions
                        language={language}
                        item={item}
                        run={run}
                        onRun={(installId) => void runUpdate(host.hostId, agent, installId)}
                        onCopy={copy}
                        onOpenFailure={() => openFailure(host.hostId, agent)}
                        onRecheck={() => void checkHost(host.hostId, { force: true })}
                        checking={host.checking}
                      />
                    </div>
                  </div>
                  {item && !item.runnable && !run && <code className="agent-cli-update__command">{item.command}</code>}
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </section>,
    document.body,
  );
}
