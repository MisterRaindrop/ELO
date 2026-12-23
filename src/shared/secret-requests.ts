export type SecretDeliveryMethod = "file";

/**
 * Metadata-only view of a pending `request_secret` prompt sent to Renderer and Mobile Bridge.
 * NEVER contains any secret value.
 */
export interface SecretRequestView {
  id: string;
  callerLabel: string;
  name: string;
  label: string;
  reason?: string;
  envVar?: string;
  delivery: SecretDeliveryMethod;
  ttlSeconds: number;
  createdAt: string;
  expiresAt: string;
  savedKeychainAvailable: boolean;
}

export interface SecretRequestSubmitInput {
  id: string;
  /** Raw secret value typed by the user; omitted when `useSavedKeychain` is true. */
  value?: string;
  /** Store the submitted secret in OS Keychain under the isolated `request-secret:*` namespace. */
  saveToKeychain?: boolean;
  /** Resolve directly from OS Keychain in the Main process without passing the secret through Renderer. */
  useSavedKeychain?: boolean;
}

export interface SecretRequestCancelInput {
  id: string;
  reason?: string;
}

export const secretRequestChannels = {
  list: "secret-request:list",
  submit: "secret-request:submit",
  cancel: "secret-request:cancel",
} as const;

export const secretRequestInvokeChannels = Object.values(secretRequestChannels);

export const secretRequestChangedChannel = "secret-request:changed" as const;
