// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { useEffect, useRef, useState } from "react";
import type { Language } from "../../../../shared/contracts";
import type {
  BrowserCookieTarget,
  BrowserSignInImportOffer,
  ExternalCookieImportResult,
} from "../../../../shared/browser-cookies/types";
import { surfaceWorkbenchChannels as ch } from "../../../../shared/surface-workbench";
import { BrowserBrandIcon } from "./BrowserBrandIcon";
import {
  browserCookieCopy,
  formatCookieFailureMessage,
  formatImportSummaryText,
} from "./browser-cookie-copy";

export type SignInBannerPhase =
  | { kind: "offer" }
  | { kind: "importing"; showSpinner: boolean }
  | { kind: "failed"; reason: string };

const SPINNER_DELAY_MS = 200;

export interface BrowserSignInImportBannerProps {
  tabId: string;
  target: BrowserCookieTarget;
  offer: BrowserSignInImportOffer;
  language: Language;
  onDismissLocal: (offerId: string) => void;
  onReloadPage: () => void;
  onNotice?: (notice: { kind: "info" | "error"; text: string }) => void;
}

export function BrowserSignInImportBanner({
  tabId,
  target,
  offer,
  language,
  onDismissLocal,
  onReloadPage,
  onNotice,
}: BrowserSignInImportBannerProps): React.JSX.Element {
  const t = browserCookieCopy[language];
  const [phase, setPhase] = useState<SignInBannerPhase>({ kind: "offer" });
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    setPhase({ kind: "offer" });
    return () => {
      mountedRef.current = false;
    };
  }, [offer.offerId]);

  const busy = phase.kind === "importing";

  const respond = async (action: "not-now" | "never" | "imported"): Promise<boolean> => {
    try {
      const res = await window.moshi?.invoke<{ confirmed?: boolean }>(ch.webSignInOfferRespond, {
        target,
        tabId,
        offerId: offer.offerId,
        action,
      });
      return res?.confirmed === true;
    } catch {
      return false;
    }
  };

  const handleDismiss = (action: "not-now" | "never"): void => {
    onDismissLocal(offer.offerId);
    void respond(action);
  };

  const handleImport = async (): Promise<void> => {
    setPhase({ kind: "importing", showSpinner: false });
    const spinnerTimer = window.setTimeout(() => {
      if (mountedRef.current) {
        setPhase((current) =>
          current.kind === "importing" ? { kind: "importing", showSpinner: true } : current,
        );
      }
    }, SPINNER_DELAY_MS);

    try {
      const result = await window.moshi?.invoke<ExternalCookieImportResult>(
        ch.webCookieImportFromBrowser,
        {
          target,
          browserFamily: offer.source.browserFamily,
          browserProfile: offer.source.profileDirectory,
          scope: { mode: "host", host: offer.host, includeDomainCookies: true },
          tabId,
          offerId: offer.offerId,
        },
      );
      window.clearTimeout(spinnerTimer);

      if (!result) {
        const message = language === "zh-CN" ? "导入失败，请重试。" : "Import failed. Please try again.";
        if (mountedRef.current) setPhase({ kind: "failed", reason: message });
        else onNotice?.({ kind: "error", text: message });
        return;
      }

      if (!result.ok) {
        const message = formatCookieFailureMessage(result, language);
        if (mountedRef.current) setPhase({ kind: "failed", reason: message });
        else onNotice?.({ kind: "error", text: message });
        return;
      }

      // Main must confirm offer validity before reload so a mid-import navigation never reloads the new page.
      const confirmed = await respond("imported");
      onDismissLocal(offer.offerId);
      const hasWarning =
        Boolean(result.summary.warning) || (result.summary.partitionSkippedCookies ?? 0) > 0;
      if (confirmed && result.shouldReloadPage !== false) {
        onReloadPage();
      }
      onNotice?.({
        kind: hasWarning ? "error" : "info",
        text: formatImportSummaryText(result.summary, offer.source.browserLabel, language),
      });
    } catch (error) {
      window.clearTimeout(spinnerTimer);
      const message = error instanceof Error ? error.message : String(error);
      if (mountedRef.current) setPhase({ kind: "failed", reason: message });
      else onNotice?.({ kind: "error", text: message });
    }
  };

  const title = t.bannerTitle(offer.host, offer.source.browserLabel);
  const detail =
    phase.kind === "failed"
      ? phase.reason
      : t.bannerDetail(offer.host, offer.source.browserLabel, offer.source.profileName);

  return (
    <div
      className="browser-signin-banner"
      role="status"
      data-browser-sign-in-import-banner="true"
    >
      <BrowserBrandIcon family={offer.source.browserFamily} size={18} className="browser-signin-banner__icon" />
      <div className="browser-signin-banner__copy">
        <div className="browser-signin-banner__title" title={title}>
          {title}
        </div>
        <div
          className={`browser-signin-banner__detail${
            phase.kind === "failed" ? " browser-signin-banner__detail--error" : ""
          }`}
        >
          {detail}
        </div>
      </div>
      <div className="browser-signin-banner__actions">
        <button
          type="button"
          className="right-surface-btn browser-signin-banner__ghost"
          disabled={busy}
          onClick={() => handleDismiss("never")}
        >
          {t.bannerNever}
        </button>
        <button
          type="button"
          className={`right-surface-btn${phase.kind === "failed" ? "" : " right-surface-btn--primary"}`}
          disabled={busy}
          onClick={() => void handleImport()}
        >
          {phase.kind === "importing" && phase.showSpinner
            ? t.bannerImporting
            : phase.kind === "failed"
              ? t.bannerRetry
              : t.bannerImport(offer.source.browserLabel)}
        </button>
        <button
          type="button"
          className="right-surface-tab__close"
          disabled={busy}
          aria-label={t.bannerDismiss}
          title={t.bannerDismiss}
          onClick={() => handleDismiss("not-now")}
        >
          ×
        </button>
      </div>
    </div>
  );
}
