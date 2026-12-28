import { useState } from "react";
import type { Language } from "../../../shared/contracts";
import type { ChatPlanStep } from "./chat-feed";

function statusSymbol(status: ChatPlanStep["status"]): string {
  switch (status) {
    case "completed": return "✓";
    case "in_progress": return "◉";
    case "failed": return "✕";
    case "skipped": return "–";
    default: return "○";
  }
}

export interface ChatPlanDockProps {
  plan?: readonly ChatPlanStep[];
  language: Language;
  compact?: boolean;
}

export function ChatPlanDock({ compact = false, ...props }: ChatPlanDockProps): React.JSX.Element | null {
  // Reset the manual toggle only when entering or leaving compact mode.
  return <PlanChecklist key={compact ? "compact" : "normal"} {...props} initiallyExpanded={!compact} />;
}

function PlanChecklist({ plan, language, initiallyExpanded }: ChatPlanDockProps & {
  initiallyExpanded: boolean;
}): React.JSX.Element | null {
  const [expanded, setExpanded] = useState(initiallyExpanded);
  if (!plan?.length) return null;
  const zh = language === "zh-CN";
  const done = plan.filter((step) => step.status === "completed").length;
  const active = plan.find((step) => step.status === "in_progress");
  return (
    <section className="chat-plan-dock" aria-label={zh ? "执行计划" : "Execution plan"}>
      <button
        type="button"
        className="chat-plan-dock__header"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
      >
        <span className="chat-plan-dock__chevron" aria-hidden="true">{expanded ? "▾" : "▸"}</span>
        <span className="chat-plan-dock__title">
          {zh ? `计划进度 ${done}/${plan.length}` : `Plan ${done}/${plan.length}`}
        </span>
        {!expanded && active ? (
          <span className="chat-plan-dock__active">{active.title}</span>
        ) : null}
      </button>
      {expanded ? (
        <ul className="chat-plan-dock__list">
          {plan.map((step, index) => (
            <li key={step.id ?? `${index}:${step.title}`} className={`chat-plan-dock__item chat-plan-dock__item--${step.status}`}>
              <span className="chat-plan-dock__icon" aria-hidden="true">{statusSymbol(step.status)}</span>
              <span className="chat-plan-dock__text">{step.title}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
