import { useLayoutEffect, useRef } from "react";
import { isImeComposing } from "./feel/feel-primitives";

/**
 * Edits a piece of text in place, as Finder renames a file: the field takes focus with the text
 * selected; ⏎ (or ⌘⏎) and clicking away save, Esc cancels, and focus goes back to where it was.
 * Replaces window.prompt, which Electron does not implement (it returns nothing).
 */
export function InlineTextEdit({
  value, label, multiline = false, allowUnchangedSubmit = false, className, returnFocus, onSave, onCancel,
}: {
  value: string;
  label: string;
  /** A textarea for longer text; ⇧⏎ adds a line there. */
  multiline?: boolean;
  /** Let Enter confirm an unchanged, non-empty value. */
  allowUnchangedSubmit?: boolean;
  className?: string;
  /** Where focus goes afterwards when the field replaced what had it (e.g. the tab it renames). */
  returnFocus?(): HTMLElement | null | undefined;
  /** Called with the trimmed, non-empty text. */
  onSave(text: string): void;
  onCancel(): void;
}): React.JSX.Element {
  const initialValue = useRef(value.trim());
  const field = useRef<HTMLTextAreaElement & HTMLInputElement>(null);
  const done = useRef(false);
  const composing = useRef(false);
  useLayoutEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    const element = field.current;
    element?.focus();
    element?.select();
    return () => {
      const free = (): boolean => !document.activeElement || document.activeElement === document.body || document.activeElement === element;
      if (opener?.isConnected && opener !== document.body) {
        if (free()) opener.focus();
        return;
      }
      // What replaced the field is mounted once this commit ends.
      queueMicrotask(() => { if (free()) returnFocus?.()?.focus(); });
    };
    // Captured once: where focus came from, and how to find its replacement.
  }, []);
  const finish = (reason: "enter" | "blur" | "cancel"): void => {
    if (done.current) return;
    done.current = true;
    const text = field.current?.value.trim() ?? "";
    const confirmUnchanged = reason === "enter" && allowUnchangedSubmit;
    if (reason !== "cancel" && text && (text !== initialValue.current || confirmUnchanged)) onSave(text);
    else onCancel();
  };
  const props = {
    ref: field,
    className,
    "aria-label": label,
    defaultValue: value,
    onBlur: () => finish("blur"),
    onCompositionStart: () => {
      composing.current = true;
    },
    onCompositionEnd: () => {
      composing.current = false;
    },
    // A right-click is for the field (cut, paste), not the tab or row around it, whose menu would
    // take focus and save a half-typed name.
    onContextMenu: (event: React.MouseEvent) => event.stopPropagation(),
    onKeyDown: (event: React.KeyboardEvent) => {
      // F22: keys inside an IME only drive the candidate window; never commit or cancel rename.
      if (composing.current || isImeComposing(event)) {
        if (event.key === "Escape" || event.key === "Enter") event.stopPropagation();
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        // The sheet around the field closes on Esc too; this Esc is the field's.
        event.stopPropagation();
        finish("cancel");
      } else if (event.key === "Enter" && (event.metaKey || !event.shiftKey || !multiline)) {
        event.preventDefault();
        event.stopPropagation();
        finish("enter");
      } else if (event.key.startsWith("Arrow") || event.key === "Home" || event.key === "End") {
        // Arrows move the caret here, not the list's selection.
        event.stopPropagation();
      }
    },
  };
  return multiline ? <textarea rows={3} {...props} /> : <input type="text" {...props} />;
}
