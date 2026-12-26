import { useFocusScope } from "../focus-scope";
import { useRef, useState } from "react";
import type { Language, SessionRecord } from "../../../shared/contracts";
import "./worktrees.css";

export function sessionDeleteWarning(provider: SessionRecord["provider"], name: string, language: Language): string {
  const zh = language === "zh-CN";
  if (provider === "moshi") {
    return zh
      ? `删除会话「${name}」？这会结束主机上的后台进程会话，里面运行的程序会一起结束。`
      : `Delete session "${name}"? This will end the background-process session on its host and stop everything running in it.`;
  }
  if (provider === "tmux") {
    return zh
      ? `删除会话「${name}」？这会结束主机上的 tmux 会话，里面运行的程序会一起结束。`
      : `Delete session "${name}"? This will end the tmux session on its host and stop everything running in it.`;
  }
  return zh ? `删除会话「${name}」？里面的 shell 会一并结束。` : `Delete session "${name}"? Its shell will be ended.`;
}

export function SessionDeleteDialog({ language, name, warning, onCancel, onDelete }: {
  language: Language;
  name: string;
  warning: string;
  onCancel(): void;
  onDelete(dontAskAgain: boolean): void;
}): React.JSX.Element {
  const [dontAsk, setDontAsk] = useState(false);
  const cancel = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLElement>(null);
  useFocusScope(dialog, { kind: "modal", initialFocus: cancel, onEscape: onCancel });
  const zh = language === "zh-CN";
  return (
    <div className="wtd-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onCancel(); }}>
      <section
        className="wtd-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="session-delete-title"
        aria-describedby="session-delete-warning"
        ref={dialog}
        onKeyDown={(event) => { if (event.ctrlKey || event.metaKey) event.stopPropagation(); }}
      >
        <h2 id="session-delete-title">{zh ? `删除会话「${name}」？` : `Delete session “${name}”?`}</h2>
        <p id="session-delete-warning" className="wtd-section">{warning}</p>
        <label className="wtd-checkbox">
          <input type="checkbox" checked={dontAsk} onChange={(event) => setDontAsk(event.target.checked)} />
          {zh ? "下次删除会话不再询问" : "Don't ask again when deleting sessions"}
        </label>
        <footer className="wtd-footer">
          <button type="button" ref={cancel} onClick={onCancel}>{zh ? "取消" : "Cancel"}</button>
          <button type="button" className="wtd-danger" onClick={() => onDelete(dontAsk)}>{zh ? "删除" : "Delete"}</button>
        </footer>
      </section>
    </div>
  );
}
