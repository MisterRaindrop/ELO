import { terminalAgent } from "../../../shared/agent-catalog";

export function agentLabel(agent: string): string {
  const catalog = terminalAgent(agent);
  if (catalog) return catalog.label;
  const name = agent.toLowerCase();
  const byLower = terminalAgent(name);
  if (byLower) return byLower.label;
  return name.includes("claude") ? "Claude Code" : name.includes("codex") ? "Codex" : agent || "Agent";
}
