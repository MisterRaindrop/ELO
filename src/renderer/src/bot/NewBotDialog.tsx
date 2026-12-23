// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// The new-Bot flow: describe what the Bot is for (or pick a template), get a suggested name and a soul
// draft, then an identity card to edit before creating it. The new Bot wears an animal no other Bot wears.
import { useEffect, useId, useRef, useState } from "react";
import { botAnimalFor, botAnimals } from "../../../shared/bot-animals";
import type { BotRecord } from "../../../shared/bot-contracts";
import { botCoreChannels, type BotIdentitySuggestion, type BotTemplate, type NewBotResult } from "../../../shared/bot-core-contracts";
import { BOT_IMPORT_APP_LABELS, botShareChannels, type BotImportSource } from "../../../shared/bot-package";
import { BOT_TEMPLATE_SKILL_LABELS, botTemplate, isBotTemplateSkill, templateText } from "../../../shared/bot-templates";
import type { Language } from "../../../shared/contracts";
import { activeLanguage } from "../locale";
import { validRepoRuleHost, validRepoRuleSlug } from "../connectors/RepoRulesCard";
import { CloseSymbol } from "../workbench/symbols";
import { animalLabel, animalPicture } from "./animal-avatars";
import { AvatarContent } from "./avatars";
import type { BotClient } from "./bot-client";
import { newClientMessageId } from "./bot-client";
import { botCoreCopy } from "./bot-core-copy";
import { BotNameSuggestion, takeSuggestionOnTab } from "./BotNameSuggestion";
import { BotTemplatePicker, templateNeedsRepository, templateTriggerSummary } from "./BotTemplatePicker";
import { errorMessage } from "./use-bot-core";
import { ImportBotDialog } from "./sharing/ImportBotDialog";
import "./bot-core.css";

/** What a new Bot's described purpose may hold. */
const PURPOSE_MAX = 2_000;

interface Card {
  suggestion: BotIdentitySuggestion;
  templateId?: string;
  name: string;
  line: string;
  soul: string;
  animal: string;
  kept: ReadonlySet<string>;
}

export interface NewBotSetup {
  repoSlug?: string;
  workspacePath?: string;
  source?: "github" | "gitlab";
  host?: string;
  runTestNow?: boolean;
}

export function githubEnterpriseHost(host?: string): string | undefined {
  const normalized = host?.trim().toLowerCase();
  return normalized && normalized !== "github.com" ? normalized : undefined;
}

export interface NewBotDialogProps {
  client: BotClient;
  /** The Bots there are now: the suggestion and the animal avoid theirs. */
  bots: readonly BotRecord[];
  language?: Language;
  connectorStatus?: {
    githubConnected?: boolean;
    githubAccount?: string;
    githubHost?: string;
    gitlabHosts?: string[];
    slackConnected?: boolean;
    discordConnected?: boolean;
    linearConnected?: boolean;
  };
  recentProjects?: Array<{ label: string; path: string }>;
  onPickRepoFolder?: () => Promise<string | undefined>;
  startAt?: "gallery" | "blank" | "import";
  onClose(): void;
  /** The caller applies the selected repository and workspace after creation. */
  onCreated(result: NewBotResult & { templateId?: string; setup?: NewBotSetup }): void;
}

/** An animal no other Bot wears: the preferred one while free, else one picked at random. */
function freeAnimal(bots: readonly Pick<BotRecord, "avatar" | "avatarKind">[], preferred?: string): string {
  const taken = new Set(bots.filter((bot) => bot.avatarKind === "animal").map((bot) => bot.avatar));
  return preferred && !taken.has(preferred) ? preferred : botAnimalFor(newClientMessageId(), taken);
}

/** The next animal after `current` that no other Bot wears, round the list. */
function nextAnimal(bots: readonly Pick<BotRecord, "avatar" | "avatarKind">[], current: string): string {
  const taken = new Set(bots.filter((bot) => bot.avatarKind === "animal").map((bot) => bot.avatar));
  const start = botAnimals.findIndex((animal) => animal.id === current);
  for (let step = 1; step <= botAnimals.length; step += 1) {
    const candidate = botAnimals[(start + step) % botAnimals.length].id;
    if (!taken.has(candidate)) return candidate;
  }
  return current;
}

/** The soul's heading follows the name while it still names the Bot by its old name. */
function renamedSoul(soul: string, from: string, to: string): string {
  const heading = `# ${from}`;
  return from && to && (soul.startsWith(`${heading}\n`) || soul === heading) ? `# ${to}${soul.slice(heading.length)}` : soul;
}

export function NewBotDialog({ client, bots, language, onClose, onCreated, connectorStatus, recentProjects = [], onPickRepoFolder, startAt }: NewBotDialogProps): React.JSX.Element {
  const lang = activeLanguage(language);
  const en = lang === "en";
  const copy = botCoreCopy(lang);
  const gitlabHosts = connectorStatus?.gitlabHosts ?? [];
  const defaultGitlabHost = gitlabHosts[0] ?? "";
  const [page, setPage] = useState<"gallery" | "purpose">(startAt === "blank" ? "purpose" : "gallery");
  const [purpose, setPurpose] = useState("");
  const purposeInput = useRef<HTMLTextAreaElement>(null);
  const [card, setCard] = useState<Card>();
  const [suggesting, setSuggesting] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");
  const [repoSlug, setRepoSlug] = useState("");
  const [workspacePath, setWorkspacePath] = useState("");
  const workspacePathId = useId();
  const [source, setSource] = useState<"github" | "gitlab">("github");
  const [host, setHost] = useState(defaultGitlabHost);
  useEffect(() => {
    if (source === "gitlab") setHost((current) => current || defaultGitlabHost);
  }, [source, defaultGitlabHost]);
  const [pickingFolder, setPickingFolder] = useState(false);
  const folderPickRun = useRef(0);
  const creatingRef = useRef(false);
  const suggestingRef = useRef(false);
  // Import from a file or another app (bot/sharing); the line says what was found on this Mac.
  const [importing, setImporting] = useState(startAt === "import");
  const importRoot = useRef<HTMLDivElement>(null);
  const [found, setFound] = useState<{ label: string; count: number }>();
  useEffect(() => {
    let live = true;
    void Promise.resolve().then(() => client.invoke<BotImportSource[]>(botShareChannels.importSources)).then((sources) => {
      const source = Array.isArray(sources) ? sources.find((entry) => entry.bots.length > 0) : undefined;
      if (live && source) setFound({ label: BOT_IMPORT_APP_LABELS[source.app], count: source.bots.length });
    }, () => undefined);
    return () => { live = false; };
  }, [client]);
  useEffect(() => {
    if (importing) importRoot.current?.querySelector<HTMLButtonElement>("button")?.focus();
  }, [importing]);
  const purposeOpen = page === "purpose" && !card && !importing;
  useEffect(() => {
    if (purposeOpen) purposeInput.current?.focus({ preventScroll: true });
  }, [purposeOpen]);

  const suggest = (template?: BotTemplate, skip = false): void => {
    if (suggestingRef.current) return;
    const description = template ? "" : purpose.trim();
    setError("");
    folderPickRun.current += 1;
    setPickingFolder(false);
    setRepoSlug("");
    setWorkspacePath("");
    setSource("github");
    setHost(defaultGitlabHost);
    const fill = (suggestion: BotIdentitySuggestion): void => {
      setCard({
        suggestion, ...(template ? { templateId: template.id } : {}), name: "", line: suggestion.purpose, soul: suggestion.soul,
        animal: freeAnimal(bots, template?.animal), kept: new Set(template?.skills ?? []),
      });
    };
    if (skip) {
      fill({ name: "", purpose: description, soul: "", by: "draft" });
      return;
    }
    suggestingRef.current = true;
    setSuggesting(true);
    void client.invoke<BotIdentitySuggestion>(botCoreChannels.suggestIdentity, { purpose: description, ...(template ? { templateId: template.id } : {}) })
      .then(fill, (reason: unknown) => setError(errorMessage(reason)))
      .finally(() => {
        suggestingRef.current = false;
        setSuggesting(false);
      });
  };

  const effectiveName = (current: Card): string => current.name.trim() || current.suggestion.name;
  const rename = (name: string): void => setCard((current) => current && {
    ...current, name, soul: renamedSoul(current.soul, effectiveName(current), name.trim() || current.suggestion.name),
  });

  const template = botTemplate(card?.templateId);
  const runnable = templateNeedsRepository(template);
  const slug = repoSlug.trim();
  const validSlug = repoSlug === "" || validRepoRuleSlug(slug.replace(/\.git$/iu, ""), source);
  const repoError = slug.length > 200 ? (en ? "Repository path cannot exceed 200 characters." : "仓库路径不能超过 200 个字符。")
    : validSlug ? "" : (en ? "Enter repository as owner/repo (GitLab subgroups supported)" : "请输入 owner/repo 格式的仓库（GitLab 可含子组）");
  const ruleHost = source === "gitlab" ? host.trim().toLowerCase() : githubEnterpriseHost(connectorStatus?.githubHost);
  const validHost = source !== "gitlab" || validRepoRuleHost(ruleHost ?? "", source);
  const pickFolder = async (): Promise<void> => {
    if (!onPickRepoFolder || pickingFolder || creatingRef.current) return;
    const run = ++folderPickRun.current;
    setPickingFolder(true);
    setError("");
    try {
      const path = await onPickRepoFolder();
      if (run === folderPickRun.current && path) setWorkspacePath(path);
    } catch (reason) {
      if (run === folderPickRun.current) setError(errorMessage(reason));
    } finally {
      if (run === folderPickRun.current) setPickingFolder(false);
    }
  };

  const create = (): void => {
    if (!card || creatingRef.current || pickingFolder) return;
    const name = effectiveName(card);
    if (!name) { setError(copy.newBot.name); return; }
    if (runnable && repoError) { setError(repoError); return; }
    if (runnable && !validHost) { setError(en ? "Enter a valid GitLab hostname (no protocol or path)" : "请填写有效的 GitLab 主机名（不含协议或路径）"); return; }
    creatingRef.current = true;
    setCreating(true);
    setError("");
    void client.invoke<NewBotResult>(botCoreChannels.createBot, {
      draft: { name, avatar: card.animal, avatarKind: "animal", responsibility: card.line.trim(), environment: en ? "Any host" : "不限主机" },
      ...(card.soul.trim() ? { soul: card.soul } : {}),
      ...(card.templateId ? { templateId: card.templateId, skills: [...card.kept] } : {}),
    }).then((result) => onCreated(runnable ? { ...result, templateId: card.templateId, setup: {
      ...(slug ? { repoSlug: slug } : {}),
      ...(workspacePath ? { workspacePath } : {}),
      source,
      ...(ruleHost ? { host: ruleHost } : {}),
    } } : result), (reason: unknown) => setError(errorMessage(reason))).finally(() => {
      creatingRef.current = false;
      setCreating(false);
    });
  };

  const gallery = page === "gallery" && !card;
  const goBack = (): void => {
    folderPickRun.current += 1;
    setPickingFolder(false);
    if (card) setCard(undefined);
    else setPage("gallery");
    setError("");
  };
  const feedback = error ? <span className="bot-core__error" role="alert">{error}</span> : null;
  const canCreate = card && !creating && !pickingFolder && effectiveName(card) && (!runnable || (!repoError && validHost));

  return (
    <>
      <div className="bot-modal-backdrop bot-modal-backdrop--standalone bot-new-bot-backdrop" role="presentation" hidden={importing}
        onMouseDown={(event) => { if (event.target === event.currentTarget && !creatingRef.current) onClose(); }}>
        <section className={`bot-new-bot-surface ${gallery ? "bot-template-dialog" : "bot-create-dialog"}`}
          role="dialog" aria-modal="true" aria-label={copy.newBot.title}
          onKeyDown={(event) => {
            // Escape inside an IME only dismisses the candidate window.
            if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
            event.stopPropagation();
            if (!creatingRef.current) onClose();
          }}>
          <BotTemplatePicker active={gallery && !importing} language={lang} connectorStatus={connectorStatus} disabled={suggesting}
            onPick={(picked) => suggest(picked)} onBlank={() => { setError(""); setPage("purpose"); }}
            onImport={() => setImporting(true)} onClose={onClose}
            listFooter={<>
              {found ? (
                <div className="bot-new-bot__import">
                  <small>{en ? `Found ${found.count} bots in ${found.label}.` : `在 ${found.label} 里找到 ${found.count} 个 Bot。`}</small>
                  <button type="button" className="bot-new-bot-button bot-new-bot-button--quiet" disabled={suggesting}
                    onClick={() => setImporting(true)}>{en ? "Bring one over" : "带一个过来"}</button>
                </div>
              ) : null}
              <button type="button" className="bot-new-bot-button bot-new-bot-button--quiet" disabled={suggesting}
                onClick={() => suggest(undefined, true)}>{copy.newBot.skip}</button>
            </>}
            feedback={feedback ?? (suggesting ? <span role="status">{copy.newBot.suggesting}</span> : null)} />
          <header className="bot-new-bot-header" hidden={gallery}>
            <h2>{copy.newBot.title}</h2>
            <button type="button" className="bot-close-button" aria-label={copy.newBot.close} disabled={creating} onClick={onClose}>
              <CloseSymbol size={14} />
            </button>
          </header>
          <div className="bot-create-dialog__body" hidden={gallery}>
            <label hidden={!purposeOpen}>
              <span className="bot-new-bot__label">{copy.newBot.purpose}</span>
              <textarea ref={purposeInput} value={purpose} maxLength={PURPOSE_MAX} rows={4} placeholder={copy.newBot.purposePlaceholder} disabled={suggesting}
                onChange={(event) => setPurpose(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    suggest(undefined, !purpose.trim());
                  }
                }} />
            </label>
            {card ? (
              <>
                <div className="bot-new-bot__identity">
                  <button type="button" className="bot-new-bot__animal" aria-label={copy.newBot.animal} disabled={creating}
                    onClick={() => setCard({ ...card, animal: nextAnimal(bots, card.animal) })}>
                    <span className="bot-avatar bot-avatar--large bot-avatar--animal" aria-hidden="true">
                      <AvatarContent appearance={{ avatar: card.animal, avatarKind: "animal" }} name={effectiveName(card) || "Bot"} />
                    </span>
                  </button>
                  <div className="bot-new-bot__name">
                    <label>
                      <span className="bot-new-bot__label">{copy.newBot.name}</span>
                      <input autoFocus value={card.name} maxLength={80} placeholder={card.suggestion.name || copy.newBot.name} disabled={creating}
                        onChange={(event) => rename(event.target.value)}
                        onKeyDown={(event) => {
                          if (!card.name && takeSuggestionOnTab(event, card.suggestion.name || undefined, rename)) return;
                          if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); create(); }
                        }} />
                    </label>
                    {card.suggestion.name ? (
                      <BotNameSuggestion suggestion={card.name ? undefined : card.suggestion.name} onTake={rename} label={copy.newBot.useName} tab={copy.newBot.tab} />
                    ) : null}
                    {template ? <small className="bot-core__hint">{copy.newBot.fromTemplate(templateText(template.name, lang))}</small> : null}
                  </div>
                </div>
                <div className="bot-new-bot__animals" role="group" aria-label={copy.newBot.animal}>
                  {botAnimals.map((animal) => {
                    const worn = bots.some((bot) => bot.avatarKind === "animal" && bot.avatar === animal.id);
                    const picture = animalPicture(animal.id);
                    const label = animalLabel(animal, lang);
                    return (
                      <button key={animal.id} type="button" aria-label={en ? `Choose animal ${label}` : `选择动物 ${label}`} aria-pressed={card.animal === animal.id}
                        disabled={worn || creating} title={worn ? (en ? `${label} (already in use)` : `${label}（已有 Bot 戴着）`) : label}
                        onClick={() => setCard({ ...card, animal: animal.id })}>
                        {picture ? <img src={picture} alt="" draggable={false} /> : animal.emoji}
                      </button>
                    );
                  })}
                </div>
                <label>
                  <span className="bot-new-bot__label">{copy.newBot.line}</span>
                  <input value={card.line} maxLength={200} placeholder={copy.newBot.linePlaceholder} disabled={creating}
                    onChange={(event) => setCard({ ...card, line: event.target.value })} />
                </label>
                {runnable && template ? (
                  <section className="bot-new-bot__setup" aria-label={en ? "Runtime configuration" : "运行配置"}>
                    <h3>{en ? "Runtime configuration" : "运行配置"}</h3>
                    <p>{templateTriggerSummary(template, lang)} → {en ? "Posts results to this chat" : "结果发到本对话"}</p>
                    <div className="bot-new-bot__readiness" role="group" aria-label={en ? "Prerequisites" : "前置检查"}>
                      <span className="bot-core__hint" data-ready={connectorStatus?.githubConnected ?? "unknown"}>
                        {connectorStatus?.githubConnected === true ? (en ? `✓ GitHub (gh) connected${connectorStatus.githubAccount ? ` · ${connectorStatus.githubAccount}` : ""}` : `✓ GitHub (gh) 已连接${connectorStatus.githubAccount ? ` · ${connectorStatus.githubAccount}` : ""}`)
                          : connectorStatus?.githubConnected === false ? (en ? "⚠ GitHub not connected yet; you can sign in under Connectors after creation" : "⚠ GitHub 尚未连接，创建后可在连接器中登录") : (en ? "GitHub (gh) connection status pending" : "GitHub (gh) 连接状态待检查")}
                      </span>
                      <span className="bot-core__hint" data-ready={connectorStatus?.gitlabHosts ? gitlabHosts.length > 0 : "unknown"}>
                        {gitlabHosts.length ? (en ? `✓ GitLab connected · ${gitlabHosts.join(", ")}` : `✓ GitLab 已连接 · ${gitlabHosts.join("、")}`)
                          : connectorStatus?.gitlabHosts ? (en ? "⚠ GitLab not connected yet; you can sign in under Connectors after creation" : "⚠ GitLab 尚未连接，创建后可在连接器中登录") : (en ? "GitLab connection status pending" : "GitLab 连接状态待检查")}
                      </span>
                    </div>
                    <div className="bot-new-bot__setup-fields">
                      <label>
                        <span className="bot-new-bot__label">{en ? "Repository source" : "仓库来源"}</span>
                        <select value={source} disabled={creating} onChange={(event) => setSource(event.target.value === "gitlab" ? "gitlab" : "github")}>
                          <option value="github">GitHub</option><option value="gitlab">GitLab</option>
                        </select>
                      </label>
                      {source === "gitlab" ? (
                        <label>
                          <span className="bot-new-bot__label">{en ? "GitLab host" : "GitLab 主机"}</span>
                          {gitlabHosts.length > 1
                            ? <select aria-label={en ? "GitLab host" : "GitLab 主机"} required value={host} disabled={creating} onChange={(event) => setHost(event.target.value)}>
                              {gitlabHosts.map((entry) => <option key={entry} value={entry}>{entry}</option>)}
                            </select>
                            : <input aria-label={en ? "GitLab host" : "GitLab 主机"} required value={host} placeholder="gitlab.example.com" disabled={creating}
                              aria-invalid={!validHost} onChange={(event) => setHost(event.target.value)} />}
                          {!validHost ? <small className="bot-core__error" role="alert">{en ? "Enter a valid GitLab hostname (no protocol or path)" : "请填写有效的 GitLab 主机名（不含协议或路径）"}</small> : null}
                        </label>
                      ) : null}
                      <label>
                        <span className="bot-new-bot__label">{en ? "Repository" : "选择仓库"}</span>
                        <input aria-label={en ? "Repository (owner/repo)" : "仓库（owner/repo）"} value={repoSlug} placeholder="owner/repo" disabled={creating}
                          aria-invalid={Boolean(repoError)} onChange={(event) => setRepoSlug(event.target.value)} />
                        {repoError ? <small className="bot-core__error" role="alert">{repoError}</small> : null}
                      </label>
                      {recentProjects.length ? (
                        <label>
                          <span className="bot-new-bot__label">{en ? "Recent projects" : "最近项目"}</span>
                          <select value={recentProjects.some((project) => project.path === workspacePath) ? workspacePath : ""}
                            aria-describedby={workspacePath ? workspacePathId : undefined} disabled={creating || pickingFolder}
                            onChange={(event) => setWorkspacePath(event.target.value)}>
                            <option value="">{en ? "Choose a recent project…" : "选择最近项目…"}</option>
                            {recentProjects.map((project) => <option key={project.path} value={project.path}>{project.label}</option>)}
                          </select>
                        </label>
                      ) : null}
                      {onPickRepoFolder ? (
                        <button type="button" className="bot-new-bot-button bot-new-bot__pick-folder" disabled={creating || pickingFolder}
                          onClick={() => void pickFolder()}>{pickingFolder ? (en ? "Choosing…" : "正在选择…") : (en ? "Choose local folder" : "选择本地目录")}</button>
                      ) : null}
                    </div>
                    {workspacePath ? (
                      <div className="bot-new-bot__workspace">
                        <p id={workspacePathId}>{en ? `Workspace: ${workspacePath}` : `工作区：${workspacePath}`}</p>
                        <button type="button" className="bot-new-bot-button bot-new-bot-button--quiet" disabled={creating || pickingFolder}
                          onClick={() => setWorkspacePath("")}>{en ? "Clear folder" : "清除目录"}</button>
                      </div>
                    ) : null}
                    <small className="bot-core__hint">{en ? "Saved automatically after creation; adjust or run a check anytime under Connectors." : "创建后自动保存配置，可在连接器中随时调整或立即检查。"}</small>
                  </section>
                ) : null}
                {template && template.skills.length ? (
                  <fieldset className="bot-new-bot__skills">
                    <legend className="bot-new-bot__label">{copy.newBot.skills}</legend>
                    {template.skills.filter(isBotTemplateSkill).map((skill) => (
                      <label key={skill} className="bot-new-bot__skill">
                        <input type="checkbox" checked={card.kept.has(skill)} disabled={creating} onChange={(event) => {
                          const kept = new Set(card.kept);
                          if (event.target.checked) kept.add(skill); else kept.delete(skill);
                          setCard({ ...card, kept });
                        }} />
                        <span className="bot-new-bot__skill-text">
                          <span>{templateText(BOT_TEMPLATE_SKILL_LABELS[skill], lang)}</span>
                          <code>{skill}</code>
                        </span>
                      </label>
                    ))}
                  </fieldset>
                ) : null}
                {card.suggestion.by === "draft" && purpose.trim() && !template ? <small className="bot-core__hint" role="status">{copy.newBot.drafted}</small> : null}
                <details className="bot-create-advanced">
                  <summary>{en ? "Soul and working principles (optional)" : "灵魂与工作原则（可选编辑）"}</summary>
                  <label>
                    <span className="bot-new-bot__label">{copy.newBot.soul}</span>
                    <textarea value={card.soul} rows={9} spellCheck={false} disabled={creating} onChange={(event) => setCard({ ...card, soul: event.target.value })} />
                  </label>
                  <small className="bot-core__hint">{copy.newBot.soulHint}</small>
                </details>
              </>
            ) : null}
          </div>
          <footer className="bot-create-dialog__footer" hidden={gallery}>
            {feedback}
            <div className="bot-create-dialog__actions">
              <button type="button" className="bot-new-bot-button" disabled={creating || suggesting} onClick={goBack}>{copy.newBot.back}</button>
              <div>
                {card ? (
                  <button type="button" className="bot-new-bot-button primary" disabled={!canCreate}
                    onClick={create}>{creating ? copy.newBot.creating : copy.newBot.create}</button>
                ) : (
                  <>
                    <button type="button" className="bot-new-bot-button bot-new-bot-button--quiet" disabled={suggesting}
                      onClick={() => suggest(undefined, true)}>{copy.newBot.skip}</button>
                    <button type="button" className="bot-new-bot-button primary" disabled={suggesting}
                      onClick={() => suggest(undefined, !purpose.trim())}>{suggesting ? copy.newBot.suggesting : copy.newBot.next}</button>
                  </>
                )}
              </div>
            </div>
          </footer>
        </section>
      </div>
      {importing ? (
        <div ref={importRoot}>
          <ImportBotDialog client={client} bots={bots} language={lang} onBack={() => setImporting(false)} onClose={onClose} onCreated={onCreated} />
        </div>
      ) : null}
    </>
  );
}
