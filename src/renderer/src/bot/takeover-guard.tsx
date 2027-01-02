import { useCallback, useEffect, useRef, useState } from "react";
import type { Language } from "../../../shared/contracts";
import { executionChannels, isActiveExecution, type ExecutionRecord } from "../../../shared/execution-contracts";
import { confirmAction } from "../components/ConfirmSheet";
import { activeLanguage } from "../locale";

/**
 * States in which the Bot may paste into the pane at any moment, so typing
 * there would collide (B-6). Verification runs in a separate shell, so it is
 * not included.
 */
const DRIVING = new Set<ExecutionRecord["state"]>(["understanding", "running"]);

// Bytes xterm sends on its own: focus in/out, mouse reports, and replies to
// terminal queries. They are not the user typing and must keep flowing.
const AUTOMATIC_SEQUENCE = new RegExp([
  "\\u001b\\[[IO]",
  "\\u001b\\[<\\d+;\\d+;\\d+[Mm]",
  "\\u001b\\[M[\\s\\S]{3}",
  "\\u001b\\[[?>]?[\\d;]*c",
  "\\u001b\\[\\??\\d+;\\d+R",
  "\\u001b\\[0n",
  "\\u001b\\[\\??[\\d;]*\\$y",
  "\\u001b\\][^\\u0007\\u001b]*(?:\\u0007|\\u001b\\\\)",
  "\\u001bP[^\\u001b]*\\u001b\\\\",
].join("|"), "gu");

export function isUserInput(data: string): boolean {
  return data.replace(AUTOMATIC_SEQUENCE, "").length > 0;
}

export interface TakeoverGuard {
  /** The execution that controls the session: the driving one, else any active one. */
  takeover(sessionId: string): ExecutionRecord | undefined;
  /** True when `data` may go to the terminal; false when the warning is shown instead. */
  allowInput(sessionId: string, data: string): boolean;
  /**
   * Synchronous confirmation helper preserved for synchronous callers and unit tests.
   * Async callers (such as App.tsx write paths) should use `confirmWriteAsync` so the
   * non-blocking ConfirmSheet is presented instead of `window.confirm`.
   */
  confirmWrite(sessionId: string): boolean;
  /** Non-blocking ConfirmSheet-backed confirmation for async write paths while a Bot drives the session. */
  confirmWriteAsync(sessionId: string): Promise<boolean>;
  warning(sessionId: string): ExecutionRecord | undefined;
  error(sessionId: string): string | undefined;
  pausing(sessionId: string): boolean;
  continueTyping(sessionId: string): void;
  pause(sessionId: string): void;
}

export function useTakeoverGuard(): TakeoverGuard {
  const [executions, setExecutions] = useState<ExecutionRecord[]>([]);
  const [warnings, setWarnings] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [pausing, setPausing] = useState<Record<string, boolean>>({});
  // Per execution: the user chose to keep typing while the Bot drives.
  const allowed = useRef(new Set<string>());
  const executionsRef = useRef(executions);
  executionsRef.current = executions;

  useEffect(() => {
    const bridge = window.moshi;
    if (!bridge?.invoke || !bridge.onBotChanged) return;
    let cancelled = false;
    const refresh = (): void => {
      void bridge.invoke<ExecutionRecord[]>(executionChannels.list, {})
        .then((list) => {
          if (cancelled || !Array.isArray(list)) return;
          // Bot changes arrive on every tool call; an unchanged list keeps its identity so the app does not re-render.
          const active = list.filter(isActiveExecution);
          setExecutions((current) => JSON.stringify(current) === JSON.stringify(active) ? current : active);
        })
        .catch(() => undefined);
    };
    refresh();
    const unsubscribe = bridge.onBotChanged(refresh);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  // A warning belongs to one driving phase; once the Bot stops driving it is gone for good,
  // so it cannot reappear later (and grab attention) when the Bot drives again.
  useEffect(() => {
    setWarnings((current) => {
      const next = Object.fromEntries(Object.entries(current).filter(([, id]) =>
        executions.some((execution) => execution.id === id && DRIVING.has(execution.state))));
      return Object.keys(next).length === Object.keys(current).length ? current : next;
    });
  }, [executions]);

  const takeover = useCallback((sessionId: string) => {
    const mine = executionsRef.current.filter((execution) => execution.sessionId === sessionId);
    // A queued task may sit next to the one that is driving the pane right now.
    return mine.find((execution) => DRIVING.has(execution.state)) ?? mine[0];
  }, []);

  const clear = (sessionId: string): void => {
    setWarnings((current) => {
      const next = { ...current };
      delete next[sessionId];
      return next;
    });
  };

  const confirmWriteMessage = (): string => {
    const en = activeLanguage() === "en";
    return en
      ? "A Bot is driving this session. Writing to the terminal now may conflict with its commands. Send anyway?"
      : "Bot 正在推进这个会话。现在写入终端可能和 Bot 的指令冲突，仍要发送吗？";
  };

  return {
    takeover,
    allowInput: (sessionId, data) => {
      if (!isUserInput(data)) return true;
      const execution = takeover(sessionId);
      if (!execution || !DRIVING.has(execution.state) || allowed.current.has(execution.id)) return true;
      setWarnings((current) => current[sessionId] === execution.id ? current : { ...current, [sessionId]: execution.id });
      setErrors((current) => {
        if (!(sessionId in current)) return current;
        const next = { ...current };
        delete next[sessionId];
        return next;
      });
      return false;
    },
    confirmWrite: (sessionId) => {
      const execution = takeover(sessionId);
      if (!execution || !DRIVING.has(execution.state) || allowed.current.has(execution.id)) return true;
      return window.confirm(confirmWriteMessage());
    },
    confirmWriteAsync: async (sessionId) => {
      const execution = takeover(sessionId);
      if (!execution || !DRIVING.has(execution.state) || allowed.current.has(execution.id)) return true;
      return confirmAction({ message: confirmWriteMessage(), danger: true });
    },
    warning: (sessionId) => {
      const id = warnings[sessionId];
      return id ? executions.find((execution) => execution.id === id && DRIVING.has(execution.state)) : undefined;
    },
    error: (sessionId) => errors[sessionId],
    pausing: (sessionId) => Boolean(pausing[sessionId]),
    continueTyping: (sessionId) => {
      const id = warnings[sessionId];
      if (id) allowed.current.add(id);
      clear(sessionId);
    },
    pause: (sessionId) => {
      const id = warnings[sessionId];
      if (!id || pausing[sessionId]) return;
      setPausing((current) => ({ ...current, [sessionId]: true }));
      setErrors((current) => {
        const next = { ...current };
        delete next[sessionId];
        return next;
      });
      void window.moshi.invoke(executionChannels.pause, id)
        .then(() => clear(sessionId))
        .catch((caught: unknown) => {
          const message = caught instanceof Error ? caught.message : String(caught);
          const en = activeLanguage() === "en";
          const detail = message.replace(/^Error invoking remote method '[^']+': (Error: )?/u, "");
          setErrors((current) => ({ ...current, [sessionId]: en ? `Failed to pause: ${detail}` : `暂停失败：${detail}` }));
        })
        .finally(() => setPausing((current) => ({ ...current, [sessionId]: false })));
    },
  };
}

export function TakeoverBanner({
  execution,
  warning,
  error,
  pausing = false,
  language,
  onPause,
  onContinue,
}: {
  execution: ExecutionRecord;
  warning: boolean;
  error?: string;
  pausing?: boolean;
  language?: Language;
  onPause(): void;
  onContinue(): void;
}): React.JSX.Element {
  const en = activeLanguage(language) === "en";
  return (
    <div className={`takeover-banner${warning ? " takeover-banner--warning" : ""}`} role={warning ? "alert" : "status"}>
      <span className="takeover-banner__dot" aria-hidden="true" />
      <span className="takeover-banner__text">
        {warning
          ? error ?? (en ? "A Bot is running. Your input was held to avoid colliding with its commands." : "Bot 正在运行中，你的输入没有发送，避免和 Bot 的指令冲突。")
          : (en ? "Bot driving" : "Bot 接管中")}
      </span>
      {warning ? (
        <span className="takeover-banner__actions">
          {/* No autoFocus: the user is typing, and Enter would press this button by accident. */}
          <button type="button" disabled={pausing} onClick={onPause}>{pausing ? (en ? "Pausing…" : "正在暂停…") : (en ? "Pause Bot" : "暂停 Bot")}</button>
          <button type="button" onClick={onContinue}>{en ? "Keep typing" : "继续输入"}</button>
        </span>
      ) : <small>{execution.goal}</small>}
    </div>
  );
}
