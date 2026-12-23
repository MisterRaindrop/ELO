/**
 * 设置 › 手机: what the macOS menu 「手机连接」 does, for the window. These are Mac-local calls; the
 * phone's own protocol is not involved and no paired phone can call them.
 */

export const mobileSettingsChannels = {
  status: "mobile-settings:status",
  /** Opens the one-time pairing window, the same one 「连接 iPhone…」 opens. */
  pair: "mobile-settings:pair",
  /** Revokes every paired phone; the window asks first. */
  revoke: "mobile-settings:revoke",
  /** Stops the phone service until it is turned on again. */
  disable: "mobile-settings:disable",
  saveRelay: "mobile-settings:save-relay",
  testRelay: "mobile-settings:test-relay",
  revokeDevice: "mobile-settings:revoke-device",
} as const;

export interface MobileRelaySettings {
  enabled: boolean;
  url: string;
  serverId?: string;
  fingerprint?: string;
}

export interface MobilePersistedSettings { enabled: boolean; relay?: MobileRelaySettings }
export interface MobileRelayInput extends MobileRelaySettings { serverSecret?: string }
export type RelayState = "off" | "connecting" | "connected" | "reconnecting" | "error";
export type RelayConnectionTest = { ok: true; latencyMs: number } | { ok: false; error: string };

export interface MobilePairedDevice {
  id: string;
  transport: "tailscale" | "relay";
  name: string;
  /** ISO time the device's access runs out; pairing again renews it. */
  expiresAt: string;
}

export interface MobileSettingsStatus {
  /** False when this window's app has no phone service at all. */
  available: boolean;
  /** Turned on (kept across restarts); it may still be waiting for Tailscale. */
  enabled: boolean;
  /** Listening for the phone right now. */
  running: boolean;
  /** This Mac has a Tailscale address, which the phone connects through. */
  tailscale: boolean;
  authorizationBlocked: boolean;
  url?: string;
  /** Paired phones whose access has not run out. Names only; tokens never leave the service. */
  devices: MobilePairedDevice[];
  relay: MobileRelaySettings & { serverId: string; hasSecret: boolean; state: RelayState; error?: string };
}
