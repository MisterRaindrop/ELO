// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { ipcChannels } from "../../../shared/contracts";
import { floatingWorkspaceChannels as ch } from "../../../shared/settings/floating-workspace-channels";
import { invokeFloating, writeFloatingNote } from "./client";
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
export function FloatingNoteView({ id, t, directory, active }: { id: string; t: FloatingCopy; directory: string; active: boolean }): React.JSX.Element {
  const [text, setText] = useState<string>(); const [preview, setPreview] = useState(false); const [error, setError] = useState(false); const [pending, setPending] = useState(0);
  const editor = useRef<HTMLTextAreaElement>(null); const loaded = text !== undefined;
  useEffect(() => { if (active && loaded && !preview) editor.current?.focus({ preventScroll: true }); }, [active, loaded, preview]);
  useEffect(() => { let alive = true; void invokeFloating<string>(ch.readNote, { id }).then((value) => { if (alive) setText(value); }).catch(() => { if (alive) setError(true); }); return () => { alive = false; }; }, [id]);
  const save = (value: string): void => { setText(value); setPending((n) => n + 1); setError(false); void writeFloatingNote(id, value).catch(() => setError(true)).finally(() => setPending((n) => n - 1)); };
  return <div className="floating-note">
    <div className="floating-note__toolbar"><div className="floating-note__modes" role="group" aria-label={t.editor}><button type="button" aria-pressed={!preview} onClick={() => setPreview(false)}>{t.edit}</button><button type="button" aria-pressed={preview} onClick={() => setPreview(true)}>{t.preview}</button></div></div>
    {error && <p role="alert">{t.error}</p>}
    {text === undefined ? <p>{t.loading}</p> : preview ? <div className="floating-note__preview"><ReactMarkdown remarkPlugins={[remarkGfm]} components={{ a: ({ children, href }) => <a href={href} onClick={(e) => { e.preventDefault(); if (href && /^https?:/u.test(href)) void window.moshi.invoke(ipcChannels.externalOpen, { url: href }).catch(() => undefined); }}>{children}</a>, img: ({ src, alt }) => <NoteImage src={src} alt={alt} directory={directory} /> }}>{text}</ReactMarkdown></div> : <textarea ref={editor} aria-label={t.editor} placeholder={t.notePlaceholder} value={text} onChange={(e) => save(e.target.value)} spellCheck={false} />}
    <div className="floating-note__footer"><small title={t.noteHint}>{t.noteHint}</small><span role="status">{error ? t.error : pending ? t.saving : t.saved}</span></div>
  </div>;
}
