export const sandboxChannels = {
  get: "sandbox:get",
  set: "sandbox:set",
  capabilities: "sandbox:capabilities",
  inspectProjectContract: "projectContract:inspect",
} as const;

export const sandboxInvokeChannels: readonly string[] = Object.values(sandboxChannels);

export interface SandboxSettings {
  mode: "off" | "read-only" | "workspace-write";
  networkAccess: "none" | "loopback" | "full";
  autoApplyProjectContract: boolean;
}

export interface SandboxCapabilitiesSummary {
  platform: string;
  seatbelt: boolean;
  bubblewrap: boolean;
  devcontainer: boolean;
  defaultBackend: "seatbelt" | "bubblewrap" | "devcontainer" | "none";
}

export interface ProjectContractInspection {
  found: boolean;
  path?: string;
  valid: boolean;
  errors?: string[];
  contract?: import("./project-contract").ProjectContract;
}
