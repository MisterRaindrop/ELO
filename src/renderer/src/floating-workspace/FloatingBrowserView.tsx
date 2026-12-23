// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { useEffect, useRef, useState } from "react";
import { floatingBrowserUrl, type FloatingWorkspaceEvent } from "../../../shared/floating-workspace";
import { floatingWorkspaceChannels as ch } from "../../../shared/settings/floating-workspace-channels";
import { invokeFloating } from "./client";
import type { FloatingCopy } from "./copy";

export function FloatingBrowserView({ id, url, t, active }: { id: string; url: string; t: FloatingCopy; active: boolean }): React.JSX.Element {
  const [address, setAddress] = useState(url); const [state, setState] = useState<Extract<FloatingWorkspaceEvent, { type: "browser-state" }>>(); const [error, setError] = useState(false);
  const addressInput = useRef<HTMLInputElement>(null);
  useEffect(() => { if (active) addressInput.current?.focus({ preventScroll: true }); }, [active]);
  useEffect(() => { setAddress(url); }, [url]);
  useEffect(() => window.moshi.onFloatingWorkspace?.((event) => { if (event.type === "browser-state" && event.id === id) { setState(event); setAddress(event.url); setError(event.failed === true); } }), [id]);
  const action = (action: string, url?: string): void => { setError(false); void invokeFloating(ch.browserAction, { id, action, url }).catch(() => setError(true)); };
  return <div className="floating-browser">
    <form className="floating-browser__toolbar" onSubmit={(e) => { e.preventDefault(); const url = floatingBrowserUrl(address.trim().includes("://") || address === "about:blank" ? address.trim() : `https://${address.trim()}`); if (url) action("navigate", url); else setError(true); }}>
      <button type="button" aria-label={t.back} title={t.back} disabled={!state?.back} onClick={() => action("back")}>←</button>
      <button type="button" aria-label={t.forward} title={t.forward} disabled={!state?.forward} onClick={() => action("forward")}>→</button>
      <button type="button" aria-label={t.reload} title={t.reload} onClick={() => action("reload")}>↻</button>
      <input ref={addressInput} data-floating-url={id} aria-label={t.url} value={address} onChange={(e) => setAddress(e.target.value)} onFocus={(e) => e.target.select()} spellCheck={false} autoComplete="off" />
      <button type="submit">{t.go}</button>
    </form>
    {error && <p role="alert">{t.browserError}</p>}
    <div className="floating-browser__surface" data-floating-browser-surface={id}>{state?.loading ? t.loading : url === "about:blank" ? t.browserBlank : ""}</div>
  </div>;
}
