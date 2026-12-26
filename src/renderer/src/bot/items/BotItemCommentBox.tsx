// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// The open item's comment box, always at its bottom (Orca's BotItemCommentBox and BotItemReplyingTo):
// a comment wakes the item's Bot. While the Bot asks, the box says which question it replies to; its
// × makes the comment a plain one that answers nothing. Pictures (pasted or picked), text files and
// board tasks go with it, as the chat's composer attaches them.
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import { MAX_IMAGE_BYTES, botChannels, type MessageAttachment } from "../../../../shared/bot-contracts";
import { BOT_ITEM_LIMITS } from "../../../../shared/bot-items";
import type { Language, TaskRecord } from "../../../../shared/contracts";
import { activeLanguage } from "../../locale";
import { boundedTaskContext, readTextFile } from "../attachments";
import { fitImageFile } from "../fit-image";
import { copyFor } from "./item-copy";
import { errorText, type ItemsClient } from "./use-bot-items";

const IMAGE_TYPES = /^image\/(?:png|jpeg|gif|webp)$/u;
const FILE_TEXT_LIMIT = 64_000;

export interface CommentBoxHandle {
  /** Focuses the box, replying to the waiting question again when its × was closed. */
  answer(): void;
  fill(text: string): void;
}

function readBytes(file: Blob, language?: Language): Promise<Uint8Array<ArrayBuffer>> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error ?? new Error(activeLanguage(language) === "en" ? "Could not read this file" : "读不了这个文件"));
    reader.readAsArrayBuffer(file);
  });
}

// The mounted image owns its URL. Duplicates, rejected files and saves that resolve
// after unmount never create one. Removal, replacement and successful send release it.
function AttachmentPreview({ blob }: { blob: Blob }) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    if (!URL.createObjectURL) return;
    const next = URL.createObjectURL(blob);
    if (!next.startsWith("blob:")) {
      URL.revokeObjectURL?.(next);
      return;
    }
    setUrl(next);
    return () => URL.revokeObjectURL?.(next);
  }, [blob]);
  return url && url.startsWith("blob:") ? <img src={url} alt="" /> : <span aria-hidden="true">▣</span>;
}

type DraftAttachment = { attachment: MessageAttachment; preview?: Blob };

export const BotItemCommentBox = forwardRef<CommentBoxHandle, {
  client: ItemsClient;
  language?: Language;
  tasks?: readonly TaskRecord[];
  /** What the box replies to while the Bot asks: the question's gist, or the line the steps are on. */
  replyingTo: string | null;
  /** `replying`: the comment answers what the box names. Resolves once sent; the box then clears. */
  onSend(text: string, attachments: MessageAttachment[], replying: boolean): Promise<void>;
}>(function BotItemCommentBox({ client, language, tasks = [], replyingTo, onSend }, ref) {
  const t = copyFor(language);
  const [text, setText] = useState("");
  const [attachments, setAttachments] = useState<DraftAttachment[]>([]);
  const draft = useRef<DraftAttachment[]>([]);
  const updateDraft = (next: DraftAttachment[]) => {
    draft.current = next;
    setAttachments(next);
  };
  const [plain, setPlain] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [menu, setMenu] = useState<"attach" | "task">();
  const box = useRef<HTMLTextAreaElement>(null);
  const imageInput = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  useImperativeHandle(ref, () => ({
    answer: () => { setPlain(false); box.current?.focus(); },
    fill: (value) => { setText(value); box.current?.focus(); },
  }), []);

  const add = (attachment: MessageAttachment, preview?: Blob): void => {
    const current = draft.current;
    if (current.some(({ attachment: entry }) => entry.kind === attachment.kind && entry.id === attachment.id)) return;
    if (current.length >= BOT_ITEM_LIMITS.attachments) {
      setError(t.tooManyAttachments);
      return;
    }
    updateDraft([...current, { attachment, preview }]);
  };
  const addImage = async (file: File): Promise<void> => {
    try {
      const fitted = await fitImageFile(file, MAX_IMAGE_BYTES);
      if (!fitted) throw new Error(t.fileNotText(file.name));
      const bytes = await readBytes(fitted, language);
      const saved = await client.invoke<MessageAttachment>(botChannels.saveImage, { data: bytes });
      const mime = IMAGE_TYPES.test(fitted.type) ? fitted.type : "image/png";
      add({ ...saved, label: file.name || t.image }, new Blob([bytes], { type: mime }));
    } catch (reason) {
      setError(errorText(reason));
    }
  };
  const addFile = async (file: File): Promise<void> => {
    if (IMAGE_TYPES.test(file.type)) return addImage(file);
    const context = await readTextFile(file, FILE_TEXT_LIMIT, language).catch(() => undefined);
    if (context === undefined) {
      setError(t.fileNotText(file.name));
      return;
    }
    add({ kind: "file", id: `${file.name}:${file.size}:${file.lastModified}`.slice(0, 200), label: file.name, context });
  };
  const send = (): void => {
    const words = text.trim();
    if ((!words && attachments.length === 0) || sending) return;
    setSending(true);
    setError("");
    void onSend(words, attachments.map(({ attachment }) => attachment), replyingTo !== null && !plain).then(() => {
      setText("");
      updateDraft(draft.current.filter((entry) => !attachments.includes(entry)));
      setPlain(false);
    }, (reason: unknown) => setError(`${t.sendFailed}${activeLanguage(language) === "en" ? ": " : "："}${errorText(reason)}`)).finally(() => setSending(false));
  };
  const openTasks = tasks.filter((task) => !task.completed).slice(0, 50);
  return (
    <div className="bot-item-comment" onPaste={(event) => {
      const images = [...event.clipboardData.files].filter((file) => IMAGE_TYPES.test(file.type));
      if (images.length === 0) return;
      event.preventDefault();
      for (const image of images) void addImage(image);
    }}>
      {replyingTo !== null && !plain ? (
        <div className="bot-item-comment__replying">
          <span>{t.replyingTo(replyingTo)}</span>
          <button type="button" aria-label={t.replyPlain} title={t.replyPlain} onClick={() => setPlain(true)}>×</button>
        </div>
      ) : null}
      {attachments.length ? (
        <ul className="bot-item-comment__attachments" aria-label={t.attach}>
          {attachments.map(({ attachment, preview }) => (
            <li key={`${attachment.kind}:${attachment.id}`}>
              {preview ? <AttachmentPreview blob={preview} /> : <span aria-hidden="true">{attachment.kind === "task" ? "☐" : attachment.kind === "image" ? "▣" : "▤"}</span>}
              <span>{attachment.label}</span>
              <button type="button" aria-label={t.removeAttachment(attachment.label)} onClick={() => updateDraft(draft.current.filter((entry) => entry.attachment !== attachment))}>×</button>
            </li>
          ))}
        </ul>
      ) : null}
      <textarea ref={box} rows={2} value={text} aria-label={t.commentLabel} placeholder={t.commentPlaceholder} maxLength={BOT_ITEM_LIMITS.text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) { event.preventDefault(); send(); }
        }} />
      <div className="bot-item-comment__tools">
        <span className="bot-item-comment__attach" data-item-menu>
          <button type="button" aria-label={t.attach} title={t.attach} aria-expanded={menu !== undefined} onClick={() => setMenu(menu ? undefined : "attach")}>＋</button>
          {menu === "attach" ? (
            <div className="bot-popover bot-item-menu bot-item-menu--up" role="menu">
              <button type="button" role="menuitem" onClick={() => { setMenu(undefined); imageInput.current?.click(); }}>{t.attachImage}</button>
              <button type="button" role="menuitem" onClick={() => { setMenu(undefined); fileInput.current?.click(); }}>{t.attachFile}</button>
              {openTasks.length ? <button type="button" role="menuitem" onClick={() => setMenu("task")}>{t.attachTask}</button> : null}
            </div>
          ) : menu === "task" ? (
            <div className="bot-popover bot-item-menu bot-item-menu--up bot-item-menu--tasks" role="menu" aria-label={t.attachTask}>
              {openTasks.map((task) => (
                <button key={task.id} type="button" role="menuitem" onClick={() => {
                  setMenu(undefined);
                  add({ kind: "task", id: task.id, label: task.title, ...(boundedTaskContext([task], 4_000, language) ? { context: boundedTaskContext([task], 4_000, language) } : {}) });
                }}>{task.title}</button>
              ))}
            </div>
          ) : null}
        </span>
        <input ref={imageInput} type="file" accept="image/png,image/jpeg,image/gif,image/webp" hidden multiple aria-label={t.attachImage}
          onChange={(event) => { for (const file of [...(event.target.files ?? [])]) void addImage(file); event.target.value = ""; }} />
        <input ref={fileInput} type="file" hidden multiple aria-label={t.attachFile}
          onChange={(event) => { for (const file of [...(event.target.files ?? [])]) void addFile(file); event.target.value = ""; }} />
        {error ? <span className="bot-item-comment__error" role="alert">{error}</span> : null}
        <button type="button" className="bot-item-comment__send primary" disabled={sending || (!text.trim() && attachments.length === 0)} onClick={send}>{sending ? t.sending : t.send}</button>
      </div>
    </div>
  );
});
