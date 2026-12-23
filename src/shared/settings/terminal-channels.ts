export const terminalSettingsChannels = {
  optionAuto: "terminal-settings:option-auto",
  systemShell: "terminal-settings:system-shell",
  shellPathExists: "terminal-settings:shell-path-exists",
  shellConfigSet: "terminal-settings:shell-config-set",
  sessionsList: "terminal-settings:sessions-list",
  daemonDiagnostics: "terminal-settings:daemon-diagnostics",
  sessionsAction: "terminal-settings:sessions-action",
} as const;
export const terminalSettingsInvokeChannels: readonly string[] = Object.values(terminalSettingsChannels);

export interface LocalTerminalShellConfig {
  defaultShell: string;
  defaultShellArgs?: string[];
}

export type TerminalSettingsBackend = "tmux" | "moshi" | "plain";
export interface TerminalDaemonDiagnostic {
  engine: "node" | "rust";
  daemonVersion: string;
  pid: number;
  protocolVersion: number;
  terminals: number;
  acceptingTerminals: boolean;
  isCurrentOwn: boolean;
  capabilities: string[];
  routingBlock?: "missing-owner-proof" | "endpoint-unreachable";
}
export interface TerminalSettingsSession {
  hostId: string;
  backend: TerminalSettingsBackend;
  name: string;
  label?: string;
  terminalId?: string;
  sessionId?: string;
}
export interface TerminalSettingsScope { hostId: string; backend: TerminalSettingsBackend }
export type TerminalSettingsAction = TerminalSettingsScope & { confirmed: true } & (
  { action: "end-tmux"; name: string } | { action: "restart-daemon" }
);
