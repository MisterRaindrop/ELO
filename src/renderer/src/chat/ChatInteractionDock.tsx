import { useLayoutEffect, useRef, useState } from "react";
import type { Language } from "../../../shared/contracts";
import {
  normalizeLegacyPromptToInteraction,
  type ChatInteraction,
  type ChatInteractionAnswer,
} from "../../../shared/chat-interaction";
import { isImeComposing } from "../feel/feel-primitives";
import { ChevronIcon, HelpIcon, PlugIcon, TerminalIcon } from "../shell/icons";
import type { ChatPrompt } from "./chat-feed";
import type { DictationAdapter } from "./ChatDictationButton";
import { ChatQuestionWizard, Glyph } from "./ChatQuestionWizard";
import { ChatPermissionCard } from "./ChatPermissionCard";
import { ChatArtifactReview } from "./ChatArtifactReview";
import "./chat-interaction.css";

export interface ChatInteractionDockProps {
  prompt: ChatPrompt;
  agent: string;
  language: Language;
  pendingCount?: number;
  compact?: boolean;
  focusRef?: React.Ref<HTMLDivElement>;
  onAnswer(
    promptId: string,
    optionIds: readonly string[],
    text?: string,
    structured?: ChatInteractionAnswer,
  ): Promise<void>;
  onOpenTerminal?(): void;
  onOpenFile?(filePath: string, line?: number): void;
  /** Optional voice dictation adapter for non-secret free-text answers in ChatQuestionWizard. */
  dictationAdapter?: DictationAdapter;
}

export interface InteractionCardProps<T extends ChatInteraction> {
  interaction: T;
  zh: boolean;
  language?: Language;
  dictationAdapter?: DictationAdapter;
  /** The card's first line: its icon and title, then the pager, the fold button and the close button. */
  head(title: React.ReactNode, pager?: React.ReactNode, close?: React.ReactNode): React.ReactNode;
  busy: boolean;
  error: string;
  submit(ids: readonly string[], text: string | undefined, answer: ChatInteractionAnswer): void;
}

export function ChatInteractionDock(props: ChatInteractionDockProps): React.JSX.Element {
  const interaction = normalizeLegacyPromptToInteraction(props.prompt, props.agent);
  if (interaction.kind === "question" && !interaction.questions.length) {
    return (
      <DockContent
        {...props}
        interaction={{
          ...interaction,
          kind: "handoff",
          target: "terminal",
          reason: interaction.detail || interaction.title,
        }}
      />
    );
  }
  const revision = interaction.kind === "review" ? interaction.artifact.revision : "";
  return (
    <DockContent
      key={JSON.stringify([props.prompt.id, interaction.id, interaction.revision, revision])}
      {...props}
      interaction={interaction}
    />
  );
}

function interactionIcon(interaction: ChatInteraction): React.JSX.Element {
  if (interaction.kind === "question") return <HelpIcon size={18} />;
  if (interaction.kind === "review") return <Glyph name="document" size={18} />;
  if (interaction.kind === "handoff" || interaction.category === "command") return <TerminalIcon size={18} />;
  return interaction.category === "mcpTool" ? <PlugIcon size={18} /> : <Glyph name="shield" size={18} />;
}

function DockContent({
  prompt,
  interaction,
  language,
  focusRef,
  pendingCount = 0,
  compact,
  onAnswer,
  onOpenTerminal,
  onOpenFile,
  dictationAdapter,
}: ChatInteractionDockProps & { interaction: ChatInteraction }): React.JSX.Element {
  const zh = language === "zh-CN";
  const [collapsed, setCollapsed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [answered, setAnswered] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  const summaryRef = useRef<HTMLButtonElement>(null);
  const reveal = useRef(false);
  const focusSummary = useRef(false);
  const secret = interaction.kind === "question" && interaction.questions.some((q) => q.isSecret);

  function focusControl() {
    const root = body.current;
    const target =
      root?.querySelector<HTMLElement>("[data-default-focus]:not(:disabled)") ??
      root?.querySelector<HTMLElement>(
        ".ci-body input:enabled, .ci-body textarea:enabled, .ci-body button:enabled, " +
          ".ci-body summary, .ci-foot input:enabled, .ci-foot textarea:enabled",
      ) ??
      root?.querySelector<HTMLElement>(".ci-actions .ci-primary:enabled") ??
      root?.querySelector<HTMLElement>(".ci-actions button:enabled") ??
      root?.querySelector<HTMLElement>("button:enabled");
    target?.focus({ preventScroll: true });
  }
  useLayoutEffect(() => {
    if (reveal.current && !collapsed) {
      reveal.current = false;
      focusControl();
    } else if (focusSummary.current && collapsed) {
      focusSummary.current = false;
      summaryRef.current?.focus({ preventScroll: true });
    }
  }, [collapsed]);

  async function submit(ids: readonly string[], text: string | undefined, answer: ChatInteractionAnswer) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await onAnswer(prompt.id, ids, text, answer);
      if (secret) {
        setCollapsed(false);
        setAnswered(true);
      }
    } catch (reason) {
      setError(
        secret || !reason
          ? zh
            ? "提交失败，请重试。"
            : "Submission failed. Please retry."
          : reason instanceof Error
            ? reason.message
            : String(reason),
      );
      setBusy(false);
    }
  }

  const toggle = collapsed ? (zh ? "展开" : "Expand") : zh ? "折叠" : "Collapse";
  // The count includes the card in front.
  const waiting = pendingCount - 1;
  const mark = (
    <span className="ci-mark" data-kind={answered ? "done" : interaction.kind} aria-hidden="true">
      {answered ? <Glyph name="check" size={18} /> : interactionIcon(interaction)}
    </span>
  );
  const tools = (pager?: React.ReactNode, close?: React.ReactNode) => (
    <div className="ci-tools">
      {waiting > 0 && (
        <small className="ci-waiting" data-count={waiting}>
          <span>{zh ? `还有 ${waiting} 个待处理` : `${waiting} more pending`}</span>
        </small>
      )}
      {pager}
      <button
        type="button"
        className="ci-icon"
        aria-label={toggle}
        title={toggle}
        aria-expanded={!collapsed}
        onClick={() => setCollapsed(!collapsed)}
      >
        <ChevronIcon open size={16} />
      </button>
      {close}
    </div>
  );
  // The tools float beside the first line of the title, so they come before it.
  const head: InteractionCardProps<ChatInteraction>["head"] = (name, pager, close) => (
    <div className="ci-head">
      {mark}
      {!collapsed && tools(pager, close)}
      <div className="ci-title">{name}</div>
    </div>
  );
  const shared = { zh, language, dictationAdapter, head, busy, error, submit };
  const title = interaction.kind === "review" ? interaction.artifact.title : interaction.title;
  return (
    <div
      className="chat-prompt chat-interaction-dock"
      data-chat="card"
      ref={focusRef}
      role="region"
      aria-label={title}
      data-compact={compact}
      data-collapsed={collapsed || undefined}
      tabIndex={-1}
      onFocus={(event) => {
        if (event.target !== event.currentTarget) return;
        if (collapsed) {
          reveal.current = true;
          setCollapsed(false);
        } else focusControl();
      }}
      onKeyDown={(event) => {
        if (!collapsed && event.key === "Escape" && !isImeComposing(event) && !event.defaultPrevented) {
          event.stopPropagation();
          focusSummary.current = true;
          setCollapsed(true);
        }
      }}
    >
      {collapsed && (
        <div className="ci-bar">
          {mark}
          <button
            ref={summaryRef}
            type="button"
            className="ci-summary"
            onClick={() => {
              reveal.current = true;
              setCollapsed(false);
            }}
          >
            {title}
          </button>
          {tools()}
        </div>
      )}
      <div ref={body} hidden={collapsed} aria-busy={busy}>
        {answered ? (
          head(<strong role="status">{zh ? "已提交" : "Submitted"}</strong>)
        ) : interaction.kind === "question" ? (
          <ChatQuestionWizard {...shared} interaction={interaction} />
        ) : interaction.kind === "permission" ? (
          <ChatPermissionCard {...shared} interaction={interaction} />
        ) : interaction.kind === "review" ? (
          <ChatArtifactReview {...shared} interaction={interaction} onOpenFile={onOpenFile} />
        ) : (
          <div className="ci-card">
            {head(<strong>{title}</strong>)}
            <div className="ci-body">
              {interaction.reason !== title && <p className="ci-detail">{interaction.reason}</p>}
              <p className="ci-detail">
                {interaction.target === "terminal"
                  ? zh
                    ? "请在终端中完成此操作。"
                    : "Complete this action in the terminal."
                  : zh
                    ? "请在完整聊天窗口中继续。"
                    : "Continue in the full chat window."}
              </p>
            </div>
            {onOpenTerminal && (
              <div className="ci-foot">
                <div className="ci-actions">
                  <button type="button" className="ci-primary" onClick={onOpenTerminal}>
                    {zh ? "打开终端" : "Open terminal"}
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
