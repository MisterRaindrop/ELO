import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Language } from "../../../../shared/contracts";
import { formatShortcutCombo } from "../../../../shared/code-editor-settings";

export interface CodePaletteCommand {
  id: string;
  title: string;
  category?: string;
  shortcut?: string;
  keywords?: string | readonly string[];
  disabled?: boolean;
  run(): void;
}

export interface CodeCommandPaletteProps {
  open: boolean;
  language: Language;
  commands: CodePaletteCommand[];
  onClose(): void;
}

function matchScore(command: CodePaletteCommand, query: string): number {
  const keywords = typeof command.keywords === "string" ? command.keywords : command.keywords?.join(" ");
  const haystack = [command.category, command.title, keywords].filter(Boolean).join(" ").toLowerCase();
  let score = 0;
  for (const word of query.toLowerCase().trim().split(/\s+/u)) {
    if (!word) continue;
    const exact = haystack.indexOf(word);
    if (exact >= 0) {
      score += 100 + word.length - exact / (haystack.length + 1);
      continue;
    }
    let cursor = 0;
    let start = -1;
    for (const char of word) {
      const index = haystack.indexOf(char, cursor);
      if (index < 0) return -1;
      if (start < 0) start = index;
      cursor = index + char.length;
    }
    score += word.length / (cursor - start);
  }
  return score;
}

export function CodeCommandPalette({ open, ...props }: CodeCommandPaletteProps) {
  return open ? createPortal(<PaletteDialog {...props} />, document.body) : null;
}

function PaletteDialog({ language, commands, onClose }: Omit<CodeCommandPaletteProps, "open">) {
  const zh = language === "zh-CN";
  const [query, setQuery] = useState("");
  const [activeId, setActiveId] = useState<string>();
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const matches = useMemo(() => commands.map(command => ({ command, score: matchScore(command, query) }))
    .filter(({ score }) => score >= 0).sort((a, b) => b.score - a.score).map(({ command }) => command), [commands, query]);
  const enabled = matches.filter(command => !command.disabled);
  const active = enabled.find(command => command.id === activeId) ?? enabled[0];
  const optionId = (id: string) => listId + "-" + id;

  useLayoutEffect(() => {
    const previous = document.activeElement;
    input.current?.focus();
    const dialog = input.current?.closest('[role="dialog"]');
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected &&
          (document.activeElement === document.body || dialog?.contains(document.activeElement))) previous.focus();
    };
  }, []);
  useEffect(() => {
    if (active) document.getElementById(listId + "-" + active.id)?.scrollIntoView?.({ block: "nearest" });
  }, [active?.id, listId]);

  function select(command: CodePaletteCommand | undefined) {
    if (!command || command.disabled) return;
    onClose();
    command.run();
  }

  return <div className="code-palette-overlay" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <style>{`
      .code-palette-overlay { position:fixed; inset:0; z-index:11000; display:flex; align-items:flex-start; justify-content:center; padding:clamp(16px,9vh,90px) 12px 12px; background:var(--mac-backdrop); }
      .code-palette { width:min(560px,100%); overflow:hidden; background:var(--mac-menu); color:var(--mac-text); border:1px solid var(--mac-separator-strong); border-radius:var(--mac-radius-lg); box-shadow:var(--mac-shadow-popover); font:13px var(--mac-font); }
      .code-palette header { display:flex; gap:9px; align-items:center; padding:9px 12px; border-bottom:1px solid var(--mac-separator); color:var(--mac-accent-text); }
      .code-palette input { flex:1; color:var(--mac-text); background:transparent; border:0; outline:0; font:inherit; }
      .code-palette [role=listbox] { overflow:auto; max-height:min(52vh,370px); padding:4px; }
      .code-palette [role=option] { display:flex; gap:8px; align-items:center; min-height:29px; padding:3px 9px; border-radius:var(--mac-radius-sm); cursor:pointer; }
      .code-palette [aria-selected=true] { background:var(--mac-selection); }
      .code-palette [aria-disabled=true] { opacity:.5; cursor:default; }
      .code-palette small,.code-palette p { color:var(--mac-secondary); }
      .code-palette p { padding:0 9px; }
      .code-palette kbd { margin-left:auto; font:11px var(--mac-mono); padding:2px 5px; border-radius:var(--mac-radius-xs); background:var(--mac-fill); color:var(--mac-secondary); }
    `}</style>
    <section className="code-palette" role="dialog" aria-modal="true" aria-label={zh ? "命令面板" : "Command Palette"}
      onKeyDown={event => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Escape") { event.preventDefault(); onClose(); }
        if (event.key === "Tab") { event.preventDefault(); input.current?.focus(); }
        if (event.key === "Enter") { event.preventDefault(); select(active); }
        if ((event.key === "ArrowDown" || event.key === "ArrowUp") && active) {
          event.preventDefault();
          const index = enabled.indexOf(active);
          setActiveId(enabled[(index + (event.key === "ArrowDown" ? 1 : -1) + enabled.length) % enabled.length].id);
        }
      }}>
      <header><span aria-hidden="true">›</span><input ref={input} role="combobox" aria-autocomplete="list" aria-expanded="true" aria-controls={listId}
        aria-activedescendant={active && optionId(active.id)} aria-label={zh ? "搜索命令" : "Search commands"}
        value={query} placeholder={zh ? "输入命令名称…" : "Type a command…"} onChange={event => { setQuery(event.target.value); setActiveId(undefined); }} />
        <kbd>esc</kbd></header>
      <div id={listId} role="listbox" aria-label={zh ? "命令" : "Commands"}>
        {matches.map(command => <div role="option" key={command.id} id={optionId(command.id)} aria-selected={active?.id === command.id}
          aria-disabled={!!command.disabled} onMouseMove={() => { if (!command.disabled) setActiveId(command.id); }}
          onMouseDown={event => event.preventDefault()} onClick={() => select(command)}>
          {command.category && <small>{command.category}</small>}<span>{command.title}</span>
          {command.shortcut && <kbd>{formatShortcutCombo(command.shortcut)}</kbd>}
        </div>)}
        {!matches.length && <p>{zh ? "没有匹配的命令" : "No matching commands"}</p>}
      </div>
    </section>
  </div>;
}
