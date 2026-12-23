import type { BotRecord, LeadLevel } from "../../shared/bot-contracts";
import type { ApprovalRisk } from "../../shared/execution-contracts";

/** Members mentioned as `@Name` in `text`, longest names first so "@测试收尾" beats "@测试". */
export function mentionedBots(text: string, members: readonly BotRecord[]): BotRecord[] {
  const found: BotRecord[] = [];
  let remaining = text;
  for (const bot of [...members].sort((a, b) => b.name.length - a.name.length)) {
    const mention = `@${bot.name}`;
    if (!remaining.includes(mention)) continue;
    found.push(bot);
    remaining = remaining.split(mention).join(" ");
  }
  // Report in the order they appear in the message.
  return found.sort((a, b) => text.indexOf(`@${a.name}`) - text.indexOf(`@${b.name}`));
}

/** Round-robin assignment of targets to Bots. */
export function distribute<T>(targets: readonly T[], botIds: readonly string[]): Array<{ target: T; botId: string }> {
  if (botIds.length === 0) return [];
  return targets.map((target, index) => ({ target, botId: botIds[index % botIds.length] }));
}

/**
 * Whether a lead Bot may approve a member's permission request on the user's
 * behalf. Full Access approves agent tool requests automatically (humanOnly
 * actions like schedule changes are guarded separately); Auto handles low-risk
 * shortcuts directly and routes higher-risk actions through the Auto classifier.
 */
export function leadMayApprove(level: LeadLevel, risk: ApprovalRisk): boolean {
  if (level === "full") return true;
  if (risk === "hard_floor") return false;
  if (level === "auto") return risk === "low";
  return false;
}

/** Lead Bots at Auto or Full access may dispatch work and confirm members' plans. */
export function leadMayDispatch(level: LeadLevel): boolean {
  return level === "auto" || level === "full";
}

export const leadLevelLabel: Record<LeadLevel, string> = {
  readonly: "只读",
  auto: "Auto",
  full: "完全访问",
};
