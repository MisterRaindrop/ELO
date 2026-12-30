import { useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useFocusScope } from "./focus-scope";
import { Presence } from "./Presence";

export interface PaletteCommand {
  id: string;
  label: string;
  /** Where the command leads or what kind it is, e.g. "Bot 对话" or a host's name; searched too. */
  detail?: string;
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

export function matchCommands(commands: readonly PaletteCommand[], query: string): PaletteCommand[] {
  const words = query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
  if (!words.length) return commands.slice(0, MAX_ROWS);
  const matches: PaletteCommand[] = [];
  for (const command of commands) {
    const text = `${command.label} ${command.detail ?? ""}`.toLowerCase();
    if (words.every((word) => text.includes(word))) matches.push(command);
    if (matches.length === MAX_ROWS) break;
  }
  return matches;
}

/**
 * ⌘K: one search box over the things the app can already do (open a conversation or a terminal,
 * switch views, open settings). ↑/↓ move the highlight, which slides; ⏎ runs; Esc or a click
 * outside closes and gives focus back.
 */
export function CommandPalette({
  open,
  commands,
  copy,
  onClose,
  onSearchHistory,
}: {
  open: boolean;
  commands: readonly PaletteCommand[];
  copy: CommandPaletteCopy;
  onClose(): void;
  onSearchHistory?(query: string): void;
}): React.JSX.Element | null {
  const dialog = useRef<HTMLDivElement>(null);
  useFocusScope(dialog, { kind: "palette", enabled: open, initialFocus: "first", onEscape: onClose });
  return (
    <Presence open={open} ms={120}>
      <PaletteBody commands={commands} copy={copy} onClose={onClose} onSearchHistory={onSearchHistory} dialog={dialog} />
    </Presence>
  );
}

function PaletteBody({
  commands,
  copy,
  onClose,
  onSearchHistory,
  dialog,
}: {
  commands: readonly PaletteCommand[];
  copy: CommandPaletteCopy;
  onClose(): void;
  onSearchHistory?(query: string): void;
  dialog: RefObject<HTMLDivElement | null>;
}): React.JSX.Element {
  const [query, setQuery] = useState("");
  // The highlighted command by id, so a list refreshed underneath keeps it on the same command.
  const [activeId, setActiveId] = useState<string>();
  const listId = useId();
  const listRef = useRef<HTMLDivElement>(null);
  const shown = useMemo(() => {
    const filtered = matchCommands(commands, query);
    const term = query.trim();
    if (term && onSearchHistory && copy.searchHistory) {
      filtered.push({ id: "search:history", label: copy.searchHistory, detail: term, run: () => onSearchHistory(term) });
    }
    return filtered;
  }, [commands, query, onSearchHistory, copy.searchHistory]);
  const active = Math.max(shown.findIndex((command) => command.id === activeId), 0);
  const setIndex = (at: number): void => setActiveId(shown[at]?.id);

  useLayoutEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [active, query, shown[active]?.id]);

  const runAt = (at: number): void => {
    const command = shown[at];
    if (!command) return;
    onClose();
    command.run();
  };

  return (
    <div
      className="command-palette-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div ref={dialog} className="command-palette" role="dialog" aria-modal="true" aria-label={copy.title}>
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
          onChange={(event) => {
            setQuery(event.target.value);
            setActiveId(undefined);
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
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
