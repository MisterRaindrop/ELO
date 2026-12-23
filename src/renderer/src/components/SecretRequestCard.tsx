import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import type { Language } from "../../../shared/contracts";
import {
  secretRequestChannels,
  type SecretRequestCancelInput,
  type SecretRequestSubmitInput,
  type SecretRequestView,
} from "../../../shared/secret-requests";
import { overlayRoot } from "../overlay-root";
import "./secret-request-card.css";

export interface SecretRequestCardProps {
  language: Language;
}

function formatTtl(seconds: number, zh: boolean): string {
  if (seconds >= 60 && seconds % 60 === 0) {
    const mins = seconds / 60;
    return zh ? `${mins} 分钟` : `${mins} min`;
  }
  return zh ? `${seconds} 秒` : `${seconds}s`;
}

export function SecretRequestCard({ language }: SecretRequestCardProps): React.JSX.Element | null {
  const [requests, setRequests] = useState<SecretRequestView[]>([]);
  const [value, setValue] = useState("");
  const [saveToKeychain, setSaveToKeychain] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const active = requests[0];
  const activeId = active?.id;
  const zh = language === "zh-CN";

  const clearFormState = useCallback(() => {
    setValue("");
    setSaveToKeychain(false);
    setError(null);
  }, []);

  useEffect(() => {
    let mounted = true;
    let receivedPush = false;
    const bridge = window.moshi;
    if (!bridge) return undefined;

    const unsubscribe = bridge.onSecretRequestsChanged?.((next) => {
      receivedPush = true;
      if (mounted && Array.isArray(next)) setRequests(next);
    });

    void bridge
      .invoke<SecretRequestView[]>(secretRequestChannels.list)
      .then((initial) => {
        if (mounted && !receivedPush && Array.isArray(initial)) setRequests(initial);
      })
      .catch(() => undefined);

    return () => {
      mounted = false;
      unsubscribe?.();
      // Always clear any typed secret from React state on unmount.
      setValue("");
      setSaveToKeychain(false);
    };
  }, []);

  // Reset sensitive form input whenever the active request changes or closes.
  useEffect(() => {
    clearFormState();
    if (activeId) {
      inputRef.current?.focus();
    }
  }, [activeId, clearFormState]);

  const handleCancel = useCallback(async () => {
    if (!active || busy) return;
    const targetId = active.id;
    clearFormState();
    setBusy(true);
    try {
      const payload: SecretRequestCancelInput = { id: targetId };
      await window.moshi.invoke(secretRequestChannels.cancel, payload);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [active, busy, clearFormState]);

  const handleUseSavedKeychain = useCallback(async () => {
    if (!active || busy) return;
    const targetId = active.id;
    clearFormState();
    setBusy(true);
    try {
      const payload: SecretRequestSubmitInput = {
        id: targetId,
        useSavedKeychain: true,
      };
      await window.moshi.invoke(secretRequestChannels.submit, payload);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [active, busy, clearFormState]);

  const handleSubmit = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (!active || busy) return;
      const secretValue = value;
      if (!secretValue) {
        setError(zh ? "请输入密钥值。" : "Please enter a secret value.");
        return;
      }
      const targetId = active.id;
      const shouldSave = saveToKeychain;
      // Clear React state immediately before awaiting IPC so value is not retained in memory.
      clearFormState();
      setBusy(true);
      try {
        const payload: SecretRequestSubmitInput = {
          id: targetId,
          value: secretValue,
          ...(shouldSave ? { saveToKeychain: true } : {}),
        };
        await window.moshi.invoke(secretRequestChannels.submit, payload);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [active, busy, clearFormState, saveToKeychain, value, zh],
  );

  if (!active) return null;

  return createPortal(
    <div
      className="secret-request-backdrop"
      data-testid="secret-request-backdrop"
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          void handleCancel();
        }
      }}
    >
      <section
        className="secret-request-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="secret-request-title"
        data-testid="secret-request-card"
      >
        <div className="secret-request-header">
          <div className="secret-request-title-group">
            <span className="secret-request-eyebrow">
              {zh ? "私密密钥输入 · 零对话泄漏" : "Private Secret Input · Zero Transcript Leakage"}
            </span>
            <h2 id="secret-request-title" className="secret-request-title">
              {active.label}
            </h2>
          </div>
          {requests.length > 1 ? (
            <span className="secret-request-queue-badge" data-testid="secret-request-queue">
              1 / {requests.length}
            </span>
          ) : null}
        </div>

        <div className="secret-request-meta">
          <span className="secret-request-pill">
            {zh ? `请求方: ${active.callerLabel}` : `Caller: ${active.callerLabel}`}
          </span>
          <span className="secret-request-pill">{active.name}</span>
          {active.envVar ? <span className="secret-request-pill">{active.envVar}</span> : null}
        </div>

        {active.reason ? <p className="secret-request-reason">{active.reason}</p> : null}

        <p className="secret-request-security-note">
          {zh
            ? `密钥将写入 0600 临时文件并在 ${formatTtl(active.ttlSeconds, true)}后自动覆写清除，绝不会写入聊天记录或模型上下文。`
            : `Delivered via a temporary 0600 file auto-wiped after ${formatTtl(active.ttlSeconds, false)}. Never written to chat transcripts or tool logs.`}
        </p>

        {active.savedKeychainAvailable ? (
          <div className="secret-request-keychain-reuse">
            <span className="secret-request-keychain-reuse-text">
              {zh
                ? "钥匙串中已有此名称的已保存密钥（主进程直接读取，不经过界面）"
                : "Saved Keychain secret available (read directly in main process)"}
            </span>
            <button
              type="button"
              className="secret-request-btn secret-request-btn--keychain"
              disabled={busy}
              data-testid="secret-request-use-keychain"
              onClick={() => void handleUseSavedKeychain()}
            >
              {zh ? "使用已保存密钥" : "Use saved Keychain secret"}
            </button>
          </div>
        ) : null}

        <form onSubmit={(event) => void handleSubmit(event)} className="secret-request-field">
          <label htmlFor="secret-request-input" className="secret-request-label">
            {zh ? "输入密钥值" : "Secret value"}
          </label>
          <input
            ref={inputRef}
            id="secret-request-input"
            data-testid="secret-request-input"
            className="secret-request-input"
            type="password"
            value={value}
            onChange={(event) => {
              setValue(event.target.value);
              if (error) setError(null);
            }}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            disabled={busy}
            placeholder={zh ? "粘贴或输入私密密钥…" : "Paste or enter secret…"}
          />

          <label className="secret-request-checkbox">
            <input
              type="checkbox"
              checked={saveToKeychain}
              disabled={busy}
              data-testid="secret-request-save-keychain"
              onChange={(event) => setSaveToKeychain(event.target.checked)}
            />
            <span>{zh ? "保存到系统钥匙串以便下次直接复用" : "Save to Keychain for future requests"}</span>
          </label>

          {error ? (
            <p className="secret-request-error" role="alert">
              {error}
            </p>
          ) : null}

          <div className="secret-request-actions">
            <button
              type="button"
              className="secret-request-btn secret-request-btn--secondary"
              disabled={busy}
              data-testid="secret-request-deny"
              onClick={() => void handleCancel()}
            >
              {zh ? "拒绝" : "Deny"}
            </button>
            <button
              type="submit"
              className="secret-request-btn secret-request-btn--primary"
              disabled={busy || value.length === 0}
              data-testid="secret-request-approve"
            >
              {zh ? "批准并交付" : "Approve & Deliver"}
            </button>
          </div>
        </form>
      </section>
    </div>,
    overlayRoot(),
  );
}
