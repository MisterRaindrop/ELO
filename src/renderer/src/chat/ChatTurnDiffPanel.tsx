import { useMemo, useState } from "react";
import type { Language } from "../../../shared/contracts";
import type { ChatTurnDiff } from "./chat-feed";
import { ChatDiffView } from "./ChatDiffView";
import "./chat-artifact-card.css";

export interface ChatTurnDiffPanelProps {
  turnDiff: ChatTurnDiff | undefined;
  language: Language;
  compact?: boolean;
}

const lineIcon = {
  width: 16, height: 16, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor",
  strokeWidth: 1.4, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true,
} as const;

function summarizePatch(patch: string) {
  let files = 0;
  let headers = 0;
  let added = 0;
  let removed = 0;
  // Track both sides so plain unified patches can contain multiple files
  // and a changed source line can itself look like a file header.
  let oldRemaining = 0;
  let newRemaining = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      files++;
      oldRemaining = newRemaining = 0;
      continue;
    }
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      oldRemaining = Number(hunk[1] ?? 1);
      newRemaining = Number(hunk[2] ?? 1);
      continue;
    }
    if (oldRemaining <= 0 && newRemaining <= 0) {
      if (line.startsWith("--- ")) {
        headers++;
        continue;
      }
      if (line.startsWith("+++ ")) continue;
    }
    if (line.startsWith("+")) {
      added++;
      newRemaining--;
    } else if (line.startsWith("-")) {
      removed++;
      oldRemaining--;
    } else if (line.startsWith(" ")) {
      oldRemaining--;
      newRemaining--;
    }
  }
  return { files: files || headers || 1, added, removed };
}

export function ChatTurnDiffPanel({ turnDiff, language, compact }: ChatTurnDiffPanelProps) {
  const [expandedTurn, setExpandedTurn] = useState<string>();
  const patch = turnDiff?.unifiedDiff ?? "";
  const stats = useMemo(() => patch.trim() ? summarizePatch(patch) : undefined, [patch]);
  if (!turnDiff || !stats) return null;

  const expanded = expandedTurn === turnDiff.turnId;
  const zh = language === "zh-CN";
  return (
    <section className="chat-turn-diff" data-compact={compact}>
      <button type="button" aria-expanded={expanded} onClick={() => setExpandedTurn(expanded ? undefined : turnDiff.turnId)}>
        <svg {...lineIcon}><path d="M8 2.6v6.8M4.6 6h6.8M4.6 13h6.8" /></svg>
        <strong>{zh ? "本轮变更" : "Turn changes"}</strong>
        <span className="chat-turn-diff-files">{zh ? `${stats.files} 个文件` : `${stats.files} ${stats.files === 1 ? "file" : "files"}`}</span>
        <span className="chat-turn-diff-added">+{stats.added}</span>
        <span className="chat-turn-diff-removed">-{stats.removed}</span>
        <svg {...lineIcon} className="chat-turn-diff-chevron"><path d="m4.2 6.2 3.8 3.8 3.8-3.8" /></svg>
      </button>
      {expanded && <ChatDiffView diff={{ patch }} />}
    </section>
  );
}
