import { useRef } from "react";
import type { Language, SessionRecord } from "../../../shared/contracts";
import { useFocusScope } from "../focus-scope";
import { Presence } from "../Presence";
import "../ui-kit/tokens.css";
import "./terminal-split.css";
import "../forms/dialogs.css";

/**
 * Closing a pane closes only the pane; what runs in it keeps running unless the user also ends the
 * session here. Keeping it is the default: ⏎ keeps, Esc cancels.
 */
export function ClosePaneDialog({ open = true, session, name, language, busy, onKeep, onEnd, onCancel }: {
  open?: boolean;
  session?: SessionRecord;
  name: string;
  language: Language;
  busy?: boolean;
  onKeep(): void;
  onEnd(): void;
  onCancel(): void;
}): React.JSX.Element | null {
  const dialogRef = useRef<HTMLElement>(null);
  const keepRef = useRef<HTMLButtonElement>(null);
  const active = Boolean(open && session);
  useFocusScope(dialogRef, {
    kind: "modal",
    enabled: active,
    initialFocus: keepRef,
    onEscape: onCancel,
  });
  const zh = language === "zh-CN";
  const tmux = session?.provider === "tmux";
  const daemon = session?.provider === "moshi";
  // A ccmux session is not Moshi's to end or remove from here.
  const canEnd = session?.provider !== "ccmux";
  return (
    <Presence open={active} ms={100}>
      {session ? (
        <div className="close-pane-backdrop dialog-uk-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onCancel(); }}>
          <section
            ref={dialogRef}
            className="close-pane-dialog dialog-uk dialog-uk--confirm"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="close-pane-title"
            aria-describedby="close-pane-desc"
            tabIndex={-1}
          >
            <h2 id="close-pane-title">{zh ? `关闭分格「${name}」` : `Close pane "${name}"`}</h2>
            <p id="close-pane-desc">
              {!canEnd
                ? zh ? "只关闭这个分格，会话本身不受影响。" : "Only the pane closes; the session itself is not affected."
                : daemon
                ? zh ? "只关闭这个分格时，后台进程会话还在主机上运行，侧栏里也还能打开。也可以同时结束它，里面运行的程序会一起结束。"
                  : "Closing only the pane leaves the background-process session running on its host; you can open it again from the sidebar. Ending it also ends everything running in it."
                : tmux
                ? zh ? "只关闭这个分格时，tmux 会话还在主机上运行，侧栏里也还能打开。也可以同时结束它，里面运行的程序会一起结束。"
                  : "Closing only the pane leaves the tmux session running on the host; you can open it again from the sidebar. Ending it also ends everything running in it."
                : zh ? "只关闭这个分格时，连接还留在侧栏里。也可以同时移除它，里面的 shell 会结束。"
                  : "Closing only the pane keeps the connection in the sidebar. Removing it also ends its shell."}
            </p>
            <div className="close-pane-dialog__actions">
              {canEnd && (
                <button type="button" className="close-pane-dialog__danger" disabled={busy} onClick={onEnd}>
                  {tmux || daemon ? zh ? "关闭并结束会话" : "Close and end session" : zh ? "关闭并移除连接" : "Close and remove"}
                </button>
              )}
              <span />
              <button type="button" disabled={busy} onClick={onCancel}>{zh ? "取消" : "Cancel"}</button>
              <button
                type="button"
                className={canEnd ? "close-pane-dialog__keep" : "close-pane-dialog__primary"}
                ref={keepRef}
                disabled={busy}
                onClick={onKeep}
              >
                {zh ? "只关闭分格" : "Close pane only"}
              </button>
            </div>
          </section>
        </div>
      ) : null}
    </Presence>
  );
}
