import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Language } from "../../../shared/contracts";
import { useFocusScope } from "../focus-scope";
import { overlayRoot } from "../overlay-root";
import { Presence } from "../Presence";
import "./ConfirmSheet.css";

export interface ConfirmActionOptions {
  title?: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  /** Optional opt-in checkbox (e.g. "Also delete temporary workspace") so sequential confirms collapse into one sheet. */
  checkboxLabel?: string;
  checkboxDefaultChecked?: boolean;
  /** Alert-only mode: single dismiss button, no cancel button. */
  alertOnly?: boolean;
}

export interface ConfirmActionResult {
  confirmed: boolean;
  checked: boolean;
}

interface PendingConfirm {
  options: ConfirmActionOptions;
  resolve(result: ConfirmActionResult): void;
}

type ConfirmListener = (pending: PendingConfirm | null) => void;

const queue: PendingConfirm[] = [];
let active: PendingConfirm | null = null;
const listeners = new Set<ConfirmListener>();

function emit(): void {
  for (const listener of listeners) listener(active);
}

function advance(): void {
  active = queue.shift() ?? null;
  emit();
}

function settle(result: ConfirmActionResult): void {
  const current = active;
  if (!current) return;
  active = null;
  current.resolve(result);
  advance();
}

/**
 * Non-blocking, theme- and skin-aware confirmation sheet replacing native `window.confirm()`.
 * Falls back gracefully to `window.confirm` ONLY when `<ConfirmSheetHost />` is not mounted
 * (e.g. isolated unit tests that render a leaf component without `AppOverlays`).
 */
export function confirmActionWithOption(options: ConfirmActionOptions): Promise<ConfirmActionResult> {
  if (listeners.size === 0) {
    if (options.alertOnly) {
      window.alert(options.message);
      return Promise.resolve({ confirmed: true, checked: false });
    }
    const confirmed = window.confirm(options.message);
    return Promise.resolve({ confirmed, checked: Boolean(options.checkboxDefaultChecked) });
  }
  return new Promise<ConfirmActionResult>((resolve) => {
    const entry: PendingConfirm = { options, resolve };
    if (!active) {
      active = entry;
      emit();
    } else {
      queue.push(entry);
    }
  });
}

export async function confirmAction(options: Omit<ConfirmActionOptions, "checkboxLabel" | "checkboxDefaultChecked" | "alertOnly">): Promise<boolean> {
  const { confirmed } = await confirmActionWithOption(options);
  return confirmed;
}

export async function alertAction(options: { title?: string; message: string; confirmLabel?: string }): Promise<void> {
  await confirmActionWithOption({ ...options, alertOnly: true });
}

const copy = {
  "zh-CN": {
    defaultTitle: "确认操作",
    defaultAlertTitle: "提示",
    confirm: "确认",
    ok: "好",
    cancel: "取消",
  },
  en: {
    defaultTitle: "Confirm action",
    defaultAlertTitle: "Notice",
    confirm: "Confirm",
    ok: "OK",
    cancel: "Cancel",
  },
} as const;

export function ConfirmSheetHost({ language = "zh-CN" }: { language?: Language }): React.JSX.Element | null {
  const [pending, setPending] = useState<PendingConfirm | null>(() => active);
  const [checked, setChecked] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const descId = useId();

  useEffect(() => {
    const listener: ConfirmListener = (next) => {
      setPending(next);
      setChecked(Boolean(next?.options.checkboxDefaultChecked));
    };
    listeners.add(listener);
    setPending(active);
    return () => {
      listeners.delete(listener);
    };
  }, []);

  const options = pending?.options;
  const open = Boolean(pending);
  const t = copy[language];
  const isAlert = Boolean(options?.alertOnly);
  const title = options?.title || (isAlert ? t.defaultAlertTitle : t.defaultTitle);
  const confirmLabel = options?.confirmLabel || (isAlert ? t.ok : t.confirm);
  const cancelLabel = options?.cancelLabel || t.cancel;

  useFocusScope(dialogRef, {
    kind: "modal",
    enabled: open,
    initialFocus: isAlert ? confirmRef : options?.danger ? cancelRef : confirmRef,
    onEscape: () => settle({ confirmed: isAlert, checked: false }),
  });

  return createPortal(
    <Presence open={open} ms={140}>
      {options ? (
        <div
          className="confirm-sheet__backdrop"
          onPointerDown={(event) => {
            if (event.target === event.currentTarget) {
              settle({ confirmed: isAlert, checked: false });
            }
          }}
        >
          <div
            ref={dialogRef}
            className="confirm-sheet"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby={titleId}
            aria-describedby={descId}
            tabIndex={-1}
          >
            <h2 id={titleId} className="confirm-sheet__title">{title}</h2>
            <p id={descId} className="confirm-sheet__message">{options.message}</p>
            {options.checkboxLabel ? (
              <label className="confirm-sheet__checkbox">
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={(event) => setChecked(event.target.checked)}
                />
                <span>{options.checkboxLabel}</span>
              </label>
            ) : null}
            <div className="confirm-sheet__actions">
              {!isAlert ? (
                <button
                  ref={cancelRef}
                  type="button"
                  className="confirm-sheet__btn confirm-sheet__btn--secondary"
                  onClick={() => settle({ confirmed: false, checked: false })}
                >
                  {cancelLabel}
                </button>
              ) : null}
              <button
                ref={confirmRef}
                type="button"
                className={`confirm-sheet__btn ${
                  options.danger ? "confirm-sheet__btn--danger" : "confirm-sheet__btn--primary"
                }`}
                onClick={() => settle({ confirmed: true, checked })}
              >
                {confirmLabel}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </Presence>,
    overlayRoot(),
  );
}
