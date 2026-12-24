// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { useEffect, useRef, useState } from "react";
import type { BrowserSignInImportOffer } from "../../../shared/browser-cookies/types";
import { floatingBrowserUrl, type FloatingWorkspaceEvent } from "../../../shared/floating-workspace";
import { floatingWorkspaceChannels as ch } from "../../../shared/settings/floating-workspace-channels";
import { resolveBrowserAddressInput } from "../../../shared/surface-workbench";
import { BrowserCookieImportModal } from "../workbench/surfaces/BrowserCookieImportModal";
import { BrowserSignInImportBanner } from "../workbench/surfaces/BrowserSignInImportBanner";
import { invokeFloating } from "./client";
import type { FloatingCopy } from "./copy";

export function FloatingBrowserView({ id, url, t, active }: { id: string; url: string; t: FloatingCopy; active: boolean }): React.JSX.Element {
  const [address, setAddress] = useState(url);
  const [state, setState] = useState<Extract<FloatingWorkspaceEvent, { type: "browser-state" }>>();
  const [error, setError] = useState(false);
  const [signInOffer, setSignInOffer] = useState<BrowserSignInImportOffer | null>(null);
  const [cookieModalOpen, setCookieModalOpen] = useState(false);
  const [notice, setNotice] = useState<{ kind: "info" | "error"; text: string } | null>(null);
  const addressInput = useRef<HTMLInputElement>(null);
  const language = t.go === "前往" ? "zh-CN" : "en";

  useEffect(() => { if (active) addressInput.current?.focus({ preventScroll: true }); }, [active]);
  useEffect(() => { setAddress(url); }, [url]);
  useEffect(
    () =>
      window.moshi.onFloatingWorkspace?.((event) => {
        if (event.type === "browser-state" && event.id === id) {
          setState(event);
          setAddress(event.url);
          setError(event.failed === true);
        } else if (event.type === "browser-sign-in-import-offer" && event.id === id) {
          setSignInOffer(event.offer);
        }
      }),
    [id],
  );
  const action = (action: string, nextUrl?: string): void => {
    setError(false);
    void invokeFloating(ch.browserAction, { id, action, url: nextUrl }).catch(() => setError(true));
  };

  return (
    <div className="floating-browser">
      <form
        className="floating-browser__toolbar"
        onSubmit={(e) => {
          e.preventDefault();
          const next = floatingBrowserUrl(resolveBrowserAddressInput(address));
          if (next) action("navigate", next);
          else setError(true);
        }}
      >
        <button type="button" aria-label={t.back} title={t.back} disabled={!state?.back} onClick={() => action("back")}>←</button>
        <button type="button" aria-label={t.forward} title={t.forward} disabled={!state?.forward} onClick={() => action("forward")}>→</button>
        <button type="button" aria-label={t.reload} title={t.reload} onClick={() => action("reload")}>↻</button>
        <input
          ref={addressInput}
          data-floating-url={id}
          aria-label={t.url}
          value={address}
          onChange={(e) => setAddress(e.target.value)}
          onFocus={(e) => e.target.select()}
          spellCheck={false}
          autoComplete="off"
        />
        <button type="submit">{t.go}</button>
        <button type="button" onClick={() => setCookieModalOpen(true)}>
          Cookies
        </button>
      </form>
      {signInOffer ? (
        <BrowserSignInImportBanner
          tabId={id}
          target={{ kind: "floating" }}
          offer={signInOffer}
          language={language}
          onDismissLocal={(offerId) =>
            setSignInOffer((current) => (current?.offerId === offerId ? null : current))
          }
          onReloadPage={() => action("reload")}
          onNotice={setNotice}
        />
      ) : null}
      {notice ? (
        <div
          className={`browser-action-notice browser-action-notice--${notice.kind}`}
          role={notice.kind === "error" ? "alert" : "status"}
        >
          <span>{notice.text}</span>
          <button
            type="button"
            className="right-surface-tab__close"
            aria-label={t.close}
            onClick={() => setNotice(null)}
          >
            ×
          </button>
        </div>
      ) : null}
      {error && <p role="alert">{t.browserError}</p>}
      <div className="floating-browser__surface" data-floating-browser-surface={id}>
        {state?.loading ? t.loading : url === "about:blank" ? t.browserBlank : ""}
      </div>
      <BrowserCookieImportModal
        open={cookieModalOpen}
        onClose={() => setCookieModalOpen(false)}
        language={language}
        target={{ kind: "floating" }}
        tabId={id}
        currentUrl={state?.url || url}
        onReloadPage={() => action("reload")}
      />
    </div>
  );
}
