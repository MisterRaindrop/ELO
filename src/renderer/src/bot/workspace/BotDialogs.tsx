import { findModelOption } from "../../../../shared/agent-launch-selection";
import type { Dispatch, SetStateAction } from "react";
import type { HostSnapshot, Language } from "../../../../shared/contracts";
import type {
  BrainModelOption,
  GroupBoardEntry,
  ReasoningEffort,
} from "../../../../shared/bot-contracts";
import type { AgentBackendDescription } from "../../../../shared/execution-contracts";
import { animalLabel, animalPicture, botAnimals } from "../animal-avatars";
import {
  AvatarContent,
  AvatarSymbol,
  avatarColors,
  avatarLabel,
  avatarStyle,
  avatarSymbols,
  emojiGroups,
} from "../avatars";
import type { BotClient } from "../bot-client";
import { BotProfilePanel, type BotProfileSection } from "../BotProfilePanel";
import { botRunsOnBackends } from "../bot-runs-on";
import { BotSharingSection } from "../sharing/BotSharingSection";
import {
  botEfforts,
  brainModel,
  defaultAvatar,
  effortLabels,
  type BotContact,
  type BotDraft,
  type BotModelGroup,
} from "./workspace-helpers";
import {
  BotAvatar,
  CheckIcon,
  ChevronDownIcon,
  CloseIcon,
  FolderIcon,
  PencilIcon,
  PeopleIcon,
  PlusIcon,
  RemoveIcon,
  SearchIcon,
  ServerIcon,
} from "./workspace-icons";

export interface NewChatDialogProps {
  en: boolean;
  newChatGroupOnly: boolean;
  contactSearch: string;
  onContactSearchChange(value: string): void;
  filteredBots: readonly BotContact[];
  allBots: readonly BotContact[];
  selectedContacts: readonly string[];
  onToggleContact(botId: string): void;
  onOpenNewBot(): void;
  onImportBot(): void;
  onOpenBotSettings(bot: BotContact): void;
  groupName: string;
  onGroupNameChange(value: string): void;
  canStartConversation: boolean;
  startingConversation: boolean;
  canDismiss(): boolean;
  onClose(): void;
  onStart(): void;
}

export function NewChatDialog({
  en,
  newChatGroupOnly,
  contactSearch,
  onContactSearchChange,
  filteredBots,
  allBots,
  selectedContacts,
  onToggleContact,
  onOpenNewBot,
  onImportBot,
  onOpenBotSettings,
  groupName,
  onGroupNameChange,
  canStartConversation,
  startingConversation,
  canDismiss,
  onClose,
  onStart,
}: NewChatDialogProps): React.JSX.Element {
  return (
    <div className="bot-modal-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget && canDismiss()) onClose();
    }}>
      <section className="bot-contact-modal" role="dialog" aria-modal="true" aria-label={newChatGroupOnly ? (en ? "New group chat" : "新建群聊") : (en ? "New chat" : "发起新对话")}>
        <div className="bot-contact-modal__left">
          <header>
            <div className="bot-search-field">
              <SearchIcon />
              <input
                autoFocus
                type="search"
                placeholder={en ? "Search Bots" : "搜索 Bot"}
                aria-label={en ? "Search Bots" : "搜索 Bot"}
                value={contactSearch}
                onChange={(event) => onContactSearchChange(event.target.value)}
              />
            </div>
            <div className="bot-contact-modal__actions">
              <button type="button" className="bot-create-bot" onClick={onOpenNewBot}><PlusIcon />{en ? "Create Bot" : "创建 Bot"}</button>
              <button type="button" className="bot-create-bot" onClick={onImportBot}><FolderIcon />{en ? "Import Bot" : "导入 Bot"}</button>
            </div>
          </header>
          <div className="bot-contact-list">
            {filteredBots.map((bot) => (
              <label key={bot.id} className={selectedContacts.includes(bot.id) ? "selected" : ""}>
                <input
                  type="checkbox"
                  checked={selectedContacts.includes(bot.id)}
                  onChange={() => onToggleContact(bot.id)}
                />
                <span className="bot-check" aria-hidden="true"><CheckIcon /></span>
                <BotAvatar bot={bot} />
                <span className="bot-contact-list__text"><strong>{bot.name}</strong><small>{bot.responsibility}</small></span>
                <button
                  type="button"
                  className="bot-contact-list__edit"
                  aria-label={en ? `Edit ${bot.name}` : `编辑 ${bot.name}`}
                  title={en ? "Edit Bot profile" : "编辑 Bot 资料"}
                  onClick={(event) => {
                    // Inside the label: editing must not also tick the contact.
                    event.preventDefault();
                    event.stopPropagation();
                    onOpenBotSettings(bot);
                  }}
                ><PencilIcon /></button>
              </label>
            ))}
            {filteredBots.length === 0 ? <p className="bot-contact-list__empty">{en ? "No matching Bots" : "没有匹配的 Bot"}</p> : null}
          </div>
        </div>
        <div className="bot-contact-modal__right">
          <header>
            <div>
              <strong>{selectedContacts.length > 1 ? (en ? "Start group chat" : "发起群聊") : (en ? "Start chat" : "发起对话")}</strong>
              <small>{selectedContacts.length > 0 ? (en ? `${selectedContacts.length} ${selectedContacts.length === 1 ? "Bot" : "Bots"} selected` : `已选择 ${selectedContacts.length} 个 Bot`) : (en ? "Select contacts" : "请选择联系人")}</small>
            </div>
            <button type="button" className="bot-close-button" aria-label={en ? "Close" : "关闭"} onClick={onClose}><CloseIcon /></button>
          </header>
          <div className="bot-selected-contacts">
            {selectedContacts.length > 0 ? selectedContacts.map((id) => {
              const bot = allBots.find((candidate) => candidate.id === id);
              if (!bot) return null;
              return (
                <div key={bot.id}>
                  <BotAvatar bot={bot} />
                  <span><strong>{bot.name}</strong><small>{bot.responsibility}</small></span>
                  <button type="button" aria-label={en ? `Remove ${bot.name}` : `移除 ${bot.name}`} onClick={() => onToggleContact(bot.id)}><RemoveIcon /></button>
                </div>
              );
            }) : (
              <div className="bot-selection-empty">
                <span aria-hidden="true"><PeopleIcon /></span>
                <p>{newChatGroupOnly ? (en ? "Select at least two Bots on the left to create a group chat." : "从左侧选择至少两个 Bot 创建群聊。") : (en ? "Select one Bot on the left to start a chat, or multiple Bots to create a group." : "从左侧选择一个 Bot 发起对话，选择多个 Bot 创建群聊。")}</p>
              </div>
            )}
          </div>
          <footer>
            {selectedContacts.length > 1 ? (
              <label>
                <span>{en ? "Group name" : "群聊名称"}</span>
                <input value={groupName} placeholder={en ? "You can change this later" : "可以稍后修改"} onChange={(event) => onGroupNameChange(event.target.value)} />
              </label>
            ) : <span />}
            <div>
              <button type="button" disabled={startingConversation} onClick={onClose}>{en ? "Cancel" : "取消"}</button>
              <button type="button" className="primary" disabled={!canStartConversation || startingConversation} onClick={onStart}>
                {newChatGroupOnly || selectedContacts.length > 1 ? (en ? "Create group chat" : "创建群聊") : (en ? "Start chat" : "开始对话")}
              </button>
            </div>
          </footer>
        </div>
      </section>
    </div>
  );
}

export interface BotEditorDialogProps {
  en: boolean;
  lang: Language;
  client: BotClient;
  editingBotId?: string;
  botDraft: BotDraft;
  setBotDraft: Dispatch<SetStateAction<BotDraft>>;
  savingBot: boolean;
  canDismiss(): boolean;
  avatarImages: readonly string[];
  setAvatarImages(images: string[]): void;
  avatarImageError?: string;
  setAvatarImageError(error: string | undefined): void;
  avatarImageChoices(current?: string): string[];
  chooseAvatarImage(file: File): Promise<void>;
  modelOptions: readonly BrainModelOption[];
  modelGroups: readonly BotModelGroup[];
  nativeBackends: readonly AgentBackendDescription[];
  hosts: readonly HostSnapshot[];
  filteredEditorHosts: readonly HostSnapshot[];
  hostSearch: string;
  setHostSearch(value: string): void;
  botProfileTab?: BotProfileSection;
  onClose(): void;
  onDelete(): void;
  onSave(): void;
}

export function BotEditorDialog({
  en,
  lang,
  client,
  editingBotId,
  botDraft,
  setBotDraft,
  savingBot,
  canDismiss,
  avatarImages,
  setAvatarImages,
  avatarImageError,
  setAvatarImageError,
  avatarImageChoices,
  chooseAvatarImage,
  modelOptions,
  modelGroups,
  nativeBackends,
  hosts,
  filteredEditorHosts,
  hostSearch,
  setHostSearch,
  botProfileTab,
  onClose,
  onDelete,
  onSave,
}: BotEditorDialogProps): React.JSX.Element {
  // Catalogue models have their own availability (e.g. API vs local CLI). Only use
  // native backend status for the fallback entries actually shown in this picker.
  const fallbackBackends = botRunsOnBackends(nativeBackends, botDraft.defaultAgent)
    .filter((backend) => !modelGroups.some(({ provider }) => provider === backend.id));
  const selectedBackend = fallbackBackends.find((backend) => backend.id === botDraft.defaultAgent);
  const match = findModelOption(modelOptions, botDraft.defaultAgent, botDraft.model);
  const savedEffort = match?.embeddedEffort ?? botDraft.reasoningEffort;
  const selectedModel = match?.option ?? (!botDraft.model ? brainModel(modelOptions, botDraft.defaultAgent) : undefined);
  const supported = botEfforts(modelOptions, botDraft.defaultAgent, botDraft.model);
  const unavailable = Boolean(selectedModel?.unavailableReason || (selectedBackend && !selectedBackend.availability.ok));
  return (
    <div className="bot-modal-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget && canDismiss()) onClose();
    }}>
      <section className="bot-editor" role="dialog" aria-modal="true" aria-label={editingBotId ? (en ? "Bot settings" : "Bot 设置") : (en ? "Create Bot" : "创建 Bot")}>
        <header>
          <div>
            <small>{editingBotId ? (en ? "Bot settings" : "Bot 设置") : (en ? "New contact" : "新联系人")}</small>
            <h2>{editingBotId ? (en ? "Edit Bot" : "编辑 Bot") : (en ? "Create Bot" : "创建 Bot")}</h2>
          </div>
          <button type="button" className="bot-close-button" aria-label={en ? "Close" : "关闭"} disabled={savingBot} onClick={onClose}><CloseIcon /></button>
        </header>
        <div className="bot-editor__body">
          <div className="bot-editor__preview">
            <span className={`bot-avatar bot-avatar--large bot-avatar--${botDraft.avatarKind}`} style={avatarStyle(editingBotId ?? botDraft.name, botDraft.avatarColor)} aria-hidden="true">
              <AvatarContent appearance={botDraft} name={botDraft.name || "Bot"} />
            </span>
            <span><strong>{botDraft.name.trim() || (en ? "Unnamed Bot" : "未命名 Bot")}</strong><small>{botDraft.responsibility.trim() || (en ? "Waiting for a role description" : "等待你分配职责")}</small></span>
          </div>
          <fieldset className="bot-avatar-picker">
            <legend>{en ? "Choose avatar" : "选择形象"}</legend>
            <div className="bot-segmented" role="group" aria-label={en ? "Avatar type" : "形象类型"}>
              {([
                ["animal", en ? "Animal" : "动物"],
                ["emoji", en ? "Emoji" : "表情"],
                ["symbol", en ? "Symbol" : "符号"],
                ["monogram", en ? "Monogram" : "首字母"],
                ["image", en ? "Custom" : "自定义"],
              ] as const).map(([kind, label]) => (
                <button
                  type="button"
                  key={kind}
                  className={botDraft.avatarKind === kind ? "active" : ""}
                  aria-pressed={botDraft.avatarKind === kind}
                  onClick={() => {
                    const images = kind === "image" ? avatarImageChoices() : [];
                    if (kind === "image") setAvatarImages(images);
                    setAvatarImageError(undefined);
                    setBotDraft((current) => current.avatarKind === kind ? current : {
                      ...current,
                      avatarKind: kind,
                      avatar: kind === "image" ? images[0] ?? "" : defaultAvatar[kind],
                    });
                  }}
                >{label}</button>
              ))}
            </div>
            <div className="bot-avatar-picker__grid">
              {botDraft.avatarKind === "animal" ? (
                <div className="bot-avatar-options bot-avatar-options--animals">
                  {botAnimals.map((animal) => {
                    const label = animalLabel(animal, lang);
                    return (
                      <button
                        type="button"
                        key={animal.id}
                        className={`bot-avatar-options__image${botDraft.avatar === animal.id ? " selected" : ""}`}
                        aria-label={en ? `Choose animal ${label}` : `选择动物 ${label}`}
                        aria-pressed={botDraft.avatar === animal.id}
                        title={label}
                        onClick={() => setBotDraft((current) => ({ ...current, avatar: animal.id }))}
                      ><img src={animalPicture(animal.id)} alt="" draggable={false} /></button>
                    );
                  })}
                </div>
              ) : botDraft.avatarKind === "emoji" ? emojiGroups.map((group) => (
                <section key={group.label}>
                  <h3>{avatarLabel(group, lang)}</h3>
                  <div className="bot-avatar-options">
                    {group.items.map((avatar) => (
                      <button
                        type="button"
                        key={avatar}
                        className={botDraft.avatar === avatar ? "selected" : ""}
                        aria-label={en ? `Choose avatar ${avatar}` : `选择形象 ${avatar}`}
                        aria-pressed={botDraft.avatar === avatar}
                        onClick={() => setBotDraft((current) => ({ ...current, avatar }))}
                      >{avatar}</button>
                    ))}
                  </div>
                </section>
              )) : botDraft.avatarKind === "symbol" ? (
                <div className="bot-avatar-options bot-avatar-options--symbols">
                  {Object.entries(avatarSymbols).map(([id, symbol]) => {
                    const label = avatarLabel(symbol, lang);
                    return (
                      <button
                        type="button"
                        key={id}
                        className={botDraft.avatar === id ? "selected" : ""}
                        aria-label={en ? `Choose symbol ${label}` : `选择符号 ${label}`}
                        aria-pressed={botDraft.avatar === id}
                        title={label}
                        onClick={() => setBotDraft((current) => ({ ...current, avatar: id }))}
                      ><AvatarSymbol id={id} /></button>
                    );
                  })}
                </div>
              ) : botDraft.avatarKind === "image" ? (
                <div className="bot-avatar-images">
                  <div className="bot-avatar-options">
                    <label className="bot-avatar-upload" title={en ? "Choose an image from this Mac" : "从这台 Mac 选一张图片"}>
                      <input
                        type="file"
                        accept="image/png,image/jpeg,image/gif,image/webp"
                        aria-label={en ? "Choose image" : "选择图片"}
                        onChange={(event) => {
                          const input = event.currentTarget;
                          const file = input.files?.[0];
                          input.value = "";
                          if (file) void chooseAvatarImage(file);
                        }}
                      />
                      <PlusIcon />
                    </label>
                    {avatarImages.map((image, index) => (
                      <button
                        type="button"
                        key={image}
                        className={`bot-avatar-options__image${botDraft.avatar === image ? " selected" : ""}`}
                        aria-label={en ? `Choose custom image ${index + 1}` : `选择自定义图片 ${index + 1}`}
                        aria-pressed={botDraft.avatar === image}
                        onClick={() => setBotDraft((current) => ({ ...current, avatar: image }))}
                      ><img src={image} alt="" draggable={false} /></button>
                    ))}
                  </div>
                  <p className={`bot-avatar-picker__hint${avatarImageError ? " bot-avatar-picker__hint--error" : ""}`} role={avatarImageError ? "alert" : undefined}>
                    {avatarImageError ?? (en ? "Supports PNG, JPG, GIF, WebP. Cropped to a 256px square and stored locally on this Mac." : "支持 PNG、JPG、GIF、WebP。图片取中间的正方形，缩到 256 像素，保存在这台 Mac 上。")}
                  </p>
                </div>
              ) : (
                <p className="bot-avatar-picker__hint">{en ? "Uses the Bot name's initials and updates automatically when renamed." : "使用 Bot 名称的首字母，修改名称后会自动更新。"}</p>
              )}
            </div>
            {botDraft.avatarKind === "image" || botDraft.avatarKind === "animal" ? null : <div className="bot-avatar-colors" role="group" aria-label={en ? "Background color" : "背景颜色"}>
              {avatarColors.map((color) => {
                const label = avatarLabel(color, lang);
                return (
                  <button
                    type="button"
                    key={color.id}
                    className={botDraft.avatarColor === color.id ? "selected" : ""}
                    style={{ background: `linear-gradient(180deg, ${color.from}, ${color.to})` }}
                    aria-label={en ? `Background color ${label}` : `背景颜色 ${label}`}
                    aria-pressed={botDraft.avatarColor === color.id}
                    title={label}
                    onClick={() => setBotDraft((current) => ({ ...current, avatarColor: color.id }))}
                  />
                );
              })}
            </div>}
          </fieldset>
          <div className="bot-form-group">
            <label>
              <span>{en ? "Bot name" : "Bot 名称"}</span>
              <input autoFocus value={botDraft.name} placeholder={en ? "e.g. Release Check" : "例如：发布检查"} onChange={(event) => setBotDraft((current) => ({ ...current, name: event.target.value }))} />
            </label>
            <label>
              <span>{en ? "Primary role" : "主要职责"}</span>
              <textarea value={botDraft.responsibility} placeholder={en ? "What is this Bot responsible for?" : "它主要负责什么？"} onChange={(event) => setBotDraft((current) => ({ ...current, responsibility: event.target.value }))} />
            </label>
            <div className="bot-form-row">
              <label>
                <span>{en ? "Model" : "模型"}</span>
                <select aria-label={en ? "Model" : "模型"} aria-invalid={unavailable} value={`${botDraft.defaultAgent}|${match?.option.id ?? botDraft.model}`} onChange={(event) => {
                  if (event.target.selectedOptions[0]?.disabled) return;
                  const [defaultAgent, selectedModel = ""] = event.target.value.split("|");
                  setBotDraft((current) => {
                    const agentModels = { ...current.agentModels, ...(current.defaultAgent ? { [current.defaultAgent]: current.model } : {}) };
                    // A provider's default entry switches Agent and recalls its model;
                    // choosing a specific model is an explicit replacement for that Agent.
                    const remembered = defaultAgent && defaultAgent !== current.defaultAgent
                      ? selectedModel || agentModels[defaultAgent] || "" : selectedModel;
                    const resolved = findModelOption(modelOptions, defaultAgent, remembered);
                    const model = resolved?.option.id ?? remembered;
                    if (defaultAgent) agentModels[defaultAgent] = model;
                    const efforts = botEfforts(modelOptions, defaultAgent, model);
                    const compatible = defaultAgent === current.defaultAgent && efforts.includes(savedEffort as ReasoningEffort);
                    return {
                      ...current, defaultAgent, model, agentModels,
                      reasoningEffort: resolved?.embeddedEffort ?? (compatible ? savedEffort : ""),
                    };
                  });
                }}>
                  <option value="|">{en ? "Follow chat" : "跟随对话"}</option>
                  {modelGroups.map(({ provider, options, label }) => {
                    const defaultModel = brainModel(options, provider);
                    return (
                      <optgroup key={provider} label={[label, options[0].accountLabel].filter(Boolean).join(" · ")}>
                        {!options.some((option) => !option.id) ? <option value={`${provider}|`} disabled={Boolean(defaultModel?.unavailableReason)}>{en ? `${label} (default)` : `${label}（默认）`}{defaultModel?.unavailableReason ? ` — ${defaultModel.unavailableReason}` : ""}</option> : null}
                        {options.map((option) => <option key={`${provider}/${option.id || "default"}`} value={`${provider}|${option.id}`} disabled={Boolean(option.unavailableReason)}>{en ? (option.labelEn ?? option.label) : option.label}{option.unavailableReason ? ` — ${option.unavailableReason}` : ""}</option>)}
                      </optgroup>
                    );
                  })}
                  {fallbackBackends.map((backend) => (
                    <option key={backend.id} value={`${backend.id}|`} disabled={!backend.availability.ok}>
                      {backend.label}{backend.availability.ok ? "" : (en ? " (unavailable)" : "（暂不可用）")}
                    </option>
                  ))}
                  {selectedBackend && botDraft.model && (
                    <option value={`${selectedBackend.id}|${botDraft.model}`} disabled={unavailable}>
                      {selectedBackend.label} · {botDraft.model}{unavailable ? (en ? " (unavailable)" : "（暂不可用）") : ""}
                    </option>
                  )}
                </select>
              </label>
              <label>
                <span>{en ? "Reasoning effort" : "思考深度"}</span>
                <select aria-label={en ? "Reasoning effort" : "思考深度"} value={savedEffort} onChange={(event) => {
                  const reasoningEffort = event.target.value;
                  setBotDraft((current) => ({ ...current, model: match?.option.id ?? current.model, reasoningEffort }));
                }}>
                  <option value="">{en ? "Follow chat" : "跟随对话"}</option>
                  {savedEffort && !supported.includes(savedEffort as ReasoningEffort) ? (
                    <option value={savedEffort} disabled>{savedEffort} ({en ? "unsupported" : "不支持"})</option>
                  ) : null}
                  {supported.map((effort) => <option key={effort} value={effort}>{effortLabels[lang][effort]}</option>)}
                </select>
              </label>
            </div>
            {unavailable && (
              <p className="bot-form-warning" role="alert">
                {en ? "This model or Agent is unavailable. Choose another model or Follow chat to save." : "当前模型或 Agent 暂不可用，请改选可用模型或「跟随对话」后再保存。"}
              </p>
            )}
            <small className="bot-form-hint">{en ? "Supports Claude Code, Codex, Antigravity (AGY), and more. Switching to an Agent's default option restores its last chosen model, or pick any specific model directly. “Follow chat” uses the composer's model and reasoning effort." : "支持 Claude Code、Codex、Antigravity (AGY) 等 Agent。切换 Agent 的默认选项时，会恢复它上次选定的默认模型；也可以直接选择其他模型。“跟随对话”使用输入框里的模型和思考深度。"}</small>
            <fieldset className="bot-host-picker">
              <legend>{en ? "Default hosts" : "默认主机"}</legend>
              <small>{en ? "When taking over sessions, shows sessions on these hosts first (you can still switch to All hosts); leave empty for any host." : "接管会话时先只显示这些主机的会话，可以切换到全部主机；都不选表示不限。"}</small>
              {hosts.length === 0 ? <small>{en ? "No hosts added yet." : "还没有添加主机。"}</small> : (
                <details className="bot-host-selector">
                  <summary><span>{botDraft.hostIds.length ? (en ? `${botDraft.hostIds.length} ${botDraft.hostIds.length === 1 ? "host" : "hosts"} selected` : `已选择 ${botDraft.hostIds.length} 台主机`) : (en ? "Any host" : "不限主机")}</span><ChevronDownIcon /></summary>
                  <div className="bot-host-selector__panel">
                    <div className="bot-host-selector__search">
                      <SearchIcon /><input value={hostSearch} aria-label={en ? "Search hosts" : "搜索主机"} placeholder={en ? "Search name or address" : "搜索名称或地址"} onChange={(event) => setHostSearch(event.target.value)} />
                      {botDraft.hostIds.length ? <button type="button" onClick={() => setBotDraft((current) => ({ ...current, hostIds: [] }))}>{en ? "Clear" : "清除"}</button> : null}
                    </div>
                    <div className="bot-host-selector__list">
                      {filteredEditorHosts.length ? filteredEditorHosts.map(({ host }) => (
                        <label key={host.id}>
                          <input type="checkbox" aria-label={host.displayName} checked={botDraft.hostIds.includes(host.id)} onChange={() => setBotDraft((current) => ({ ...current, hostIds: current.hostIds.includes(host.id) ? current.hostIds.filter((id) => id !== host.id) : [...current.hostIds, host.id] }))} />
                          <span><strong>{host.displayName}</strong><small>{host.id}</small></span>
                        </label>
                      )) : <p>{en ? "No matching hosts." : "没有匹配的主机。"}</p>}
                    </div>
                  </div>
                </details>
              )}
            </fieldset>
            {editingBotId ? <BotSharingSection client={client} botId={editingBotId} language={lang} /> : null}
            {editingBotId ? <BotProfilePanel client={client} botId={editingBotId} language={lang} initialTab={botProfileTab} /> : null}
          </div>
        </div>
        <footer>
          {editingBotId ? <button type="button" className="danger" disabled={savingBot} onClick={onDelete}>{en ? "Delete Bot" : "删除 Bot"}</button> : <span />}
          <div>
            <button type="button" disabled={savingBot} onClick={onClose}>{en ? "Cancel" : "取消"}</button>
            <button type="button" className="primary" disabled={savingBot || unavailable || !botDraft.name.trim() || (botDraft.avatarKind === "image" && !botDraft.avatar)} onClick={onSave}>{editingBotId ? (en ? "Save" : "保存") : (en ? "Create" : "创建")}</button>
          </div>
        </footer>
      </section>
    </div>
  );
}

export interface GroupBoardDialogProps {
  en: boolean;
  board: readonly GroupBoardEntry[];
  boardLoading: boolean;
  boardError?: string;
  handoffLabels: Readonly<Record<GroupBoardEntry["state"], string>>;
  onRetry(): void;
  onClose(): void;
}

export function GroupBoardDialog({
  en,
  board,
  boardLoading,
  boardError,
  handoffLabels,
  onRetry,
  onClose,
}: GroupBoardDialogProps): React.JSX.Element {
  return (
    <div className="bot-modal-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <section className="bot-small-dialog bot-board" role="dialog" aria-modal="true" aria-label={en ? "Group board" : "群黑板"}>
        <h2>{en ? "Group board" : "群黑板"}</h2>
        <p>{en ? "Tasks delegated to members and their outcomes (latest 12)." : "派给成员的任务和结果，最近 12 条。"}</p>
        {boardLoading ? <p>{en ? "Loading…" : "正在读取…"}</p> : boardError ? <p className="bot-action-error" role="alert">{boardError} <button type="button" onClick={onRetry}>{en ? "Retry" : "重试"}</button></p> : board.length === 0 ? <p className="bot-board__empty">{en ? "No tasks delegated yet." : "还没有派出的任务。"}</p> : (
          <ol className="bot-board__list">
            {board.map((entry) => (
              <li key={entry.handoffId} data-state={entry.state}>
                <header>
                  <strong>{entry.member}</strong>
                  <span className={`bot-board__state bot-board__state--${entry.state}`}>
                    {handoffLabels[entry.state]}{entry.waitingFor ? (en ? `: waiting for ${entry.waitingFor.join(", ")}` : `：等 ${entry.waitingFor.join("、")}`) : ""}
                  </span>
                </header>
                <p>{entry.task}</p>
                {entry.outcome ? <p className="bot-board__outcome">{entry.outcome}</p> : null}
              </li>
            ))}
          </ol>
        )}
        <footer>
          <button type="button" className="primary" onClick={onClose}>{en ? "Close" : "关闭"}</button>
        </footer>
      </section>
    </div>
  );
}

export interface RenameGroupDialogProps {
  en: boolean;
  renameDraft: string;
  onRenameDraftChange(value: string): void;
  onClose(): void;
  onSave(): void;
}

export function RenameGroupDialog({
  en,
  renameDraft,
  onRenameDraftChange,
  onClose,
  onSave,
}: RenameGroupDialogProps): React.JSX.Element {
  return (
    <div className="bot-modal-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <section className="bot-small-dialog" role="dialog" aria-modal="true" aria-label={en ? "Rename group chat" : "修改群聊名称"}>
        <span className="bot-small-dialog__glyph" aria-hidden="true"><PeopleIcon /></span>
        <h2>{en ? "Rename group chat" : "修改群聊名称"}</h2>
        <p>{en ? "The new name is shown only on this Mac." : "新的名称只会在本机显示。"}</p>
        <input autoFocus value={renameDraft} aria-label={en ? "Group name" : "群聊名称"} onChange={(event) => onRenameDraftChange(event.target.value)} onKeyDown={(event) => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing) onSave();
        }} />
        <footer>
          <button type="button" onClick={onClose}>{en ? "Cancel" : "取消"}</button>
          <button type="button" className="primary" disabled={!renameDraft.trim()} onClick={onSave}>{en ? "Save" : "保存"}</button>
        </footer>
      </section>
    </div>
  );
}

export interface HostAttachmentDialogProps {
  en: boolean;
  options: ReadonlyArray<{ id: string; title: string; detail: string }>;
  onSelect(id: string, title: string): void;
  onClose(): void;
}

export function HostAttachmentDialog({
  en,
  options,
  onSelect,
  onClose,
}: HostAttachmentDialogProps): React.JSX.Element {
  return (
    <div className="bot-modal-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <section className="bot-picker-dialog" role="dialog" aria-modal="true" aria-label={en ? "Choose attachment" : "选择关联内容"}>
        <header>
          <div><small>{en ? "Add to current chat" : "添加到当前对话"}</small><h2>{en ? "Select host" : "选择主机"}</h2></div>
          <button type="button" className="bot-close-button" aria-label={en ? "Close" : "关闭"} onClick={onClose}><CloseIcon /></button>
        </header>
        <div className="bot-picker-dialog__list">
          {options.length > 0 ? options.map((option) => (
            <button type="button" key={option.id} onClick={() => onSelect(option.id, option.title)}>
              <span className="bot-picker-dialog__glyph" aria-hidden="true">
                <ServerIcon />
              </span>
              <span><strong>{option.title}</strong><small>{option.detail}</small></span>
              <span className="bot-picker-dialog__add" aria-hidden="true"><PlusIcon /></span>
            </button>
          )) : <p>{en ? "Nothing available to attach." : "当前没有可关联的内容。"}</p>}
        </div>
      </section>
    </div>
  );
}
