import { useId, useRef, useState } from "react";
import type { GitLabHostView } from "../../../shared/bot-connectors";
import type { Language } from "../../../shared/contracts";
import {
  REPO_RULE_TRIGGERS, REPO_RULE_TRIGGER_LABELS, normalizeRepoSlug,
  type RepoRuleDraft, type RepoRuleRecord, type RepoRuleSource, type RepoRuleTrigger,
} from "../../../shared/repo-rules";
import { activeLanguage, localeTag } from "../locale";
import "./repo-rules-card.css";

const REPO_RULE_TRIGGER_LABELS_EN: Record<RepoRuleTrigger, string> = {
  pr_opened: "New PR / MR",
  review_requested: "Review requested",
  head_updated: "New commits (Head updated)",
  ci_failed: "CI check failed",
  mention: "@Bot mention",
};

export interface RepoRulesCardProps {
  botId: string;
  language?: Language;
  rules: readonly RepoRuleRecord[];
  githubConnected: boolean;
  gitlabHosts: ReadonlyArray<string | Pick<GitLabHostView, "host" | "baseUrl">>;
  onSave(draft: RepoRuleDraft): unknown | Promise<unknown>;
  onDelete(id: string): unknown | Promise<unknown>;
  onRunNow(id: string): unknown | Promise<unknown>;
}

function draftOf(rule: RepoRuleRecord): RepoRuleDraft {
  return { id: rule.id, botId: rule.botId, conversationId: rule.conversationId, source: rule.source,
    host: rule.host, repo: rule.repo, triggers: [...rule.triggers], targetBranch: rule.targetBranch,
    autoReply: rule.autoReply, enabled: rule.enabled };
}

function hostName(value: RepoRulesCardProps["gitlabHosts"][number]): string {
  if (typeof value !== "string") return value.host;
  try { return new URL(value).host || value.trim(); } catch { return value.trim(); }
}

export function validRepoRuleSlug(repo: string, source: RepoRuleSource): boolean {
  const parts = repo.split("/");
  return parts.length >= 2 && (source !== "github" || parts.length === 2)
    && parts.every((part) => /^[\w.-]+$/u.test(part) && part !== "." && part !== ".." && !part.startsWith("-"));
}

export function validRepoRuleHost(host: string, source: RepoRuleSource): boolean {
  const [hostname, port, extra] = host.split(":");
  const validLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
  if (hostname.length > 253 || !hostname.split(".").every((label) => validLabel.test(label))) return false;
  if (port === undefined) return true;
  const portNumber = Number(port);
  return source === "gitlab" && extra === undefined && /^\d{1,5}$/u.test(port) && portNumber >= 1 && portNumber <= 65535;
}

/** Parent owns loading/IPC; this card owns only the editor and action feedback. */
export function RepoRulesCard(props: RepoRulesCardProps): React.JSX.Element {
  return <RepoRulesEditor key={props.botId} {...props} />;
}

function RepoRulesEditor({ botId, language, rules, githubConnected, gitlabHosts, onSave, onDelete, onRunNow }: RepoRulesCardProps): React.JSX.Element {
  const lang = activeLanguage(language);
  const en = lang === "en";
  const locale = localeTag(lang);
  const triggerLabel = (trigger: RepoRuleTrigger): string => en ? REPO_RULE_TRIGGER_LABELS_EN[trigger] : REPO_RULE_TRIGGER_LABELS[trigger];
  const hosts = [...new Set(gitlabHosts.map(hostName))];
  const hostListId = useId();
  const replyHintId = useId();
  const [draft, setDraft] = useState<RepoRuleDraft>();
  const [busy, setBusy] = useState(false);
  const working = useRef(false);
  const [error, setError] = useState<string>();
  const [status, setStatus] = useState<string>();
  const ownRules = rules.filter((rule) => rule.botId === botId);
  const patch = (change: Partial<RepoRuleDraft>): void => setDraft((previous) => previous ? { ...previous, ...change } : previous);
  const act = async (work: () => unknown | Promise<unknown>, message: string, closeEditor = false): Promise<void> => {
    if (working.current) return;
    working.current = true;
    setBusy(true); setError(undefined); setStatus(undefined);
    try {
      await work();
      setStatus(message);
      if (closeEditor) setDraft(undefined);
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { working.current = false; setBusy(false); }
  };
  const sourceChanged = (source: RepoRuleSource): void => {
    patch({ source, host: source === "github" ? "github.com" : hosts[0] ?? "" });
  };
  const save = (): void => {
    if (!draft) return;
    const repo = normalizeRepoSlug(draft.repo);
    const host = draft.host?.trim().toLowerCase() || (draft.source === "github" ? "github.com" : "");
    if (!validRepoRuleSlug(repo, draft.source)) {
      setError(en ? "Enter a valid repository path, e.g. owner/repo." : "请填写有效的仓库路径，例如 owner/repo。"); return;
    }
    if (!validRepoRuleHost(host, draft.source)) {
      setError(en ? "Enter a valid hostname without protocol or path." : "请填写有效的主机名，不要带协议或路径。"); return;
    }
    if (!draft.triggers.length) { setError(en ? "Select at least one trigger." : "请至少选择一个触发条件。"); return; }
    void act(() => onSave({ ...draft, botId, host, repo, targetBranch: draft.targetBranch?.trim() || undefined }), en ? "Repository rule saved." : "仓库规则已保存。", true);
  };
  return (
    <section className="repo-rules-card" aria-label={en ? "Repository rules" : "仓库规则"} aria-busy={busy}>
      <header className="repo-rules-card__header">
        <div><h3>{en ? "Repository rules" : "仓库规则"}</h3><p>{en ? "Watch repositories for PRs / MRs and hand them to this Bot when triggers match." : "发现仓库中的 PR / MR，按触发条件交给这个 Bot 处理。"}</p></div>
        <button type="button" disabled={busy} onClick={() => {
          setError(undefined); setStatus(undefined);
          setDraft({ botId, source: "github", host: "github.com", repo: "", triggers: ["pr_opened", "ci_failed"], autoReply: false, enabled: true });
        }}>{en ? "Add rule" : "添加规则"}</button>
      </header>
      <div className="repo-rules-card__connections">
        <span className={githubConnected ? "repo-rules-card__connected" : undefined}>GitHub · {githubConnected ? (en ? "Connected" : "已连接") : (en ? "Not connected" : "未连接")}</span>
        <span className={hosts.length ? "repo-rules-card__connected" : undefined}>GitLab · {hosts.length ? hosts.join(en ? ", " : "、") : (en ? "Not connected" : "未连接")}</span>
      </div>
      {error ? <p className="repo-rules-card__error" role="alert">{error}</p> : null}
      {status ? <p className="repo-rules-card__status" role="status">{status}</p> : null}
      {ownRules.length ? (
        <ul className="repo-rules-card__list" aria-label={en ? "Repository watch rules" : "仓库监控规则"}>
          {ownRules.map((rule) => (
            <li key={rule.id} aria-label={en ? `Rule for ${rule.repo}` : `${rule.repo} 的规则`}>
              <div className="repo-rules-card__rule-heading">
                <span><strong>{rule.repo}</strong><small>{rule.source === "github" ? "GitHub" : "GitLab"} · {rule.host}{rule.targetBranch ? ` → ${rule.targetBranch}` : (en ? " · All target branches" : " · 所有目标分支")}</small></span>
                <label className="repo-rules-card__switch"><input type="checkbox" role="switch" aria-label={en ? `Enable ${rule.repo}` : `启用 ${rule.repo}`} checked={rule.enabled} disabled={busy}
                  onChange={(event) => void act(() => onSave({ ...draftOf(rule), enabled: event.target.checked }), event.target.checked ? (en ? "Rule enabled." : "规则已启用。") : (en ? "Rule disabled." : "规则已停用。")) } /><span>{rule.enabled ? (en ? "Enabled" : "已启用") : (en ? "Disabled" : "已停用")}</span></label>
              </div>
              <div className="repo-rules-card__triggers">{rule.triggers.map((trigger) => <span key={trigger}>{triggerLabel(trigger)}</span>)}</div>
              <small className="repo-rules-card__meta">{rule.autoReply ? (en ? "Reply to PR / MR" : "回复到 PR / MR") : (en ? "Session only" : "仅在会话内处理")} · {rule.lastCheckedAt ? (en ? `Last checked ${new Date(rule.lastCheckedAt).toLocaleString(locale)}` : `上次检查 ${new Date(rule.lastCheckedAt).toLocaleString(locale)}`) : (en ? "Never checked" : "尚未检查")}</small>
              {rule.lastError ? <p className="repo-rules-card__error">{rule.lastError}</p> : null}
              <div className="repo-rules-card__actions">
                <button type="button" disabled={busy} onClick={() => { setDraft(draftOf(rule)); setError(undefined); setStatus(undefined); }}>{en ? "Edit" : "编辑"}</button>
                <button type="button" disabled={busy || !rule.enabled} onClick={() => void act(() => onRunNow(rule.id), en ? `${rule.repo} check complete.` : `${rule.repo} 检查完成。`)}>{en ? "Check now" : "立即检查"}</button>
                <button type="button" className="repo-rules-card__delete" disabled={busy} onClick={() => void act(async () => { await onDelete(rule.id); if (draft?.id === rule.id) setDraft(undefined); }, en ? "Repository rule deleted." : "仓库规则已删除。")}>{en ? "Delete" : "删除"}</button>
              </div>
            </li>
          ))}
        </ul>
      ) : <p className="repo-rules-card__empty">{en ? "No repository rules yet. Add one to watch for new PRs / MRs automatically." : "还没有仓库规则。添加后即可自动发现新的 PR / MR。"}</p>}
      {draft ? (
        <form className="repo-rules-card__form" aria-label={draft.id ? (en ? "Edit repository rule" : "编辑仓库规则") : (en ? "Add repository rule" : "添加仓库规则")} onSubmit={(event) => { event.preventDefault(); save(); }}>
          <h4>{draft.id ? (en ? "Edit rule" : "编辑规则") : (en ? "New rule" : "新建规则")}</h4>
          <fieldset disabled={busy}>
            <div className="repo-rules-card__fields">
              <label>{en ? "Source" : "来源"}<select value={draft.source} onChange={(event) => sourceChanged(event.target.value as RepoRuleSource)}><option value="github">GitHub</option><option value="gitlab">GitLab</option></select></label>
              <label>{en ? "Host" : "主机"}<input value={draft.host ?? ""} list={draft.source === "gitlab" ? hostListId : undefined} placeholder={draft.source === "github" ? "github.com" : "gitlab.example.com"} onChange={(event) => patch({ host: event.target.value })} /></label>
              <datalist id={hostListId}>{hosts.map((host) => <option key={host} value={host} />)}</datalist>
              <label className="repo-rules-card__wide">{en ? "Repository path" : "仓库路径"}<input value={draft.repo} maxLength={500} placeholder={draft.source === "github" ? "owner/repo" : "group/subgroup/project"} onChange={(event) => patch({ repo: event.target.value })} /></label>
              <label className="repo-rules-card__wide">{en ? "Target branch (optional)" : "目标分支（可选）"}<input value={draft.targetBranch ?? ""} maxLength={255} placeholder={en ? "Leave blank to watch all target branches" : "留空则监控所有目标分支"} onChange={(event) => patch({ targetBranch: event.target.value })} /></label>
            </div>
            <fieldset className="repo-rules-card__trigger-options"><legend>{en ? "Triggers" : "触发条件"}</legend>
              {REPO_RULE_TRIGGERS.map((trigger) => <label key={trigger}><input type="checkbox" checked={draft.triggers.includes(trigger)} onChange={(event) => patch({ triggers: event.target.checked ? [...draft.triggers, trigger] : draft.triggers.filter((entry) => entry !== trigger) })} />{triggerLabel(trigger)}</label>)}
            </fieldset>
            <label className="repo-rules-card__switch"><input type="checkbox" role="switch" checked={draft.autoReply ?? false} aria-describedby={draft.autoReply ? replyHintId : undefined} onChange={(event) => patch({ autoReply: event.target.checked })} />{en ? "Auto-reply to PR / MR" : "自动回复到 PR / MR"}</label>
            {draft.autoReply ? <p id={replyHintId} className="repo-rules-card__hint">
              {draft.source === "github"
                ? (en ? "Also enable \"Post replies back to PRs\" in this Bot's GitHub connector settings above." : "还需在上方本 Bot 的 GitHub 连接器设置中开启「把回复发回 PR」。")
                : (en ? "Also enable \"Post replies back to MRs\" in this Bot's GitLab connector settings above." : "还需在上方本 Bot 的 GitLab 连接器设置中开启「把回复发回 MR」。")}
            </p> : null}
            <label className="repo-rules-card__switch"><input type="checkbox" role="switch" checked={draft.enabled} onChange={(event) => patch({ enabled: event.target.checked })} />{en ? "Enable rule" : "启用规则"}</label>
            {(draft.source === "github" && !githubConnected) || (draft.source === "gitlab" && !hosts.length) ? <p className="repo-rules-card__hint">{en ? "This source is not connected yet. You can save the rule now and run checks after connecting an account." : "此来源尚未连接。可先保存规则，连接账号后再检查。"}</p> : null}
            <div className="repo-rules-card__actions"><button className="repo-rules-card__primary" type="submit">{busy ? (en ? "Saving…" : "保存中…") : (en ? "Save rule" : "保存规则")}</button><button type="button" onClick={() => { setDraft(undefined); setError(undefined); }}>{en ? "Cancel" : "取消"}</button></div>
          </fieldset>
        </form>
      ) : null}
    </section>
  );
}
