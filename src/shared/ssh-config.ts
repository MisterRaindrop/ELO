/**
 * What 设置 › SSH 主机 learns from the user's ~/.ssh/config: one entry per concrete `Host` alias,
 * with the values ssh itself would use for it. Only names, addresses and the key file's path are
 * read; a key file's contents never are.
 */

export const sshConfigChannels = {
  read: "ssh-config:read",
} as const;

export interface SshConfigEntry {
  /** The first `Host` pattern of its line that is not a wildcard or a negation. */
  alias: string;
  /** The line's other concrete names; ssh accepts each of them for the same block. */
  otherAliases?: string[];
  /**
   * The entry goes through ProxyJump or ProxyCommand: only its alias reaches the host the way ssh
   * would, so connecting to its HostName directly is a different route.
   */
  routed?: boolean;
  /** `HostName`; absent means ssh connects to the alias itself. */
  hostName?: string;
  user?: string;
  port?: number;
  /** The first `IdentityFile`, with `~` and `%d` expanded. */
  identityFile?: string;
}

/** Something in the file that was left out, so the page can say so instead of guessing. */
export type SshConfigNoteKind =
  | "match-unsupported"
  | "include-outside-home"
  | "include-key-file"
  | "include-pattern-unsupported"
  | "include-too-deep"
  | "include-missing"
  | "include-limit"
  | "file-too-large"
  | "bad-port";

export interface SshConfigNote {
  kind: SshConfigNoteKind;
  /** The path or value the note is about. */
  detail?: string;
}

export interface SshConfigRead {
  /** The file that was read, with the home directory written as `~`. */
  path: string;
  /** False when there is no ~/.ssh/config at all. */
  found: boolean;
  entries: SshConfigEntry[];
  notes: SshConfigNote[];
}
