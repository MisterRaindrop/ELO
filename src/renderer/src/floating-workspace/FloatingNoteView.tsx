// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { ipcChannels } from "../../../shared/contracts";
import { floatingWorkspaceChannels as ch } from "../../../shared/settings/floating-workspace-channels";
import { floatingNoteDraft, flushFloatingNote, invokeFloating, restoreFloatingNote, subscribeFloatingNote, writeFloatingNote } from "./client";
import type { FloatingCopy } from "./copy";
function NoteImage({ src, alt, directory }: { src?: string | Blob; alt?: string; directory: string }): React.JSX.Element {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    let alive = true; setUrl(undefined);
    if (typeof src !== "string" || /^(https?:|data:|blob:|javascript:)/iu.test(src)) return;
    const path = src.startsWith("/") ? src : `${directory}/${src}`;
    void invokeFloating<{ mime: string; data: string; encoding: string }>(ch.readAsset, { path }).then((asset) => { if (alive && asset.mime.startsWith("image/") && asset.encoding === "base64") setUrl(`data:${asset.mime};base64,${asset.data}`); }).catch(() => undefined);
    return () => { alive = false; };
  }, [src, directory]);
  return url ? <img src={url} alt={alt ?? ""} style={{ maxWidth: "100%" }} /> : <span>{alt}</span>;
}
export function FloatingNoteView({ id, t, directory, active, closing }: { id: string; t: FloatingCopy; directory: string; active: boolean; closing: boolean }): React.JSX.Element {
  const [text, setText] = useState<string>();
  const [preview, setPreview] = useState(false);
  const [readError, setReadError] = useState(false);
  const [readAttempt, setReadAttempt] = useState(0);
  const draft = useSyncExternalStore(
    useCallback((listener) => subscribeFloatingNote(id, listener), [id]),
    () => floatingNoteDraft(id),
  );
  const editor = useRef<HTMLTextAreaElement>(null);
  const loaded = text !== undefined;
  useEffect(() => { if (active && loaded && !preview) editor.current?.focus({ preventScroll: true }); }, [active, loaded, preview]);
  useEffect(() => {
    const recovered = restoreFloatingNote(id);
    if (recovered) { setText(recovered.text); return; }
    let alive = true;
    setReadError(false);
    void invokeFloating<string>(ch.readNote, { id }).then((value) => {
      if (alive) setText(value);
    }).catch(() => { if (alive) setReadError(true); });
    return () => { alive = false; };
  }, [id, readAttempt]);
  const save = (value: string): void => {
    if (closing) return;
    setText(value);
    writeFloatingNote(id, value);
  };
  const failed = draft?.status === "failed";
  const retry = (): void => {
    if (readError) setReadAttempt((attempt) => attempt + 1);
    else void flushFloatingNote(id).catch(() => undefined);
  };
  return <div className="floating-note">
    <div className="floating-note__toolbar"><div className="floating-note__modes" role="group" aria-label={t.editor}><button type="button" aria-pressed={!preview} onClick={() => setPreview(false)}>{t.edit}</button><button type="button" aria-pressed={preview} onClick={() => setPreview(true)}>{t.preview}</button></div></div>
    {(readError || failed) && <div className="floating-note__error" role="alert">
      <span>{draft?.tooLarge ? t.noteTooLarge : failed ? t.saveFailed : t.error}</span>
      <button type="button" onClick={retry} disabled={closing}>{t.retry}</button>
    </div>}
    {text === undefined ? (readError ? null : <p>{t.loading}</p>) : preview ? <div className="floating-note__preview"><ReactMarkdown remarkPlugins={[remarkGfm]} components={{ a: ({ children, href }) => <a href={href} onClick={(e) => { e.preventDefault(); if (href && /^https?:/u.test(href)) void window.moshi.invoke(ipcChannels.externalOpen, { url: href }).catch(() => undefined); }}>{children}</a>, img: ({ src, alt }) => <NoteImage src={src} alt={alt} directory={directory} /> }}>{text}</ReactMarkdown></div> : <textarea ref={editor} readOnly={closing} aria-label={t.editor} placeholder={t.notePlaceholder} value={text} onChange={(e) => save(e.target.value)} spellCheck={false} />}
    <div className="floating-note__footer"><small title={t.noteHint}>{t.noteHint}</small><span role="status">{readError ? t.error : !loaded ? t.loading : failed || draft?.status === "dirty" ? t.unsaved : draft ? t.saving : t.saved}</span></div>
  </div>;
}
