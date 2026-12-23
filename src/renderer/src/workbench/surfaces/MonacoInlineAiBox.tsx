import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { LazyGfmMarkdown } from "../../components/LazyGfmMarkdown";
import {
  INLINE_AI_PROVIDER_META,
  type CodeEditorSettings,
} from "../../../../shared/code-editor-settings";
import type { Language } from "../../../../shared/contracts";
import {
  surfaceWorkbenchChannels as ch,
  type InlineAiHistoryTurn,
  type InlineAiRunRequest,
  type SurfaceWorkbenchEvent,
} from "../../../../shared/surface-workbench";

export interface InlineAiTarget {
  path: string;
  relativePath: string;
  language: string;
  startLine: number;
  endLine: number;
  selectedCode: string;
  surroundingCode?: string;
}

export interface MonacoInlineAiBoxProps {
  language: Language;
  settings: CodeEditorSettings;
  onUpdateSettings?: (next: CodeEditorSettings) => void;
  target: InlineAiTarget;
  targetSessionName?: string;
  initialMode?: "ask" | "edit";
  initialPrompt?: string;
  autoRun?: boolean;
  projectRules?: string;
  topPx: number;
  canEdit: boolean;
  onApplyEdit: (editedCode: string) => boolean | void;
  onClose: () => void;
  onSendToTerminal?: (prompt: string) => void | Promise<void>;
  onOpenSettings?: (page: "codeEditor" | "shortcuts") => void;
  onHeightChange?: (heightPx: number) => void;
}

interface FileTurn {
  prompt: string;
  answer: string;
}

const fileHistory = new Map<string, FileTurn[]>();
const emptyHistory: FileTurn[] = [];
const historyListeners = new Set<() => void>();

function subscribeFileHistory(listener: () => void) {
  historyListeners.add(listener);
  return () => { historyListeners.delete(listener); };
}

function saveTurn(path: string, turn: FileTurn): void {
  fileHistory.set(path, [...(fileHistory.get(path) ?? []), turn].slice(-10));
  historyListeners.forEach(listener => listener());
}

export function clearInlineAiFileHistory(path?: string): void {
  if (path === undefined) fileHistory.clear();
  else fileHistory.delete(path);
  historyListeners.forEach(listener => listener());
}

const copy = {
  "zh-CN": {
    placeholderApi: (loc: string) => `聊 ${loc}… (Enter 发送，Esc 关闭)`,
    placeholderAgent: (loc: string) => `发给 Agent · ${loc}… (Enter 发送)`,
    sentToAgent: (name: string) => `已发送给 ${name}`,
    send: "发送",
    stop: "停止",
    thinking: "思考中…",
    accept: "✓ Accept",
    reject: "✕ Reject",
    openSettings: "代码编辑器设置",
    openSettingsLink: "前往设置 →",
    close: "关闭",
    noActiveAgent: "当前没有已连接的 Agent 会话",
  },
  en: {
    placeholderApi: (loc: string) => `Ask about ${loc}… (Enter to send, Esc to close)`,
    placeholderAgent: (loc: string) => `Send to Agent · ${loc}… (Enter to send)`,
    sentToAgent: (name: string) => `Sent to ${name}`,
    send: "Send",
    stop: "Stop",
    thinking: "Thinking…",
    accept: "✓ Accept",
    reject: "✕ Reject",
    openSettings: "Code editor settings",
    openSettingsLink: "Settings →",
    close: "Close",
    noActiveAgent: "No connected Agent session",
  },
} as const;

function cleanErrorMessage(raw: unknown): string {
  const msg = raw instanceof Error ? raw.message : String(raw);
  return msg
    .replace(/^Error invoking remote method '[^']+':\s*/u, "")
    .replace(/^Error:\s*/u, "")
    .trim();
}

export interface InlineDiffHunk {
  start: number;
  removed: string[];
  added: string[];
}

// Match equal lines in occurrence order, then keep the longest ordered chain.
// This bounds memory for large selections and leaves unchanged islands selectable separately.
export function buildDiffHunks(original: string, proposed: string): InlineDiffHunk[] {
  const before = original.split("\n");
  const after = proposed.split("\n");
  let first = 0;
  let oldEnd = before.length;
  let newEnd = after.length;
  while (first < oldEnd && first < newEnd && before[first] === after[first]) first++;
  while (oldEnd > first && newEnd > first && before[oldEnd - 1] === after[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  const positions = new Map<string, number[]>();
  for (let j = first; j < newEnd; j++) {
    const occurrences = positions.get(after[j]);
    if (occurrences) occurrences.push(j);
    else positions.set(after[j], [j]);
  }
  const tails: number[] = [];
  const matches: Array<{ old: number; next: number; previous: number }> = [];
  const counts = new Map<string, number>();
  for (let i = first; i < oldEnd; i++) {
    const line = before[i];
    const count = counts.get(line) ?? 0;
    const next = positions.get(line)?.[count];
    if (next === undefined) continue;
    counts.set(line, count + 1);
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (matches[tails[mid]].next < next) lo = mid + 1;
      else hi = mid;
    }
    matches.push({ old: i, next, previous: tails[lo - 1] ?? -1 });
    tails[lo] = matches.length - 1;
  }
  const anchors = [{ old: oldEnd, next: newEnd }];
  for (let idx = tails.at(-1) ?? -1; idx >= 0; idx = matches[idx].previous) anchors.push(matches[idx]);
  const hunks: InlineDiffHunk[] = [];
  let oldStart = first;
  let newStart = first;
  for (const anchor of anchors.reverse()) {
    if (oldStart !== anchor.old || newStart !== anchor.next) {
      hunks.push({ start: oldStart, removed: before.slice(oldStart, anchor.old), added: after.slice(newStart, anchor.next) });
    }
    oldStart = anchor.old + 1;
    newStart = anchor.next + 1;
  }
  return hunks;
}

export function applyDiffHunks(original: string, hunks: InlineDiffHunk[]): string {
  const lines = original.split("\n");
  const chunks: string[][] = [];
  let start = 0;
  for (const hunk of hunks) {
    chunks.push(lines.slice(start, hunk.start), hunk.added);
    start = hunk.start + hunk.removed.length;
  }
  chunks.push(lines.slice(start));
  return chunks.flat().join("\n");
}

export function MonacoInlineAiBox(props: MonacoInlineAiBoxProps): React.JSX.Element {
  const { path, startLine, endLine } = props.target;
  return <InlineAiConversation key={JSON.stringify([path, startLine, endLine])} {...props} />;
}

function InlineAiConversation({
  language,
  settings,
  target,
  targetSessionName,
  initialMode,
  initialPrompt,
  autoRun,
  projectRules,
  topPx,
  canEdit,
  onApplyEdit,
  onClose,
  onSendToTerminal,
  onOpenSettings,
  onHeightChange,
}: MonacoInlineAiBoxProps): React.JSX.Element {
  const t = copy[language];
  const boxRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const threadRef = useRef<HTMLDivElement | null>(null);
  const activeReqIdRef = useRef<string | null>(null);
  const agentSendPending = useRef(false);
  const requestTurn = useRef({ path: target.path, prompt: "", usesCRLF: false });
  const recent = useSyncExternalStore(subscribeFileHistory, () => fileHistory.get(target.path) ?? emptyHistory);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [recallIndex, setRecallIndex] = useState(-1);
  const [excluded, setExcluded] = useState<Set<number>>(new Set());
  const autoRanRef = useRef(false);

  const [input, setInput] = useState(initialPrompt ?? "");
  const [running, setRunning] = useState(false);
  const [sendingToAgent, setSendingToAgent] = useState(false);
  const [streamingText, setStreamingText] = useState("");
  const [history, setHistory] = useState<InlineAiHistoryTurn[]>([]);
  const [pendingEdit, setPendingEdit] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const hunks = useMemo(() => pendingEdit === null ? [] : buildDiffHunks(target.selectedCode, pendingEdit), [target.selectedCode, pendingEdit]);
  const selectedEdit = useMemo(() => applyDiffHunks(target.selectedCode, hunks.filter((_, i) => !excluded.has(i))),
    [hunks, excluded, target.selectedCode]);
  const zh = language === "zh-CN";
  const provider = settings.inlineAiProvider;
  const providerMeta = INLINE_AI_PROVIDER_META[provider];
  const transport = settings.inlineAiTransport;
  const requestedMode = initialMode ?? settings.inlineAiDefaultMode;
  const effectiveMode: "ask" | "edit" = requestedMode === "edit" && canEdit ? "edit" : "ask";
  const effectiveModel = settings.inlineAiModels[provider]?.trim() || providerMeta.defaultModel;
  const effectiveBaseUrl = settings.inlineAiBaseUrls[provider]?.trim() || providerMeta.defaultBaseUrl;

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, []);

  useEffect(() => {
    const el = boxRef.current;
    if (!el || !onHeightChange) return;
    const report = () => {
      onHeightChange(Math.ceil(el.getBoundingClientRect().height));
    };
    report();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(report);
    ro.observe(el);
    return () => ro.disconnect();
  }, [onHeightChange]);

  useEffect(() => {
    if (threadRef.current) {
      threadRef.current.scrollTop = threadRef.current.scrollHeight;
    }
  }, [streamingText, history.length, pendingEdit, error]);

  useEffect(() => {
    const unsubscribe = window.moshi?.onSurfaceWorkbench?.((event: SurfaceWorkbenchEvent) => {
      if (!activeReqIdRef.current) return;
      if (event.type === "ai-chunk" && event.requestId === activeReqIdRef.current) {
        setStreamingText((prev) => prev + event.delta);
      } else if (event.type === "ai-done" && event.requestId === activeReqIdRef.current) {
        activeReqIdRef.current = null;
        setRunning(false);
        const finalText = event.fullText.trim();
        const turn = requestTurn.current;
        saveTurn(turn.path, { prompt: turn.prompt, answer: event.editedCode ?? finalText });
        setStreamingText("");
        if (event.editedCode !== undefined) {
          // Model replies often use LF even when Monaco's selection uses CRLF.
          setPendingEdit(turn.usesCRLF ? event.editedCode.replace(/\r?\n/gu, "\r\n") : event.editedCode);
          setExcluded(new Set());
        } else if (finalText) {
          setHistory((prev) => [...prev, { role: "assistant", content: finalText }]);
        }
      } else if (event.type === "ai-error" && event.requestId === activeReqIdRef.current) {
        activeReqIdRef.current = null;
        setRunning(false);
        setStreamingText("");
        setError(cleanErrorMessage(event.error));
      }
    });
    return () => {
      unsubscribe?.();
      if (activeReqIdRef.current) {
        void window.moshi
          ?.invoke(ch.aiInlineCancel, { requestId: activeReqIdRef.current })
          .catch(() => undefined);
        activeReqIdRef.current = null;
      }
    };
  }, []);

  const stopGeneration = useCallback(() => {
    const reqId = activeReqIdRef.current;
    if (!reqId) return;
    activeReqIdRef.current = null;
    setRunning(false);
    void window.moshi?.invoke(ch.aiInlineCancel, { requestId: reqId }).catch(() => undefined);
  }, []);

  const submitPrompt = useCallback(
    async (rawPrompt: string) => {
      const promptText = rawPrompt.trim();
      if (!promptText || activeReqIdRef.current || agentSendPending.current) return;
      setRecallIndex(-1);
      setError(null);

      if (transport === "agent") {
        if (!onSendToTerminal) {
          setError(t.noActiveAgent);
          return;
        }
        const loc =
          target.startLine === target.endLine
            ? `${target.relativePath}:L${target.startLine}`
            : `${target.relativePath}:L${target.startLine}-L${target.endLine}`;
        const formatted = [
          promptText,
          "",
          `\`${loc}\``,
          `\`\`\`${target.language}`,
          target.selectedCode,
          "```",
        ].join("\n");
        agentSendPending.current = true;
        setSendingToAgent(true);
        try {
          await onSendToTerminal(formatted);
          saveTurn(target.path, { prompt: promptText, answer: t.sentToAgent(targetSessionName || "Agent") });
          onClose();
        } catch (err) {
          setError(cleanErrorMessage(err));
        } finally {
          agentSendPending.current = false;
          setSendingToAgent(false);
        }
        return;
      }

      setStreamingText("");
      setInput("");

      const requestId = `inline-ai-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
      requestTurn.current = {
        path: target.path, prompt: promptText,
        usesCRLF: target.selectedCode.includes("\r\n") && !/(?:^|[^\r])\n/u.test(target.selectedCode),
      };
      activeReqIdRef.current = requestId;
      setRunning(true);

      const currentHistory = effectiveMode === "ask" ? history : [];
      if (effectiveMode === "ask") {
        setHistory((prev) => [...prev, { role: "user", content: promptText }]);
      }

      try {
        await window.moshi.invoke(ch.aiInlineRun, {
          requestId,
          provider,
          model: effectiveModel,
          baseUrl: effectiveBaseUrl,
          mode: effectiveMode,
          instruction: promptText,
          filePath: target.path,
          relativePath: target.relativePath,
          language: target.language,
          startLine: target.startLine,
          endLine: target.endLine,
          selectedCode: effectiveMode === "edit" && pendingEdit !== null ? selectedEdit : target.selectedCode,
          surroundingCode: target.surroundingCode,
          projectRules,
          history: currentHistory,
        } satisfies InlineAiRunRequest);
      } catch (err) {
        if (activeReqIdRef.current !== requestId) return;
        activeReqIdRef.current = null;
        setRunning(false);
        setError(cleanErrorMessage(err));
      }
    },
    [
      effectiveBaseUrl,
      effectiveMode,
      effectiveModel,
      history,
      onClose,
      onSendToTerminal,
      projectRules,
      provider,
      t,
      targetSessionName,
      selectedEdit,
      pendingEdit,
      target,
      transport,
    ],
  );

  useEffect(() => {
    if (!autoRun || !initialPrompt?.trim() || autoRanRef.current) return;
    // Wait until the mounted subscription survives StrictMode's setup/cleanup cycle.
    const timer = window.setTimeout(() => {
      autoRanRef.current = true;
      void submitPrompt(initialPrompt);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [autoRun, initialPrompt, submitPrompt]);

  const hasExpandedBody = Boolean(
    historyOpen || error || history.length > 0 || streamingText || running || pendingEdit !== null,
  );

  return (
    <div
      ref={boxRef}
      className={`monaco-ai-box monaco-ai-box--compact${hasExpandedBody ? " monaco-ai-box--expanded" : ""}`}
      style={{ top: `${Math.max(8, topPx)}px` }}
      role="dialog"
      aria-label="Inline AI"
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          if (running) stopGeneration();
          else onClose();
        }
      }}
    >
      {/* Literally ONE single sleek row before sending */}
      <div className="monaco-ai-box__bar">
        {transport === "agent" && targetSessionName && <span title={targetSessionName} style={{
          maxWidth: "30%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
          color: "var(--mac-accent-text)", background: "var(--mac-accent-soft)", borderRadius: "var(--mac-radius-xs)", padding: "2px 5px", fontSize: 10,
        }}>{zh ? "发给" : "To"} {targetSessionName}</span>}
        <input
          ref={inputRef}
          type="text"
          className="monaco-ai-box__input"
          value={input}
          placeholder="Chat"
          onChange={(e) => { setInput(e.target.value); setRecallIndex(-1); }}
          onKeyDown={(e) => {
            if (!e.nativeEvent.isComposing && e.key === "ArrowUp" && recent.length && (!input || recallIndex >= 0)) {
              e.preventDefault();
              e.stopPropagation();
              const index = Math.min(recallIndex + 1, recent.length - 1);
              setRecallIndex(index);
              setInput(recent[recent.length - 1 - index].prompt);
            }
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if (!running && input.trim()) {
                void submitPrompt(input);
              }
            }
          }}
        />
        {running ? (
          <button
            type="button"
            className="monaco-ai-box__action monaco-ai-box__action--danger"
            onClick={stopGeneration}
          >
            {t.stop}
          </button>
        ) : (
          <button
            type="button"
            className="monaco-ai-box__action monaco-ai-box__action--primary"
            disabled={!input.trim() || sendingToAgent}
            onClick={() => void submitPrompt(input)}
          >
            {t.send}
          </button>
        )}
        {recent.length > 0 && <button type="button" className="monaco-ai-box__icon" aria-expanded={historyOpen}
          aria-label={zh ? "本文件最近对话" : "Recent file history"} title={zh ? "本文件最近对话" : "Recent file history"} onClick={() => setHistoryOpen(!historyOpen)}>↺</button>}
        <button
          type="button"
          className="monaco-ai-box__icon"
          title="Esc"
          data-tooltip={`${t.close} (Esc)`}
          aria-label={t.close}
          onClick={() => {
            if (running) stopGeneration();
            onClose();
          }}
        >
          ×
        </button>
      </div>

      {historyOpen && recent.length > 0 && <section className="monaco-ai-box__thread" aria-label={zh ? "最近对话" : "Recent conversations"}>
        <button type="button" className="monaco-code__btn" onClick={() => {
          clearInlineAiFileHistory(target.path); setHistoryOpen(false); setRecallIndex(-1);
        }}>{zh ? "清除本文件历史" : "Clear file history"}</button>
        {recent.slice().reverse().map((turn, index) => <div className="monaco-ai-box__turn" key={index}>
          <strong>{turn.prompt}</strong><div style={{ whiteSpace: "pre-wrap", color: "var(--mac-secondary)" }}>{turn.answer}</div>
        </div>)}
      </section>}

      {/* Clean wrapped error (stripped IPC prefix) */}
      {error ? (
        <div className="monaco-ai-box__error monaco-ai-box__error--wrap" role="alert">
          <span>{error}</span>
          {onOpenSettings ? (
            <button
              type="button"
              className="monaco-ai-box__error-link"
              onClick={() => onOpenSettings("codeEditor")}
            >
              {t.openSettingsLink}
            </button>
          ) : null}
        </div>
      ) : null}

      {/* Streaming Markdown Reply expands cleanly below after sending */}
      {history.length > 0 || streamingText || running ? (
        <div ref={threadRef} className="monaco-ai-box__thread">
          {history.map((turn, idx) => (
            <div key={idx} className={`monaco-ai-box__turn monaco-ai-box__turn--${turn.role}`}>
              {turn.role === "user" ? (
                <div className="monaco-ai-box__user-msg">{turn.content}</div>
              ) : (
                <div className="monaco-ai-box__md">
                  <LazyGfmMarkdown>{turn.content}</LazyGfmMarkdown>
                </div>
              )}
            </div>
          ))}

          {running ? (
            <div className="monaco-ai-box__turn monaco-ai-box__turn--assistant">
              {streamingText ? (
                <div className="monaco-ai-box__md">
                  <LazyGfmMarkdown>{streamingText}</LazyGfmMarkdown>
                </div>
              ) : (
                <div className="monaco-ai-box__thinking">
                  <span className="monaco-code__tree-spin" />
                  <span>{t.thinking}</span>
                </div>
              )}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Edit Mode Before-vs-After Diff Preview */}
      {pendingEdit !== null ? (
        <div className="monaco-ai-box__diff">
          <div className="monaco-ai-box__diff-code">
            {hunks.map((hunk, i) => <div key={hunk.start}>
              {hunks.length > 1 && <label style={{ display: "flex", alignItems: "center", gap: 5, color: "var(--mac-secondary)" }}>
                <input type="checkbox" checked={!excluded.has(i)} disabled={running}
                  onChange={() => setExcluded(previous => {
                    const next = new Set(previous);
                    if (next.has(i)) next.delete(i); else next.add(i);
                    return next;
                  })} />
                {zh ? "采纳修改" : "Include change"} {i + 1} · L{target.startLine + hunk.start}
              </label>}
              <div style={{ opacity: excluded.has(i) ? 0.45 : 1 }}>
                {(["del", "add"] as const).map(kind => (kind === "del" ? hunk.removed : hunk.added).map((line, j) =>
                  <div key={kind + j} className={`monaco-ai-box__diff-line monaco-ai-box__diff-line--${kind}`}>
                    <span className="monaco-ai-box__diff-sign">{kind === "add" ? "+" : "−"}</span><span>{line || " "}</span>
                  </div>))}
              </div>
            </div>)}
            {!hunks.length && <small>{zh ? "没有改动" : "No changes"}</small>}
          </div>
          <div className="monaco-ai-box__diff-actions">
            <button
              type="button"
              className="monaco-code__btn monaco-code__btn--primary"
              disabled={running || hunks.length === excluded.size}
              onClick={() => {
                if (onApplyEdit(selectedEdit) !== false) {
                  onClose();
                }
              }}
            >
              {t.accept}
            </button>
            <button
              type="button"
              className="monaco-code__btn"
              disabled={running}
              onClick={() => setPendingEdit(null)}
            >
              {t.reject}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
