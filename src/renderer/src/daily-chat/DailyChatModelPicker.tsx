import { useCallback, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { brainProviders as providerOrder, type ReasoningEffort } from "../../../shared/bot-contracts";
import type { Language } from "../../../shared/contracts";
import type { DailyChatModelOption, DailyChatTargetBinding } from "../../../shared/daily-chat";
import { SYSTEM_ACCOUNT_ID } from "../../../shared/provider-accounts";
import type { SettingsPage } from "../forms/settings-catalog";
import { AgentMark } from "../session/new-session-menu";
import { OpenAIBrandIcon } from "../shell/agent-brand-icons";
import { ChevronIcon, PlugIcon, SearchIcon } from "../shell/icons";
import { RefreshSymbol } from "../workbench/symbols";
import "../session/new-session.css";
import "./daily-chat.css";
import "./daily-chat-model-picker.css";

type PickerView = "effort" | "models";
type Provider = DailyChatModelOption["provider"];

const flagshipCodexModels = ["gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-sol"];

const copy = {
  "zh-CN": {
    label: "选择模型", search: "搜索模型或提供商", loading: "正在加载模型…", refresh: "刷新目录",
    empty: "没有匹配的模型", settings: "去设置", system: "本机登录",
    custom: "自定义 API", defaultModel: "默认模型", setup: "需要设置", more: (count: number) => `更多模型（${count}）`,
    effort: "思考深度", back: "返回思考深度", quick: "切换到自动档",
    quickUnavailable: "仅 Codex 支持快速模式",
    efforts: { auto: "自动", low: "低", medium: "中", high: "高", xhigh: "极高", max: "最高" },
    status: { candidate: "登录待验证", unconfigured: "未配置", unavailable: "不可用" },
  },
  en: {
    label: "Choose model", search: "Search models or providers", loading: "Loading models…", refresh: "Refresh catalog",
    empty: "No matching models", settings: "Open settings", system: "System login",
    custom: "Custom API", defaultModel: "default model", setup: "Requires setup", more: (count: number) => `More models (${count})`,
    effort: "Thinking effort", back: "Back to thinking effort", quick: "Switch to auto effort",
    quickUnavailable: "Fast mode is only available for Codex",
    efforts: { auto: "Auto", low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" },
    status: { candidate: "Login unverified", unconfigured: "Not configured", unavailable: "Unavailable" },
  },
};

export function isSelectableDailyChatModel(model: DailyChatModelOption): boolean {
  return model.status === "ready" || model.status === "candidate";
}

export function dailyChatAccountLabel(binding: DailyChatTargetBinding, language: Language): string | undefined {
  if (binding.kind !== "cli") return undefined;
  if (binding.accountLabel) return binding.accountLabel;
  return binding.accountId === SYSTEM_ACCOUNT_ID ? copy[language].system : binding.accountId;
}

export function dailyChatAccountLabels(
  models: readonly DailyChatModelOption[] = [], language: Language,
): ReadonlyMap<string, string> {
  const accounts = new Map<Provider, Set<string>>();
  for (const { provider, binding } of models) {
    if (binding.kind !== "cli") continue;
    const ids = accounts.get(provider) ?? new Set<string>();
    ids.add(binding.accountId);
    accounts.set(provider, ids);
  }
  const labels = new Map<string, string>();
  for (const model of models) {
    if ((accounts.get(model.provider)?.size ?? 0) < 2) continue;
    const label = dailyChatAccountLabel(model.binding, language);
    if (label) labels.set(model.id, label);
  }
  return labels;
}

function modelLabel(model: DailyChatModelOption, language: Language): string {
  return (language === "en" ? model.labelEn : undefined) ?? model.label;
}

function providerLabel(provider: Provider, language: Language): string {
  return {
    codex: "Codex", claude: "Claude", gemini: "Gemini", antigravity: "Antigravity", opencode: "OpenCode",
    deepseek: "DeepSeek", openai: "OpenAI", custom: copy[language].custom,
  }[provider];
}

export function dailyChatModelLabel(model: DailyChatModelOption, language: Language): string {
  const provider = providerLabel(model.provider, language);
  if (!model.model) return `${provider} ${copy[language].defaultModel}`;
  const label = modelLabel(model, language);
  return label.toLowerCase().startsWith(provider.toLowerCase()) ? label : `${provider} ${label}`;
}

function ProviderMark({ provider }: { provider: Provider }): React.JSX.Element {
  if (provider === "claude" || provider === "codex" || provider === "gemini" || provider === "antigravity" || provider === "opencode") {
    return <AgentMark agent={provider} />;
  }
  return (
    <span className="new-session__mark" data-provider={provider} aria-hidden="true">
      {provider === "openai" ? <OpenAIBrandIcon size={14} /> : provider === "deepseek" ? (
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
          <path d="M2.86 11.87c1.35-2.52 4.68-3.42 8.02-1.44 1.8 1.08 4.05 1.35 5.66-.36V6.74c1.09 0 1.98.54 2.53 1.44.9-.09 1.8.36 2.07 1.17-2.16.54-2.35 2.43-3.15 4.14-1.08 2.34-3.6 3.78-7.02 3.78-4.23 0-7.48-2.16-8.11-5.4Z" />
          <path d="M6.74 12.59h.1M14.75 16.55c-1.44-.9-2.07-2.07-2.07-2.97" />
        </svg>
      ) : <PlugIcon size={14} />}
    </span>
  );
}

function settingsPage(model: DailyChatModelOption): SettingsPage {
  return model.driver !== "api" && model.status === "unavailable" ? "agentLaunch" : "providerAccounts";
}

interface DailyChatPopoverProps {
  kind: "models" | "permission";
  label: string;
  triggerLabel: string;
  disabled?: boolean;
  trigger: ReactNode;
  view?: PickerView;
  onOpen?(): void;
  children(close: () => void): ReactNode;
}

export function DailyChatPopover({
  kind, label, triggerLabel, disabled = false, trigger, view, onOpen, children,
}: DailyChatPopoverProps): React.JSX.Element {
  const panelId = useId();
  const root = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const visible = open && !disabled;
  const role = kind === "models" ? "dialog" : "menu";

  useLayoutEffect(() => {
    if (!visible) return;
    // Keep the panel above the scrolling composer while leaving it in its normal tab order.
    panel.current?.showPopover?.();
    const closeOutside = (event: PointerEvent): void => {
      // A floating window drag keeps focus on the open picker.
      if (event.defaultPrevented && event.target instanceof Element &&
          event.target.closest("[data-floating-chat-handle]") && root.current?.closest(".floating-chat")?.contains(event.target)) return;
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, [visible]);
  const position = useCallback(() => {
    const button = opener.current;
    const popup = panel.current;
    if (kind !== "models" || !button || !popup) return;
    const gap = 6;
    const margin = 8;
    const rect = button.getBoundingClientRect();
    const below = window.innerHeight - rect.bottom - gap;
    const above = rect.top - gap;
    const width = popup.getBoundingClientRect().width;
    const left = Math.max(margin, Math.min(rect.right - width, window.innerWidth - margin - width));
    popup.style.left = `${left}px`;
    popup.style.right = "auto";
    popup.style.top = above > below ? "auto" : `${rect.bottom + gap}px`;
    popup.style.bottom = above > below ? `${window.innerHeight - rect.top + gap}px` : "auto";
    popup.style.setProperty("--daily-chat-model-picker-available-height", `${Math.max(0, above, below)}px`);
  }, [kind]);
  // A drag or a change of view can move the anchor without resizing it.
  useLayoutEffect(() => { if (visible) position(); });
  useLayoutEffect(() => {
    const button = opener.current;
    const popup = panel.current;
    if (!visible || kind !== "models" || !button || !popup) return;
    const trackScroll = (event: Event): void => {
      if (event.target instanceof Node && popup.contains(event.target)) return;
      position();
    };

    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(position);
    observer?.observe(button);
    observer?.observe(popup);
    window.addEventListener("resize", position);
    window.addEventListener("scroll", trackScroll, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", trackScroll, true);
    };
  }, [visible, kind, position]);
  useLayoutEffect(() => {
    if (visible) panel.current?.querySelector<HTMLElement>('[data-popover-focus], [aria-checked="true"]')
      ?.focus({ preventScroll: kind === "models" });
  }, [visible, kind, view]);
  useLayoutEffect(() => { if (disabled) setOpen(false); }, [disabled]);

  const close = (): void => { setOpen(false); opener.current?.focus(); };

  return (
    <div className={`daily-chat-popover daily-chat-popover--${kind}`} ref={root} onBlur={(event) => {
      if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
    }} onKeyDown={(event) => {
      if (!visible || event.key !== "Escape" || event.nativeEvent.isComposing) return;
      event.stopPropagation();
      event.preventDefault();
      close();
    }}>
      <button type="button" ref={opener} className={kind === "models" ? "new-session__agent" : "new-session__option"}
        disabled={disabled} title={triggerLabel} aria-label={triggerLabel}
        aria-haspopup={role} aria-expanded={visible} aria-controls={visible ? panelId : undefined}
        onClick={() => { if (!open) onOpen?.(); setOpen(!open); }}>
        {trigger}
      </button>
      {visible ? (
        <div className={`new-session__menu daily-chat-popover__panel daily-chat-popover__panel--${kind}`}
          ref={panel} id={panelId} popover="manual" role={role} aria-label={label} data-view={view} data-no-tooltip="true">
          {children(close)}
        </div>
      ) : null}
    </div>
  );
}

function codexFlagshipRank(model: DailyChatModelOption): number {
  const index = model.provider === "codex" ? flagshipCodexModels.indexOf(model.model.toLowerCase()) : -1;
  return index === -1 ? flagshipCodexModels.length : index;
}

function isAuxiliaryModel(model: DailyChatModelOption): boolean {
  const names = [model.model, model.label, model.labelEn].join(" ").replaceAll("_", "-");
  if (model.provider === "codex" && /\b(?:review|reserve|gpt[- ]5\.6)\b/i.test(names)) return true;
  return !model.isDefault && /\b(?:review|reserve|spark|preview|legacy|mini|deprecated)\b/i.test(names);
}

function partitionModels(models: readonly DailyChatModelOption[]) {
  const primary: DailyChatModelOption[] = [];
  const more: DailyChatModelOption[] = [];
  const needsSetup: DailyChatModelOption[] = [];

  for (const provider of providerOrder) {
    const group = models.filter((model) => model.provider === provider).sort((a, b) => codexFlagshipRank(a) - codexFlagshipRank(b));
    const primaryVariants = new Set<string>();
    for (const model of group) {
      if (!isSelectableDailyChatModel(model)) {
        needsSetup.push(model);
      } else if (isAuxiliaryModel(model) ||
        (!model.isDefault && !primaryVariants.has(model.model) && primaryVariants.size >= 4)) {
        more.push(model);
      } else {
        if (!model.isDefault) primaryVariants.add(model.model);
        primary.push(model);
      }
    }
  }
  return { primary, more, needsSetup };
}

function EffortSlider({ efforts, index, language, onEffort }: {
  efforts: readonly ReasoningEffort[];
  index: number;
  language: Language;
  onEffort(effort: ReasoningEffort): void;
}): React.JSX.Element {
  const scale = useRef<HTMLDivElement>(null);
  const activePointer = useRef<number | null>(null);
  const t = copy[language];
  const last = efforts.length - 1;
  const progress = last > 0 ? index / last * 100 : 0;
  const selectIndex = (next: number): void => {
    const clamped = Math.max(0, Math.min(next, last));
    if (clamped !== index) onEffort(efforts[clamped]);
  };
  const selectAtPointer = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const bounds = scale.current?.getBoundingClientRect();
    if (bounds?.width) selectIndex(Math.round((event.clientX - bounds.left) / bounds.width * last));
  };
  const endDrag = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (activePointer.current === event.pointerId) activePointer.current = null;
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    switch (event.key) {
      case "ArrowLeft":
      case "ArrowDown": selectIndex(index - 1); break;
      case "ArrowRight":
      case "ArrowUp": selectIndex(index + 1); break;
      case "Home": selectIndex(0); break;
      case "End": selectIndex(last); break;
      default: return;
    }
    event.preventDefault();
  };

  return (
    <div className="daily-chat-model-picker__slider" role="slider" tabIndex={0} data-popover-focus=""
      aria-label={t.effort} aria-valuemin={0} aria-valuemax={last} aria-valuenow={index} aria-valuetext={t.efforts[efforts[index]]}
      onKeyDown={onKeyDown}
      onPointerDown={(event) => {
        if (event.button !== 0 || activePointer.current !== null) return;
        event.preventDefault();
        event.currentTarget.focus();
        event.currentTarget.setPointerCapture?.(event.pointerId);
        activePointer.current = event.pointerId;
        selectAtPointer(event);
      }}
      onPointerMove={(event) => { if (activePointer.current === event.pointerId) selectAtPointer(event); }}
      onPointerUp={endDrag} onPointerCancel={endDrag} onLostPointerCapture={endDrag}>
      <div className="daily-chat-model-picker__scale" ref={scale} aria-hidden="true">
        {index > 0 ? <div className="daily-chat-model-picker__progress"
          style={{ width: `calc(var(--daily-chat-slider-inset) + ${progress}%)` }} /> : null}
        <div className="daily-chat-model-picker__ticks">
          {efforts.map((option) => <span key={option} />)}
        </div>
        <div className="daily-chat-model-picker__thumb" style={{ left: `${progress}%` }} />
      </div>
    </div>
  );
}

export interface DailyChatModelPickerProps {
  language: Language;
  models?: readonly DailyChatModelOption[];
  accountLabels: ReadonlyMap<string, string>;
  selected?: DailyChatModelOption;
  effort: ReasoningEffort;
  loading?: boolean;
  error?: string;
  disabled?: boolean;
  onSelect(model: DailyChatModelOption): void;
  onEffort(effort: ReasoningEffort): void;
  onOpenSettings(page: SettingsPage): void;
  onRefresh?(): void;
}

export function DailyChatModelPicker({
  language, models, accountLabels, selected, effort, loading = false, error, disabled, onSelect, onEffort, onOpenSettings, onRefresh,
}: DailyChatModelPickerProps): React.JSX.Element {
  const t = copy[language];
  const [view, setView] = useState<PickerView>("models");
  const [query, setQuery] = useState("");
  const [moreOpen, setMoreOpen] = useState(false);
  const moreId = useId();
  const term = query.trim().toLocaleLowerCase();

  const selectableModels = models?.filter(isSelectableDailyChatModel) ?? [];
  const pickerModels = selectableModels.length ? selectableModels : models ?? [];
  const mixedGemini = pickerModels.some((model) => model.provider === "gemini" && model.driver === "gemini")
    && pickerModels.some((model) => model.provider === "gemini" && model.driver === "api");
  const geminiConnection = (model: DailyChatModelOption): string | undefined => {
    if (!mixedGemini || model.provider !== "gemini") return undefined;
    return model.driver === "api" ? "API" : "CLI";
  };
  const modelDetail = (model: DailyChatModelOption): string =>
    [geminiConnection(model), accountLabels.get(model.id)].filter(Boolean).join(" · ");

  const supportedEfforts = selected?.capabilities.supportsEffort ? selected.capabilities.supportedEfforts : [];
  const efforts = Array.from(new Set<ReasoningEffort>(["auto", ...supportedEfforts]));
  const hasEffort = supportedEfforts.length > 0;
  const activeView = hasEffort ? view : "models";
  const effortIndex = Math.max(0, efforts.indexOf(effort));
  const activeEffort = efforts[effortIndex];
  const effortLabel = hasEffort ? t.efforts[activeEffort] : undefined;
  const selectedLabel = selected && modelLabel(selected, language);
  const capsuleLabel = selectedLabel?.replace(/\s*(?:（默认）|\(default\))$/i, "");
  const supportsFastMode = selected?.provider === "codex";
  const quickLabel = supportsFastMode ? t.quick : t.quickUnavailable;
  const selectedDetail = selected && modelDetail(selected);
  const name = [t.label, selectedLabel, selectedDetail, effortLabel && `${t.effort} ${effortLabel}`].filter(Boolean).join(" · ");
  const visibleModels = term ? pickerModels.filter((model) => [
    model.label, model.labelEn, model.model, model.provider, model.providerLabel, model.providerLabelEn,
    providerLabel(model.provider, language), geminiConnection(model), accountLabels.get(model.id),
  ].some((value) => value?.toLocaleLowerCase().includes(term))) : pickerModels;
  const { primary, more, needsSetup } = partitionModels(visibleModels);
  const showSetup = needsSetup.length > 0 || (models !== undefined && selectableModels.length === 0 && !loading && !error);
  const openSettings = (close: () => void, page: SettingsPage): void => { close(); onOpenSettings(page); };

  const refresh = onRefresh ? (
    <button type="button" className="daily-chat-model-picker__icon" aria-label={t.refresh}
      data-picker-tooltip={t.refresh} data-tooltip-align="end" aria-disabled={loading}
      onClick={() => { if (!loading) onRefresh(); }}><RefreshSymbol size={14} /></button>
  ) : null;
  const catalogStatus = <>
    {loading ? <div className="daily-chat-model-picker__note" role="status">{t.loading}</div> : null}
    {error ? <div className="daily-chat-model-picker__note" role="alert">{error}</div> : null}
  </>;

  const renderGroups = (options: readonly DailyChatModelOption[], close: () => void): ReactNode => providerOrder.map((provider) => {
    const group = options.filter((model) => model.provider === provider);
    if (!group.length) return null;
    const label = providerLabel(provider, language);
    return (
      <section className="daily-chat-model-picker__group" key={provider} aria-label={label}>
        <h3><ProviderMark provider={provider} /><span>{label}</span></h3>
        <ul>
          {group.map((model) => {
            const active = model.id === selected?.id;
            const selectable = isSelectableDailyChatModel(model);
            const detail = modelDetail(model);
            return (
              <li key={model.id} className="daily-chat-model-picker__row">
                <button type="button" className="daily-chat-model-picker__item" disabled={!selectable}
                  aria-pressed={active} onClick={() => { onSelect(model); close(); }}>
                  <span className="daily-chat-model-picker__item-label">
                    <span>{modelLabel(model, language)}</span>
                    {detail ? <small>{detail}</small> : null}
                  </span>
                  {model.status !== "ready" ? <small>{t.status[model.status]}</small> : null}
                  {active ? <span className="daily-chat-model-picker__check" aria-hidden="true">✓</span> : null}
                </button>
                {model.status !== "ready" && (model.unavailableReason || !selectable) ? (
                  <div className="daily-chat-model-picker__row-note">
                    <span>{model.unavailableReason}</span>
                    {!selectable ? <button type="button" className="daily-chat-model-picker__settings"
                      onClick={() => openSettings(close, settingsPage(model))}>{t.settings}</button> : null}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      </section>
    );
  });

  return (
    <DailyChatPopover kind="models" label={t.label} triggerLabel={name} disabled={disabled} view={activeView}
      onOpen={() => { setQuery(""); setMoreOpen(false); setView(hasEffort ? "effort" : "models"); }}
      trigger={<>
        {selected ? <ProviderMark provider={selected.provider} /> : null}
        <span className="daily-chat-model-picker__label">{selectedLabel || t.label}</span>
        {selectedDetail ? <span className="daily-chat-model-picker__label daily-chat-model-picker__trigger-account">· {selectedDetail}</span> : null}
        {effortLabel ? <span className="new-session__muted">· {effortLabel}</span> : null}
        <ChevronIcon size={13} open />
      </>}>
      {(close) => activeView === "effort" ? (
        <>
          <div className="daily-chat-model-picker__caption">
            <span>{t.effort}</span>
            <button type="button" onClick={() => setView("models")}>{t.label}<ChevronIcon size={12} /></button>
          </div>
          <div className="daily-chat-model-picker__effort-header">
            <button type="button" className="daily-chat-model-picker__icon daily-chat-model-picker__fast"
              aria-label={quickLabel} data-picker-tooltip={quickLabel} data-tooltip-align="start" aria-disabled={!supportsFastMode}
              onClick={() => { if (supportsFastMode && activeEffort !== "auto") onEffort("auto"); }}>
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
                strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m13 2-9 12h7l-1 8 10-12h-7z" /></svg>
            </button>
            <button type="button" className="daily-chat-model-picker__current" onClick={() => setView("models")}>
              <strong data-warm={activeEffort === "high" || activeEffort === "xhigh" || activeEffort === "max"}>{effortLabel}</strong>
              <span className="daily-chat-model-picker__separator" aria-hidden="true">·</span>
              <span className="daily-chat-model-picker__label">{capsuleLabel}</span>
              <ChevronIcon size={11} />
            </button>
            {refresh}
          </div>
          <EffortSlider efforts={efforts} index={effortIndex} language={language} onEffort={onEffort} />
          {catalogStatus}
        </>
      ) : (
        <>
          <div className="daily-chat-model-picker__list-header">
            {hasEffort ? <button type="button" className="daily-chat-model-picker__icon" aria-label={t.back}
              data-picker-tooltip={t.back} data-tooltip-align="start"
              onClick={() => setView("effort")}><span aria-hidden="true">←</span></button> : null}
            <label className="daily-chat-model-picker__filter">
              <SearchIcon size={14} />
              <input type="search" aria-label={t.search} placeholder={t.search} value={query} data-popover-focus=""
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) event.preventDefault(); }} />
            </label>
            {refresh}
          </div>
          {catalogStatus}
          <div className="daily-chat-model-picker__groups">
            {visibleModels.length === 0 && !loading && !error ? <div className="daily-chat-model-picker__note">{t.empty}</div> : null}
            {renderGroups(term ? [...primary, ...more] : primary, close)}
            {!term && more.length ? (
              <div className="daily-chat-model-picker__extra">
                <button type="button" className="daily-chat-model-picker__disclosure" aria-expanded={moreOpen}
                  aria-controls={moreOpen ? moreId : undefined} onClick={() => setMoreOpen(!moreOpen)}>
                  {t.more(more.length)}<ChevronIcon size={14} open={moreOpen} />
                </button>
                {moreOpen ? <div id={moreId}>{renderGroups(more, close)}</div> : null}
              </div>
            ) : null}
            {showSetup ? (
              <section className="daily-chat-model-picker__extra" aria-label={t.setup}>
                <h3>{t.setup}</h3>
                {renderGroups(needsSetup, close)}
                {needsSetup.length === 0 ? <button type="button" className="daily-chat-model-picker__settings"
                  onClick={() => openSettings(close, "providerAccounts")}>{t.settings}</button> : null}
              </section>
            ) : null}
          </div>
        </>
      )}
    </DailyChatPopover>
  );
}
