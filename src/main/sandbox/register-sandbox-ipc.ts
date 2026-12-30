import { isAbsolute } from "node:path";
import { ipcMain } from "electron";
import { z } from "zod";
import { cloudChannels } from "../../shared/cloud-sessions";
import {
  sandboxChannels,
  type ProjectContractInspection,
  type SandboxCapabilitiesSummary,
} from "../../shared/sandbox-contracts";
import { findProjectContract, loadProjectContract, ProjectContractError } from "../project-contract/ProjectContractLoader";
import type { CloudExecutionPolicyStore } from "./CloudExecutionPolicyStore";
import { detectCapabilitiesAsync } from "./SandboxManager";
import type { SandboxSettingsStore } from "./SandboxSettingsStore";

const inspectionInput = z.strictObject({
  workspaceRoot: z.string().refine(
    (value) => isAbsolute(value) && !/[\u0000-\u001f\u007f]/u.test(value),
    "Expected an absolute local workspace path",
  ),
});

async function inspectProjectContract(value: unknown): Promise<ProjectContractInspection> {
  const { workspaceRoot } = inspectionInput.parse(value);
  const path = await findProjectContract(workspaceRoot);
  if (!path) return { found: false, valid: false };
  try {
    const contract = await loadProjectContract(path);
    return { found: true, path, valid: true, contract };
  } catch (error) {
    if (!(error instanceof ProjectContractError)) throw error;
    return { found: true, path, valid: false, errors: [...error.issues] };
  }
}

async function sandboxCapabilities(): Promise<SandboxCapabilitiesSummary> {
  const capabilities = await detectCapabilitiesAsync();
  // Auto selection in SandboxManager only chooses host OS sandboxes.
  const defaultBackend = capabilities.seatbelt ? "seatbelt" : capabilities.bubblewrap ? "bubblewrap" : "none";
  return { ...capabilities, defaultBackend };
}

export function registerSandboxIpc(
  store: Pick<SandboxSettingsStore, "get" | "set">,
  trustedSender: (event: Electron.IpcMainInvokeEvent) => boolean,
  cloudPolicyStore?: Pick<CloudExecutionPolicyStore, "get" | "set">,
): () => void {
  const handlers = {
    [sandboxChannels.get]: () => store.get(),
    [sandboxChannels.set]: (value: unknown) => store.set(value),
    [sandboxChannels.capabilities]: sandboxCapabilities,
    [sandboxChannels.inspectProjectContract]: inspectProjectContract,
    ...(cloudPolicyStore ? {
      [cloudChannels.policyGet]: () => cloudPolicyStore.get(),
      [cloudChannels.policySet]: (value: unknown) => cloudPolicyStore.set(value),
    } : {}),
  };
  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.handle(channel, (event, input) => {
      if (event.senderFrame !== event.sender.mainFrame || !trustedSender(event)) throw new Error("Untrusted sandbox request");
      return handler(input);
    });
  }
  return () => Object.keys(handlers).forEach((channel) => ipcMain.removeHandler(channel));
}
