/**
 * IPC channels for M0 Tailscale discovery and RFC 0001 v2.3 Remote Host Uplink.
 */

export const tailscaleChannels = {
  discover: "tailscale:discover",
} as const;

export const uplinkChannels = {
  getSpace: "uplink:space:get",
  saveSpace: "uplink:space:save",
  testSpace: "uplink:space:test",
  hostStatus: "uplink:host:status",
  hostEnable: "uplink:host:enable",
  hostSetPolicy: "uplink:host:set-policy",
  hostSetSummarySync: "uplink:set-summary-sync",
  hostSummarySyncStatus: "uplink:summary-sync-status",
  hostRevokeThisDevice: "uplink:host:revoke-this-device",
  hostDecommission: "uplink:host:decommission",
  hostUpgrade: "uplink:host:upgrade",
  hostDeployCore: "uplink:host:deploy-core",
  upCreateCommand: "uplink:up:create-command",
  upListTickets: "uplink:up:list-tickets",
  upPollTicket: "uplink:up:poll-ticket",
  upCancelTicket: "uplink:up:cancel-ticket",
  rosterGetStatus: "uplink:roster:get-status",
  rosterInitOwner: "uplink:roster:init-owner",
  rosterExportRecoveryKit: "uplink:roster:export-recovery-kit",
  rosterAppleKeychainStatus: "uplink:roster:apple-keychain-status",
  rosterSaveRecoveryKitToAppleKeychain: "uplink:roster:save-recovery-kit-to-apple-keychain",
  rosterRecoverOwnerFromAppleKeychain: "uplink:roster:recover-owner-from-apple-keychain",
  rosterDeleteRecoveryKitFromAppleKeychain: "uplink:roster:delete-recovery-kit-from-apple-keychain",
  rosterAckRecoveryKit: "uplink:roster:ack-recovery-kit",
  rosterSync: "uplink:roster:sync",
  rosterRevokeDevice: "uplink:roster:revoke-device",
  rosterRecoverOwner: "uplink:roster:recover-owner",
  pairCreateSession: "uplink:pair:create-session",
  pairPollSession: "uplink:pair:poll-session",
  pairCancelSession: "uplink:pair:cancel-session",
  pairAcceptUri: "uplink:pair:accept-uri",
  hostAttachDirectAddress: "uplink:host:attach-direct-address",
} as const;
