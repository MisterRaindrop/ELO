import { findModelOption, fixedEffortForModel } from "../../../shared/agent-launch-selection";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type RefObject } from "react";
import {
  isStructuredChatAgentId,
  structuredChatAgentIds,
  terminalAgent,
  type StructuredChatAgentId,
} from "../../../shared/agent-catalog";
import { botChannels, type BrainModelOption } from "../../../shared/bot-contracts";
import {
  ipcChannels,
  type Language,
  type NewSessionEffort,
  type RemoteGitStatus,
} from "../../../shared/contracts";
import { agentCatalogChannels, type AgentDetection } from "../../../shared/agent-launch-defaults";
import {
  evaluateCrossAgentPermission,
  structuredAgentCapability,
} from "../../../shared/structured-chat-capabilities";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import { ChevronDownIcon, TerminalIcon } from "../bot/workspace/workspace-icons";
import { useFocusScope } from "../focus-scope";
import { MicroCheckIcon, MicroCloseIcon } from "../shell/icons";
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
    if (viewportWidth > 0 && menuRect.width > 0) {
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
    switchAgent: "其他 Agent",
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
    switchAgent: "Other Agents",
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
const MODEL_OPTIONS_TTL_MS = 60_000;
const DETECT_TTL_MS = 60_000;
const GIT_BRANCH_TTL_MS = 15_000;

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

interface ControlsBridgeCache {
  models?: CacheEntry<readonly BrainModelOption[]>;
  modelsInflight?: Promise<readonly BrainModelOption[] | undefined>;
  installed: Map<string, CacheEntry<readonly string[]>>;
  installedInflight: Map<string, Promise<readonly string[] | undefined>>;
  gitBranch: Map<string, CacheEntry<string | undefined>>;
  gitBranchInflight: Map<string, Promise<string | undefined>>;
}

const controlsCacheByBridge = new WeakMap<object, ControlsBridgeCache>();

function getControlsCache(bridge: object | undefined): ControlsBridgeCache | undefined {
  if (!bridge) return undefined;
  let cache = controlsCacheByBridge.get(bridge);
  if (!cache) {
    cache = {
      installed: new Map(),
      installedInflight: new Map(),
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

export interface StructuredChatComposerControlsProps {
  chat: Pick<StructuredChatSummary, "id" | "hostId" | "cwd" | "agent" | "model" | "effort" | "permission">;
  feed: ChatFeed;
  language: Language;
  /** Optional preloaded discovery data (primarily for tests). */
  discoveredModels?: readonly BrainModelOption[];
  installedAgents?: readonly string[];
  gitBranch?: string;
}

export function StructuredChatComposerControls({
  chat,
  feed,
  language,
  discoveredModels: injectedModels,
  installedAgents: injectedAgents,
  gitBranch: injectedBranch,
}: StructuredChatComposerControlsProps): React.JSX.Element {
  const t = COPY[language];
  const snapshot = useFeedSnapshot(feed);
  const store = useMemo(() => chatDraft(feed), [feed]);
  const draftState = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const pendingTarget = draftState.pendingTarget;

  const bridge = window.moshi;
  const cache = getControlsCache(bridge);
  const gitCacheKey = `${chat.hostId}\0${chat.cwd}`;
  const [discoveredModels, setDiscoveredModels] = useState<readonly BrainModelOption[]>(() => {
    if (injectedModels) return injectedModels;
    const cached = readFresh(cache?.models);
    return cached.hit ? cached.value : [];
  });
  const [installedAgents, setInstalledAgents] = useState<readonly string[]>(() => {
    if (injectedAgents) return injectedAgents;
    const cached = readFresh(cache?.installed.get(chat.hostId));
    return cached.hit ? cached.value : [];
  });
  const [gitBranch, setGitBranch] = useState<string | undefined>(() => {
    if (injectedBranch !== undefined) return injectedBranch;
    const cached = readFresh(cache?.gitBranch.get(gitCacheKey));
    return cached.hit ? cached.value : undefined;
  });
  const [openMenu, setOpenMenu] = useState<"model" | "effort" | null>(null);
  const [customModel, setCustomModel] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [pendingConfirm, setPendingConfirm] = useState<{ target: ChatTargetSelection; warning: string } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const modelTriggerRef = useRef<HTMLButtonElement>(null);
  const modelMenuRef = useRef<HTMLDivElement>(null);
  const effortTriggerRef = useRef<HTMLButtonElement>(null);
  const effortMenuRef = useRef<HTMLDivElement>(null);
  const closeMenu = useCallback((): void => setOpenMenu(null), []);

  useFocusScope(modelMenuRef, {
    kind: "menu",
    enabled: openMenu === "model",
    initialFocus: "first",
    returnFocus: modelTriggerRef,
    onEscape: closeMenu,
  });
  useFocusScope(effortMenuRef, {
    kind: "menu",
    enabled: openMenu === "effort",
    initialFocus: "first",
    returnFocus: effortTriggerRef,
    onEscape: closeMenu,
  });
  const modelPlacement = useMenuPlacement(openMenu === "model", modelTriggerRef, modelMenuRef);
  const effortPlacement = useMenuPlacement(openMenu === "effort", effortTriggerRef, effortMenuRef);

  useEffect(() => {
    if (injectedModels) {
      setDiscoveredModels(injectedModels);
      return;
    }
    const currentBridge = window.moshi;
    const currentCache = getControlsCache(currentBridge);
    const cached = readFresh(currentCache?.models);
    if (cached.hit) {
      setDiscoveredModels(cached.value);
      return;
    }
    if (!currentBridge || !currentCache) return;
    let active = true;
    const req = currentCache.modelsInflight ?? (currentCache.modelsInflight = currentBridge
      .invoke<BrainModelOption[]>(botChannels.modelOptions)
      .then((list) => {
        if (!Array.isArray(list)) return undefined;
        currentCache.models = { value: list, expiresAt: Date.now() + MODEL_OPTIONS_TTL_MS };
        return list;
      })
      .catch(() => undefined)
      .finally(() => { currentCache.modelsInflight = undefined; }));
    void req.then((list) => { if (active && list) setDiscoveredModels(list); });
    return () => { active = false; };
  }, [injectedModels]);

  useEffect(() => {
    if (injectedAgents) {
      setInstalledAgents(injectedAgents);
      return;
    }
    const currentBridge = window.moshi;
    const currentCache = getControlsCache(currentBridge);
    const cached = readFresh(currentCache?.installed.get(chat.hostId));
    if (cached.hit) {
      setInstalledAgents(cached.value);
      return;
    }
    if (!currentBridge || !currentCache) return;
    let active = true;
    const existing = currentCache.installedInflight.get(chat.hostId);
    const req = existing ?? (() => {
      const promise = currentBridge
        .invoke<AgentDetection>(agentCatalogChannels.detect, { hostId: chat.hostId })
        .then((res) => {
          if (!Array.isArray(res?.installed)) return undefined;
          currentCache.installed.set(chat.hostId, { value: res.installed, expiresAt: Date.now() + DETECT_TTL_MS });
          return res.installed;
        })
        .catch(() => undefined)
        .finally(() => { currentCache.installedInflight.delete(chat.hostId); });
      currentCache.installedInflight.set(chat.hostId, promise);
      return promise;
    })();
    void req.then((list) => { if (active && list) setInstalledAgents(list); });
    return () => { active = false; };
  }, [chat.hostId, injectedAgents]);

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

  useEffect(() => {
    if (!openMenu) return;
    const onPointerDown = (event: MouseEvent): void => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpenMenu(null);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
    };
  }, [openMenu]);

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

      {/* Model / Agent Picker */}
      <div className="chat-control-picker chat-control-picker--model">
        <button
          ref={modelTriggerRef}
          type="button"
          className="chat-control-pill chat-control-pill--model"
          title={modelNextTurn ? `${modelButtonText} · ${t.nextTurn}` : modelButtonText}
          aria-label={t.modelAria}
          aria-haspopup="menu"
          aria-expanded={openMenu === "model"}
          disabled={unavailable || busy}
          onClick={() => setOpenMenu((cur) => (cur === "model" ? null : "model"))}
        >
          <span className={`chat-control-model-mark chat-control-model-mark--${effectiveAgent}`} aria-hidden="true" />
          <span className="chat-control-pill__label">{modelButtonText}</span>
          <ChevronDownIcon />
        </button>

        {openMenu === "model" ? (
          <div
            ref={modelMenuRef}
            className={`chat-control-menu${modelPlacement.below ? " chat-control-menu--below" : ""}`}
            data-placement={modelPlacement.below ? "below" : "above"}
            style={modelPlacement.style}
            role="menu"
            aria-label={t.modelAria}
          >
            <div className="chat-control-menu__section">{t.currentAgent} · {terminalAgent(activeAgent)?.label ?? activeAgent}</div>
            {activeAgentModels.length > 0 ? activeAgentModels.map((model) => {
              const active = !pendingTarget && currentModel === model.id;
              return (
                <button
                  key={`${activeAgent}:${model.id}`}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  className={`chat-control-menu__item${active ? " chat-control-menu__item--active" : ""}`}
                  onClick={() => void selectSameAgentModel(model.id)}
                >
                  <span>{model.label}</span>
                  {active ? <MicroCheckIcon size={12} className="chat-control-menu__check" /> : null}
                </button>
              );
            }) : (
              <div className="chat-control-menu__custom">
                <input
                  type="text"
                  value={customModel}
                  placeholder={t.customModelPlaceholder}
                  onChange={(event) => setCustomModel(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && customModel.trim()) {
                      event.preventDefault();
                      void selectSameAgentModel(customModel.trim());
                      setCustomModel("");
                    }
                  }}
                />
                <button
                  type="button"
                  disabled={!customModel.trim()}
                  onClick={() => {
                    if (!customModel.trim()) return;
                    void selectSameAgentModel(customModel.trim());
                    setCustomModel("");
                  }}
                >
                  {t.apply}
                </button>
              </div>
            )}

            {switchableAgents.length > 0 ? (
              <>
                <div className="chat-control-menu__divider" />
                <div className="chat-control-menu__section">{t.switchAgent}</div>
                {switchableAgents.map((agentId) => {
                  const label = terminalAgent(agentId)?.label ?? agentId;
                  const models = modelsForAgent(agentId, undefined, discoveredModels);
                  const isPending = pendingTarget?.agent === agentId;
                  if (models.length === 0) {
                    return (
                      <button
                        key={agentId}
                        type="button"
                        role="menuitemradio"
                        aria-checked={isPending}
                        className={`chat-control-menu__item${isPending ? " chat-control-menu__item--active" : ""}`}
                        onClick={() => selectCrossAgent(agentId)}
                      >
                        <span>{label} · {t.defaultModel}</span>
                        {isPending ? <MicroCheckIcon size={12} className="chat-control-menu__check" /> : null}
                      </button>
                    );
                  }
                  return (
                    <div key={agentId} className="chat-control-menu__group">
                      <div className="chat-control-menu__group-title">{label}</div>
                      {models.slice(0, 6).map((model) => {
                        const active = isPending && pendingTarget?.model === model.id;
                        return (
                          <button
                            key={`${agentId}:${model.id}`}
                            type="button"
                            role="menuitemradio"
                            aria-checked={active}
                            className={`chat-control-menu__item${active ? " chat-control-menu__item--active" : ""}`}
                            onClick={() => selectCrossAgent(agentId, model.id)}
                          >
                            <span>{model.label}</span>
                            {active ? <MicroCheckIcon size={12} className="chat-control-menu__check" /> : null}
                          </button>
                        );
                      })}
                    </div>
                  );
                })}
              </>
            ) : null}
          </div>
        ) : null}
      </div>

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
              role="menu"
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
  const [discoveredModels, setDiscoveredModels] = useState<readonly BrainModelOption[]>(injectedModels ?? []);
  const [installedAgents, setInstalledAgents] = useState<readonly string[]>(injectedAgents ?? []);
  const [openMenu, setOpenMenu] = useState<"model" | "effort" | null>(null);
  const [customModel, setCustomModel] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);
  const modelTriggerRef = useRef<HTMLButtonElement>(null);
  const modelMenuRef = useRef<HTMLDivElement>(null);
  const effortTriggerRef = useRef<HTMLButtonElement>(null);
  const effortMenuRef = useRef<HTMLDivElement>(null);
  const closeMenu = useCallback((): void => setOpenMenu(null), []);
  const switchable = Boolean(onSwitchOptions);

  useFocusScope(modelMenuRef, {
    kind: "menu",
    enabled: switchable && openMenu === "model",
    initialFocus: "first",
    returnFocus: modelTriggerRef,
    onEscape: closeMenu,
  });
  useFocusScope(effortMenuRef, {
    kind: "menu",
    enabled: switchable && openMenu === "effort",
    initialFocus: "first",
    returnFocus: effortTriggerRef,
    onEscape: closeMenu,
  });
  const modelPlacement = useMenuPlacement(switchable && openMenu === "model", modelTriggerRef, modelMenuRef);
  const effortPlacement = useMenuPlacement(switchable && openMenu === "effort", effortTriggerRef, effortMenuRef);

  useEffect(() => {
    if (!switchable) return;
    if (injectedModels) {
      setDiscoveredModels(injectedModels);
      return;
    }
    let active = true;
    void window.moshi?.invoke<BrainModelOption[]>(botChannels.modelOptions)
      .then((list) => { if (active && Array.isArray(list)) setDiscoveredModels(list); })
      .catch(() => undefined);
    return () => { active = false; };
  }, [injectedModels, switchable]);

  useEffect(() => {
    if (!switchable) return;
    if (injectedAgents) {
      setInstalledAgents(injectedAgents);
      return;
    }
    let active = true;
    void window.moshi?.invoke<AgentDetection>(agentCatalogChannels.detect, { ...(hostId ? { hostId } : {}) })
      .then((res) => { if (active && Array.isArray(res?.installed)) setInstalledAgents(res.installed); })
      .catch(() => undefined);
    return () => { active = false; };
  }, [hostId, injectedAgents, switchable]);

  useEffect(() => {
    if (!openMenu) return;
    const onPointerDown = (event: MouseEvent): void => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpenMenu(null);
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
    };
  }, [openMenu]);

  if (!onSwitchOptions) {
    const label = snapshot?.model
      ? `${terminalAgent(snapshot.agent)?.label ?? snapshot.agent} · ${snapshot.model}`
      : (terminalAgent(snapshot?.agent ?? "")?.label ?? snapshot?.agent ?? "Terminal");
    return (
      <div className="chat-composer-controls">
        <span className="chat-control-pill chat-control-pill--model chat-control-pill--readonly" title={`${label} · ${t.terminalModelHint}`}>
          <span className="chat-control-model-mark" aria-hidden="true" />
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
      <div className="chat-control-picker chat-control-picker--model">
        <button
          ref={modelTriggerRef}
          type="button"
          className="chat-control-pill chat-control-pill--model"
          aria-label={t.modelAria}
          aria-haspopup="menu"
          aria-expanded={openMenu === "model"}
          title={modelButtonText}
          disabled={busy || switching}
          onClick={() => setOpenMenu((cur) => (cur === "model" ? null : "model"))}
        >
          <span className={`chat-control-model-mark chat-control-model-mark--${activeAgent}`} aria-hidden="true" />
          <span className="chat-control-pill__label">{modelButtonText}</span>
          <svg aria-hidden="true" viewBox="0 0 12 12" width="10" height="10" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="m3 4.5 3 3 3-3" />
          </svg>
        </button>

        {openMenu === "model" ? (
          <div
            ref={modelMenuRef}
            className={`chat-control-menu${modelPlacement.below ? " chat-control-menu--below" : ""}`}
            data-placement={modelPlacement.below ? "below" : "above"}
            style={modelPlacement.style}
            role="menu"
            aria-label={t.modelAria}
          >
            <div className="chat-control-menu__section">{t.currentAgent} · {activeAgentLabel}</div>
            {activeAgentModels.length > 0 ? activeAgentModels.map((model) => {
              const active = currentModel === model.id;
              return (
                <button
                  key={`${activeAgent}:${model.id}`}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  className={`chat-control-menu__item${active ? " chat-control-menu__item--active" : ""}`}
                  onClick={() => void runSwitch({ targetAgentType: activeAgent, model: model.id })}
                >
                  <span>{model.label}</span>
                  {active ? <MicroCheckIcon size={12} className="chat-control-menu__check" /> : null}
                </button>
              );
            }) : (
              <div className="chat-control-menu__custom">
                <input
                  type="text"
                  value={customModel}
                  placeholder={t.customModelPlaceholder}
                  onChange={(event) => setCustomModel(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && customModel.trim()) {
                      event.preventDefault();
                      const value = customModel.trim();
                      setCustomModel("");
                      void runSwitch({ targetAgentType: activeAgent, model: value });
                    }
                  }}
                />
                <button
                  type="button"
                  disabled={!customModel.trim()}
                  onClick={() => {
                    if (!customModel.trim()) return;
                    const value = customModel.trim();
                    setCustomModel("");
                    void runSwitch({ targetAgentType: activeAgent, model: value });
                  }}
                >
                  {t.apply}
                </button>
              </div>
            )}

            {switchableAgents.length > 0 ? (
              <>
                <div className="chat-control-menu__divider" />
                <div className="chat-control-menu__section">{t.switchAgent}</div>
                {switchableAgents.map((agentId) => {
                  const label = terminalAgent(agentId)?.label ?? agentId;
                  const models = modelsForAgent(agentId, undefined, discoveredModels);
                  if (models.length === 0) {
                    return (
                      <button
                        key={agentId}
                        type="button"
                        role="menuitemradio"
                        aria-checked={false}
                        className="chat-control-menu__item"
                        onClick={() => void runSwitch({ targetAgentType: agentId })}
                      >
                        <span>{label} · {t.defaultModel}</span>
                      </button>
                    );
                  }
                  return (
                    <div key={agentId} className="chat-control-menu__group">
                      <div className="chat-control-menu__group-title">{label}</div>
                      {models.slice(0, 6).map((model) => (
                        <button
                          key={`${agentId}:${model.id}`}
                          type="button"
                          role="menuitemradio"
                          aria-checked={false}
                          className="chat-control-menu__item"
                          onClick={() => void runSwitch({ targetAgentType: agentId, model: model.id })}
                        >
                          <span>{model.label}</span>
                        </button>
                      ))}
                    </div>
                  );
                })}
              </>
            ) : null}
          </div>
        ) : null}
      </div>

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
              role="menu"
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
