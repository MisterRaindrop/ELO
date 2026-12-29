// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// Catalog-provider seeds and model-specific effort choices, using only Moshi's serializable options.
import { findModelOption, fixedEffortForModel } from "../../../shared/agent-launch-selection";
import type { TerminalAgentSpec } from "../../../shared/agent-catalog";
import type { BrainModelOption } from "../../../shared/bot-contracts";
import { NEW_SESSION_EFFORTS, type NewSessionEffort } from "../../../shared/contracts";

export interface LaunchModelOption {
  variants?: BrainModelOption["variants"];
  id: string;
  label: string;
  supportedEfforts?: readonly NewSessionEffort[];
  fallback?: boolean;
}

export function launchModelOptions(agent: TerminalAgentSpec, local: readonly BrainModelOption[]): LaunchModelOption[] {
  if (agent.id === "claude" || agent.id === "codex" || agent.id === "antigravity") {
    const unique = new Map<string, BrainModelOption>();
    for (const option of local.filter((entry) => entry.provider === agent.id)) {
      const previous = unique.get(option.id);
      if (!previous || previous.catalogSource === "fallback") unique.set(option.id, option);
    }
    const options = [...unique.values()];
    if (options.length) return options.map((option) => ({ ...option, supportedEfforts: option.supportedEfforts.filter((effort): effort is NewSessionEffort => effort !== "auto"), fallback: option.catalogSource === "fallback" }));
    if (agent.id === "claude") return ["opus", "sonnet", "haiku"].map((id) => ({ id, label: id, fallback: true,
      supportedEfforts: id === "opus" ? ["low", "medium", "high", "max"] : ["low", "medium", "high"] }));
  }
  return (agent.models ?? []).map((option) => ({ ...option, fallback: true }));
}

export function findLaunchModel(agent: TerminalAgentSpec, model: string | undefined, options: readonly LaunchModelOption[]) {
  const scoped = options.map((option) => ({ ...option, provider: agent.id }));
  return findModelOption(scoped, agent.id, model ?? "");
}

export function launchModelEfforts(agent: TerminalAgentSpec, model: string | undefined, options: readonly LaunchModelOption[]): readonly NewSessionEffort[] {
  const selected = findLaunchModel(agent, model, options)?.option;
  if (!selected && fixedEffortForModel(agent.id, model)) return [];
  return selected?.supportedEfforts?.filter((level) => NEW_SESSION_EFFORTS.includes(level)) ?? agent.efforts ?? [];
}
