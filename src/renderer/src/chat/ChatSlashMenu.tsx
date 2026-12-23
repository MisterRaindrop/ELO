import { useMemo } from "react";
import type { Language } from "../../../shared/contracts";
import type { ChatSlashCommand } from "./chat-feed";

export interface SlashMenuCandidate extends ChatSlashCommand {
  builtIn?: boolean;
}

export function extractSlashQuery(draft: string): string | undefined {
  if (!draft.startsWith("/")) return undefined;
  const match = /^\/([^\s\n]*)$/u.exec(draft);
  return match ? match[1]! : undefined;
}

export function buildSlashCandidates(
  query: string | undefined,
  availableCommands: readonly ChatSlashCommand[] | undefined,
  options: { supportsSideChat: boolean; supportsClear?: boolean; language: Language },
): SlashMenuCandidate[] {
  if (query === undefined) return [];
  const zh = options.language === "zh-CN";
  const all: SlashMenuCandidate[] = [];
  const seen = new Set<string>();
  const add = (cmd: SlashMenuCandidate): void => {
    const key = cmd.name.toLowerCase();
    if (!key || seen.has(key)) return;
    seen.add(key);
    all.push(cmd);
  };
  if (options.supportsClear) {
    add({
      name: "clear",
      description: zh ? "清空 Agent 上下文并开始新对话（保留历史显示）" : "Clear agent context epoch while keeping visual history",
      builtIn: true,
    });
  }
  if (options.supportsSideChat) {
    add({
      name: "side",
      description: zh ? "在不打断当前对话的情况下发起侧聊" : "Fork a side chat without interrupting this thread",
      inputHint: zh ? "<问题>" : "<question>",
      builtIn: true,
    });
    add({
      name: "btw",
      description: zh ? "与 /side 相同，快速追问一个旁枝问题" : "Alias for /side",
      inputHint: zh ? "<问题>" : "<question>",
      builtIn: true,
    });
  }
  for (const cmd of availableCommands ?? []) {
    add(cmd);
  }
  const needle = query.toLowerCase();
  if (!needle) return all.slice(0, 12);
  return all
    .filter((cmd) => cmd.name.toLowerCase().includes(needle) || (cmd.description?.toLowerCase().includes(needle) ?? false))
    .slice(0, 12);
}

export function ChatSlashMenu({
  candidates,
  selectedIndex,
  language,
  onSelect,
}: {
  candidates: readonly SlashMenuCandidate[];
  selectedIndex: number;
  language: Language;
  onSelect(command: SlashMenuCandidate): void;
}): React.JSX.Element | null {
  if (candidates.length === 0) return null;
  const label = language === "zh-CN" ? "斜杠命令" : "Slash commands";
  return (
    <div className="chat-autocomplete" role="listbox" aria-label={label}>
      {candidates.map((cmd, idx) => {
        const active = idx === selectedIndex;
        return (
          <button
            key={cmd.name}
            type="button"
            role="option"
            aria-selected={active}
            className={`chat-autocomplete__item${active ? " chat-autocomplete__item--active" : ""}`}
            onMouseDown={(event) => {
              event.preventDefault();
              onSelect(cmd);
            }}
          >
            <span className="chat-autocomplete__name">
              /{cmd.name}
              {cmd.inputHint ? <small className="chat-autocomplete__hint"> {cmd.inputHint}</small> : null}
            </span>
            {cmd.description ? <small className="chat-autocomplete__desc">{cmd.description}</small> : null}
          </button>
        );
      })}
    </div>
  );
}
