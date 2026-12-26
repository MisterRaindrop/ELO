import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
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
  return commands
    .filter((command) => {
      const text = `${command.label} ${command.detail ?? ""}`.toLowerCase();
      return words.every((word) => text.includes(word));
    })
    .slice(0, MAX_ROWS);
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
  // Focus goes back where it was, unless the command moved it on purpose.
  const returnFocus = useRef<HTMLElement | undefined>(undefined);
  useLayoutEffect(() => {
    if (open) {
      returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
      return;
    }
    // Closed without close(), e.g. by ⌘K again: focus is still in the leaving palette.
    const focused = document.activeElement;
    if (!focused || focused === document.body || focused.closest(".command-palette")) returnFocus.current?.focus();
  }, [open]);
  return (
    <Presence open={open} ms={120}>
      <PaletteBody commands={commands} copy={copy} onClose={onClose} onSearchHistory={onSearchHistory} returnFocus={returnFocus} />
    </Presence>
  );
}

function PaletteBody({
  commands,
  copy,
  onClose,
  onSearchHistory,
  returnFocus,
}: {
  commands: readonly PaletteCommand[];
  copy: CommandPaletteCopy;
  onClose(): void;
  onSearchHistory?(query: string): void;
  returnFocus: RefObject<HTMLElement | undefined>;
}): React.JSX.Element {
  const [query, setQuery] = useState("");
  // The highlighted command by id, so a list refreshed underneath keeps it on the same command.
  const [activeId, setActiveId] = useState<string>();
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const highlightRef = useRef<HTMLDivElement>(null);
  const placed = useRef(false);
  const lastScrollTarget = useRef<{ id: string | undefined; query: string } | undefined>(undefined);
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

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useLayoutEffect(() => {
    const highlight = highlightRef.current;
    const row = listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`);
    if (!highlight) return;
    if (!row) {
      highlight.style.opacity = "0";
      lastScrollTarget.current = undefined;
      return;
    }
    // The first placement and a jump after typing do not slide.
    if (!placed.current) highlight.style.transition = "none";
    highlight.style.transform = `translateY(${row.offsetTop}px)`;
    highlight.style.height = `${row.offsetHeight}px`;
    highlight.style.opacity = "1";
    if (!placed.current) {
      void highlight.offsetWidth;
      highlight.style.transition = "";
      placed.current = true;
    }
    const target = { id: shown[active]?.id, query };
    if (lastScrollTarget.current?.id !== target.id || lastScrollTarget.current?.query !== query) {
      row.scrollIntoView?.({ block: "nearest" });
    }
    lastScrollTarget.current = target;
  }, [active, query, shown]);

  const close = (): void => {
    onClose();
    returnFocus.current?.focus();
  };
  const runAt = (at: number): void => {
    const command = shown[at];
    if (!command) return;
    close();
    command.run();
  };

  return (
    <div
      className="command-palette-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div className="command-palette" role="dialog" aria-modal="true" aria-label={copy.title}>
        <input
          ref={inputRef}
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
            placed.current = false;
            setQuery(event.target.value);
            setActiveId(undefined);
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              if (shown.length) setIndex((active + (event.key === "ArrowDown" ? 1 : -1) + shown.length) % shown.length);
            } else if (event.key === "Enter") {
              event.preventDefault();
              runAt(active);
            } else if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              close();
            } else if (event.key === "Tab") {
              // Focus stays in the search box; the list is driven from it.
              event.preventDefault();
            }
          }}
        />
        <div className="command-palette__list" role="listbox" id={listId} ref={listRef} aria-label={copy.title}>
          {shown.length ? <div className="command-palette__highlight" ref={highlightRef} aria-hidden="true" /> : null}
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
