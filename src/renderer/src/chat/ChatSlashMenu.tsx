import { useLayoutEffect, useRef } from "react";
import { ANTIGRAVITY_COMMANDS } from "../../../shared/chat-commands";
import type { Language } from "../../../shared/contracts";
import type { ChatSlashCommand } from "./chat-feed";

type SlashGroup = "session" | "workflow" | "skill";
export interface SlashMenuCandidate extends ChatSlashCommand {
  group: SlashGroup;
  builtIn?: boolean;
  alias?: string;
  exact?: boolean;
}

export function completesSlashCommand(cmd: SlashMenuCandidate, chained = false): boolean {
  return chained || cmd.name === "btw" || cmd.name === "side" || Boolean(!cmd.builtIn && cmd.inputHint && !cmd.exact);
}

const WORKFLOWS = new Set([...ANTIGRAVITY_COMMANDS.map(({ name }) => name), "review", "compress"]);
const GROUPS = {
  "zh-CN": { session: "会话与上下文", workflow: "Agent 工作流", skill: "Skills" },
  en: { session: "Session & Context", workflow: "Workflows", skill: "Skills" },
};

export function extractSlashQuery(draft: string): string | undefined {
  return /^(?:\/[^\s/]+[ \t]+)*\/([^\s/]*)$/u.exec(draft)?.[1];
}

export function buildSlashCandidates(
  query: string | undefined,
  availableCommands: readonly ChatSlashCommand[] | undefined,
  options: {
    supportsSideChat: boolean;
    supportsClear?: boolean;
    supportsCompact?: boolean;
    supportsControls?: boolean;
    supportsPermissions?: boolean;
    supportsRewind?: boolean;
    supportsQuota?: boolean;
    chain?: readonly string[];
    language: Language;
  },
): SlashMenuCandidate[] {
  if (query === undefined) return [];
  const zh = options.language === "zh-CN";
  const needle = query.toLowerCase();
  const all = new Map<string, SlashMenuCandidate>();
  const local = (name: string, description: string, inputHint?: string, alias?: string) => {
    all.set(name, { name, description, inputHint, alias, group: "session", builtIn: true });
  };
  if (options.supportsCompact) local("compact", zh ? "压缩上下文，可写明要保留的内容" : "Compact the current context", zh ? "[保留重点]" : "[focus]");
  if (options.supportsClear) local("clear", zh ? "清空上下文，历史仍可查看" : "Clear context and keep history", undefined, "new");
  if (options.supportsControls) local("context", zh ? "展开当前上下文详情" : "Show context details");
  if (options.supportsSideChat) {
    local("btw", zh ? "开侧聊追问，不打断当前任务" : "Ask in a side chat", zh ? "<问题>" : "<question>");
    local("side", zh ? "在侧聊中提问" : "Ask in a side chat", zh ? "<问题>" : "<question>");
  }
  if (options.supportsControls) {
    local("model", zh ? "打开模型菜单" : "Choose a model");
    local("effort", zh ? "调整思考深度" : "Choose thinking depth");
  }
  if (options.supportsPermissions) local("permissions", zh ? "调整工具权限" : "Choose permissions");
  if (options.supportsSideChat) local("fork", zh ? "从这里分叉出新会话" : "Fork this conversation");
  if (options.supportsRewind) local("rewind", zh ? "回到最近一次提问之前" : "Rewind the last turn");
  for (const cmd of availableCommands ?? []) {
    const name = cmd.name.trim().replace(/^\/+/u, "");
    const key = name.toLowerCase();
    if (!key || /\s/u.test(name) || all.has(key) || (key === "new" && options.supportsClear)) continue;
    all.set(key, { ...cmd, name, group: key === "compact" ? "session" : WORKFLOWS.has(key) ? "workflow" : "skill" });
  }
  if (options.supportsQuota && !all.has("usage")) local("usage", zh ? "查看用量与额度" : "Show usage and quota");

  const chain = options.chain ?? [];
  if (chain.some((name) => all.get(name)?.builtIn)) return [];
  const grouped: Record<SlashGroup, Array<{ score: number; command: SlashMenuCandidate }>> = {
    session: [], workflow: [], skill: [],
  };
  for (const [key, command] of all) {
    if (chain.length && (command.builtIn || chain.includes(key))) continue;
    const exact = key === needle || command.alias === needle;
    const score = exact ? 4 : key.startsWith(needle) ? 3 : key.includes(needle) ? 2
      : command.alias?.includes(needle) || command.description?.toLowerCase().includes(needle) ? 1 : 0;
    if (!score) continue;
    grouped[command.group].push({ score, command: exact ? { ...command, exact } : command });
  }
  // Keep groups contiguous for keyboard traversal, with the best match selected across groups.
  const groups = Object.values(grouped).filter((matches) => matches.length).map((matches) => matches.sort((a, b) => b.score - a.score));
  return groups.sort((a, b) => b[0]!.score - a[0]!.score).flatMap((matches) => matches.map(({ command }) => command));
}

export function ChatSlashMenu({
  candidates, selectedIndex, language, onSelect, onHighlight, chained, id,
}: {
  candidates: readonly SlashMenuCandidate[];
  selectedIndex: number;
  language: Language;
  onSelect(command: SlashMenuCandidate): void;
  onHighlight?(index: number): void;
  chained?: boolean;
  id?: string;
}): React.JSX.Element | null {
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
  }, [selectedIndex, candidates]);
  if (!candidates.length) return null;
  const zh = language === "zh-CN";
  const groups = new Map<SlashGroup, React.JSX.Element[]>();
  candidates.forEach((cmd, index) => {
    const active = index === selectedIndex;
    const rows = groups.get(cmd.group) ?? [];
    const complete = completesSlashCommand(cmd, chained);
    rows.push(
      <button
        key={cmd.name}
        id={id ? `${id}-${index}` : undefined}
        type="button"
        role="option"
        tabIndex={-1}
        aria-selected={active}
        className={`chat-autocomplete__item${active ? " chat-autocomplete__item--active" : ""}`}
        onMouseDown={(event) => { event.preventDefault(); onSelect(cmd); }}
        onClick={(event) => { if (!event.detail) onSelect(cmd); }}
        onPointerMove={() => { if (!active) onHighlight?.(index); }}
      >
        <span className="chat-autocomplete__name">
          /{cmd.name}
          {cmd.inputHint ? <small className="chat-autocomplete__hint"> {cmd.inputHint}</small> : null}
        </span>
        <small className="chat-autocomplete__desc">{cmd.description}</small>
        <small className="chat-slash-action" aria-hidden="true">{complete ? (zh ? "Enter 补全" : "Enter to complete") : (zh ? "Enter 执行" : "Enter to run")}</small>
      </button>,
    );
    groups.set(cmd.group, rows);
  });
  return (
    <div className="chat-autocomplete chat-slash" role="listbox" id={id} aria-label={zh ? "斜杠命令" : "Slash commands"} ref={list}>
      {[...groups].map(([key, rows]) => (
        <div key={key} role="group" aria-label={GROUPS[language][key]}>
          <div className="chat-slash-group"><b>{GROUPS[language][key]}</b><span>{rows.length}</span></div>
          {rows}
        </div>
      ))}
    </div>
  );
}
