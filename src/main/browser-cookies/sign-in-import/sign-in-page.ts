// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import type { WebContents } from "electron";
import { cookieImportSite, isEligibleExternalCookieHost } from "../../../shared/browser-cookies/sites";

const SIGN_IN_SEGMENTS = new Set([
  "login",
  "log-in",
  "log_in",
  "logon",
  "signin",
  "sign-in",
  "sign_in",
  "signon",
  "servicelogin",
  "authenticate",
]);
const SIGN_IN_LABELS = new Set(["login", "signin", "auth", "sso", "accounts", "id", "identity"]);
const EXCLUDED_SEGMENTS = new Set([
  "oauth",
  "oauth2",
  "authorize",
  "consent",
  "device",
  "callback",
  "logout",
  "signout",
  "sign-out",
]);
const EXCLUDED_PREFIXES = new Set(["docs", "doc", "guide", "guides", "help", "blog", "wiki", "articles", "reference"]);

export function matchSignInPage(rawUrl: string): { host: string; site: string; needsField: boolean } | null {
  let url: URL;
  let path: string;
  try {
    url = new URL(rawUrl);
    path = decodeURIComponent(url.pathname).toLowerCase();
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  const host = url.hostname.replace(/\.$/u, "");
  const labels = host.split(".");
  if (
    !isEligibleExternalCookieHost(host) ||
    labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))
  ) {
    return null;
  }
  const segments = path
    .split("/")
    .filter(Boolean)
    .map((segment) => segment.replace(/\.(php|html?|aspx?|jsp|do)$/u, ""));
  if (EXCLUDED_PREFIXES.has(segments[0]) || segments.some((part) => EXCLUDED_SEGMENTS.has(part))) return null;

  const byPath =
    SIGN_IN_SEGMENTS.has(segments[0]) ||
    SIGN_IN_SEGMENTS.has(segments[1]) ||
    (segments.length >= 3 && segments[1] === "users" && segments[2] === "sign_in") ||
    (segments.length === 1 && segments[0] === "session") ||
    (segments.length === 2 && segments[0] === "sessions" && segments[1] === "new");
  if (!byPath && !SIGN_IN_LABELS.has(labels[0])) return null;
  const site = cookieImportSite(host);
  return site ? { host, site, needsField: !byPath } : null;
}

const SIGN_IN_FIELD_WORLD_ID = 1211;
// Fixed isolated-world probe. Never read field values or return DOM data to Main.
const SIGN_IN_FIELD_PROBE = `(() => {
  const visible = (el) => {
    if (el.disabled || el.readOnly || el.matches(":disabled")) return false;
    if (el.checkVisibility && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return false;
    const style = getComputedStyle(el);
    return style.visibility === "visible" && style.display !== "none" && Number(style.opacity) > 0.05;
  };
  for (const input of document.querySelectorAll("input")) {
    const tokens = (input.getAttribute("autocomplete") || "").toLowerCase().split(/\\s+/);
    if (tokens.includes("new-password")) continue;
    const credential = input.type === "password" || input.type === "email" ||
      tokens.some((token) => ["username", "webauthn", "current-password"].includes(token)) ||
      (input.type === "text" && /user|email|login|account|identifier/i.test(input.name + " " + input.id));
    if (credential && visible(input)) return true;
  }
  return false;
})()`;

export async function pageShowsSignInField(webContents: WebContents): Promise<boolean> {
  try {
    if (webContents.isDestroyed() || webContents.isLoadingMainFrame()) return false;
    const result: unknown = await webContents.executeJavaScriptInIsolatedWorld(SIGN_IN_FIELD_WORLD_ID, [
      { code: SIGN_IN_FIELD_PROBE },
    ]);
    return result === true;
  } catch {
    // Navigation or destruction can remove the execution context during the probe.
    return false;
  }
}
