// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { BotTemplate, BotTemplateCategory, BotTemplateConnectorKind, BotTemplateScheduleSpec } from "../../../shared/bot-core-contracts";
import {
  BOT_TEMPLATE_CATEGORIES, BOT_TEMPLATE_CATEGORY_LABELS, BOT_TEMPLATE_SKILL_LABELS, BOT_TEMPLATES, isBotTemplateSkill, templateText,
} from "../../../shared/bot-templates";
import type { Language } from "../../../shared/contracts";
import { REPO_RULE_TRIGGER_LABELS, type RepoRuleTrigger } from "../../../shared/repo-rules";
import { CloseSymbol } from "../workbench/symbols";
import { AvatarContent, AvatarSymbol } from "./avatars";
import type { NewBotDialogProps } from "./NewBotDialog";
import { DiscordIcon, GitHubIcon, GitLabIcon, LinearIcon, SlackIcon, WebhookIcon } from "./settings/BotConnectorIcons";
import "./bot-template-gallery.css";

const NARROW_WIDTH = 820;
const REPOSITORY_CONNECTORS = ["github", "gitlab"] as const;
const CONNECTORS = {
  github: { label: "GitHub", Icon: GitHubIcon },
  gitlab: { label: "GitLab", Icon: GitLabIcon },
  slack: { label: "Slack", Icon: SlackIcon },
  discord: { label: "Discord", Icon: DiscordIcon },
  linear: { label: "Linear", Icon: LinearIcon },
  webhook: { label: "Webhook", Icon: WebhookIcon },
} satisfies Record<BotTemplateConnectorKind, { label: string; Icon: typeof GitHubIcon }>;

const REPO_TRIGGER_LABELS_EN: Record<RepoRuleTrigger, string> = {
  pr_opened: "New pull or merge request",
  review_requested: "Review requested",
  head_updated: "New commit",
  ci_failed: "Failed CI check",
  mention: "@Bot mention",
};

const zh = {
  title: "Bot 模板", search: "搜索模板", categories: "模板分类", all: "全部", empty: "没有匹配的模板",
  import: "导入 Bot…", blank: "+ 空白 Bot", close: "关闭", list: "模板列表", preview: "模板预览",
  back: "← 返回模板列表", use: "使用", useTemplate: "使用模板…", needsSetup: "需要设置",
  inChat: "在它的聊天中", firstChat: "它首先会做什么", comesWith: "包含内容",
  trigger: "触发方式", firstChatBadge: "首次聊天", scheduleOff: "默认停用", connected: "已连接", disconnected: "未连接",
  configureAfterCreation: "创建后配置",
};
const en: typeof zh = {
  title: "Bot templates", search: "Search templates", categories: "Template categories", all: "All", empty: "No matching templates",
  import: "Import Bot…", blank: "+ Blank Bot", close: "Close", list: "Template list", preview: "Template preview",
  back: "← Back to templates", use: "Use", useTemplate: "Use template…", needsSetup: "Needs setup",
  inChat: "in its chat", firstChat: "What it does first", comesWith: "Comes with",
  trigger: "Trigger", firstChatBadge: "First chat", scheduleOff: "Off by default", connected: "Connected", disconnected: "Not connected",
  configureAfterCreation: "Configure after creation",
};

type ConnectorStatus = NewBotDialogProps["connectorStatus"];

function isLegacyRepositoryTemplate(id: string | undefined): boolean {
  return id === "pr-review" || id === "ci-failures";
}

export function templateNeedsRepository(template: BotTemplate | undefined): boolean {
  return Boolean(template?.repoTriggers?.length) || isLegacyRepositoryTemplate(template?.id);
}

export function templateTriggerSummary(template: BotTemplate, language?: Language): string | undefined {
  if (template.triggerSummary) return templateText(template.triggerSummary, language);
  if (template.repoTriggers?.length) {
    const labels = language === "en" ? REPO_TRIGGER_LABELS_EN : REPO_RULE_TRIGGER_LABELS;
    return template.repoTriggers.map((trigger) => labels[trigger]).join(language === "en" ? ", " : "、");
  }
  if (template.id === "pr-review") return language === "en" ? "New pull requests to review" : "新 PR 待审核";
  if (template.id === "ci-failures") return language === "en" ? "CI failures" : "CI 失败";
  return undefined;
}

function templateConnectors(template: BotTemplate): readonly BotTemplateConnectorKind[] {
  return template.connectors ?? (isLegacyRepositoryTemplate(template.id) ? REPOSITORY_CONNECTORS : []);
}

function matchesTemplate(template: BotTemplate, terms: readonly string[]): boolean {
  const skillTerms = template.skills.flatMap((skill) =>
    isBotTemplateSkill(skill) ? [skill, ...Object.values(BOT_TEMPLATE_SKILL_LABELS[skill])] : [skill]);
  const searchText = [
    template.id, template.category, ...Object.values(BOT_TEMPLATE_CATEGORY_LABELS[template.category]),
    ...Object.values(template.name), ...Object.values(template.line), ...skillTerms,
    ...templateConnectors(template).map((connector) => CONNECTORS[connector].label),
  ].join(" ").toLowerCase();
  return terms.every((term) => searchText.includes(term));
}

function TemplateAvatar({ template, name, size = "row" }: { template: BotTemplate; name: string; size?: "row" | "detail" | "chat" }): React.JSX.Element {
  return (
    <span className={`bot-avatar bot-avatar--animal bot-template-avatar bot-template-avatar--${size}`} aria-hidden="true">
      <AvatarContent appearance={{ avatar: template.animal, avatarKind: "animal" }} name={name} />
    </span>
  );
}

function TemplatePart({ icon, title, detail, badge, ready }: {
  icon: ReactNode; title: string; detail?: string; badge?: string; ready?: boolean;
}): React.JSX.Element {
  return (
    <li className="bot-template-detail__part">
      <span className="bot-template-detail__part-icon" aria-hidden="true">{icon}</span>
      <span className="bot-template-detail__part-text">
        <span>{title}</span>
        {detail ? <small>{detail}</small> : null}
      </span>
      {badge ? <span className="bot-template-badge" data-ready={ready}>{badge}</span> : null}
    </li>
  );
}

function scheduleTiming(schedule: BotTemplateScheduleSpec, language?: Language): string {
  if (schedule.kind === "daily") {
    const frequency = language === "en"
      ? (schedule.weekdaysOnly ? "Weekdays" : "Daily")
      : (schedule.weekdaysOnly ? "工作日" : "每天");
    return schedule.localTime ? `${frequency} ${schedule.localTime}` : frequency;
  }
  if (!schedule.intervalMinutes) return language === "en" ? "At intervals" : "按间隔运行";
  return language === "en" ? `Every ${schedule.intervalMinutes} min` : `每 ${schedule.intervalMinutes} 分钟`;
}

function TemplateDetail({ template, language, connectorStatus, disabled, onUse }: {
  template: BotTemplate; language?: Language; connectorStatus?: ConnectorStatus; disabled?: boolean; onUse(): void;
}): React.JSX.Element {
  const copy = language === "en" ? en : zh;
  const name = templateText(template.name, language);
  const summary = templateText(template.line, language);
  const trigger = templateTriggerSummary(template, language);
  const readiness = {
    github: connectorStatus?.githubConnected,
    gitlab: connectorStatus?.gitlabHosts && connectorStatus.gitlabHosts.length > 0,
    slack: connectorStatus?.slackConnected,
    discord: connectorStatus?.discordConnected,
    linear: connectorStatus?.linearConnected,
    webhook: undefined,
  };
  return (
    <>
      <div className="bot-template-detail__header">
        <div className="bot-template-detail__identity">
          <TemplateAvatar template={template} name={name} size="detail" />
          <div>
            <h3>{name}</h3>
            <div className="bot-template-detail__category">
              {templateText(BOT_TEMPLATE_CATEGORY_LABELS[template.category], language)}
              {template.needsSetup ? <span className="bot-template-badge bot-template-badge--setup">{copy.needsSetup}</span> : null}
            </div>
          </div>
        </div>
        <p className="bot-template-detail__summary" title={summary}>{summary}</p>
        <button type="button" className="bot-new-bot-button primary" disabled={disabled} onClick={onUse}>{copy.useTemplate}</button>
      </div>
      <div className="bot-template-detail__body">
        <div className="bot-template-detail__chat">
          <p className="bot-template-detail__chat-author">
            <TemplateAvatar template={template} name={name} size="chat" />
            <strong>{name}</strong> {copy.inChat}
          </p>
          {template.example.map((line, index) => <p key={index}>{templateText(line, language)}</p>)}
        </div>
        <section>
          <h4>{copy.firstChat}</h4>
          <p>{templateText(template.firstChat, language)}</p>
        </section>
        <section>
          <h4>{copy.comesWith}</h4>
          <ul className="bot-template-detail__parts">
            {template.skills.map((skill) => (
              <TemplatePart key={skill} icon={<AvatarSymbol id="book" size={16} />}
                title={isBotTemplateSkill(skill) ? templateText(BOT_TEMPLATE_SKILL_LABELS[skill], language) : skill}
                detail={isBotTemplateSkill(skill) ? skill : undefined} />
            ))}
            {trigger ? (
              <TemplatePart icon={<AvatarSymbol id="bolt" size={16} />} title={copy.trigger} detail={trigger} badge={copy.firstChatBadge} />
            ) : null}
            {template.schedules?.map((schedule, index) => (
              <TemplatePart key={`schedule-${index}`} icon={<AvatarSymbol id="calendar" size={16} />}
                title={templateText(schedule.name, language)} detail={scheduleTiming(schedule, language)} badge={copy.scheduleOff} />
            ))}
            {templateConnectors(template).map((connector) => {
              const { label, Icon } = CONNECTORS[connector];
              const ready = readiness[connector];
              const account = connector === "github" ? connectorStatus?.githubAccount
                : connector === "gitlab" ? connectorStatus?.gitlabHosts?.join("、") : undefined;
              return <TemplatePart key={connector} icon={<Icon />} title={label} detail={ready ? account : undefined}
                badge={ready === undefined ? copy.configureAfterCreation : ready ? copy.connected : copy.disconnected} ready={ready} />;
            })}
          </ul>
        </section>
      </div>
    </>
  );
}

export function BotTemplatePicker({ active, onPick, onBlank, onImport, onClose, disabled, language, connectorStatus, listFooter, feedback }: {
  active: boolean;
  onPick(template: BotTemplate): void;
  onBlank(): void;
  onImport(): void;
  onClose(): void;
  disabled?: boolean;
  language?: Language;
  connectorStatus?: ConnectorStatus;
  listFooter: ReactNode;
  feedback?: ReactNode;
}): React.JSX.Element {
  const copy = language === "en" ? en : zh;
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<BotTemplateCategory | null>(null);
  const [selectedId, setSelectedId] = useState<string>();
  const [narrow, setNarrow] = useState(() => window.innerWidth < NARROW_WIDTH);
  const [detailOpen, setDetailOpen] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const detailOnly = narrow && detailOpen;
  const terms = query.toLowerCase().trim().split(/\s+/u).filter(Boolean);
  const filtered = BOT_TEMPLATES.filter((template) => (!category || template.category === category) && matchesTemplate(template, terms));
  const groups = BOT_TEMPLATE_CATEGORIES.map((group) => ({
    category: group,
    templates: filtered.filter((template) => template.category === group),
  })).filter((group) => group.templates.length);
  const selected = filtered.find((template) => template.id === selectedId) ?? groups[0]?.templates[0];

  useEffect(() => {
    const resize = (): void => {
      const isNarrow = window.innerWidth < NARROW_WIDTH;
      setNarrow(isNarrow);
      if (!isNarrow) setDetailOpen(false);
    };
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);

  useEffect(() => {
    if (active) (detailOnly ? back : search).current?.focus({ preventScroll: true });
  }, [active, detailOnly]);

  const useTemplate = (template: BotTemplate): void => {
    setSelectedId(template.id);
    onPick(template);
  };

  return (
    <div className="bot-template-gallery" hidden={!active} data-narrow={narrow}>
      <header className="bot-new-bot-header">
        <h2>{copy.title}</h2>
        <div className="bot-template-gallery__actions">
          <button type="button" className="bot-new-bot-button bot-new-bot-button--quiet" disabled={disabled} onClick={onImport}>{copy.import}</button>
          <button type="button" className="bot-new-bot-button" disabled={disabled} onClick={onBlank}>{copy.blank}</button>
          <button type="button" className="bot-close-button" aria-label={copy.close} onClick={onClose}><CloseSymbol size={14} /></button>
        </div>
      </header>
      <div className="bot-template-gallery__panes">
        <div className="bot-template-gallery__list-pane" role="region" aria-label={copy.list} hidden={detailOnly}>
          <div className="bot-template-gallery__filters">
            <div className="bot-template-gallery__search">
              <svg viewBox="0 0 24 24" width="16" height="16" className="bot-symbol" aria-hidden="true">
                <circle cx="10.5" cy="10.5" r="6" /><path d="m15 15 4 4" />
              </svg>
              <input ref={search} type="search" aria-label={copy.search} placeholder={copy.search} value={query} disabled={disabled}
                onChange={(event) => { setQuery(event.target.value); if (list.current) list.current.scrollTop = 0; }} />
            </div>
            <div className="bot-template-gallery__categories" role="group" aria-label={copy.categories}>
              {[null, ...BOT_TEMPLATE_CATEGORIES].map((option) => (
                <button key={option ?? "all"} type="button" aria-pressed={category === option} disabled={disabled}
                  onClick={() => { setCategory(option); if (list.current) list.current.scrollTop = 0; }}>
                  {option ? templateText(BOT_TEMPLATE_CATEGORY_LABELS[option], language) : copy.all}
                </button>
              ))}
            </div>
          </div>
          <div ref={list} className="bot-template-gallery__list">
            {groups.map((group) => (
              <section key={group.category}>
                <h3>{templateText(BOT_TEMPLATE_CATEGORY_LABELS[group.category], language)}</h3>
                <ul>
                  {group.templates.map((template) => {
                    const name = templateText(template.name, language);
                    const current = selected?.id === template.id;
                    return (
                      <li key={template.id} className="bot-template-row" data-selected={current}>
                        <button type="button" className="bot-template-row__preview"
                          aria-label={language === "en" ? `Preview ${name}` : `预览 ${name}`} aria-pressed={current} disabled={disabled}
                          onClick={() => { setSelectedId(template.id); if (narrow) setDetailOpen(true); }}
                          onDoubleClick={() => useTemplate(template)}>
                          <TemplateAvatar template={template} name={name} />
                          <span className="bot-template-row__text">
                            <span className="bot-template-row__title">
                              <strong>{name}</strong>
                              {template.needsSetup ? <span className="bot-template-badge bot-template-badge--setup">{copy.needsSetup}</span> : null}
                            </span>
                            <small>{templateText(template.line, language)}</small>
                          </span>
                        </button>
                        <button type="button" className="bot-new-bot-button bot-template-row__use" aria-label={name}
                          aria-description={copy.useTemplate} title={`${copy.use} ${name}`} disabled={disabled} onClick={() => useTemplate(template)}>
                          {copy.use}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))}
            {groups.length === 0 ? <p className="bot-template-gallery__empty" role="status">{copy.empty}</p> : null}
          </div>
          <div className="bot-template-gallery__list-footer">{listFooter}</div>
        </div>
        {selected && (!narrow || detailOnly) ? (
          <aside className="bot-template-detail" role="region" aria-label={copy.preview}>
            {detailOnly ? (
              <button ref={back} type="button" className="bot-new-bot-button bot-new-bot-button--quiet bot-template-detail__back"
                disabled={disabled} onClick={() => setDetailOpen(false)}>{copy.back}</button>
            ) : null}
            <TemplateDetail key={selected.id} template={selected} language={language} connectorStatus={connectorStatus}
              disabled={disabled} onUse={() => useTemplate(selected)} />
          </aside>
        ) : null}
      </div>
      {feedback ? <div className="bot-template-gallery__feedback">{feedback}</div> : null}
    </div>
  );
}
