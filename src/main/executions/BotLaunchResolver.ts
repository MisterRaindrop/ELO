import { reasoningEfforts, type BotConversationRecord, type BotRecord, type ReasoningEffort } from "../../shared/bot-contracts";
import { isAgentBackendId, type AgentBackendId } from "../../shared/execution-contracts";

type Source = "messageOverride" | "conversation" | "bot.agentModels" | "bot" | "hostDefaults" | "fallback";

export interface EffectiveBotLaunch {
  requestedAgentId: AgentBackendId;
  effectiveAgentId: AgentBackendId;
  model?: string;
  effort?: ReasoningEffort;
  resolvedFrom: { agent: Source; model?: Source; effort?: Source };
  fallbackReason?: string;
}

export interface BotLaunchInput {
  messageOverride?: { agentId?: AgentBackendId; model?: string; effort?: ReasoningEffort };
  conversation?: Pick<BotConversationRecord, "brainProvider" | "brainModel" | "reasoningEffort">;
  bot?: Pick<BotRecord, "defaultAgent" | "model" | "agentModels" | "reasoningEffort">;
  hostDefaults?: Partial<Record<string, { model?: string; effort?: string }>>;
  readOnly?: boolean;
  availableBackends: readonly { id: AgentBackendId; enforcesReadOnly: boolean; available: boolean; reason?: string }[];
}

function modelText(value: string | undefined): string | undefined { return value?.trim() || undefined; }
function effortValue(value: string | undefined): ReasoningEffort | undefined {
  return reasoningEfforts.includes(value as ReasoningEffort) ? value as ReasoningEffort : undefined;
}

/** Resolve the backend first, then consider only that exact backend's saved model and effort. */
export function resolveBotLaunch(input: BotLaunchInput): EffectiveBotLaunch {
  const { messageOverride: override, bot, conversation } = input;
  // API-only brain providers have no corresponding Agent backend.
  const conversationAgent = conversation && !["openai", "custom"].includes(conversation.brainProvider)
    ? conversation.brainProvider : undefined;
  const requestedAgentId = override?.agentId ?? bot?.defaultAgent ?? conversationAgent ?? "codex";
  let agentSource: Source = override?.agentId !== undefined ? "messageOverride" : bot?.defaultAgent !== undefined ? "bot" : conversationAgent ? "conversation" : "fallback";
  const eligible = input.availableBackends.filter((backend) => backend.available && (!input.readOnly || backend.enforcesReadOnly));
  const requested = input.availableBackends.find((backend) => backend.id === requestedAgentId);
  const backend = eligible.find((candidate) => candidate.id === requestedAgentId)
    ?? eligible.find((candidate) => candidate.id === "codex")
    ?? eligible.find((candidate) => candidate.id === "claude")
    ?? eligible[0];
  if (!backend) throw new Error(input.readOnly ? "No available Agent backend can enforce read-only access." : "No Agent backend is available.");
  const effectiveAgentId = backend.id;
  let fallbackReason: string | undefined;
  if (effectiveAgentId !== requestedAgentId) {
    agentSource = "fallback";
    fallbackReason = requested?.available && input.readOnly && !requested.enforcesReadOnly
      ? `${requestedAgentId} cannot enforce read-only access.`
      : requested?.reason || `${requestedAgentId} is unavailable.`;
  }
  const matchesRequest = effectiveAgentId === requestedAgentId;
  const matchesConversation = conversation?.brainProvider === effectiveAgentId;
  const matchesBot = bot?.defaultAgent === effectiveAgentId;
  const modelCandidates: Array<[Source, string | undefined]> = [
    ["messageOverride", matchesRequest ? override?.model : undefined],
    ["conversation", matchesConversation ? conversation?.brainModel : undefined],
    ["bot.agentModels", matchesBot && bot?.agentModels && Object.hasOwn(bot.agentModels, effectiveAgentId) ? bot.agentModels[effectiveAgentId] : undefined],
    ["bot", matchesBot ? bot?.model : undefined],
    ["hostDefaults", input.hostDefaults?.[effectiveAgentId]?.model],
  ];
  // The picker's empty id explicitly selects the CLI default for this message.
  const model = modelCandidates.map(([source, value]) => [source,
    source === "messageOverride" && value !== undefined ? value.trim() : modelText(value),
  ] as const).find(([, value]) => value !== undefined);
  const efforts: Array<[Source, string | undefined]> = [
    ["messageOverride", matchesRequest ? override?.effort : undefined],
    ["conversation", matchesConversation ? conversation?.reasoningEffort : undefined],
    ["bot", matchesBot ? bot?.reasoningEffort : undefined],
    ["hostDefaults", input.hostDefaults?.[effectiveAgentId]?.effort],
  ];
  const parsedEfforts = efforts
    .map(([source, value]) => [source, effortValue(value)] as const)
    .filter((entry): entry is readonly [Source, ReasoningEffort] => entry[1] !== undefined);
  // An explicit message-level `"auto"` wins immediately; a default `"auto"` on conversation/bot lets
  // lower-precedence explicit efforts (bot or global hostDefaults) take effect instead of shadowing them.
  const effort = parsedEfforts[0]?.[0] === "messageOverride"
    ? parsedEfforts[0]
    : parsedEfforts.find(([, value]) => value !== "auto") ?? parsedEfforts[0];
  return {
    requestedAgentId, effectiveAgentId,
    ...(model ? { model: model[1] } : {}), ...(effort ? { effort: effort[1] } : {}),
    resolvedFrom: { agent: agentSource, ...(model ? { model: model[0] } : {}), ...(effort ? { effort: effort[0] } : {}) },
    ...(fallbackReason ? { fallbackReason } : {}),
  };
}

/** Remember the outgoing legacy model; merge explicit choices and restore the incoming Agent's model.
 * An omitted model restores a saved choice; an explicit empty string selects the CLI default.
 */
export function mergeBotAgentModels(
  current: Pick<BotRecord, "defaultAgent" | "model" | "agentModels"> | undefined,
  defaultAgent: AgentBackendId | undefined,
  model: string | undefined,
  explicitAgentModels?: BotRecord["agentModels"],
): Pick<BotRecord, "model" | "agentModels"> {
  const models = { ...current?.agentModels };
  if (current?.defaultAgent && !Object.hasOwn(models, current.defaultAgent) && modelText(current.model)) {
    models[current.defaultAgent] = modelText(current.model)!;
  }
  for (const [agentId, value] of Object.entries(explicitAgentModels ?? {})) {
    const selected = modelText(value);
    if (selected) models[agentId] = selected;
    else delete models[agentId];
  }
  if (defaultAgent && isAgentBackendId(defaultAgent) && model !== undefined) {
    const selected = modelText(model);
    if (selected) models[defaultAgent] = selected;
    else delete models[defaultAgent];
  }
  const selected = defaultAgent && Object.hasOwn(models, defaultAgent) ? models[defaultAgent] : undefined;
  return { model: selected, agentModels: Object.keys(models).length ? models : undefined };
}
