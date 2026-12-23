import type { Language } from "../../../shared/contracts";
import type { StructuredChatFileMatch } from "./structured-chat-feed";

export interface MentionToken {
  query: string;
  start: number;
  end: number;
}

/** Detects an active `@query` mention ending at the end of `draft` (or cursor offset). */
export function extractMentionToken(draft: string, caret = draft.length): MentionToken | undefined {
  const before = draft.slice(0, caret);
  const match = /(?:^|\s)@([^\s@]{1,80})$/u.exec(before);
  if (!match) return undefined;
  const query = match[1]!;
  const atPos = before.lastIndexOf(`@${query}`);
  if (atPos < 0) return undefined;
  return { query, start: atPos, end: caret };
}

export function ChatMentionMenu({
  files,
  loading,
  selectedIndex,
  language,
  onSelect,
}: {
  files: readonly StructuredChatFileMatch[];
  loading: boolean;
  selectedIndex: number;
  language: Language;
  onSelect(file: StructuredChatFileMatch): void;
}): React.JSX.Element | null {
  if (!loading && files.length === 0) return null;
  const zh = language === "zh-CN";
  return (
    <div className="chat-autocomplete" role="listbox" aria-label={zh ? "提及工作区文件" : "Mention workspace file"}>
      {loading && files.length === 0 ? (
        <div className="chat-autocomplete__empty">{zh ? "正在搜索文件…" : "Searching files…"}</div>
      ) : null}
      {files.map((file, idx) => {
        const active = idx === selectedIndex;
        return (
          <button
            key={file.relativePath}
            type="button"
            role="option"
            aria-selected={active}
            className={`chat-autocomplete__item${active ? " chat-autocomplete__item--active" : ""}`}
            onMouseDown={(event) => {
              event.preventDefault();
              onSelect(file);
            }}
          >
            <span className="chat-autocomplete__name">{file.name}</span>
            <small className="chat-autocomplete__desc">{file.relativePath}</small>
          </button>
        );
      })}
    </div>
  );
}
