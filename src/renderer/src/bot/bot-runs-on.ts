// Which Agents a Bot can be set to run on, after Orca's botAgentChoices
// (https://github.com/stablyai/orca, src/shared/bots/bot-agent-choices.ts; MIT License,
// Copyright (c) 2026 Lovecast Inc.): the installed ones, and the Bot's current one always.
import { isBuiltinAgent, isTerminalAgentId } from "../../../shared/agent-catalog";
import type { AgentBackendDescription } from "../../../shared/execution-contracts";

/** A catalog Agent's ACP backend (Gemini, Kimi, …), as opposed to Moshi's own Claude, Codex and DeepSeek. */
export function isCatalogAcpBackend(id: string): boolean {
  return isTerminalAgentId(id) && !isBuiltinAgent(id);
}

/**
 * Moshi's own backends always (they say themselves when they cannot run); a catalog Agent only
 * when this Mac has it, or when it is `current` (the Bot's saved choice keeps showing, so the
 * select never silently reads as another Agent).
 */
export function botRunsOnBackends<T extends Pick<AgentBackendDescription, "id" | "availability">>(backends: readonly T[], current?: string): T[] {
  return backends.filter((backend) => !isCatalogAcpBackend(backend.id) || backend.availability.ok || backend.id === current);
}
