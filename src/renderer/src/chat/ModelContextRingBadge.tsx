import { useId } from "react";
import { terminalAgent } from "../../../shared/agent-catalog";
import { renderAgentBrandIcon } from "../shell/agent-brand-icons";
import type { ChatContextUsage } from "./chat-feed";
import { contextLevel, contextPercent } from "./context-usage-format";

const LENGTH = 2 * Math.PI * 9.8;
const CAP = 1.9;

function markName(agent: string): string {
  return agent === "codex" ? "openai" : agent === "opencode2" ? "opencode" : agent;
}

/** Small-size artwork on a 24-unit grid. Each instance owns its gradient, including in split panes. */
export function AgentMicroMark({ agent, size }: { agent: string; size?: number }): React.JSX.Element {
  const mark = markName(agent);
  const gradient = useId();
  const px = size ?? (mark === "antigravity" ? 11 : mark === "opencode" ? 10.5 : 11.5);
  let paths: React.ReactNode;
  switch (mark) {
    case "gemini":
      paths = <>
        <defs>
          <linearGradient id={gradient} gradientUnits="userSpaceOnUse" x1="3" y1="3" x2="21" y2="21">
            <stop offset="0" stopColor="var(--gem-1)" />
            <stop offset="0.55" stopColor="var(--gem-2)" />
            <stop offset="1" stopColor="var(--gem-3)" />
          </linearGradient>
        </defs>
        <path fill={`url(#${gradient})`} d="M12 1C12.5 1 12.8 1.35 12.87 1.85C13.6 7.1 16.9 10.4 22.15 11.13C22.65 11.2 23 11.5 23 12C23 12.5 22.65 12.8 22.15 12.87C16.9 13.6 13.6 16.9 12.87 22.15C12.8 22.65 12.5 23 12 23C11.5 23 11.2 22.65 11.13 22.15C10.4 16.9 7.1 13.6 1.85 12.87C1.35 12.8 1 12.5 1 12C1 11.5 1.35 11.2 1.85 11.13C7.1 10.4 10.4 7.1 11.13 1.85C11.2 1.35 11.5 1 12 1Z"/>
      </>;
      break;
    case "antigravity":
      paths = <>
        <defs>
          <linearGradient id={gradient} gradientUnits="userSpaceOnUse" x1="5" y1="3" x2="19" y2="21">
            <stop offset="0" stopColor="var(--agy-1)" />
            <stop offset="1" stopColor="var(--agy-2)" />
          </linearGradient>
        </defs>
        <path fill={`url(#${gradient})`} d="M12 2.4C14.6 2.4 16 5.2 17.2 9.2C18.5 13.6 19.8 16.8 22 19.6C22.7 20.5 22 21.6 20.9 21.3C17.6 20.4 15.9 14.6 12 14.6C8.1 14.6 6.4 20.4 3.1 21.3C2 21.6 1.3 20.5 2 19.6C4.2 16.8 5.5 13.6 6.8 9.2C8 5.2 9.4 2.4 12 2.4Z"/>
      </>;
      break;
    case "claude":
      paths = <path fill="var(--claude)" stroke="var(--claude)" strokeWidth="1" strokeLinejoin="round" d="M11.7 12L11.28 1.3L12.72 1.3L12.3 12ZM11.76 11.82L17.24 3.57L18.4 4.41L12.24 12.18ZM11.91 11.71L21.76 8.07L22.21 9.44L12.09 12.29ZM12.09 11.71L21.45 14.31L21 15.68L11.91 12.29ZM12.24 11.82L18.64 19.91L17.47 20.76L11.76 12.18ZM12.3 12L12.72 22.7L11.28 22.7L11.7 12ZM12.24 12.18L6.76 20.43L5.6 19.59L11.76 11.82ZM12.09 12.29L2.24 15.93L1.79 14.56L11.91 11.71ZM11.91 12.29L2.55 9.69L3 8.32L12.09 11.71ZM11.76 12.18L5.36 4.09L6.53 3.24L12.24 11.82Z"/>;
      break;
    case "openai":
      paths = <path fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" d="M12.72 4.54A3.55 3.55 0 0 0 5.9 5.91L5.9 11.08L12 14.6M18.82 8.9A3.55 3.55 0 0 0 14.22 3.67L9.75 6.26L9.75 13.3M18.1 16.36A3.55 3.55 0 0 0 20.32 9.76L15.85 7.18L9.75 10.7M11.28 19.46A3.55 3.55 0 0 0 18.1 18.09L18.1 12.92L12 9.4M5.18 15.1A3.55 3.55 0 0 0 9.78 20.33L14.25 17.74L14.25 10.7M5.9 7.64A3.55 3.55 0 0 0 3.68 14.24L8.15 16.82L14.25 13.3"/>;
      break;
    case "opencode":
      paths = <><path fill="currentColor" fillRule="evenodd" d="M6.4 2.5h11.2a1.9 1.9 0 0 1 1.9 1.9v15.2a1.9 1.9 0 0 1-1.9 1.9H6.4a1.9 1.9 0 0 1-1.9-1.9V4.4a1.9 1.9 0 0 1 1.9-1.9ZM8.6 6.6v10.8h6.8V6.6Z"/><path fill="currentColor" opacity="0.38" d="M8.6 11h6.8v6.4H8.6z"/></>;
      break;
    case "deepseek":
      paths = <path fill="var(--deepseek)" fillRule="evenodd" d="M1.5 12.8C1.5 8.3 5.3 5.8 9.7 6.1C13.4 6.4 14.7 9.2 17 9.2C18.5 9.2 18.7 7.7 17.9 6.5C17.3 5.6 16.5 5 16.5 4.2C16.5 3.4 17.3 3.1 18.1 3.4C19.2 3.8 19.9 4.6 20.2 5.6C20.7 4.7 21.5 4.2 22.3 4.3C23.2 4.4 23.4 5.2 23 5.9C22.4 7 21.7 7.7 21.6 9.1C21.5 16 17.1 20.7 10.7 20.7C5.2 20.7 1.5 17.4 1.5 12.8ZM4.9 15.2C6.8 17.2 9.6 18 12.3 17.4C10.1 16.6 8.6 15.3 7.5 13.7C6.7 12.6 5.4 12.5 4.7 13.2C4.2 13.7 4.3 14.6 4.9 15.2Z"/>;
      break;
    default:
      return <span className="chat-agent-micro" aria-hidden="true">
        {renderAgentBrandIcon(agent, size ?? 11) ?? terminalAgent(agent)?.glyph ?? "›"}
      </span>;
  }
  return (
    <svg viewBox="0 0 24 24" className="chat-agent-micro" data-mark={mark} width={px} height={px} aria-hidden="true">
      {paths}
    </svg>
  );
}

export function modelBrand(agent: string, model: string): string {
  const family = /claude|gemini|gpt-[56]|codex|openai|deepseek/iu.exec(model)?.[0]?.toLowerCase();
  return family?.startsWith("gpt-") ? "openai" : family ?? agent;
}

export function ModelContextRingBadge({ agent, usage, inferredMaxTokens, compacting }: {
  agent: string;
  usage?: ChatContextUsage;
  inferredMaxTokens?: number;
  compacting?: boolean;
}): React.JSX.Element {
  const pct = contextPercent(usage, inferredMaxTokens);
  // The round caps contribute 1.9 units to the visible arc. Offset its start by half a cap.
  const offset = pct <= 0 ? LENGTH : LENGTH - Math.max(0.01, pct / 100 * LENGTH - CAP);
  return (
    <span className="chat-model-badge" aria-hidden="true">
      <svg className="chat-model-ring" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"
        data-mark={markName(agent)} data-level={contextLevel(pct)} data-empty={pct <= 0 || undefined} data-busy={compacting || undefined}>
        <circle className="chat-model-ring__halo" cx="12" cy="12" r="9.8" />
        <circle className="chat-model-ring__track" cx="12" cy="12" r="9.8" />
        <circle className="chat-model-ring__arc" cx="12" cy="12" r="9.8" transform="rotate(-84.45 12 12)"
          style={{ strokeDasharray: LENGTH.toFixed(3), strokeDashoffset: offset.toFixed(3) }} />
      </svg>
      <AgentMicroMark agent={agent} />
    </span>
  );
}
