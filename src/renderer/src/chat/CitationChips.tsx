import { useEffect, useRef, useState } from "react";
import type { Language } from "../../../shared/contracts";
import { removeCitation, updateCitationComment, type ChatCitation } from "./message-citation";

export interface CitationChipsProps {
  citations: readonly ChatCitation[];
  language: Language;
  onChange(next: ChatCitation[]): void;
  onJumpToMessage?(messageId: string): void;
}

const copy = {
  "zh-CN": {
    region: "已引用的消息片段",
    roleUser: "你",
    roleAssistant: "助手",
    rolePlan: "计划",
    jumpToSource: "跳转到原消息",
    addNote: "添加备注",
    editNote: "编辑备注",
    remove: "移除引用",
    noteLabel: "引用备注",
    notePlaceholder: "为这段引用添加说明…",
    save: "保存",
    cancel: "取消",
  },
  en: {
    region: "Attached message citations",
    roleUser: "You",
    roleAssistant: "Assistant",
    rolePlan: "Plan",
    jumpToSource: "Jump to source message",
    addNote: "Add note",
    editNote: "Edit note",
    remove: "Remove citation",
    noteLabel: "Citation note",
    notePlaceholder: "Add a note for this quote…",
    save: "Save",
    cancel: "Cancel",
  },
} as const;

function roleFallback(role: ChatCitation["role"], t: (typeof copy)[Language]): string {
  if (role === "user") return t.roleUser;
  if (role === "plan") return t.rolePlan;
  return t.roleAssistant;
}

function singleLineQuote(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function CitationChips({
  citations,
  language,
  onChange,
  onJumpToMessage,
}: CitationChipsProps): React.JSX.Element | null {
  const t = copy[language] ?? copy["zh-CN"];
  const [editingId, setEditingId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editingId && !citations.some((item) => item.id === editingId)) {
      setEditingId(null);
      setNoteDraft("");
    }
  }, [citations, editingId]);

  useEffect(() => {
    if (editingId) inputRef.current?.focus();
  }, [editingId]);

  if (citations.length === 0) return null;

  const startEditing = (citation: ChatCitation): void => {
    if (editingId === citation.id) {
      setEditingId(null);
      setNoteDraft("");
      return;
    }
    setEditingId(citation.id);
    setNoteDraft(citation.comment ?? "");
  };

  const commitEdit = (id: string): void => {
    onChange(updateCitationComment(citations, id, noteDraft));
    setEditingId(null);
    setNoteDraft("");
  };

  const cancelEdit = (): void => {
    setEditingId(null);
    setNoteDraft("");
  };

  const handleRemove = (id: string): void => {
    if (editingId === id) cancelEdit();
    onChange(removeCitation(citations, id));
  };

  return (
    <div className="chat-citations" role="region" aria-label={t.region}>
      {citations.map((citation) => {
        const isEditing = editingId === citation.id;
        const source = citation.sourceLabel?.trim() || roleFallback(citation.role, t);
        const quotePreview = singleLineQuote(citation.quotedText);
        const editLabel = citation.comment ? t.editNote : t.addNote;

        return (
          <div
            key={citation.id}
            className={`chat-citation-chip${isEditing ? " chat-citation-chip--editing" : ""}`}
            data-citation-id={citation.id}
          >
            <div className="chat-citation-chip__row">
              <button
                type="button"
                className="chat-citation-chip__jump"
                title={`${t.jumpToSource}: ${citation.quotedText}`}
                aria-label={`${t.jumpToSource}: ${source} — ${quotePreview}`}
                onClick={() => onJumpToMessage?.(citation.messageId)}
              >
                <span className="chat-citation-chip__source">{source}</span>
                <span className="chat-citation-chip__quote">“{quotePreview}”</span>
              </button>

              <div className="chat-citation-chip__actions">
                <button
                  type="button"
                  className="chat-citation-chip__icon-btn"
                  aria-label={editLabel}
                  title={editLabel}
                  aria-expanded={isEditing}
                  onClick={() => startEditing(citation)}
                >
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    width="12"
                    height="12"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M12 20h9" />
                    <path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z" />
                  </svg>
                </button>
                <button
                  type="button"
                  className="chat-citation-chip__icon-btn chat-citation-chip__remove"
                  aria-label={t.remove}
                  title={t.remove}
                  onClick={() => handleRemove(citation.id)}
                >
                  ×
                </button>
              </div>
            </div>

            {!isEditing && citation.comment ? (
              <div className="chat-citation-chip__comment" title={citation.comment}>
                {citation.comment}
              </div>
            ) : null}

            {isEditing ? (
              <div className="chat-citation-chip__editor">
                <input
                  ref={inputRef}
                  type="text"
                  className="chat-citation-chip__input"
                  aria-label={t.noteLabel}
                  placeholder={t.notePlaceholder}
                  value={noteDraft}
                  onChange={(event) => setNoteDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      event.preventDefault();
                      cancelEdit();
                    } else if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                      event.preventDefault();
                      commitEdit(citation.id);
                    }
                  }}
                />
                <button
                  type="button"
                  className="chat-citation-chip__editor-btn chat-citation-chip__editor-btn--primary"
                  onClick={() => commitEdit(citation.id)}
                >
                  {t.save}
                </button>
                <button
                  type="button"
                  className="chat-citation-chip__editor-btn"
                  onClick={cancelEdit}
                >
                  {t.cancel}
                </button>
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
