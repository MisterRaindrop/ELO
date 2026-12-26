import { useEffect, useRef, useState } from "react";
import type { ISearchOptions, SearchAddon } from "@xterm/addon-search";
import type { Language } from "../../../shared/contracts";
import { canFocusTerminal } from "../focus-scope";

/** Match colors: #RRGGBB as the search addon requires, readable on dark and light terminal themes. */
const decorations = {
  matchBackground: "#7a6a1e",
  matchOverviewRuler: "#c9a227",
  activeMatchBackground: "#d97706",
  activeMatchBorder: "#fbbf24",
  activeMatchColorOverviewRuler: "#f59e0b",
};

const copy = {
  "zh-CN": {
    label: "在终端中查找", placeholder: "查找", previous: "上一个 (⇧↩)", next: "下一个 (↩)", close: "关闭 (Esc)",
    caseSensitive: "区分大小写", regex: "正则表达式", none: "无结果", badRegex: "正则有误",
  },
  en: {
    label: "Find in terminal", placeholder: "Find", previous: "Previous (⇧↩)", next: "Next (↩)", close: "Close (Esc)",
    caseSensitive: "Match case", regex: "Regular expression", none: "No results", badRegex: "Invalid regex",
  },
} as const;

/**
 * Find in what the terminal holds (its screen and scrollback). Enter goes to the next match,
 * Shift-Enter to the previous, Escape closes and hands the keyboard back to the terminal.
 */
export function TerminalSearch({ search, language, onClose }: {
  search: SearchAddon;
  language: Language;
  onClose: () => void;
}): React.JSX.Element {
  const t = copy[language === "zh-CN" ? "zh-CN" : "en"];
  const inputRef = useRef<HTMLInputElement>(null);
  const [term, setTerm] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [regex, setRegex] = useState(false);
  const [results, setResults] = useState<{ index: number; count: number }>();
  const [badRegex, setBadRegex] = useState(false);

  useEffect(() => {
    if (canFocusTerminal()) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
    const listener = search.onDidChangeResults(({ resultIndex, resultCount }) =>
      setResults({ index: resultIndex, count: resultCount }));
    return () => {
      listener.dispose();
      search.clearDecorations();
    };
  }, [search]);

  const options = (incremental: boolean): ISearchOptions => ({ caseSensitive, regex, incremental, decorations });
  const run = (direction: "next" | "previous", incremental = false): void => {
    if (regex) {
      try { new RegExp(term); setBadRegex(false); } catch { setBadRegex(true); search.clearDecorations(); setResults(undefined); return; }
    }
    if (!term) { search.clearDecorations(); setResults(undefined); return; }
    if (direction === "next") search.findNext(term, options(incremental));
    else search.findPrevious(term, options(false));
  };

  // Typing or changing an option searches again from the current match.
  useEffect(() => { run("next", true); }, [term, caseSensitive, regex]);

  const status = badRegex ? t.badRegex : !term || !results ? "" : results.count === 0 ? t.none
    : `${results.index >= 0 ? results.index + 1 : "?"}/${results.count}${results.count >= 1000 ? "+" : ""}`;

  return (
    <div className="terminal-search" role="search" aria-label={t.label}
      onKeyDown={(event) => {
        // Keys stay in the bar instead of reaching the terminal.
        event.stopPropagation();
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "Escape") { event.preventDefault(); onClose(); }
      }}>
      <input ref={inputRef} type="text" value={term} placeholder={t.placeholder} aria-label={t.label} spellCheck={false}
        aria-invalid={badRegex || undefined}
        onChange={(event) => setTerm(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229) return;
          event.preventDefault();
          run(event.shiftKey ? "previous" : "next");
        }} />
      <span className="terminal-search__status" aria-live="polite">{status}</span>
      <button type="button" className={caseSensitive ? "active" : ""} aria-pressed={caseSensitive} title={t.caseSensitive}
        aria-label={t.caseSensitive} onClick={() => setCaseSensitive(!caseSensitive)}>Aa</button>
      <button type="button" className={regex ? "active" : ""} aria-pressed={regex} title={t.regex}
        aria-label={t.regex} onClick={() => setRegex(!regex)}>.*</button>
      <button type="button" title={t.previous} aria-label={t.previous} onClick={() => run("previous")}>↑</button>
      <button type="button" title={t.next} aria-label={t.next} onClick={() => run("next")}>↓</button>
      <button type="button" title={t.close} aria-label={t.close} onClick={onClose}>×</button>
    </div>
  );
}
