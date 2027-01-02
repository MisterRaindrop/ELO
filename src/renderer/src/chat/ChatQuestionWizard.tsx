import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { ChatQuestionAnswer, ChatQuestionInteraction } from "../../../shared/chat-interaction";
import { isImeComposing } from "../feel/feel-primitives";
import { CloseIcon, WarnIcon } from "../shell/icons";
import { ChatDictationButton } from "./ChatDictationButton";
import type { InteractionCardProps } from "./ChatInteractionDock";

const AUTO_ADVANCE_DELAY_MS = 200;
const LONG_DESCRIPTION_CHARS = 90;

/** The line glyphs these cards need and the shared set lacks, on the same 24-unit grid. */
const glyphs = {
  back: "M19 12H5m6-6-6 6 6 6",
  forward: "M5 12h14m-6-6 6 6-6 6",
  check: "m5 12.5 4.5 4.5L19 7.5",
  document:
    "M13.5 3.5H7.3a1.8 1.8 0 0 0-1.8 1.8v13.4a1.8 1.8 0 0 0 1.8 1.8h9.4a1.8 1.8 0 0 0 1.8-1.8V8.5zv5h5M9 12.8h6M9 16.3h4",
  shield: "M12 3.5 19 6v5.2c0 4.2-2.7 7.5-7 9.3-4.3-1.8-7-5.1-7-9.3V6z",
  globe:
    "M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17Zc2.3 2.4 3.4 5.2 3.4 8.5s-1.1 6.1-3.4 8.5c-2.3-2.4-3.4-5.2-3.4-8.5S9.7 5.9 12 3.5ZM3.5 12h17",
  lock: "M7.5 10.5V8a4.5 4.5 0 0 1 9 0v2.5m-9.7 0h10.4a1.3 1.3 0 0 1 1.3 1.3v6.9a1.3 1.3 0 0 1-1.3 1.3H6.8a1.3 1.3 0 0 1-1.3-1.3v-6.9a1.3 1.3 0 0 1 1.3-1.3Z",
  show: "M2.5 12S6 5.8 12 5.8s9.5 6.2 9.5 6.2-3.5 6.2-9.5 6.2S2.5 12 2.5 12Zm9.5-2.7a2.7 2.7 0 1 0 0 5.4 2.7 2.7 0 0 0 0-5.4Z",
  hide: "M2.5 12S6 5.8 12 5.8s9.5 6.2 9.5 6.2-3.5 6.2-9.5 6.2S2.5 12 2.5 12Zm9.5-2.7a2.7 2.7 0 1 0 0 5.4 2.7 2.7 0 0 0 0-5.4ZM4.5 4.5l15 15",
} as const;

export function Glyph({ name, size = 16 }: { name: keyof typeof glyphs; size?: number }): React.JSX.Element {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={glyphs[name]} />
    </svg>
  );
}

const plain = (text: string) => text.toLowerCase().replace(/[\s….]+/gu, "");
/** Agents often send a header that only repeats the question, sometimes cut short with an ellipsis. */
const repeats = (question: string, text: string) => plain(question).includes(plain(text));
const isLongDescription = (text: string): boolean => text.length > LONG_DESCRIPTION_CHARS || text.includes("\n");

export function ChatQuestionWizard({
  interaction,
  zh,
  language,
  dictationAdapter,
  busy,
  head,
  error,
  submit,
}: InteractionCardProps<ChatQuestionInteraction>): React.JSX.Element {
  const effectiveLanguage = language ?? (zh ? "zh-CN" : "en");
  const { questions, canSkip, canDecline } = interaction;
  const [page, setPage] = useState(0);
  const [drafts, setDrafts] = useState<ChatQuestionAnswer[]>(() =>
    questions.map((q) => ({ questionId: q.id, optionIds: [] })),
  );
  const [revealed, setRevealed] = useState(false);
  const [warning, setWarning] = useState("");
  const [expandedDescIds, setExpandedDescIds] = useState<ReadonlySet<string>>(() => new Set());
  const group = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const textOnlyField = useRef<HTMLTextAreaElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const previousPage = useRef(page);
  const autoAdvanceTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const cancelAutoAdvance = useCallback(() => {
    if (autoAdvanceTimer.current !== undefined) {
      clearTimeout(autoAdvanceTimer.current);
      autoAdvanceTimer.current = undefined;
    }
  }, []);

  useEffect(() => {
    cancelAutoAdvance();
    return cancelAutoAdvance;
  }, [cancelAutoAdvance, interaction.id, interaction.revision, page]);

  useEffect(() => {
    if (busy) cancelAutoAdvance();
  }, [busy, cancelAutoAdvance]);

  const question = questions[page];
  const draft = drafts[page];
  const last = page === questions.length - 1;
  const multiple = question.selection === "multiple";
  const textOnly = question.selection === "text" || question.isSecret;
  const other = draft.otherText !== undefined;
  const own = zh ? "其他（填写您的回答）" : "Other (write your answer)";
  const count = draft.optionIds.length + Number(other);
  const maximum = question.maxSelections;
  const header = question.header?.trim();
  const tag = header && [...header].length <= 24 && !repeats(question.question, header) ? header : undefined;
  // Too long for a tag is not worthless: a V1 prompt carries its whole detail in the header.
  const notes = [...new Set([header, interaction.detail?.trim()])].filter(
    (text) => text && text !== tag && !repeats(question.question, text),
  );

  useLayoutEffect(() => {
    if (previousPage.current === page) return;
    previousPage.current = page;
    setExpandedDescIds(new Set());
    if (body.current) body.current.scrollTop = 0;
    const input = body.current?.parentElement?.querySelector<HTMLElement>("textarea, input[type=password]");
    (input ?? body.current)?.focus({ preventScroll: true });
  }, [page]);

  function update(answer: ChatQuestionAnswer) {
    setWarning("");
    setDrafts((current) => current.map((value, index) => (index === page ? answer : value)));
  }

  function write(otherText: string) {
    cancelAutoAdvance();
    update({ questionId: question.id, optionIds: multiple ? draft.optionIds : [], otherText });
  }

  function appendSpokenText(spoken: string, targetRef: React.RefObject<HTMLTextAreaElement | null>) {
    if (question.isSecret) return;
    const current = draft.otherText ?? "";
    const joined = current.trim() ? `${current.trimEnd()} ${spoken}` : spoken;
    write(joined);
    targetRef.current?.focus({ preventScroll: true });
  }

  function move(index: number) {
    cancelAutoAdvance();
    setRevealed(false);
    setWarning("");
    setPage(index);
  }

  function pick(index: number, shortcut = false) {
    cancelAutoAdvance();
    const option = question.options[index];
    if (!option && (!question.allowOther || index !== question.options.length)) return;
    if (!option && other && (!multiple || shortcut)) {
      field.current?.focus();
      return;
    }
    const checked = option ? draft.optionIds.includes(option.id) : other;
    if (multiple && !checked && maximum !== undefined && count >= maximum) {
      setWarning(zh ? `最多选择 ${maximum} 项` : `Choose at most ${maximum} options`);
      return;
    }
    if (!multiple) {
      update(
        option
          ? { questionId: question.id, optionIds: [option.id] }
          : { questionId: question.id, optionIds: [], otherText: "" },
      );
      // Auto-advance non-last single-choice questions after 200ms (never auto-submit the last question).
      if (option && !last && !busy) {
        const originPage = page;
        autoAdvanceTimer.current = setTimeout(() => {
          autoAdvanceTimer.current = undefined;
          setRevealed(false);
          setWarning("");
          setPage((current) => (current === originPage && current < questions.length - 1 ? current + 1 : current));
        }, AUTO_ADVANCE_DELAY_MS);
      }
    } else if (!option) {
      update({ ...draft, otherText: other ? undefined : "", skipped: false });
    } else {
      const optionIds = checked ? draft.optionIds.filter((id) => id !== option.id) : [...draft.optionIds, option.id];
      update({ ...draft, optionIds, skipped: false });
    }
  }

  function validate(index: number, answer: ChatQuestionAnswer): string {
    if (answer.skipped) return "";
    const q = questions[index];
    const hasText = q.isSecret ? !!answer.otherText : !!answer.otherText?.trim();
    const text = q.selection === "text" || q.isSecret;
    if (!hasText && (text ? q.required : answer.otherText !== undefined)) {
      return zh ? "请填写回答" : "Enter an answer";
    }
    const min = q.minSelections ?? Number(q.required);
    if (!text && answer.optionIds.length + Number(hasText) < min) {
      return zh ? `请至少选择 ${min} 项` : `Select at least ${min}`;
    }
    return "";
  }

  /** The pager can bypass earlier fields, so the last page answers for the entire batch. */
  function unfinished(answers: readonly ChatQuestionAnswer[]) {
    for (let index = last ? 0 : page; index <= page; index++) {
      const message = validate(index, answers[index]);
      if (message) return { index, message };
    }
    return undefined;
  }

  function advance(skip = false) {
    cancelAutoAdvance();
    if (busy) return;
    const answers = [...drafts];
    if (skip || (!question.required && !count && !question.minSelections)) {
      answers[page] = { questionId: question.id, optionIds: [], skipped: true };
      update(answers[page]);
    }
    const missing = unfinished(answers);
    if (missing) {
      if (missing.index !== page) move(missing.index);
      setWarning(missing.message);
      return;
    }
    if (!last) {
      move(page + 1);
      return;
    }
    const texts = answers.flatMap((answer) => (answer.otherText === undefined ? [] : [answer.otherText]));
    submit(
      answers.flatMap((answer) => answer.optionIds),
      texts.length ? texts.join("\n") : undefined,
      { kind: "question", action: "accept", answers },
    );
  }

  function keyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (busy || event.defaultPrevented || isImeComposing(event) || event.altKey) return;
    const target = event.target as HTMLElement;
    const editing = target.matches("textarea,input[type=text],input[type=password]") || target.isContentEditable;
    if (event.key === "Enter" && (!editing || event.ctrlKey || event.metaKey || target.tagName === "INPUT")) {
      if (target.tagName === "BUTTON" && !event.metaKey && !event.ctrlKey) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) advance();
      return;
    }
    if (editing || event.ctrlKey || event.metaKey || event.shiftKey || event.repeat) return;
    if (/^[1-9]$/.test(event.key) && !textOnly) {
      event.preventDefault();
      event.stopPropagation();
      pick(Number(event.key) - 1, true);
    } else if (questions.length > 1 && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "ArrowLeft" && page > 0) move(page - 1);
      if (event.key === "ArrowRight" && !last) move(page + 1);
    }
  }

  function toggleDescription(optionId: string) {
    setExpandedDescIds((current) => {
      const next = new Set(current);
      if (next.has(optionId)) next.delete(optionId);
      else next.add(optionId);
      return next;
    });
  }

  /** The numbered chip stands in for the native control, which stays in the page for the keyboard and screen readers. */
  function choice(index: number, checked: boolean) {
    return (
      <>
        <input
          className="ci-sr-only"
          type={multiple ? "checkbox" : "radio"}
          name={group}
          checked={checked}
          disabled={busy}
          id={`${group}${index}`}
          onChange={() => pick(index)}
        />
        <span className="ci-number" aria-hidden="true">
          <i>{index + 1}</i>
          {multiple && <Glyph name="check" size={14} />}
        </span>
      </>
    );
  }

  const placeholder = question.placeholder ?? (zh ? "填写您的回答" : "Your answer");
  const step = (label: string, glyph: "back" | "forward", to: number) => (
    <button
      type="button"
      className="ci-icon"
      aria-label={label}
      title={label}
      disabled={busy || !questions[to]}
      onClick={() => move(to)}
    >
      <Glyph name={glyph} />
    </button>
  );
  const decline = zh ? "拒绝" : "Decline";
  const reveal = revealed ? (zh ? "隐藏" : "Hide") : zh ? "显示" : "Show";
  const allowOther = question.allowOther && !textOnly;
  // Never enable dictation on secret questions.
  const canDictate = !question.isSecret && Boolean(dictationAdapter);
  // A bare Enter starts a new line while the answer is being written.
  const enter = !question.isSecret && (textOnly || other) ? "⌘↵" : "↵";

  return (
    <div className="ci-card" onKeyDown={keyDown}>
      {head(
        <>
          <strong aria-live="polite">{question.question}</strong>
          {tag && <small className="ci-tag">{tag}</small>}
          {multiple && <small className="ci-hint">{zh ? "可多选" : "Select multiple"}</small>}
        </>,
        questions.length > 1 && (
          <div className="ci-pager">
            {step(zh ? "上一题" : "Previous", "back", page - 1)}
            <span aria-live="polite">
              {page + 1}/{questions.length}
            </span>
            {step(zh ? "下一题" : "Next", "forward", page + 1)}
          </div>
        ),
        canDecline && (
          <button
            type="button"
            className="ci-icon"
            disabled={busy}
            aria-label={decline}
            title={decline}
            onClick={() => {
              cancelAutoAdvance();
              submit([], undefined, { kind: "question", action: "decline", answers: [] });
            }}
          >
            <CloseIcon size={16} />
          </button>
        ),
      )}
      {(warning || error) && (
        <div className="ci-alert" role="alert">
          <WarnIcon size={16} />
          {warning || error}
        </div>
      )}
      <div className="ci-body" ref={body} key={question.id} tabIndex={-1}>
        {notes.map((text) => (
          <p className="ci-detail" key={text}>
            {text}
          </p>
        ))}
        {!textOnly && (
          <div
            className="ci-options"
            role={multiple ? "group" : "radiogroup"}
            aria-label={question.question}
            aria-owns={allowOther ? `${group}${question.options.length}` : undefined}
          >
            {question.options.map((option, index) => {
              const longDesc = option.description ? isLongDescription(option.description) : false;
              const descExpanded = expandedDescIds.has(option.id);
              return (
                <label className="ci-option" key={option.id}>
                  {choice(index, draft.optionIds.includes(option.id))}
                  <span>
                    {option.label}
                    {option.recommended && <small className="ci-tag">{zh ? "推荐" : "Recommended"}</small>}
                    {option.description && (
                      <span className="ci-description-wrap">
                        <small
                          className={`ci-description${longDesc && !descExpanded ? " ci-description--clamped" : ""}`}
                          title={option.description}
                        >
                          {option.description}
                        </small>
                        {longDesc && (
                          <button
                            type="button"
                            className="ci-description__toggle"
                            aria-expanded={descExpanded}
                            onClick={(event) => {
                              event.preventDefault();
                              event.stopPropagation();
                              toggleDescription(option.id);
                            }}
                          >
                            {descExpanded ? (zh ? "收起" : "Less") : zh ? "展开" : "More"}
                          </button>
                        )}
                      </span>
                    )}
                    {option.preview && <pre>{option.preview}</pre>}
                  </span>
                </label>
              );
            })}
          </div>
        )}
        {question.isSecret ? (
          <div className="ci-field">
            <Glyph name="lock" />
            <input
              type={revealed ? "text" : "password"}
              autoComplete="off"
              disabled={busy}
              value={draft.otherText ?? ""}
              maxLength={question.maxLength}
              placeholder={question.placeholder}
              aria-label={question.question}
              onChange={(e) => write(e.target.value)}
            />
            <button
              type="button"
              className="ci-icon"
              disabled={busy}
              aria-label={reveal}
              title={reveal}
              onClick={() => setRevealed(!revealed)}
            >
              <Glyph name={revealed ? "hide" : "show"} />
            </button>
          </div>
        ) : (
          textOnly && (
            <div className="ci-text-input-wrap">
              <textarea
                ref={textOnlyField}
                className="ci-field"
                disabled={busy}
                rows={2}
                aria-label={question.question}
                placeholder={placeholder}
                maxLength={question.maxLength}
                value={draft.otherText ?? ""}
                onChange={(e) => write(e.target.value)}
              />
              {canDictate && (
                <ChatDictationButton
                  language={effectiveLanguage}
                  disabled={busy}
                  adapter={dictationAdapter}
                  onTranscript={(spoken) => appendSpokenText(spoken, textOnlyField)}
                  onError={setWarning}
                />
              )}
            </div>
          )
        )}
      </div>
      <div className="ci-foot">
        {allowOther && (
          <div className="ci-option ci-other" key={question.id}>
            <label>
              {choice(question.options.length, other)}
              <span className={other ? "ci-sr-only" : undefined}>{own}</span>
            </label>
            {other && (
              <>
                <textarea
                  ref={field}
                  autoFocus={!busy}
                  disabled={busy}
                  rows={1}
                  aria-label={own}
                  placeholder={placeholder}
                  maxLength={question.maxLength}
                  value={draft.otherText}
                  onChange={(e) => write(e.target.value)}
                />
                {canDictate && (
                  <ChatDictationButton
                    language={effectiveLanguage}
                    disabled={busy}
                    adapter={dictationAdapter}
                    onTranscript={(spoken) => appendSpokenText(spoken, field)}
                    onError={setWarning}
                  />
                )}
              </>
            )}
          </div>
        )}
        <div className="ci-actions">
          {canSkip && (
            <button type="button" disabled={busy} onClick={() => advance(true)}>
              {zh ? "跳过" : "Skip"}
            </button>
          )}
          <button
            type="button"
            className="ci-primary"
            disabled={busy}
            data-blocked={unfinished(drafts) ? true : undefined}
            onClick={() => advance()}
          >
            {last ? (zh ? "提交" : "Submit") : zh ? "继续" : "Continue"} <kbd>{enter}</kbd>
          </button>
        </div>
      </div>
    </div>
  );
}
