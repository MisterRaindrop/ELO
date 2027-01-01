import { findModelOption, fixedEffortForModel } from "../../../shared/agent-launch-selection";
import { useCallback, useContext, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type RefObject } from "react";
import {
  isStructuredChatAgentId,
  structuredChatAgentIds,
  terminalAgent,
  type StructuredChatAgentId,
} from "../../../shared/agent-catalog";
import type { BrainModelOption } from "../../../shared/bot-contracts";
import {
  ipcChannels,
  type Language,
  type NewSessionEffort,
  type RemoteGitStatus,
} from "../../../shared/contracts";
import {
  getCachedAgentDetection, getCachedModelOptions, loadAgentDetection, loadModelOptions,
  subscribeAgentDetection, subscribeModelOptions,
} from "../lib/model-catalog-store";
import {
  evaluateCrossAgentPermission,
  structuredAgentCapability,
} from "../../../shared/structured-chat-capabilities";
import { hasActiveRunningItems, type StructuredChatSummary } from "../../../shared/structured-chat";
import { ChevronDownIcon, TerminalIcon } from "../bot/workspace/workspace-icons";
import { useFocusScope } from "../focus-scope";
import { MicroCheckIcon, MicroCloseIcon } from "../shell/icons";
import { inferModelContextWindow } from "../../../shared/model-context-window";
import type { ProviderQuotaSnapshot } from "../../../shared/rate-limits";
import { AgentMicroMark, modelBrand, ModelContextRingBadge } from "./ModelContextRingBadge";
import { ModelContextCard, type ContextCardProps } from "./ModelContextCard";
import { ComposerMenus, type ComposerMenu } from "./composer-menus";
import { contextPercent, formatContextTokens } from "./context-usage-format";
import { chatDraft } from "./chat-draft";
import type { ChatFeed, ChatSnapshot, ChatTargetSelection } from "./chat-feed";

interface MenuPlacement {
  below: boolean;
  maxHeight?: number;
  shiftX: number;
}

function useMenuPlacement(
  open: boolean,
  triggerRef: RefObject<HTMLElement | null>,
  menuRef: RefObject<HTMLElement | null>,
): { below: boolean; style?: CSSProperties } {
  const [placement, setPlacement] = useState<MenuPlacement>({ below: false, shiftX: 0 });
  useLayoutEffect(() => {
    if (!open) {
      setPlacement({ below: false, shiftX: 0 });
      return;
    }
    const triggerEl = triggerRef.current;
    const menuEl = menuRef.current;
    if (!triggerEl || !menuEl || typeof window === "undefined") return;
    const triggerRect = triggerEl.getBoundingClientRect();
    const menuRect = menuEl.getBoundingClientRect();
    const menuHeight = menuEl.scrollHeight || menuEl.offsetHeight || menuRect.height;
    const viewportHeight = window.innerHeight || 0;
    const viewportWidth = window.innerWidth || 0;
    if (viewportHeight <= 0 || (triggerRect.top === 0 && triggerRect.bottom === 0 && menuHeight === 0)) return;
    const spaceAbove = Math.max(0, triggerRect.top - 12);
    const spaceBelow = Math.max(0, viewportHeight - triggerRect.bottom - 12);
    const below = menuHeight > spaceAbove && spaceBelow > spaceAbove;
    const available = below ? spaceBelow : spaceAbove;
    const maxHeight = available > 0 && available < 340 ? Math.max(120, Math.floor(available)) : undefined;
    let shiftX = 0;
    // The fused dialog already clamps its right edge to the composer on every resize.
    const clampedToBar = menuEl.classList.contains("chat-model-dialog") && menuEl.closest(".chat-view .chat-composer__bar");
    if (!clampedToBar && viewportWidth > 0 && menuRect.width > 0) {
      if (menuRect.right > viewportWidth - 8) shiftX = Math.round(viewportWidth - 8 - menuRect.right);
      else if (menuRect.left < 8) shiftX = Math.round(8 - menuRect.left);
    }
    setPlacement({ below, maxHeight, shiftX });
  }, [open, triggerRef, menuRef]);

  const style: CSSProperties | undefined = placement.maxHeight || placement.shiftX
    ? {
      ...(placement.maxHeight ? { maxHeight: `${placement.maxHeight}px` } : {}),
      ...(placement.shiftX ? { transform: `translateX(${placement.shiftX}px)` } : {}),
    }
    : undefined;
  return { below: placement.below, style };
}

type EffortOption = NewSessionEffort | "auto";

const EFFORT_LABELS: Record<Language, Record<EffortOption, string>> = {
  "zh-CN": {
    auto: "Auto",
    low: "低",
    medium: "中",
    high: "高",
    xhigh: "超高",
    max: "最大",
  },
  en: {
    auto: "Auto",
    low: "Low",
    medium: "Medium",
    high: "High",
    xhigh: "Extra high",
    max: "Max",
  },
};

const COPY = {
  "zh-CN": {
    modelAria: "选择模型或切换 Agent",
    effortAria: "选择思考深度",
    currentAgent: "当前 Agent",
    switchAgent: "切换其他 Agent",
    defaultModel: "默认模型",
    nextTurn: "下轮生效",
    confirmRelaxation: "确认降级只读沙箱",
    customModelPlaceholder: "输入自定义模型 ID…",
    apply: "应用",
    branch: "当前分支",
    terminalModelHint: "切换模型需在终端中操作",
    openTerminal: "切到终端",
  },
  en: {
    modelAria: "Choose model or switch Agent",
    effortAria: "Choose thinking depth",
    currentAgent: "Current Agent",
    switchAgent: "Switch Agent",
    defaultModel: "Default model",
    nextTurn: "Next turn",
    confirmRelaxation: "Confirm read-only relaxation",
    customModelPlaceholder: "Custom model ID…",
    apply: "Apply",
    branch: "Current branch",
    terminalModelHint: "Switch model in terminal",
    openTerminal: "Show terminal",
  },
} as const;

const ALL_EFFORTS: readonly NewSessionEffort[] = ["low", "medium", "high", "xhigh", "max"];
const CONSERVATIVE_FALLBACK_EFFORTS: readonly NewSessionEffort[] = ["low", "medium", "high"];
const GIT_BRANCH_TTL_MS = 15_000;

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

interface ControlsBridgeCache {
  gitBranch: Map<string, CacheEntry<string | undefined>>;
  gitBranchInflight: Map<string, Promise<string | undefined>>;
}

const controlsCacheByBridge = new WeakMap<object, ControlsBridgeCache>();

function getControlsCache(bridge: object | undefined): ControlsBridgeCache | undefined {
  if (!bridge) return undefined;
  let cache = controlsCacheByBridge.get(bridge);
  if (!cache) {
    cache = {
      gitBranch: new Map(),
      gitBranchInflight: new Map(),
    };
    controlsCacheByBridge.set(bridge, cache);
  }
  return cache;
}

function readFresh<T>(entry: CacheEntry<T> | undefined): { hit: true; value: T } | { hit: false } {
  if (entry && entry.expiresAt > Date.now()) return { hit: true, value: entry.value };
  return { hit: false };
}

function useComposerCatalog(
  hostId: string | undefined, enabled: boolean, open: boolean,
  injectedModels?: readonly BrainModelOption[], injectedAgents?: readonly string[],
) {
  const models = enabled && !injectedModels ? window.moshi : undefined;
  const agents = enabled && hostId && !injectedAgents ? window.moshi : undefined;
  const cachedModels = useSyncExternalStore(
    useCallback((notify) => models ? subscribeModelOptions(models, notify) : () => {}, [models]),
    () => getCachedModelOptions(models),
  );
  const detection = useSyncExternalStore(
    useCallback((notify) => agents && hostId ? subscribeAgentDetection(agents, hostId, notify) : () => {}, [agents, hostId]),
    () => getCachedAgentDetection(agents, hostId),
  );
  useEffect(() => {
    if (models) void loadModelOptions(models).catch(() => undefined);
    if (agents && hostId) void loadAgentDetection(agents, hostId).catch(() => undefined);
  }, [models, agents, hostId, open]);
  return { discoveredModels: injectedModels ?? cachedModels ?? [], installedAgents: injectedAgents ?? detection?.installed ?? [] };
}

interface ModelChoice {
  id: string;
  label: string;
  group?: string;
}

function useFeedSnapshot(feed: ChatFeed): ChatSnapshot | undefined {
  const [snapshot, setSnapshot] = useState<ChatSnapshot | undefined>(() => feed.getSnapshot?.());
  useEffect(() => feed.subscribe((next) => setSnapshot(next)), [feed]);
  return snapshot;
}

function modelsForAgent(
  agent: StructuredChatAgentId,
  liveSnapshot: ChatSnapshot | undefined,
  discoveredModels: readonly BrainModelOption[],
): ModelChoice[] {
  const list: ModelChoice[] = [];
  const seen = new Set<string>();
  const add = (id: string, label: string, group?: string): void => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    list.push({ id, label: label || id, ...(group ? { group } : {}) });
  };
  if (liveSnapshot && liveSnapshot.agent === agent && liveSnapshot.liveOptions?.models?.length) {
    for (const opt of liveSnapshot.liveOptions.models) {
      add(opt.id, opt.label, opt.group);
    }
  }
  const catalog = discoveredModels.filter((option) => option.provider === agent);
  const familyId = (id: string) => findModelOption(catalog, agent, id)?.option.id ?? id;
  const liveFamilies = new Set([...seen].map(familyId));
  for (const opt of catalog) {
    if (liveFamilies.has(opt.id)) {
      for (const variant of Object.values(opt.variants ?? {})) seen.add(variant);
    }
  }
  for (const opt of catalog) {
    if (!opt.id || liveFamilies.has(opt.id)) continue;
    add(opt.id, opt.label);
  }
  const spec = terminalAgent(agent);
  for (const model of spec?.models ?? []) {
    if (!liveFamilies.has(familyId(model.id))) add(model.id, model.label);
  }
  return list;
}

function normalizeEfforts(list: readonly string[]): EffortOption[] {
  const result: EffortOption[] = ["auto"];
  for (const effort of list) {
    if (effort === "auto") continue;
    if ((ALL_EFFORTS as readonly string[]).includes(effort) && !result.includes(effort as EffortOption)) {
      result.push(effort as EffortOption);
    }
  }
  return result;
}

export function effortsForAgent(
  agent: StructuredChatAgentId,
  liveSnapshot: ChatSnapshot | undefined,
  discoveredModels: readonly BrainModelOption[],
  activeModel?: string,
): EffortOption[] {
  const id = activeModel ?? (liveSnapshot?.agent === agent ? liveSnapshot.model : undefined);
  const catalog = discoveredModels.filter((model) => model.provider === agent);
  const matchedCatalog = findModelOption(catalog, agent, id ?? "")?.option
    ?? (!id ? catalog.find((option) => option.isDefault) : undefined);
  if (matchedCatalog?.supportedEfforts?.length === 0) return ["auto"];
  if (!matchedCatalog && fixedEffortForModel(agent, id)) return ["auto"];

  // Prefer live session options when the selected model allows a choice.
  if (liveSnapshot && liveSnapshot.agent === agent && liveSnapshot.liveOptions) {
    const { models: liveModels, efforts: liveEfforts } = liveSnapshot.liveOptions;
    if (liveModels?.length) {
      const matchedLive = activeModel
        ? liveModels.find((m) => m.id === activeModel)
        : liveModels.find((m) => m.id === liveSnapshot.model);
      if (matchedLive?.supportedEfforts !== undefined) {
        return normalizeEfforts(matchedLive.supportedEfforts);
      }
    }
    if (liveEfforts !== undefined && (!activeModel || !liveSnapshot.model || activeModel === liveSnapshot.model)) {
      return normalizeEfforts(liveEfforts);
    }
  }

  // 2. Use only the selected family when the session has no matching tier metadata.
  if (matchedCatalog?.supportedEfforts !== undefined) {
    return normalizeEfforts(matchedCatalog.supportedEfforts);
  }

  // 3. Static catalog fallback: only for effort-capable agents, capped conservatively so
  // unverified xhigh/max tiers are never fabricated without live or catalog evidence.
  const spec = terminalAgent(agent);
  if (!spec?.efforts?.length) return ["auto"];
  return normalizeEfforts(spec.efforts.filter((e) => CONSERVATIVE_FALLBACK_EFFORTS.includes(e)));
}

function useComposerPicker(language: Language, setFeedback: (message: string) => void, enabled = true) {
  const [openMenu, setOpenMenu] = useState<ComposerMenu | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const effortTriggerRef = useRef<HTMLButtonElement>(null);
  const effortMenuRef = useRef<HTMLDivElement>(null);
  useFocusScope(effortMenuRef, {
    kind: "menu",
    enabled: enabled && openMenu === "effort",
    initialFocus: false,
    returnFocus: effortTriggerRef,
    onEscape: () => setOpenMenu(null),
  });
  const effortPlacement = useMenuPlacement(enabled && openMenu === "effort", effortTriggerRef, effortMenuRef);
  const menus = useContext(ComposerMenus);
  useImperativeHandle(menus?.controls, () => ({
    open(menu: ComposerMenu) {
      setFeedback("");
      const trigger = rootRef.current?.querySelector<HTMLButtonElement>(menu === "effort" ? ".chat-control-pill--effort" : "button.chat-control-pill--model");
      if (!trigger || trigger.disabled) {
        setFeedback(language === "zh-CN" ? "当前模型暂不支持这项操作" : "This option is unavailable for the current model");
        return;
      }
      setOpenMenu(menu);
    },
  }), [language, setFeedback]);

  useLayoutEffect(() => {
    if (!openMenu) return;
    const root = rootRef.current;
    const panel = root?.querySelector<HTMLElement>('.chat-model-dialog, .chat-control-menu--compact');
    if (!panel) return;
    const focus = openMenu === "context"
      ? panel.querySelector<HTMLElement>(".chat-context-compact:enabled")
      : panel.querySelector<HTMLElement>('[aria-checked="true"]')
        ?? panel.querySelector<HTMLElement>('[role="menuitemradio"], input');
    (focus ?? panel).focus({ preventScroll: true });
    focus?.scrollIntoView?.({ block: "nearest" });
    const outside = (event: MouseEvent): void => {
      if (!root?.contains(event.target as Node)) setOpenMenu(null);
    };
    const key = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing) return;
      if (!panel.contains(event.target as Node) || event.target instanceof HTMLInputElement
        || !["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const items = Array.from(panel.querySelectorAll<HTMLButtonElement>("button:enabled"));
      const index = items.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
        : event.key === "ArrowDown" ? (index + 1) % items.length : index <= 0 ? items.length - 1 : index - 1;
      items[next]?.focus();
    };
    document.addEventListener("mousedown", outside);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", outside);
      document.removeEventListener("keydown", key);
    };
  }, [openMenu]);
  useEffect(() => {
    if (!enabled || menus?.autocomplete) setOpenMenu(null);
  }, [enabled, menus?.autocomplete]);
  return { rootRef, openMenu, setOpenMenu, effortMenuRef, effortTriggerRef, effortPlacement };
}

function ModelPicker({
  activeAgent, effectiveAgent, models, otherAgents, discoveredModels, currentModel, label, nextTurn,
  language, snapshot, disabled, openMenu, setOpenMenu, accountQuota, onOpenQuota, onCompact, onSelect,
}: {
  activeAgent: StructuredChatAgentId;
  effectiveAgent: StructuredChatAgentId;
  models: readonly ModelChoice[];
  otherAgents: readonly StructuredChatAgentId[];
  discoveredModels: readonly BrainModelOption[];
  currentModel?: string;
  label: string;
  nextTurn?: boolean;
  language: Language;
  snapshot?: ChatSnapshot;
  disabled: boolean;
  openMenu: ComposerMenu | null;
  setOpenMenu(menu: ComposerMenu | null): void;
  accountQuota?: ProviderQuotaSnapshot;
  onOpenQuota?(): void;
  onCompact?(): void;
  onSelect(agent: StructuredChatAgentId, model?: string): void;
}): React.JSX.Element {
  const t = COPY[language];
  const menus = useContext(ComposerMenus);
  const [customModel, setCustomModel] = useState("");
  const [openAgent, setOpenAgent] = useState<string | null>();
  const fold = openAgent === undefined ? (effectiveAgent !== activeAgent ? effectiveAgent : otherAgents[0]) : openAgent;
  const [peek, setPeek] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const picker = useRef<HTMLDivElement>(null);
  const expanded = openMenu === "model" || openMenu === "context";
  const modelTriggerRef = useRef<HTMLButtonElement>(null);
  const modelMenuRef = useRef<HTMLDivElement>(null);
  useFocusScope(modelMenuRef, {
    kind: "menu",
    enabled: expanded,
    initialFocus: false,
    returnFocus: modelTriggerRef,
    onEscape: () => setOpenMenu(null),
  });
  const modelPlacement = useMenuPlacement(expanded, modelTriggerRef, modelMenuRef);
  const blocked = Boolean(openMenu || menus?.autocomplete || disabled);
  const wantPeek = (show: boolean): void => {
    clearTimeout(timer.current);
    if (blocked) return;
    timer.current = setTimeout(() => setPeek(show), show ? 130 : 80);
  };
  useEffect(() => {
    if (blocked) setPeek(false);
    return () => clearTimeout(timer.current);
  }, [blocked]);

  useLayoutEffect(() => {
    const anchor = picker.current;
    const pop = anchor?.querySelector<HTMLElement>(".chat-model-popover");
    const pane = anchor?.closest(".chat-view");
    const bar = anchor?.closest(".chat-composer__bar");
    if (!anchor || !pane || !bar || !pop) return;
    const place = () => {
      const trigger = anchor.getBoundingClientRect();
      const bounds = bar.getBoundingClientRect();
      const paneRect = pane.getBoundingClientRect();
      const room = (expanded && modelPlacement.below ? paneRect.bottom - trigger.bottom : trigger.top - paneRect.top) - 22;
      if (room > 0) pop.style.setProperty("--room", `${room}px`);
      // In narrow splits the bar becomes the containing block. Clamp both surfaces to this composer.
      const parent = pop.offsetParent;
      if (!parent || !bounds.width) return;
      pop.style.maxWidth = `${bounds.width}px`;
      const width = pop.offsetWidth;
      const desired = expanded ? trigger.right : trigger.left + (trigger.width + width) / 2;
      const right = Math.min(bounds.right, Math.max(bounds.left + width, desired));
      pop.style.right = `${parent.getBoundingClientRect().right - right}px`;
      pop.style.setProperty("--origin", `${trigger.left + trigger.width / 2 - (right - width)}px`);
    };
    place();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(place);
    observer.observe(pane);
    observer.observe(bar);
    observer.observe(anchor);
    return () => observer.disconnect();
  }, [expanded, peek, modelPlacement.below]);

  const usage = snapshot?.contextUsage;
  const inferredMaxTokens = inferModelContextWindow(activeAgent, snapshot?.model ?? currentModel);
  const pct = Math.round(contextPercent(usage, inferredMaxTokens));
  const card: ContextCardProps = {
    agent: activeAgent, language, usage, inferredMaxTokens, accountQuota, compacting: snapshot?.compacting,
    disabled: disabled || hasActiveRunningItems(snapshot?.runningSummary) || snapshot?.status === "starting" || snapshot?.status === "working" || snapshot?.status === "waiting"
      || (!usage?.usedTokens && !snapshot?.events.some((row) => row.kind === "user" || row.kind === "assistant")),
    onCompact: onCompact && (() => { setOpenMenu(null); onCompact(); }),
    onOpenQuota: onOpenQuota && (() => { setOpenMenu(null); onOpenQuota(); }),
  };
  const row = (agent: StructuredChatAgentId, model?: ModelChoice): React.JSX.Element => {
    const active = agent === effectiveAgent && currentModel === model?.id;
    const name = model?.label ?? `${terminalAgent(agent).label} · ${t.defaultModel}`;
    const limit = (active && agent === activeAgent && usage?.maxTokens) || inferModelContextWindow(agent, model?.id);
    return (
      <button key={`${agent}:${model?.id ?? ""}`} type="button" role="menuitemradio" aria-checked={active}
        aria-label={name} className="chat-model-row" onClick={() => onSelect(agent, model?.id)}>
        <AgentMicroMark agent={modelBrand(agent, model?.id ?? "")} size={agent === activeAgent ? 15 : 13} />
        <span>{name}</span>
        {limit ? <small>{formatContextTokens(limit)}</small> : null}
        <svg className="chat-model-check" aria-hidden="true" viewBox="0 0 24 24" width="14" height="14" fill="none"
          stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="m5 12 4.5 4.5L19 7" /></svg>
      </button>
    );
  };
  const applyCustom = () => {
    if (!customModel.trim()) return;
    onSelect(activeAgent, customModel.trim());
    setCustomModel("");
  };
  return (
    <div className="chat-control-picker chat-control-picker--model" ref={picker}>
      <button ref={modelTriggerRef} type="button" className="chat-control-pill chat-control-pill--model"
        title={peek || expanded ? undefined : nextTurn ? `${label} · ${t.nextTurn}` : undefined}
        aria-label={t.modelAria}
        aria-description={language === "zh-CN" ? `${label}，上下文已用 ${pct}%` : `${label}, ${pct}% context used`}
        aria-haspopup="dialog" aria-expanded={expanded} disabled={disabled || snapshot?.compacting}
        onPointerEnter={(event) => { if (event.pointerType !== "touch") wantPeek(true); }}
        onPointerLeave={() => wantPeek(false)}
        onFocus={(event) => { if (event.currentTarget.matches(":focus-visible")) wantPeek(true); }}
        onBlur={() => wantPeek(false)}
        onClick={() => {
          clearTimeout(timer.current);
          setPeek(false);
          setOpenAgent(undefined);
          setOpenMenu(expanded ? null : "model");
        }}>
        <ModelContextRingBadge agent={effectiveAgent} usage={usage} inferredMaxTokens={inferredMaxTokens} compacting={snapshot?.compacting} />
        <span className="chat-control-pill__label">{label}</span>
        <ChevronDownIcon />
      </button>
      {peek && !blocked ? <ModelContextCard {...card} peek /> : null}
      {expanded ? (
        <div ref={modelMenuRef}
          className={`chat-model-dialog chat-model-popover${modelPlacement.below ? " chat-control-menu--below" : ""}`}
          data-placement={modelPlacement.below ? "below" : "above"}
          style={modelPlacement.style}
          role="dialog" aria-label={language === "zh-CN" ? "上下文与模型" : "Context and models"} tabIndex={-1}>
          <ModelContextCard {...card} />
          <div className="chat-model-list" role="menu" aria-label={t.modelAria}>
            <h3>{t.currentAgent} · {terminalAgent(activeAgent).label}</h3>
            {currentModel && activeAgent === effectiveAgent && !models.some((model) => model.id === currentModel)
              ? row(activeAgent, { id: currentModel, label }) : null}
            {models.length ? models.map((model) => row(activeAgent, model)) : (
              <div className="chat-control-menu__custom">
                <input type="text" value={customModel} placeholder={t.customModelPlaceholder}
                  onChange={(event) => setCustomModel(event.target.value)}
                  onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); applyCustom(); } }} />
                <button type="button" disabled={!customModel.trim()} onClick={applyCustom}>{t.apply}</button>
              </div>
            )}
            {otherAgents.length ? <><hr /><h3>{t.switchAgent}</h3></> : null}
            {otherAgents.map((id) => {
              const choices = modelsForAgent(id, undefined, discoveredModels);
              if (!choices.length) return row(id);
              return (
                <div className="chat-model-fold" key={id}>
                  <button type="button" role="menuitem" className="chat-model-row" aria-expanded={fold === id}
                    onClick={() => setOpenAgent(fold === id ? null : id)}>
                    <AgentMicroMark agent={id} size={15} />
                    <span>{terminalAgent(id).label}</span>
                    <small>{choices.length} {language === "zh-CN" ? "个模型" : "models"}</small>
                    <ChevronDownIcon />
                  </button>
                  {fold === id ? choices.map((model) => row(id, model)) : null}
                </div>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
}

export interface StructuredChatComposerControlsProps {
  chat: Pick<StructuredChatSummary, "id" | "hostId" | "cwd" | "agent" | "model" | "effort" | "permission">;
  feed: ChatFeed;
  language: Language;
  /** Optional preloaded discovery data (primarily for tests). */
  discoveredModels?: readonly BrainModelOption[];
  installedAgents?: readonly string[];
  gitBranch?: string;
  accountQuota?: ProviderQuotaSnapshot;
  onOpenQuota?(): void;
}

export function StructuredChatComposerControls({
  chat,
  feed,
  language,
  discoveredModels: injectedModels,
  installedAgents: injectedAgents,
  gitBranch: injectedBranch,
  accountQuota,
  onOpenQuota,
}: StructuredChatComposerControlsProps): React.JSX.Element {
  const t = COPY[language];
  const snapshot = useFeedSnapshot(feed);
  const store = useMemo(() => chatDraft(feed), [feed]);
  const draftState = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const pendingTarget = draftState.pendingTarget;

  const bridge = window.moshi;
  const cache = getControlsCache(bridge);
  const gitCacheKey = `${chat.hostId}\0${chat.cwd}`;
  const [gitBranch, setGitBranch] = useState<string | undefined>(() => {
    if (injectedBranch !== undefined) return injectedBranch;
    const cached = readFresh(cache?.gitBranch.get(gitCacheKey));
    return cached.hit ? cached.value : undefined;
  });
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [pendingConfirm, setPendingConfirm] = useState<{ target: ChatTargetSelection; warning: string } | null>(null);
  const { rootRef, openMenu, setOpenMenu, effortMenuRef, effortTriggerRef, effortPlacement } = useComposerPicker(language, setFeedback);

  const { discoveredModels, installedAgents } = useComposerCatalog(chat.hostId, true, openMenu === "model" || openMenu === "context", injectedModels, injectedAgents);

  useEffect(() => {
    if (injectedBranch !== undefined) {
      setGitBranch(injectedBranch);
      return;
    }
    const currentBridge = window.moshi;
    const currentCache = getControlsCache(currentBridge);
    const key = `${chat.hostId}\0${chat.cwd}`;
    const cached = readFresh(currentCache?.gitBranch.get(key));
    if (cached.hit) {
      setGitBranch(cached.value);
      return;
    }
    if (!currentBridge || !currentCache) return;
    let active = true;
    const existing = currentCache.gitBranchInflight.get(key);
    const req = existing ?? (() => {
      const promise = currentBridge
        .invoke<RemoteGitStatus>(ipcChannels.remoteGitInspect, { hostId: chat.hostId, directory: chat.cwd })
        .then((res) => {
          const branch = res?.branch || undefined;
          currentCache.gitBranch.set(key, { value: branch, expiresAt: Date.now() + GIT_BRANCH_TTL_MS });
          return branch;
        })
        .catch(() => undefined)
        .finally(() => { currentCache.gitBranchInflight.delete(key); });
      currentCache.gitBranchInflight.set(key, promise);
      return promise;
    })();
    void req.then((branch) => { if (active) setGitBranch(branch); });
    return () => { active = false; };
  }, [chat.hostId, chat.cwd, injectedBranch]);

  const activeAgent: StructuredChatAgentId = isStructuredChatAgentId(snapshot?.agent)
    ? snapshot.agent
    : chat.agent;
  const effectiveAgent: StructuredChatAgentId = pendingTarget?.agent ?? activeAgent;
  const savedModel = pendingTarget ? pendingTarget.model : snapshot?.model ?? chat.model;
  const match = findModelOption(discoveredModels, effectiveAgent, savedModel);
  const currentModel = match?.option.id ?? savedModel;
  const currentEffort: EffortOption = match?.embeddedEffort
    ?? (pendingTarget ? pendingTarget.effort : snapshot?.effort ?? chat.effort) ?? "auto";
  const currentPermission = snapshot?.permission ?? chat.permission ?? "default";
  const unavailable = snapshot?.status === "unavailable";

  const activeAgentModels = useMemo(
    () => modelsForAgent(activeAgent, snapshot, discoveredModels),
    [activeAgent, snapshot, discoveredModels],
  );
  const switchableAgents = useMemo(() => {
    const installedSet = new Set(installedAgents);
    return structuredChatAgentIds.filter((id) => {
      if (id === activeAgent) return false;
      if (structuredAgentCapability(id).disabledInBuild) return false;
      return installedSet.size > 0 ? installedSet.has(id) : (id === "claude" || id === "codex" || id === "antigravity" || id === "gemini");
    });
  }, [activeAgent, installedAgents]);

  const availableEfforts = useMemo(
    () => effortsForAgent(effectiveAgent, snapshot, discoveredModels, currentModel),
    [effectiveAgent, snapshot, discoveredModels, currentModel],
  );

  const showEffortPicker = availableEfforts.length > 1;
  const activeAgentLabel = terminalAgent(effectiveAgent)?.label ?? effectiveAgent;
  const activeModelOption = modelsForAgent(effectiveAgent, snapshot, discoveredModels).find((m) => m.id === currentModel);
  const modelButtonText = activeModelOption?.label ?? currentModel ?? `${activeAgentLabel} · ${t.defaultModel}`;
  const modelNextTurn = Boolean(pendingTarget) || snapshot?.optionState?.model === "next_turn";
  const effortNextTurn = Boolean(pendingTarget?.effort) || snapshot?.optionState?.effort === "next_turn";
  const effortLabel = EFFORT_LABELS[language][currentEffort];

  const selectSameAgentModel = async (modelId: string): Promise<void> => {
    setOpenMenu(null);
    setFeedback("");
    setPendingConfirm(null);
    store.setPendingTarget(undefined);
    if (!feed.setOptions) return;
    const nextEfforts = effortsForAgent(activeAgent, snapshot, discoveredModels, modelId);
    const shouldResetEffort = effectiveAgent !== activeAgent || (currentEffort !== "auto" && !nextEfforts.includes(currentEffort));
    setBusy(true);
    try {
      await feed.setOptions({ model: modelId, ...(shouldResetEffort ? { effort: "auto" } : {}) });
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const selectCrossAgent = (targetAgent: StructuredChatAgentId, modelId?: string): void => {
    setOpenMenu(null);
    setFeedback("");
    const verdict = evaluateCrossAgentPermission({
      sourceAgent: activeAgent,
      targetAgent,
      currentPermission,
    });
    if (!verdict.allowed) {
      setFeedback(verdict.reason);
      return;
    }
    const nextTarget: ChatTargetSelection = {
      agent: targetAgent,
      ...(modelId ? { model: modelId } : {}),
      effort: "auto",
    };
    if (verdict.requiresConfirmation) {
      setPendingConfirm({ target: { ...nextTarget, confirmedRelaxation: true }, warning: verdict.warning ?? "" });
      return;
    }
    setPendingConfirm(null);
    store.setPendingTarget(nextTarget);
  };

  const selectEffort = async (effort: EffortOption): Promise<void> => {
    setOpenMenu(null);
    setFeedback("");
    if (pendingTarget) {
      store.setPendingTarget({ ...pendingTarget, effort });
      return;
    }
    if (!feed.setOptions) return;
    setBusy(true);
    try {
      await feed.setOptions({ ...(match?.embeddedEffort ? { model: match.option.id } : {}), effort });
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="chat-composer-controls" ref={rootRef}>
      {gitBranch ? (
        <span className="chat-control-branch" title={`${t.branch}: ${gitBranch}`}>
          ⎇ {gitBranch}
        </span>
      ) : null}

      <ModelPicker
        activeAgent={activeAgent} effectiveAgent={effectiveAgent} models={activeAgentModels}
        otherAgents={switchableAgents} discoveredModels={discoveredModels}
        currentModel={currentModel} label={modelButtonText} nextTurn={modelNextTurn}
        language={language} snapshot={snapshot} disabled={unavailable || busy}
        openMenu={openMenu} setOpenMenu={setOpenMenu}
        accountQuota={accountQuota} onOpenQuota={onOpenQuota}
        onCompact={feed.compactContext ? async () => {
          setFeedback("");
          setBusy(true);
          try {
            await feed.compactContext?.();
          } catch (error) {
            setFeedback(error instanceof Error ? error.message : String(error));
          } finally {
            setBusy(false);
          }
        } : undefined}
        onSelect={(agent, model) => {
          if (agent === activeAgent && model) void selectSameAgentModel(model);
          else selectCrossAgent(agent, model);
        }}
      />

      {/* Thinking / Reasoning Effort Picker */}
      {showEffortPicker ? (
        <div className="chat-control-picker chat-control-picker--effort">
          <button
            ref={effortTriggerRef}
            type="button"
            className="chat-control-pill chat-control-pill--effort"
            title={effortNextTurn ? `${effortLabel} · ${t.nextTurn}` : `${t.effortAria} · ${effortLabel}`}
            aria-label={t.effortAria}
            aria-haspopup="menu"
            aria-expanded={openMenu === "effort"}
            disabled={unavailable || busy}
            onClick={() => setOpenMenu((cur) => (cur === "effort" ? null : "effort"))}
          >
            <span className="chat-control-pill__label">{effortLabel}</span>
            <ChevronDownIcon />
          </button>
          {openMenu === "effort" ? (
            <div
              ref={effortMenuRef}
              className={`chat-control-menu chat-control-menu--compact${effortPlacement.below ? " chat-control-menu--below" : ""}`}
              data-placement={effortPlacement.below ? "below" : "above"}
              style={effortPlacement.style}
              role="menu" tabIndex={-1}
              aria-label={t.effortAria}
            >
              {availableEfforts.map((effort) => {
                const active = effort === currentEffort;
                return (
                  <button
                    key={effort}
                    type="button"
                    role="menuitemradio"
                    aria-checked={active}
                    className={`chat-control-menu__item${active ? " chat-control-menu__item--active" : ""}`}
                    onClick={() => void selectEffort(effort)}
                  >
                    <span>{EFFORT_LABELS[language][effort]}</span>
                    {active ? <MicroCheckIcon size={12} className="chat-control-menu__check" /> : null}
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Read-only relaxation confirmation banner */}
      {pendingConfirm ? (
        <span className="chat-control-warning" role="alert">
          <span>{pendingConfirm.warning}</span>
          <button
            type="button"
            onClick={() => {
              store.setPendingTarget(pendingConfirm.target);
              setPendingConfirm(null);
            }}
          >
            {t.confirmRelaxation}
          </button>
          <button
            type="button"
            aria-label={language === "zh-CN" ? "关闭" : "Dismiss"}
            onClick={() => setPendingConfirm(null)}
          >
            <MicroCloseIcon size={11} />
          </button>
        </span>
      ) : null}

      {feedback ? <small className="chat-control-error" role="alert">{feedback}</small> : null}
    </div>
  );
}

/**
 * Bot-aligned model & effort controls for Terminal-backed Chat tabs.
 * When `onSwitchOptions` is provided, selecting any model, Agent, or thinking depth seamlessly
 * continues the conversation as a live Structured Chat with that exact configuration.
 */
export function TerminalChatComposerControls({
  feed,
  language,
  hostId,
  onOpenTerminal,
  onSwitchOptions,
  switching = false,
  discoveredModels: injectedModels,
  installedAgents: injectedAgents,
}: {
  feed: ChatFeed;
  language: Language;
  hostId?: string;
  onOpenTerminal(): void;
  switching?: boolean;
  onSwitchOptions?(options: {
    targetAgentType?: StructuredChatAgentId;
    model?: string;
    effort?: NewSessionEffort | "auto";
  }): Promise<void>;
  discoveredModels?: readonly BrainModelOption[];
  installedAgents?: readonly string[];
}): React.JSX.Element {
  const t = COPY[language];
  const snapshot = useFeedSnapshot(feed);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");
  const switchable = Boolean(onSwitchOptions);
  const { rootRef, openMenu, setOpenMenu, effortMenuRef, effortTriggerRef, effortPlacement } = useComposerPicker(language, setFeedback, switchable);

  const { discoveredModels, installedAgents } = useComposerCatalog(hostId, switchable, openMenu === "model" || openMenu === "context", injectedModels, injectedAgents);

  if (!onSwitchOptions) {
    const label = snapshot?.model
      ? `${terminalAgent(snapshot.agent)?.label ?? snapshot.agent} · ${snapshot.model}`
      : (terminalAgent(snapshot?.agent ?? "")?.label ?? snapshot?.agent ?? "Terminal");
    return (
      <div className="chat-composer-controls">
        <span className="chat-control-pill chat-control-pill--model chat-control-pill--readonly" title={`${label} · ${t.terminalModelHint}`}>
          <ModelContextRingBadge agent={snapshot?.agent ?? ""} usage={snapshot?.contextUsage} compacting={snapshot?.compacting}
            inferredMaxTokens={inferModelContextWindow(snapshot?.agent ?? "", snapshot?.model)} />
          <span className="chat-control-pill__label">{label}</span>
        </span>
        <button
          type="button"
          className="chat-control-pill chat-control-pill--terminal"
          aria-label={t.openTerminal}
          title={t.terminalModelHint}
          onClick={onOpenTerminal}
        >
          <TerminalIcon />
          <span>{t.openTerminal}</span>
        </button>
      </div>
    );
  }

  const activeAgent: StructuredChatAgentId = isStructuredChatAgentId(snapshot?.agent)
    ? snapshot.agent
    : "codex";
  const match = findModelOption(discoveredModels, activeAgent, snapshot?.model);
  const currentModel = match?.option.id ?? snapshot?.model;
  const currentEffort: EffortOption = match?.embeddedEffort ?? snapshot?.effort ?? "auto";
  const activeAgentModels = modelsForAgent(activeAgent, snapshot, discoveredModels);
  const installedSet = new Set(installedAgents);
  const switchableAgents = structuredChatAgentIds.filter((id) => {
    if (id === activeAgent) return false;
    if (structuredAgentCapability(id).disabledInBuild) return false;
    return installedSet.size > 0 ? installedSet.has(id) : (id === "claude" || id === "codex" || id === "antigravity" || id === "gemini");
  });
  const availableEfforts = effortsForAgent(activeAgent, snapshot, discoveredModels, currentModel);
  const showEffortPicker = availableEfforts.length > 1;
  const activeModelOption = activeAgentModels.find((m) => m.id === currentModel);
  const activeAgentLabel = terminalAgent(activeAgent)?.label ?? activeAgent;
  const modelButtonText = activeModelOption?.label ?? currentModel ?? `${activeAgentLabel} · ${t.defaultModel}`;

  const runSwitch = async (options: {
    targetAgentType?: StructuredChatAgentId;
    model?: string;
    effort?: NewSessionEffort | "auto";
  }): Promise<void> => {
    setOpenMenu(null);
    if (switching || busy) return;
    if (options.targetAgentType === activeAgent && options.model === currentModel
      && (options.effort === undefined || options.effort === currentEffort)) return;
    setFeedback("");
    setBusy(true);
    try {
      const target = options.targetAgentType ?? activeAgent;
      const reset = target !== activeAgent || (currentEffort !== "auto"
        && !effortsForAgent(target, snapshot, discoveredModels, options.model).includes(currentEffort));
      await onSwitchOptions(reset && !options.effort ? { ...options, effort: "auto" } : options);
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="chat-composer-controls" ref={rootRef}>
      <ModelPicker
        activeAgent={activeAgent} effectiveAgent={activeAgent} models={activeAgentModels}
        otherAgents={switchableAgents} discoveredModels={discoveredModels}
        currentModel={currentModel} label={modelButtonText}
        language={language} snapshot={snapshot} disabled={busy || switching}
        openMenu={openMenu} setOpenMenu={setOpenMenu}
        onSelect={(targetAgentType, model) => void runSwitch({ targetAgentType, model })}
      />

      {showEffortPicker ? (
        <div className="chat-control-picker chat-control-picker--effort">
          <button
            ref={effortTriggerRef}
            type="button"
            className="chat-control-pill chat-control-pill--effort"
            aria-label={t.effortAria}
            aria-haspopup="menu"
            aria-expanded={openMenu === "effort"}
            disabled={busy || switching}
            onClick={() => setOpenMenu((cur) => (cur === "effort" ? null : "effort"))}
          >
            <span className="chat-control-pill__label">{EFFORT_LABELS[language][currentEffort]}</span>
            <svg aria-hidden="true" viewBox="0 0 12 12" width="10" height="10" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <path d="m3 4.5 3 3 3-3" />
            </svg>
          </button>
          {openMenu === "effort" ? (
            <div
              ref={effortMenuRef}
              className={`chat-control-menu chat-control-menu--compact${effortPlacement.below ? " chat-control-menu--below" : ""}`}
              data-placement={effortPlacement.below ? "below" : "above"}
              style={effortPlacement.style}
              role="menu" tabIndex={-1}
              aria-label={t.effortAria}
            >
              {availableEfforts.map((effort) => {
                const active = effort === currentEffort;
                return (
                  <button
                    key={effort}
                    type="button"
                    role="menuitemradio"
                    aria-checked={active}
                    className={`chat-control-menu__item${active ? " chat-control-menu__item--active" : ""}`}
                    onClick={() => void runSwitch({ targetAgentType: activeAgent, ...(currentModel ? { model: currentModel } : {}), effort })}
                  >
                    <span>{EFFORT_LABELS[language][effort]}</span>
                    {active ? <MicroCheckIcon size={12} className="chat-control-menu__check" /> : null}
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}

      {feedback ? <small className="chat-control-error" role="alert">{feedback}</small> : null}
    </div>
  );
}
