import type { ChatContextUsage } from "./chat-feed";
export { formatContextTokens } from "../../../shared/model-context-window";

export function contextPercent(usage?: ChatContextUsage, inferredMaxTokens?: number): number {
  const max = usage?.maxTokens || inferredMaxTokens;
  return max && max > 0 && usage ? Math.min(100, Math.max(0, usage.usedTokens / max * 100)) : 0;
}

export function contextLevel(percent: number): "ok" | "warn" | "danger" {
  return percent >= 85 ? "danger" : percent >= 65 ? "warn" : "ok";
}
