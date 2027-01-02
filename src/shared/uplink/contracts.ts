/**
 * Shared contracts for RFC 0001 v2.3: Remote Host Uplink & Dual-Path SSH-over-Relay.
 * Owned centrally so desktop main, Rust IPC bridges, and renderer UI share identical types.
 */

export type HostRoutePolicy = "auto" | "ssh-only" | "uplink-only";

export type ActiveHostRoute = "direct" | "uplink" | "none";

export type HostRouteStatus =
  | "offline"
  | "probing-direct"
  | "direct-ready"
  | "connecting-uplink"
  | "uplink-ready"
  | "blocked";

export interface UplinkBoundTarget {
  address: string;
  sshPort: number;
  username: string;
}

export type UplinkServicePersistence =
  | "systemd-linger"
  | "systemd-no-linger"
  | "launchd"
  | "ephemeral-nohup"
  | "unknown";

export interface UplinkCapabilityReport {
  checkedAt: string;
  controlOnline: boolean;
  sshLogin: boolean;
  remoteExec: boolean;
  interactiveTerminal: boolean;
  daemonSocketForward: boolean;
  previewForward: boolean;
  autopilotReverseForward: boolean;
  persistence: UplinkServicePersistence;
  warnings: string[];
}

export interface HostBinding {
  bindingId: string;
  bindingRevision: number;
  localHostId: string;
  boundTarget: UplinkBoundTarget;
  relayUrl: string;
  spaceId: string;
  uplinkHostId: string;
  noisePubKey: string;
  fingerprint?: string;
  sshLoopbackPort: number;
  routePolicy: HostRoutePolicy;
  /** Only an explicit opt-in on this verified binding may export a provider credential. */
  summarySyncEnabled?: boolean;
  enrolledAt: string;
  lastSeenAt?: string;
  capabilities?: UplinkCapabilityReport;
}

export type HostSummarySyncStatus = "off" | "waiting" | "pending" | "synced" | "removed" | "unconfigured" | "failed";

export interface HostSessionMetaEntryV1 {
  title?: string;
  titleSource?: "custom" | "native" | "llm" | "rule";
  titleLocked?: boolean;
  summary?: string;
  progress?: string;
  summarySource?: "llm" | "rule";
  summaryLanguage?: "zh" | "en";
  contentHash?: string;
  archived?: boolean;
  archivedAt?: string | null;
  readEventId?: string | null;
  readAt?: string | null;
  updatedAt: string;
}

export interface HostSessionMetaV1 {
  v: 1;
  hostId: string;
  updatedAt: string;
  entries: Record<string, HostSessionMetaEntryV1>;
}

export interface ResourceHandle {
  bindingId: string;
  bindingRevision: number;
  leaseId?: string;
  resourceId: string;
}

export type UplinkLeaseRoute = "direct" | "uplink";

export interface UplinkLease {
  leaseId: string;
  profile: string;
  localHostId: string;
  bindingId: string;
  bindingRevision: number;
  route: UplinkLeaseRoute;
  generation: number;
  /** Only populated when route === "uplink". Prepended before existing SSH args. */
  sshPrefixArgs: string[];
  sshEnvOverrides: Record<string, string>;
  disableMosh: boolean;
  connectDeadlineMs?: number;
  controlPath?: string;
}

export type UplinkOnboardingStage =
  | "preflight"
  | "staged"
  | "identity-persisted"
  | "registered"
  | "authorized"
  | "service-started"
  | "control-online"
  | "ssh-verified"
  | "committed"
  | "failed";

export interface UplinkOnboardingOperation {
  operationId: string;
  localHostId: string;
  target: UplinkBoundTarget;
  relayUrl: string;
  spaceId: string;
  stage: UplinkOnboardingStage;
  uplinkHostId?: string;
  noisePubKey?: string;
  startedAt: string;
  updatedAt: string;
  lastError?: string;
}

export type PendingUplinkOpType =
  | "revoke-client"
  | "decommission-host"
  | "revoke-remote-client";

export interface PendingUplinkOp {
  opId: string;
  opType: PendingUplinkOpType;
  relayUrl: string;
  spaceId: string;
  targetId: string;
  localHostId?: string;
  bindingRevision?: number;
  clientPubKey?: string;
  status: "pending" | "in-progress" | "failed";
  retryCount: number;
  createdAt: string;
  updatedAt: string;
  lastError?: string;
}

export interface UplinkSpaceConfig {
  relayUrl: string;
  spaceId: string;
  clientId?: string;
  fingerprint?: string;
  bypassSystemProxy: boolean;
  customCaCertPath?: string;
  enabled: boolean;
  enrolledAt?: string;
}

export interface UplinkDeployCoreOptions {
  enableHooks?: boolean;
  /** When specified, use only these remote directories, without automatic defaults. */
  roots?: string[];
}

export interface UplinkDeployCoreInput extends UplinkDeployCoreOptions {
  hostId: string;
}

export interface UplinkDeployCoreResult {
  ok: boolean;
  coreVersion: string;
  socketReady: boolean;
  roots: string[];
  hooksInstalled: boolean;
  error?: string;
}

export interface HostUplinkRuntimeState {
  localHostId: string;
  routeStatus: HostRouteStatus;
  activeRoute: ActiveHostRoute;
  routePolicy: HostRoutePolicy;
  relayHostOnline: boolean;
  identityConflict?: boolean;
  credentialState?: "ready" | "locked" | "missing" | "interaction-required";
  bindingValid: boolean;
  bindingInvalidReason?: string;
  lastError?: string;
  capabilities?: UplinkCapabilityReport;
}

export interface TailscalePeerRecord {
  id: string;
  hostName: string;
  dnsName: string;
  tailscaleIps: string[];
  ipv4?: string;
  os: string;
  online: boolean;
  isSelf: boolean;
  tags: string[];
}

export interface TailscaleDiscoveryResult {
  available: boolean;
  backendState?: string;
  selfDnsName?: string;
  peers: TailscalePeerRecord[];
  error?: string;
}

export const UPLINK_HOST_ID_RE = /^host_[A-Za-z0-9]{16,48}$/;
export const UPLINK_SYNTHETIC_HOST_SUFFIX = ".uplink.elo.invalid";

export function isValidUplinkHostId(value: string): boolean {
  return UPLINK_HOST_ID_RE.test(value);
}

export function isSyntheticUplinkAddress(address: string): boolean {
  return address.trim().toLowerCase().endsWith(UPLINK_SYNTHETIC_HOST_SUFFIX);
}

export function sameBoundTarget(a: UplinkBoundTarget, b: UplinkBoundTarget): boolean {
  return (
    a.username === b.username &&
    a.address.toLowerCase() === b.address.toLowerCase() &&
    a.sshPort === b.sshPort
  );
}

/** Phase 1.5A Relay /healthz capability advertisement (RFC 0002 v1.4 §3.1). */
export interface UplinkRelayHealth {
  ok: boolean;
  uplinkV?: number;
  capabilities: string[];
}

/** Bounded metadata uploaded on POST /api/v2/hosts/register and returned by by-token lookup. */
export interface UplinkUpHostMeta {
  ssh_user: string;
  ssh_loopback_port: number;
  ssh_host_keys: string[];
  auto_ssh_key_applied: boolean;
  attest_token_hash: string;
  attest_mac: string;
  arch?: string;
  hostname?: string;
  capabilities?: string[];
}

export type UplinkUpTicketStage =
  | "waiting-remote"
  | "discovered"
  | "verified"
  | "relay-online"
  | "ssh-ready"
  | "ready"
  | "partial"
  | "failed"
  | "cancelled";

export interface UplinkUpTicketSummary {
  ticketId: string;
  tokenHash: string;
  spaceId: string;
  relayUrl: string;
  autoSshKey: boolean;
  withCore?: boolean;
  command: string;
  stage: UplinkUpTicketStage;
  createdAt: string;
  registrationExpiresAt: string;
  uplinkHostId?: string;
  localHostId?: string;
  hostname?: string;
  capabilities?: UplinkCapabilityReport;
  lastError?: string;
}

export interface UplinkCreateUpCommandInput {
  autoSshKey?: boolean;
  withCore?: boolean;
  customCaCertPath?: string;
  sshPort?: number;
}

export interface UplinkCreateUpCommandResult {
  ticket: UplinkUpTicketSummary;
  relayCapabilities: string[];
}

// ---------------------------------------------------------------------------
// Phase 1.5B · Multi-Device Extensible DeviceRoster, OOB Pairing & Recovery
// ---------------------------------------------------------------------------

import type {
  UplinkAllowedTarget,
  UplinkDeviceType,
  UplinkMobileScope,
  UplinkRosterDevice,
  UplinkRosterHost,
  UplinkSignedDeviceRoster,
} from "./roster";
import type { UplinkRecoveryKitBundle } from "./recovery-kit";

export type {
  UplinkAllowedTarget,
  UplinkDeviceType,
  UplinkMobileScope,
  UplinkRosterDevice,
  UplinkRosterHost,
  UplinkSignedDeviceRoster,
  UplinkRecoveryKitBundle,
};

export interface UplinkOwnerStatus {
  anchored: boolean;
  isPrimaryOwner: boolean;
  ownerPub?: string;
  ownerPubDigest?: string;
  rootEpoch?: number;
  ownerClientId?: string;
  rosterVersion: number;
  recoveryKitAcknowledged?: boolean;
  devices: UplinkRosterDevice[];
  hosts: UplinkRosterHost[];
  relayCapabilities: string[];
}

export type UplinkSavedRecoveryKitSummary = Pick<UplinkRecoveryKitBundle,
  "spaceId" | "relayUrl" | "rootEpoch" | "ownerPubDigest" | "fingerprint" | "createdAt">;

export interface UplinkAppleKeychainStatus {
  available: boolean;
  reason?: "unsupported-platform" | "addon-unavailable" | "missing-entitlement" | "keychain-error";
  savedKits: UplinkSavedRecoveryKitSummary[];
}

export interface UplinkSaveRecoveryKitResult {
  ownerStatus: UplinkOwnerStatus;
  keychainStatus: UplinkAppleKeychainStatus;
}

export interface UplinkRecoverOwnerFromAppleKeychainInput {
  spaceId: string;
  spaceKey?: string;
}

export interface UplinkInitOwnerResult {
  ownerStatus: UplinkOwnerStatus;
  recoveryKit: UplinkRecoveryKitBundle;
  migratedHostIds: string[];
  failedHostMigrations: Array<{ localHostId: string; uplinkHostId: string; error: string }>;
}

export type UplinkOobPairingStage =
  | "waiting-device"
  | "proof-verified"
  | "roster-published"
  | "expired"
  | "cancelled"
  | "failed";

export interface UplinkOobPairingSession {
  sessionId: string;
  tokenHash: string;
  deviceType: UplinkDeviceType;
  deviceName: string;
  allowedTargets: UplinkAllowedTarget[];
  mobileScope: UplinkMobileScope;
  pairingUri: string;
  expiresAt: string;
  stage: UplinkOobPairingStage;
  pairedClientId?: string;
  pairedGrantId?: string;
  rosterVersion?: number;
  lastError?: string;
}

export interface UplinkStartOobPairingInput {
  deviceType: UplinkDeviceType;
  deviceName?: string;
  allowedTargets?: UplinkAllowedTarget[];
  mobileScope?: UplinkMobileScope;
  hostScope?: string[];
}

export interface UplinkAcceptOobPairingInput {
  pairingUri: string;
  deviceName?: string;
  bypassSystemProxy?: boolean;
  customCaCertPath?: string;
}

export interface UplinkAcceptOobPairingResult {
  space: UplinkSpaceConfig;
  clientId: string;
  ownerPub: string;
  rootEpoch: number;
  syncedHostIds: string[];
}

export type UplinkRevocationStepStatus = "done" | "pending" | "failed" | "outside-boundary";

/** Honest 5-state revocation semantics (RFC 0002 v1.4 §4.2). */
export interface UplinkDeviceRevocationReport {
  clientId: string;
  grantId?: string;
  rosterVersion: number;
  steps: {
    relayClientRevoked: UplinkRevocationStepStatus;
    rosterPublished: UplinkRevocationStepStatus;
    hostsAppliedRemoval: Array<{
      hostId: string;
      status: UplinkRevocationStepStatus;
      detail?: string;
    }>;
    uplinkTunnelsTerminated: UplinkRevocationStepStatus;
    directLanSshBoundaryNote: string;
  };
}

export interface UplinkRecoverOwnerInput {
  recoveryCode: string;
  relayUrl?: string;
  spaceId?: string;
  rootEpoch?: number;
  fingerprint?: string;
  spaceKey?: string;
}

export interface UplinkRecoverOwnerResult {
  ownerStatus: UplinkOwnerStatus;
  removedPreviousOwnerClientId?: string;
}

export interface UplinkAttachDirectAddressInput {
  localHostId: string;
  address: string;
  sshPort?: number;
  routePolicy?: HostRoutePolicy;
}
