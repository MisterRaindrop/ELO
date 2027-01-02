import { useFocusScope } from "../focus-scope";
import { useRef, useState } from "react";
import type { CloudSessionRef, Language, SessionRecord } from "../../../shared/contracts";
import "../ui-kit/tokens.css";
import "./worktrees.css";
import "../forms/dialogs.css";

export function cloudSessionCloseNote(language: Language): string {
  return language === "zh-CN"
    ? "结束云端会话只会关闭本机终端连接，不会停止远端云任务。"
    : "Closing a cloud session only closes the local terminal connection. It does not stop the remote cloud task.";
}

export function sessionDeleteWarning(provider: SessionRecord["provider"], name: string, language: Language, cloud?: CloudSessionRef): string {
  const zh = language === "zh-CN";
  if (cloud) {
    return zh
      ? `从 ELO 删除会话「${name}」？${cloudSessionCloseNote(language)}你仍可在官方网页端或移动端查看和管理任务。`
      : `Delete session “${name}” from ELO? ${cloudSessionCloseNote(language)} You can still view and manage the task in the official web or mobile app.`;
  }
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
    <div className="wtd-backdrop dialog-uk-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onCancel(); }}>
      <section
        className="wtd-dialog wtd-dialog--confirm dialog-uk dialog-uk--confirm"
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
