// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.

export type ExternalBrowserFamily =
  | "chrome"
  | "edge"
  | "arc"
  | "brave"
  | "chromium"
  | "vivaldi"
  | "comet"
  | "helium"
  | "firefox";

export interface DetectedExternalBrowserProfile {
  name: string;
  directory: string;
  account?: string;
}

export interface DetectedExternalBrowser {
  family: ExternalBrowserFamily;
  label: string;
  profiles: DetectedExternalBrowserProfile[];
  selectedProfile: string;
  experimental?: boolean;
}

export interface BrowserProfileSourceBadge {
  browserFamily: ExternalBrowserFamily;
  browserLabel: string;
  profileDirectory: string;
  profileName: string;
  importedAt: number;
}

export type BrowserCookieTarget =
  | { kind: "surface"; profileId: string }
  | { kind: "floating" };

/**
 * Mandatory discriminated union for import scope.
 * Missing/null/empty scope is ALWAYS rejected by Main before touching source DBs.
 */
export type CookieImportScope =
  | { mode: "host"; host: string; includeDomainCookies: boolean }
  | { mode: "selected"; hosts: string[] }
  | { mode: "all"; confirmationId: string };

export interface BrowserCookieSourceHostItem {
  host: string;
  site: string;
  cookies: number;
  hasDomainCookies: boolean;
}

export interface BrowserCookieSourceSiteGroup {
  site: string;
  cookies: number;
  hosts: BrowserCookieSourceHostItem[];
}

export type BrowserCookieSourceSitesResult =
  | { ok: true; sites: BrowserCookieSourceSiteGroup[] }
  | BrowserCookieImportFailure;

export interface AllSitesConfirmationRequest {
  target: BrowserCookieTarget;
  browserFamily: ExternalBrowserFamily;
  browserProfile: string;
}

export interface AllSitesConfirmationResult {
  confirmationId: string;
  expiresAt: number;
}

export interface ExternalCookieImportRequest {
  target: BrowserCookieTarget;
  browserFamily: ExternalBrowserFamily;
  browserProfile?: string;
  scope: CookieImportScope;
  /** Optional tab/offer context when triggered from Sign-in Offer banner or active tab. */
  tabId?: string;
  offerId?: string;
}

export type BrowserCookieRefreshSiteState =
  | "updated"
  | "renewed"
  | "upToDate"
  | "keptLocal"
  | "sourceEmpty"
  | "failed";

export interface BrowserCookieRefreshSiteOutcome {
  site: string;
  state: BrowserCookieRefreshSiteState;
  importedCookies?: number;
  failedCookies?: number;
  reason?: string;
}

export interface BrowserCookieRefreshSummary {
  refreshedSites: string[];
  renewedSites: string[];
  upToDateSites: string[];
  keptChangedSites: string[];
  sourceEmptySites: string[];
  failedSites: string[];
  outcomes: BrowserCookieRefreshSiteOutcome[];
}

export interface BrowserCookieImportWarning {
  code: "cookies-undecryptable";
  failedCookies: number;
  reason: "app-bound-encryption" | "linux-keyring-unavailable" | "unknown";
  otherFailedCookies?: number;
}

export interface ExternalCookieImportSummary {
  totalCookies: number;
  importedCookies: number;
  skippedCookies: number;
  writeRejectedCookies: number;
  unknownOutcomeCookies: number;
  googleCookiesSkipped?: number;
  partitionSkippedCookies?: number;
  domains: string[];
  warning?: BrowserCookieImportWarning;
  refresh?: BrowserCookieRefreshSummary;
}

export const BROWSER_COOKIE_IMPORT_FAILURE_COPY = {
  notAuthorized: "Not authorized.",
  invalidScope: "A valid cookie import scope is required.",
  invalidConfirmation: "All-sites import confirmation is missing or expired. Please confirm again.",
  profileNotFound: "Browser profile not found.",
  invalidBrowserProfile: "Invalid browser profile name.",
  browserNotFound: "Browser not found on this system.",
  browserProfileDatabaseMissing: 'No cookies database found for profile "{{profile}}".',
  unsupportedPlatformSource: "{{browser}} import is not supported on this platform yet.",
  ineligibleTarget: "Cookie import is not available for local, IP, preview, or tunneled pages.",
  offerExpired: "This sign-in prompt is no longer valid for the current page.",
  databaseNotFound: "{{browser}} cookies database not found.",
  databaseCopyFailed: "Could not copy {{browser}} cookies database. Try closing {{browser}} first.",
  noCookies: "No cookies found in {{browser}}.",
  noCookiesForScope: "No cookies found for the selected host(s).",
  noRefreshSource: "There is no browser import to refresh for this profile.",
  noValidCookies: "No valid cookies found in {{browser}}.",
  allCookiesExpired: "All {{browser}} cookies are expired.",
  encryptionKeyDenied: "Could not access {{browser}} encryption key. The OS may have denied access.",
  readFailed: "Could not read {{browser}} cookies.",
  importFailed: "Could not import cookies from {{browser}}.",
  importFailedTryClosing: "Could not import cookies from {{browser}}. Try closing {{browser}} first.",
  importFailedWithDetail: "Could not import cookies from {{browser}}: {{detail}}",
  macFullDiskAccess:
    "macOS denied access to {{browser}} cookies. Grant Full Disk Access in System Settings and restart.",
  clearFailed: "Could not completely clear cookies and saved session snapshots.",
  importInProgress: "Another cookie operation is already running for this profile.",
} as const;

export type BrowserCookieImportFailureCode = keyof typeof BROWSER_COOKIE_IMPORT_FAILURE_COPY;
export type BrowserCookieImportFailureParams = Record<string, string | number>;

export interface BrowserCookieImportFailure {
  ok: false;
  reason: string;
  reasonCode: BrowserCookieImportFailureCode;
  reasonParams?: BrowserCookieImportFailureParams;
  reasonDetail?: string;
}

export function browserCookieImportFailure(
  code: BrowserCookieImportFailureCode,
  params: BrowserCookieImportFailureParams = {},
  detail?: string,
): BrowserCookieImportFailure {
  const values: BrowserCookieImportFailureParams =
    detail === undefined ? params : { ...params, detail };
  const template = BROWSER_COOKIE_IMPORT_FAILURE_COPY[code];
  const reason = template.replace(/\{\{(\w+)\}\}/gu, (slot, name: string) =>
    Object.hasOwn(values, name) ? String(values[name]) : slot,
  );
  return {
    ok: false,
    reason,
    reasonCode: code,
    ...(Object.keys(params).length > 0 ? { reasonParams: params } : {}),
    ...(detail !== undefined ? { reasonDetail: detail } : {}),
  };
}

export type ExternalCookieImportResult =
  | {
      ok: true;
      targetPartition: string;
      summary: ExternalCookieImportSummary;
      /** True only when triggered from an active matching page/offer that is safe to reload. */
      shouldReloadPage?: boolean;
    }
  | BrowserCookieImportFailure;

export interface BrowserCookieRefreshSource {
  browserFamily: ExternalBrowserFamily;
  browserLabel: string;
  profileDirectory: string;
  profileName: string;
  siteCount: number;
  allSites: boolean;
  lastImportAt: number;
  lastRefreshedAt: number | null;
}

export interface BrowserCookieRefreshRequest {
  target: BrowserCookieTarget;
  includeChanged?: boolean;
}

export interface BrowserSignInImportSource {
  browserFamily: ExternalBrowserFamily;
  browserLabel: string;
  profileDirectory: string;
  profileName: string;
}

export interface BrowserSignInImportOffer {
  offerId: string;
  /** Exact HTTPS host of the sign-in page (e.g. "gitlab.example.com"). */
  host: string;
  /** Registrable site for grouping (e.g. "example.com"). */
  site: string;
  source: BrowserSignInImportSource;
}

export type BrowserSignInImportOfferAction = "not-now" | "never" | "imported";

export interface BrowserSignInImportOfferRespondRequest {
  target: BrowserCookieTarget;
  tabId: string;
  offerId: string;
  action: BrowserSignInImportOfferAction;
}

export interface BrowserSignInImportOfferEventItem {
  tabId: string;
  offer: BrowserSignInImportOffer | null;
}

export interface BrowserCookieSettings {
  browserSuggestSignInImport: boolean;
  browserKeepSessionCookies: boolean;
  secureStorageAvailable: boolean;
  secureStorageReason?: string;
  declinedSiteCount: number;
}

export interface BrowserCookieSettingsUpdate {
  browserSuggestSignInImport?: boolean;
  browserKeepSessionCookies?: boolean;
}

export interface BrowserProfileCreateRequest {
  id: string;
  label?: string;
}

export interface BrowserProfileDeleteRequest {
  id: string;
}

export interface BrowserClearCookiesResult {
  ok: boolean;
  cleared: number;
  error?: string;
}
