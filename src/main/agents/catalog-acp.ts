// The catalog Agents a Bot can run on besides Moshi's own Claude Code, Codex and DeepSeek: each
// through its Agent Client Protocol server, as one more native backend (AcpBackend), on this Mac.
//
// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// After src/shared/bot-types.ts (Bots run on native-chat agents only) and the agents' ACP launch
// specs in src/main/*/*-acp-launch-spec.ts (the command and the arguments that start each server).
import { acpAgents } from "../../shared/agent-catalog";
import type { AcpAgentSpec } from "./acp-backend";

/**
 * One ACP backend per catalog Agent that has a server, named by its catalog id (`gemini`,
 * `qwen-code`). No model is forced: the Agent runs its own configured default, and its tool
 * permission requests come to Moshi's approvals as every ACP Agent's do.
 */
export function catalogAcpSpecs(): AcpAgentSpec[] {
  return acpAgents().map((agent) => ({ id: agent.id, label: agent.label, command: agent.launch[0], args: [...agent.acp!] }));
}
