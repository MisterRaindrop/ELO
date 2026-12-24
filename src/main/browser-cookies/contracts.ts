import type { BrowserWindow, Cookie, Session, WebContents } from "electron";
import type {
  BrowserCookieImportItem,
  BrowserImportCookiesRequest,
  BrowserImportCookiesResult,
  BrowserProfileInfo,
} from "../../shared/browser-agent-loop";
import type {
  AllSitesConfirmationRequest,
  AllSitesConfirmationResult,
  BrowserClearCookiesResult,
  BrowserCookieImportFailure,
  BrowserCookieImportWarning,
  BrowserCookieRefreshRequest,
  BrowserCookieRefreshSource,
  BrowserCookieSettings,
  BrowserCookieSettingsUpdate,
  BrowserCookieSourceSiteGroup,
  BrowserCookieSourceSitesResult,
  BrowserCookieTarget,
  BrowserProfileCreateRequest,
  BrowserProfileDeleteRequest,
  BrowserProfileSourceBadge,
  BrowserSignInImportOffer,
  BrowserSignInImportOfferEventItem,
  BrowserSignInImportOfferRespondRequest,
  CookieImportScope,
  DetectedExternalBrowser,
  ExternalBrowserFamily,
  ExternalCookieImportRequest,
  ExternalCookieImportResult,
} from "../../shared/browser-cookies/types";

export interface CookiePartitionKey {
  topLevelSite: string;
  hasCrossSiteAncestor: boolean;
}

export type SourcePartitionRead =
  | { status: "unpartitioned" }
  | { status: "partitioned"; partitionKey: CookiePartitionKey }
  | { status: "unreadable"; reason: string };

export interface NormalizedCookieIdentity {
  url: string;
  name: string;
  value: string;
  domain: string;
  hostOnly: boolean;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite: Cookie["sameSite"];
  expirationDate?: number;
  partitionKey?: CookiePartitionKey;
}

export interface ProtectedCookieSlot {
  name: string;
  domain: string;
  path: string;
  partition: SourcePartitionRead;
}

export interface SourceCookieToWrite {
  url: string;
  name: string;
  value: string;
  domain: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite: Cookie["sameSite"];
  expirationDate?: number;
  partition: SourcePartitionRead;
}

export interface CdpCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  size?: number;
  httpOnly: boolean;
  secure: boolean;
  session: boolean;
  sameSite?: "Strict" | "Lax" | "None";
  partitionKey?: {
    topLevelSite: string;
    hasCrossSiteAncestor: boolean;
  };
  partitionKeyOpaque?: boolean;
}

export interface DetectedBrowserResolved extends DetectedExternalBrowser {
  cookiesPath: string;
  rootPath?: string;
  keychainService?: string;
  keychainAccount?: string;
  profileFolders?: ReadonlyMap<string, string>;
}

export interface SourceReadResult {
  ok: true;
  browser: DetectedBrowserResolved;
  totalRows: number;
  cookies: SourceCookieToWrite[];
  protectedSlots: ProtectedCookieSlot[];
  skipped: number;
  googleCookiesSkipped: number;
  partitionSkipped: number;
  warning?: BrowserCookieImportWarning;
}

export type SourceReadOutcome = SourceReadResult | BrowserCookieImportFailure;

export interface SilentSiteFreshnessMatch {
  browserFamily: ExternalBrowserFamily;
  browserLabel: string;
  profileDirectory: string;
  profileName: string;
  newestCookieAt: number;
}

/** Worker 1 contract: discovery, snapshot, decryption, site listing, silent freshness scan, Firefox. */
export interface ExternalCookieSourcesApi {
  detectInstalledBrowsers(): Promise<DetectedBrowserResolved[]>;
  resolveBrowserProfile(
    family: ExternalBrowserFamily,
    profileDirectory?: string,
  ): Promise<DetectedBrowserResolved | null>;
  listSourceSites(
    family: ExternalBrowserFamily,
    profileDirectory?: string,
  ): Promise<BrowserCookieSourceSitesResult>;
  readSourceCookies(params: {
    family: ExternalBrowserFamily;
    profileDirectory?: string;
    scope: CookieImportScope;
    signal?: AbortSignal;
  }): Promise<SourceReadOutcome>;
  findFreshestSiteSource(
    host: string,
    site: string,
    nowMs?: number,
  ): Promise<SilentSiteFreshnessMatch | null>;
  forgetSiteFreshnessCache(site?: string): void;
}

export interface CookieWriteOptions {
  /** Authorized scope for shadow removal guard (shadow removal never crosses unauthorized hosts). */
  scope: CookieImportScope;
  enableChips: boolean;
  enableShadowRemoval: boolean;
  protectedSlots?: readonly ProtectedCookieSlot[];
  /** Baseline cookie identities/keys used to ensure shadow removal only removes expected slots. */
  baselineCoordinates?: ReadonlySet<string>;
  shouldContinue?: () => boolean;
  log?: (message: string) => void;
}

export interface CookieWriteOutcome {
  confirmedCount: number;
  rejectedCount: number;
  unknownCount: number;
  expiredCount: number;
  partitionSkippedCount: number;
  slotCollisions: number;
  domains: string[];
  confirmedKeys: string[];
}

export interface HelperWindowRegistryApi {
  isHelperWindow(win: BrowserWindow | null | undefined): boolean;
  isCreatingHelperWindow(): boolean;
  createHiddenHelperWindow(targetSession: Session): BrowserWindow;
  retireHelperWindow(win: BrowserWindow): void;
}

/** Worker 2 contract: helper window isolation, CDP store, batch write + readback, clear, shadow removal. */
export interface CookieStorageEngineApi {
  readonly helperRegistry: HelperWindowRegistryApi;
  writeCookies(
    targetSession: Session,
    cookies: readonly SourceCookieToWrite[],
    options: CookieWriteOptions,
  ): Promise<CookieWriteOutcome>;
  readAllCookiesViaCdp(targetSession: Session): Promise<CdpCookie[]>;
  clearSessionCookiesStrict(targetSession: Session): Promise<{ cleared: number; remaining: number }>;
  isGoogleSourceBoundCookie(name: string, domain: string): boolean;
}

export interface CookieFingerprint {
  n: string;
  d: string;
  p: string;
  h: string;
  e?: number;
  ho?: 1;
}

export interface SiteImportRecord {
  importedAt: number;
  hosts: "all" | string[];
  /** Subset of `hosts` imported with `includeDomainCookies: false` (parent-domain cookies excluded). */
  hostOnlyHosts?: string[];
  cookies: CookieFingerprint[];
}

export interface PartitionImportRecord {
  source: {
    browserFamily: ExternalBrowserFamily;
    browserLabel: string;
    profileDirectory: string;
    profileName: string;
  };
  full: boolean;
  lastImportAt: number;
  lastRefreshedAt: number | null;
  sites: Record<string, SiteImportRecord>;
}

/** Worker 3A contract: Session cookie persistence across restarts (async safeStorage + fast path). */
export interface SessionCookieRestoreApi {
  checkSecureStorage(): { available: boolean; backend: string; reason?: string };
  ensureRestored(partition: string, targetSession: Session): Promise<void>;
  trackSession(partition: string, targetSession: Session): void;
  saveAfterImport(partition: string, targetSession: Session): Promise<void>;
  clearSnapshot(partition: string): Promise<void>;
  clearAllSnapshots(): Promise<void>;
  setEnabled(enabled: boolean): Promise<{ ok: boolean; error?: string }>;
  isEnabled(): boolean;
  flushBeforeExit(deadlineMs?: number): Promise<void>;
  dispose(): void;
}

/** Worker 3B contract: Refresh 6-state planner & persisted import fingerprint store. */
export interface CookieRefreshServiceApi {
  getRefreshSource(partition: string): Promise<BrowserCookieRefreshSource | null>;
  getProtectedSites(partition: string): Promise<Set<string>>;
  recordImport(params: {
    partition: string;
    targetSession: Session;
    source: PartitionImportRecord["source"];
    scope: CookieImportScope;
    importedDomains: readonly string[];
    expectedEpoch: number;
    currentEpoch: () => number;
  }): Promise<void>;
  clearRecord(partition: string): Promise<void>;
  refresh(params: {
    partition: string;
    targetSession: Session;
    includeChanged: boolean;
    expectedEpoch: number;
    currentEpoch: () => number;
    readSource: ExternalCookieSourcesApi["readSourceCookies"];
    writeCookies: CookieStorageEngineApi["writeCookies"];
    saveAfterImport: () => Promise<void>;
  }): Promise<ExternalCookieImportResult>;
}

export type BrowserGuestDriver = "user" | "agent";

export interface SignInOfferGuestDescriptor {
  tabId: string;
  target: BrowserCookieTarget;
  partition: string;
  webContents: WebContents;
  isVisible: () => boolean;
  isPoppedOut: () => boolean;
  isTunneledOrPreview: () => boolean;
  getDriver: () => BrowserGuestDriver;
  emitOffer: (tabId: string, offer: BrowserSignInImportOffer | null) => void;
}

/** Worker 4A contract: Browser cookie settings persistence (sign-in suggest + session keep + declined sites). */
export interface BrowserCookieSettingsStoreApi {
  getSettings(): BrowserCookieSettings;
  updateSettings(patch: BrowserCookieSettingsUpdate): Promise<BrowserCookieSettings>;
  isSiteDeclined(partition: string, site: string): boolean;
  declineSitePermanently(partition: string, site: string): Promise<void>;
  clearDeclinedSites(): Promise<{ cleared: number }>;
  clearPartitionDeclinedSites(partition: string): Promise<void>;
  onSettingsChanged(listener: (settings: BrowserCookieSettings) => void): () => void;
}

/** Worker 4B contract: Sign-in page detection & offer lifecycle state machine. */
export interface SignInImportOffersApi {
  attachGuest(descriptor: SignInOfferGuestDescriptor): () => void;
  notifyVisibilityChanged(tabId: string): void;
  notifyModalOccluded(tabId: string, occluded: boolean): void;
  notifyDriverChanged(tabId: string, driver: BrowserGuestDriver): void;
  notifyReclaimed(tabId: string): void;
  recordSuccessfulImport(params: {
    partition: string;
    sites: readonly string[];
    startedAt: number;
    epoch: number;
  }): void;
  clearPartitionMemory(partition: string): Promise<void>;
  listOffers(target?: BrowserCookieTarget): BrowserSignInImportOfferEventItem[];
  respond(request: BrowserSignInImportOfferRespondRequest): Promise<{ confirmed: boolean }>;
  verifyActiveOffer(params: {
    tabId: string;
    offerId: string;
    expectedHost: string;
  }): boolean;
  dispose(): void;
}

/** Worker 5 contract: Main-process singleton runtime & Agent gateway. */
export interface BrowserSessionRuntimeApi {
  readonly helperRegistry: HelperWindowRegistryApi;
  readonly settings: BrowserCookieSettingsStoreApi;
  readonly offers: SignInImportOffersApi;
  readonly sessionRestore: SessionCookieRestoreApi;
  resolvePartition(target: BrowserCookieTarget): string;
  getEpoch(partition: string): number;
  listProfiles(): BrowserProfileInfo[];
  createProfile(req: BrowserProfileCreateRequest): BrowserProfileInfo;
  deleteProfile(req: BrowserProfileDeleteRequest): Promise<{ deleted: boolean }>;
  ensureSessionReady(partition: string, targetSession: Session): Promise<void>;
  navigateGuest(params: {
    partition: string;
    targetSession: Session;
    webContents: WebContents;
    url: string;
    isStillCurrent: () => boolean;
  }): Promise<boolean>;
  detectBrowsers(): Promise<DetectedExternalBrowser[]>;
  listSourceSites(family: ExternalBrowserFamily, profileDirectory?: string): Promise<BrowserCookieSourceSitesResult>;
  issueAllSitesConfirmation(req: AllSitesConfirmationRequest): AllSitesConfirmationResult;
  importFromBrowser(req: ExternalCookieImportRequest): Promise<ExternalCookieImportResult>;
  importManualCookies(req: BrowserImportCookiesRequest): Promise<BrowserImportCookiesResult>;
  clearCookies(target: BrowserCookieTarget): Promise<BrowserClearCookiesResult>;
  getRefreshSource(target: BrowserCookieTarget): Promise<BrowserCookieRefreshSource | null>;
  refreshCookies(req: BrowserCookieRefreshRequest): Promise<ExternalCookieImportResult>;
  isProtectedSite(partition: string, url: string): Promise<{ protected: boolean; site?: string }>;
  flushBeforeExit(deadlineMs?: number): Promise<void>;
  dispose(): void;
}

export type AgentBrowserApprovalPrompt = (params: {
  caller: string;
  profileId: string;
  site: string;
  action: string;
}) => Promise<boolean>;

export interface ManualCookieParser {
  parseNetscapeCookies(text: string): BrowserCookieImportItem[];
}
