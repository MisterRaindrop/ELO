import { DISPATCH_RULES_EXAMPLE, reviewRoundLimit, reviewSpecTemplates } from "../../../shared/execution-contracts";
import { BotSettingSwitch } from "./BotRuntimeSettingsPage";
import { readTextFile } from "./attachments";
import type { CoreSettingsPageProps } from "./core-settings-page-props";

export function BotReviewSettingsPage({ draft, set, statusLine, onError, language = "zh-CN" }: CoreSettingsPageProps & { onError(text: string): void }): React.JSX.Element {
  const en = language === "en";
  const templateNames: Record<string, string> = { "p0-p1": "Fix P0/P1 only", strict: "Strict", p0: "P0 only" };
  const templateDetails: Record<string, string> = { "p0-p1": "Up to 3 rounds", strict: "Fix P0–P2, up to 5 rounds", p0: "Up to 1 round" };
  const templateName = (id: string, name: string): string => en ? templateNames[id] ?? name : name;
  const template = reviewSpecTemplates.find((candidate) => candidate.text === draft.reviewSpec);
  return (
    <div className="settings-core">
      <section className="display-settings__section">
        <div><strong>{en ? "Verification" : "校验"}</strong></div>
        <BotSettingSwitch label={en ? "Independently verify read-only conclusions" : "Bot 独立核实只读结论"} detail={en ? "When a read-only item has no acceptance command, check it in a separate read-only Agent session. Uses one extra Agent round." : "只读工作项没有验收命令时，Bot 用自己的只读 Agent 会话再查一遍；每次多用一轮 Agent 额度"} checked={draft.inspectConclusions} onChange={(value) => set("inspectConclusions", value)} />
        <BotSettingSwitch label={en ? "Cross review" : "交叉审核"} detail={en ? "After a write task passes acceptance, another Agent (Codex ↔ Claude) reviews the changes using the review spec below." : "写任务通过验收后，换另一家 Agent（Codex ↔ Claude）只读审一遍改动；按下面的规范决定修哪些、最多几轮"} checked={draft.crossReview} onChange={(value) => set("crossReview", value)} />
      </section>
      <section className="display-settings__section">
        <div><strong>{en ? "Cross-review spec" : "交叉审核规范"}</strong><p>{en ? "Write it like AGENTS.md. The Bot uses it to plan, judge completion and handle reviews; the reviewer uses it to grade findings. Instructions in the conversation take priority." : "像 AGENTS.md 一样写给 Bot：Bot 规划、判断是否完成、处理复审意见时会读它，复审的 Agent 按它给问题定级。对话里另有要求时，以对话为准。"}</p></div>
        <div className="settings-core__templates" role="radiogroup" aria-label={en ? "Spec templates" : "规范模板"}>
          {reviewSpecTemplates.map((candidate) => (
            <button type="button" role="radio" key={candidate.id} aria-checked={template?.id === candidate.id} className={template?.id === candidate.id ? "active" : ""} onClick={() => set("reviewSpec", candidate.text)}>
              <strong>{templateName(candidate.id, candidate.name)}</strong><small>{en ? templateDetails[candidate.id] : candidate.detail}</small>
            </button>
          ))}
        </div>
        <textarea className="settings-core__spec" aria-label={en ? "Cross-review spec" : "交叉审核规范"} spellCheck={false} value={draft.reviewSpec} onChange={(event) => set("reviewSpec", event.target.value)} />
        <div className="settings-core__spec-tools">
          <label className="settings-core__button">{en ? "Import .md…" : "导入 .md…"}<input type="file" accept=".md,.markdown,.txt" hidden onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (!file) return;
            void readTextFile(file, 20_000).then((text) => {
              if (text === undefined) onError(en ? `${file.name} is not a text file` : `${file.name} 不是文本文件`);
              else set("reviewSpec", text);
            });
          }} /></label>
          <span>{en ? `${template ? templateName(template.id, template.name) : "Custom"} · Up to ${reviewRoundLimit(draft.reviewSpec)} review rounds` : `${template ? `模板「${template.name}」` : "自定义"} · 按这份规范最多退回 ${reviewRoundLimit(draft.reviewSpec)} 轮`}</span>
        </div>
        <p>{en ? "ELO reads the round limit from the spec’s Chinese phrase 最多 N 轮 (1–10, default 3). If findings remain after that many reviews, it asks you. Progress and budget limits still apply. Turn on Cross review above to enable it." : "ELO 从规范里的「最多 N 轮」读出轮数（1–10，没写时按 3 轮）：退回这么多次后仍有要修的问题，就停下来问你。「推进与预算」里的总轮数和时长仍然兜底。交叉审核要在上方打开才生效。"}</p>
      </section>
      <section className="display-settings__section">
        <div><strong>{en ? "Dispatch rules" : "派活规则"}</strong><p>{en ? "Write which actions the Bot and Agents should ask about first. Leads, members, task execution and Auto review use these rules. They only make approval stricter. In Auto mode, reading and editing workspace files skip review, as in Claude Code auto mode; the Agent must follow your instructions itself. Leave blank for no extra rules." : "用你自己的话写：哪些事 Bot 和 Agent 要先问你。主管派活、成员干活、Bot 推进任务时都照它办，每个 Agent 拿到的任务里也带着它；Auto 审查判断放不放行时也按它来。它只会让 Bot 更谨慎，必须由你决定的操作仍然交给你。Auto 级别下，在工作目录里读文件和改文件不经过审查就会执行（和 Claude Code 的 auto 模式一样），这类操作只靠 Agent 自己照规则先问你。留空表示没有额外规则。"}</p></div>
        <textarea className="settings-core__spec settings-core__spec--short" aria-label={en ? "Dispatch rules" : "派活规则"} spellCheck={false} placeholder={en ? "Ask before git push; ask before deleting a file." : DISPATCH_RULES_EXAMPLE} value={draft.dispatchRules} onChange={(event) => set("dispatchRules", event.target.value)} />
      </section>
      {statusLine}
    </div>
  );
}
