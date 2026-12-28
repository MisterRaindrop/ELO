import { useState } from "react";
import type { ChatArtifact, ChatReviewInteraction } from "../../../shared/chat-interaction";
import { RichText } from "../bot/ExecutionViews";
import { ChevronIcon, WarnIcon } from "../shell/icons";
import type { ChatInteractionDockProps, InteractionCardProps } from "./ChatInteractionDock";

type Props = InteractionCardProps<ChatReviewInteraction> & Pick<ChatInteractionDockProps, "onOpenFile">;

export function ChatArtifactReview({
  interaction, head, busy, error, zh, submit, onOpenFile,
}: Props): React.JSX.Element {
  const { artifact, decisions, files, testPlan, executionModes } = interaction;
  const [feedback, setFeedback] = useState("");
  const [mode, setMode] = useState(executionModes?.[0]);
  const primary = decisions.find(d => d.effect === "continue") ?? decisions.find(d => d.effect === "allow");
  const ordered = [...decisions].sort((a, b) => Number(b === primary) - Number(a === primary));
  const status = zh ? { proposed: "拟执行", running: "运行中", passed: "通过", failed: "失败", skipped: "已跳过" }
    : { proposed: "Proposed", running: "Running", passed: "Passed", failed: "Failed", skipped: "Skipped" };
  const placeholder = zh ? "提出修改意见" : "Suggest changes";
  const summary = artifact.summary || interaction.detail;
  const inactive = busy || (!!artifact.reviewState && artifact.reviewState !== "pending");

  function fileLink(file: ChatArtifact) {
    const path = file.path ?? file.fileName;
    const name = file.fileName ?? path?.split(/[\\/]/).pop() ?? file.title;
    return path && onOpenFile
      ? <button type="button" className="ci-file" key={file.id} title={path} onClick={() => onOpenFile(path)}>{name}</button>
      : <small className="ci-file" key={file.id}>{name}</small>;
  }

  function decide(decision: ChatReviewInteraction["decisions"][number]) {
    if (inactive || (decision.comment === "required" && !feedback.trim())) return;
    const comment = decision.comment !== "none" && feedback.trim() ? feedback : undefined;
    submit([decision.id], comment, {
      kind: "review", decisionId: decision.id, artifactRevision: artifact.revision, comment,
      ...(mode ? { executionMode: mode } : {}),
    });
  }

  return (
    <div className="ci-card" onKeyDown={event => {
      if (!primary || event.defaultPrevented || event.key !== "Enter" || !(event.metaKey || event.ctrlKey)
        || event.altKey || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229
        || primary.requiresConfirmation || interaction.defaultAction === "revise" || (event.target as HTMLElement).closest("button, a, summary, select")) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) decide(primary);
    }}>
      {head(<><strong>{artifact.title}</strong>{(artifact.fileName || artifact.path) && fileLink(artifact)}</>)}
      <div className="ci-body" data-default-focus={decisions.some(d => d.defaultFocus) ? undefined : true} tabIndex={-1}>
        {summary && <RichText text={summary} />}
        {artifact.inlineContent && <details className="ci-fold" open={!artifact.summary}>
          <summary><ChevronIcon size={14} />{zh ? "预览" : "Preview"}</summary>
          {artifact.kind === "markdown" ? <RichText text={artifact.inlineContent} />
            : <pre className="ci-console">{artifact.inlineContent}</pre>}
        </details>}
        {artifact.truncated && <div className="ci-caution"><WarnIcon size={16} />{zh ? "预览已截断" : "Preview truncated"}</div>}
        {!!files?.length && <div className="ci-chips">{files.map(fileLink)}</div>}
        {!!testPlan?.length && <section className="ci-tests">
          <b>{zh ? "测试计划" : "Test plan"}</b>
          <ul>{testPlan.map(item => <li key={item.id}>
            <small data-status={item.status}>{status[item.status]}</small><span>{item.title}</span>
          </li>)}</ul>
        </section>}
      </div>
      {error && <div className="ci-alert" role="alert"><WarnIcon size={16} />{error}</div>}
      <div className="ci-foot ci-foot--review">
        <div className="ci-actions">
          {ordered.map(d => <button key={d.id} type="button" title={d.description}
            disabled={inactive || (d.comment === "required" && !feedback.trim())}
            className={primary === d ? "ci-primary" : undefined} data-default-focus={d.defaultFocus || undefined}
            data-noted={d.comment !== "none" && !!feedback.trim() || undefined}
            onKeyDown={event => {
              if (event.key === "Enter" && (d.requiresConfirmation || event.nativeEvent.isComposing || event.repeat)) event.preventDefault();
            }}
            onClick={() => decide(d)}>
            {primary === d
              ? (d.label && !/^(?:approve|proceed|continue)$/iu.test(d.label.trim()) ? d.label : (zh ? "继续" : "Continue"))
              : d.label}
            {primary === d && !d.requiresConfirmation && interaction.defaultAction !== "revise" && <> <kbd>⌘↵</kbd></>}
          </button>)}
        </div>
        {decisions.some(d => d.comment !== "none") && <textarea className="ci-note" rows={1} value={feedback} aria-label={placeholder}
          placeholder={placeholder} disabled={inactive} onChange={event => setFeedback(event.target.value)} />}
        {!!executionModes?.length && <div className="ci-mode">
          <select aria-label={zh ? "执行模式" : "Execution mode"} value={mode} disabled={inactive}
            onChange={event => setMode(event.target.value)}>
            {executionModes.map(value => <option key={value}>{value}</option>)}
          </select><ChevronIcon open size={14} />
        </div>}
      </div>
    </div>
  );
}
