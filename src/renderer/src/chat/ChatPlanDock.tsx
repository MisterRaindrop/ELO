import { useState } from "react";
import type { Language } from "../../../shared/contracts";
import type { ChatPlanStep } from "./chat-feed";

const MAX_UNSCROLLED_STEPS = 7;

function StepStatusIcon({ status, working }: { status: ChatPlanStep["status"]; working: boolean }): React.JSX.Element {
  if (status === "in_progress" && working) {
    return (
      <span className="chat-plan-dock__icon chat-plan-dock__dots chat-plan-dock__spinner" aria-hidden="true">
        <i /><i /><i /><i />
      </span>
    );
  }
  if (status === "in_progress") {
    return (
      <svg className="chat-plan-dock__icon chat-plan-dock__svg" width="14" height="14" viewBox="0 0 14 14" fill="currentColor" aria-hidden="true">
        <rect x="4.4" y="3.6" width="1.7" height="6.8" rx="0.6" />
        <rect x="7.9" y="3.6" width="1.7" height="6.8" rx="0.6" />
      </svg>
    );
  }
  if (status === "completed") {
    return (
      <svg className="chat-plan-dock__icon chat-plan-dock__svg" width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="7" cy="7" r="5.3" />
        <path d="m4.7 7.1 1.6 1.6 3.1-3.3" />
      </svg>
    );
  }
  if (status === "failed") {
    return (
      <svg className="chat-plan-dock__icon chat-plan-dock__svg" width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="7" cy="7" r="5.3" />
        <path d="M7 4.4v3.1" />
        <circle cx="7" cy="9.7" r="0.55" fill="currentColor" stroke="none" />
      </svg>
    );
  }
  if (status === "skipped") {
    return (
      <svg className="chat-plan-dock__icon chat-plan-dock__svg" width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" aria-hidden="true">
        <circle cx="7" cy="7" r="5.3" />
        <path d="M4.7 7h4.6" />
      </svg>
    );
  }
  return (
    <svg className="chat-plan-dock__icon chat-plan-dock__svg" width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.25" aria-hidden="true">
      <circle cx="7" cy="7" r="5.3" />
    </svg>
  );
}

export function summarizePlanCounts(plan: readonly ChatPlanStep[]): {
  total: number;
  done: number;
  inProgress: number;
  failed: number;
  skipped: number;
} {
  let done = 0;
  let inProgress = 0;
  let failed = 0;
  let skipped = 0;
  for (const step of plan) {
    if (step.status === "completed") done++;
    else if (step.status === "in_progress") inProgress++;
    else if (step.status === "failed") failed++;
    else if (step.status === "skipped") skipped++;
  }
  return { total: plan.length, done, inProgress, failed, skipped };
}

export interface StepPlanChipProps {
  plan?: readonly ChatPlanStep[];
  language: Language;
  expanded: boolean;
  working?: boolean;
  /** "dock" renders standalone; "inline" sits beside a ProcessRow (1:1 Antigravity Desktop). */
  variant?: "dock" | "inline";
  /** Optional explicit data-testid override. */
  testId?: string;
  onToggle(): void;
}

export function StepPlanChip({
  plan,
  language,
  expanded,
  working = false,
  variant = "dock",
  testId,
  onToggle,
}: StepPlanChipProps): React.JSX.Element | null {
  if (!plan?.length) return null;
  const zh = language === "zh-CN";
  const inline = variant === "inline";
  const { total, done, inProgress, failed, skipped } = summarizePlanCounts(plan);
  const ratio = total > 0 ? Math.min(1, Math.max(0, done / total)) : 0;
  const radius = 4.6;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - ratio);

  const baseLabel = zh
    ? `${done}/${total} 步`
    : `${done}/${total} ${total === 1 ? "step" : "steps"}`;
  const suffixParts: string[] = [];
  if (failed > 0) suffixParts.push(zh ? `${failed} 失败` : `${failed} failed`);
  if (skipped > 0) suffixParts.push(zh ? `${skipped} 已跳过` : `${skipped} skipped`);
  const fullLabel = suffixParts.length > 0 ? `${baseLabel} · ${suffixParts.join(" · ")}` : baseLabel;

  return (
    <button
      type="button"
      className={`step-plan-chip${inline ? " step-plan-chip--inline" : ""}${expanded ? " step-plan-chip--open" : ""}${working && inProgress > 0 ? " step-plan-chip--active" : ""}${failed > 0 ? " step-plan-chip--has-failed" : ""}`}
      data-testid={testId ?? (inline ? "inline-step-plan-chip" : "step-plan-chip")}
      aria-expanded={expanded}
      aria-label={zh ? `执行计划：${fullLabel}` : `Execution plan: ${fullLabel}`}
      onClick={onToggle}
    >
      <svg
        className="step-plan-chip__ring"
        width="13"
        height="13"
        viewBox="0 0 14 14"
        aria-hidden="true"
      >
        <circle
          className="step-plan-chip__track"
          cx="7"
          cy="7"
          r={radius}
          fill="none"
          strokeWidth="1.9"
        />
        <circle
          className="step-plan-chip__progress"
          cx="7"
          cy="7"
          r={radius}
          fill="none"
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
          transform="rotate(-90 7 7)"
        />
      </svg>
      <span className="step-plan-chip__label">{fullLabel}</span>
    </button>
  );
}

export interface ChatPlanDockProps {
  plan?: readonly ChatPlanStep[];
  language: Language;
  compact?: boolean;
  /** Controlled expanded state (e.g., toggled by StepPlanChip). */
  expanded?: boolean;
  onExpandedChange?(expanded: boolean): void;
  /** True while the turn is actively working; animates in_progress step indicators. */
  working?: boolean;
  /** When controlled externally by StepPlanChip, hide the entire card while collapsed. */
  hideWhenCollapsed?: boolean;
  /** "inline" renders directly beneath a ProcessRow in the transcript (1:1 Antigravity Desktop). */
  variant?: "dock" | "inline";
  /** Optional explicit data-testid override. */
  testId?: string;
}

export function ChatPlanDock({
  compact = false,
  expanded,
  onExpandedChange,
  working = false,
  hideWhenCollapsed = false,
  variant = "dock",
  testId,
  ...props
}: ChatPlanDockProps): React.JSX.Element | null {
  if (expanded !== undefined) {
    return (
      <PlanChecklistView
        {...props}
        expanded={expanded}
        working={working}
        hideWhenCollapsed={hideWhenCollapsed}
        variant={variant}
        testId={testId}
        onToggle={() => onExpandedChange?.(!expanded)}
      />
    );
  }
  // Reset the manual toggle only when entering or leaving compact mode.
  return (
    <UncontrolledPlanChecklist
      key={compact ? "compact" : "normal"}
      {...props}
      working={working}
      initiallyExpanded={!compact}
    />
  );
}

function UncontrolledPlanChecklist({
  plan,
  language,
  working,
  initiallyExpanded,
}: {
  plan?: readonly ChatPlanStep[];
  language: Language;
  working: boolean;
  initiallyExpanded: boolean;
}): React.JSX.Element | null {
  const [expanded, setExpanded] = useState(initiallyExpanded);
  return (
    <PlanChecklistView
      plan={plan}
      language={language}
      expanded={expanded}
      working={working}
      hideWhenCollapsed={false}
      onToggle={() => setExpanded((value) => !value)}
    />
  );
}

function PlanChecklistView({
  plan,
  language,
  expanded,
  working,
  hideWhenCollapsed,
  variant = "dock",
  testId,
  onToggle,
}: {
  plan?: readonly ChatPlanStep[];
  language: Language;
  expanded: boolean;
  working: boolean;
  hideWhenCollapsed: boolean;
  variant?: "dock" | "inline";
  testId?: string;
  onToggle(): void;
}): React.JSX.Element | null {
  if (!plan?.length) return null;
  if (hideWhenCollapsed && !expanded) return null;
  const zh = language === "zh-CN";
  const inline = variant === "inline";
  const { total, done, failed, skipped } = summarizePlanCounts(plan);
  const active = plan.find((step) => step.status === "in_progress");
  const scrollable = plan.length > MAX_UNSCROLLED_STEPS;

  return (
    <section
      className={`chat-plan-dock${hideWhenCollapsed ? " chat-plan-dock--headless" : ""}${inline ? " chat-plan-dock--inline" : ""}`}
      data-testid={testId ?? (inline ? "inline-step-plan" : "step-plan")}
      data-working={working ? "true" : undefined}
      aria-label={zh ? "执行计划" : "Execution plan"}
    >
      {!hideWhenCollapsed ? (
        <button
          type="button"
          className="chat-plan-dock__header"
          aria-expanded={expanded}
          onClick={onToggle}
        >
          <span className="chat-plan-dock__chevron" aria-hidden="true">{expanded ? "▾" : "▸"}</span>
          <span className="chat-plan-dock__title">
            {zh ? `计划进度 ${done}/${total}` : `Plan ${done}/${total}`}
          </span>
          {failed > 0 ? (
            <span className="chat-plan-dock__badge chat-plan-dock__badge--failed">
              {zh ? `${failed} 失败` : `${failed} failed`}
            </span>
          ) : null}
          {skipped > 0 ? (
            <span className="chat-plan-dock__badge chat-plan-dock__badge--skipped">
              {zh ? `${skipped} 已跳过` : `${skipped} skipped`}
            </span>
          ) : null}
          {!expanded && active ? (
            <span className="chat-plan-dock__active">{active.title}</span>
          ) : null}
        </button>
      ) : null}
      {expanded ? (
        <ul
          className={`chat-plan-dock__list${scrollable ? " chat-plan-dock__list--scrollable" : ""}`}
          data-scrollable={scrollable ? "true" : undefined}
        >
          {plan.map((step, index) => (
            <li
              key={step.id ?? `${index}:${step.title}`}
              className={`chat-plan-dock__item chat-plan-dock__item--${step.status}`}
            >
              <StepStatusIcon status={step.status} working={working} />
              <span className="chat-plan-dock__text">{step.title}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
