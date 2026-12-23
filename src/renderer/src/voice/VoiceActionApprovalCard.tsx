import { useId } from "react";
import type { ActionProposal } from "../../../main/voice/action-broker";
import type { Language } from "../../../shared/contracts";
import { activeLanguage } from "../locale";
import "./VoiceSidebar.css";

const actionLabels: Record<ActionProposal["action"], Record<Language, string>> = {
  create_task: { "zh-CN": "新建任务", en: "Create task" },
  update_task_stage: { "zh-CN": "移动任务阶段", en: "Move task to another stage" },
  send_to_session: { "zh-CN": "派活给终端 Agent", en: "Send work to terminal Agent" },
  send_to_bot: { "zh-CN": "派活给 Bot", en: "Send work to Bot" },
  reply_bot_question: { "zh-CN": "回答 Bot 提问", en: "Answer Bot question" },
};

const parameterLabels: Record<string, Record<Language, string>> = {
  title: { "zh-CN": "任务标题", en: "Task title" },
  description: { "zh-CN": "任务描述", en: "Task description" },
  stage: { "zh-CN": "目标阶段", en: "Destination stage" },
  priority: { "zh-CN": "优先级", en: "Priority" },
  text: { "zh-CN": "发送内容", en: "Message" },
};

interface VoiceActionApprovalCardProps {
  proposal: ActionProposal;
  onApproveOnce(proposal: ActionProposal): void;
  onReject(proposal: ActionProposal): void;
  disabled?: boolean;
  language?: Language;
}

export function VoiceActionApprovalCard({
  proposal, onApproveOnce, onReject, disabled = false, language,
}: VoiceActionApprovalCardProps): React.JSX.Element {
  const titleId = useId();
  const lang = activeLanguage(language);
  const t = (zh: string, en: string): string => lang === "en" ? en : zh;
  return (
    <article className="voice-approval-card settings-box" aria-labelledby={titleId}>
      <header className="voice-approval-card__header">
        <h3 id={titleId}>
          <span className="voice-status-chip" data-level={proposal.level}>{proposal.level}</span>
          <span>{actionLabels[proposal.action][lang]}</span>
        </h3>
        <div className="voice-approval-card__metadata">
          <span>{t("目标", "Target")} <strong>{proposal.targetDisplayName || proposal.target.id}</strong></span>
          {proposal.level === "L3" && (
            <span className="voice-status-chip voice-approval-card__agent-mode">
              {t("Agent 权限模式", "Agent permission mode")} · {proposal.targetAgentMode || t("未知", "Unknown")}
            </span>
          )}
        </div>
      </header>
      {proposal.tainted && (
        <p role="alert" className="voice-approval-card__warning">
          {t("内容来自外部对话或终端，请核对参数后再决定是否允许。", "Content comes from an external conversation or terminal. Review the parameters before approving.")}
        </p>
      )}
      {proposal.sourceAttribution.length > 0 && (
        <div className="voice-approval-card__sources">
          <strong>{t("来源", "Sources")}</strong>
          <ul>
            {proposal.sourceAttribution.map(({ source, ref }, index) => (
              <li key={index}>{source}{ref ? ` · ${ref}` : ""}</li>
            ))}
          </ul>
        </div>
      )}
      <section className="voice-approval-card__parameters" aria-labelledby={`${titleId}-parameters`}>
        <h4 id={`${titleId}-parameters`}>{t("动作参数", "Action parameters")}</h4>
        <dl>
          {Object.entries(proposal.params).map(([name, value]) => (
            <div key={name}>
              <dt>{parameterLabels[name]?.[lang] ?? name}</dt>
              <dd><code>{value}</code></dd>
            </div>
          ))}
        </dl>
      </section>
      <footer className="settings-row__actions voice-approval-card__actions">
        <button type="button" className="settings-button" disabled={disabled}
          onClick={() => onReject(proposal)}>{t("拒绝", "Reject")}</button>
        <button type="button" className="settings-button settings-button--primary" disabled={disabled}
          onClick={() => onApproveOnce(proposal)}>{t("允许一次", "Allow once")}</button>
      </footer>
    </article>
  );
}
