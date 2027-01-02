import { useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { isImeComposing } from "./feel/feel-primitives";
import { useFocusScope } from "./focus-scope";
import { ELO_COMMANDS, type CommandId } from "./menu/command-registry";
import { createPaletteSearch } from "./menu/menu-engine";
import { Presence } from "./Presence";
import "./menu/uk-menu.css";

export interface PaletteCommand {
  id: string;
  label: string;
  /** Where the command leads or what kind it is, e.g. "Bot 对话" or a host's name; searched too. */
  detail?: string;
  /** Optional pinyin/alias terms; registered ELO_COMMANDS ids resolve aliases automatically. */
  find?: string;
  shortcut?: string;
  run(): void;
}

export interface CommandPaletteCopy {
  title: string;
  placeholder: string;
  empty: string;
  searchHistory?: string;
}

/** Most rows listed at once; typing narrows the rest. */
const MAX_ROWS = 60;

function commandSearchAliases(command: PaletteCommand): string[] {
  const aliases: string[] = [command.id];
  if (command.find) aliases.push(...command.find.split(/\s+/u));
  const registered = Object.prototype.hasOwnProperty.call(ELO_COMMANDS, command.id)
    ? ELO_COMMANDS[command.id as CommandId]
    : undefined;
  if (registered) {
    if (registered.find) aliases.push(...registered.find.split(/\s+/u));
    if (registered.on?.find) aliases.push(...registered.on.find.split(/\s+/u));
    aliases.push(registered.label["zh-CN"], registered.label.en, registered.full["zh-CN"], registered.full.en);
    if (registered.on) {
      aliases.push(registered.on.label["zh-CN"], registered.on.label.en, registered.on.full["zh-CN"], registered.on.full.en);
    }
  }
  return aliases;
}

export function matchCommands(commands: readonly PaletteCommand[], query: string): PaletteCommand[] {
  const words = query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
  if (!words.length) return commands.slice(0, MAX_ROWS);
  const prefix: PaletteCommand[] = [];
  const partial: PaletteCommand[] = [];
  for (const command of commands) {
    const label = command.label;
    const detail = command.detail ?? "";
    const aliases = commandSearchAliases(command);
    const tokens = [label, detail, ...aliases].filter(Boolean).map((item) => item.toLowerCase());
    const haystack = tokens.join(" ");
    if (!words.every((word) => haystack.includes(word))) continue;
    if (tokens.some((token) => token.startsWith(words[0]))) prefix.push(command);
    else partial.push(command);
    if (prefix.length + partial.length === MAX_ROWS) break;
  }
  return prefix.concat(partial);
}

/**
 * ⌘K / ⇧⌘P: one search box over the things the app can already do (open a conversation or a terminal,
 * switch views, open settings). ↑/↓ move the highlight; ⏎ runs; Esc or a click outside closes and
 * gives focus back. Powered by createPaletteSearch (M22) with IME guard (F22) and 0ms keyboard open (F11).
 */
export function CommandPalette({
  open,
  commands,
  copy,
  openedBy = "keyboard",
  paletteSearch,
  onClose,
  onSearchHistory,
}: {
  open: boolean;
  commands: readonly PaletteCommand[];
  copy: CommandPaletteCopy;
  /** F11: keyboard-opened palette appears immediately with 0ms transition. */
  openedBy?: "keyboard" | "pointer";
  /** Optional shared palette search instance for tracking up to 5 recent commands (M22). */
  paletteSearch?: ReturnType<typeof createPaletteSearch>;
  onClose(): void;
  onSearchHistory?(query: string): void;
}): React.JSX.Element | null {
  const dialog = useRef<HTMLDivElement>(null);
  const search = useMemo(() => paletteSearch ?? createPaletteSearch(), [paletteSearch]);
  useFocusScope(dialog, { kind: "palette", enabled: open, initialFocus: "first", onEscape: onClose });
  return (
    <Presence open={open} ms={100}>
      <PaletteBody
        commands={commands}
        copy={copy}
        openedBy={openedBy}
        search={search}
        onClose={onClose}
        onSearchHistory={onSearchHistory}
        dialog={dialog}
      />
    </Presence>
  );
}

function PaletteBody({
  commands,
  copy,
  openedBy,
  search,
  onClose,
  onSearchHistory,
  dialog,
}: {
  commands: readonly PaletteCommand[];
  copy: CommandPaletteCopy;
  openedBy: "keyboard" | "pointer";
  search: ReturnType<typeof createPaletteSearch>;
  onClose(): void;
  onSearchHistory?(query: string): void;
  dialog: RefObject<HTMLDivElement | null>;
}): React.JSX.Element {
  const [query, setQuery] = useState("");
  // The highlighted command by id, so a list refreshed underneath keeps it on the same command.
  const [activeId, setActiveId] = useState<string>();
  const listId = useId();
  const listRef = useRef<HTMLDivElement>(null);
  const composing = useRef(false);
  const shown = useMemo(() => {
    const term = query.trim();
    const ordered = term ? commands : search.order(commands);
    const filtered = matchCommands(ordered, query);
    if (term && onSearchHistory && copy.searchHistory) {
      filtered.push({ id: "search:history", label: copy.searchHistory, detail: term, run: () => onSearchHistory(term) });
    }
    return filtered;
  }, [commands, query, search, onSearchHistory, copy.searchHistory]);
  const active = Math.max(shown.findIndex((command) => command.id === activeId), 0);
  const setIndex = (at: number): void => setActiveId(shown[at]?.id);

  useLayoutEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [active, query, shown[active]?.id]);

  const runAt = (at: number): void => {
    const command = shown[at];
    if (!command) return;
    if (command.id !== "search:history") search.record(command.id);
    onClose();
    command.run();
  };

  const instant = openedBy === "keyboard" ? "" : undefined;

  return (
    <div
      className="command-palette-backdrop"
      data-instant={instant}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialog}
        className="command-palette"
        data-instant={instant}
        role="dialog"
        aria-modal="true"
        aria-label={copy.title}
      >
        <input
          className="command-palette__input"
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={shown.length ? `${listId}-${active}` : undefined}
          placeholder={copy.placeholder}
          spellCheck={false}
          value={query}
          onCompositionStart={() => {
            composing.current = true;
          }}
          onCompositionEnd={() => {
            composing.current = false;
          }}
          onChange={(event) => {
            setQuery(event.target.value);
            setActiveId(undefined);
          }}
          onKeyDown={(event) => {
            // F22: Enter and Escape during IME composition belong to the candidate window.
            if (composing.current || isImeComposing(event)) {
              if (event.key === "Escape") event.stopPropagation();
              return;
            }
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              if (shown.length) setIndex((active + (event.key === "ArrowDown" ? 1 : -1) + shown.length) % shown.length);
            } else if (event.key === "Home" && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
              if (shown.length) {
                event.preventDefault();
                setIndex(0);
              }
            } else if (event.key === "End" && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
              if (shown.length) {
                event.preventDefault();
                setIndex(shown.length - 1);
              }
            } else if (event.key === "Enter") {
              event.preventDefault();
              runAt(active);
            }
          }}
        />
        <div className="command-palette__list" role="listbox" id={listId} ref={listRef} aria-label={copy.title}>
          {shown.length ? <div className="command-palette__highlight" style={{ transform: `translateY(${active * 100}%)` }} aria-hidden="true" /> : null}
          {shown.map((command, at) => (
            <div
              key={command.id}
              id={`${listId}-${at}`}
              className={`command-palette__item${at === active ? " command-palette__item--active" : ""}`}
              role="option"
              aria-selected={at === active}
              data-index={at}
              onMouseMove={() => {
                if (at !== active) setIndex(at);
              }}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => runAt(at)}
            >
              <span className="command-palette__label" title={command.label}>{command.label}</span>
              {command.detail ? <small className="command-palette__detail" title={command.detail}>{command.detail}</small> : null}
              {command.shortcut ? <kbd>{command.shortcut}</kbd> : null}
            </div>
          ))}
          {shown.length ? null : <p className="command-palette__empty">{copy.empty}</p>}
        </div>
      </div>
    </div>
  );
}
