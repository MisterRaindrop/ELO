import { probeBubblewrap, probeBubblewrapAsync, wrapWithBubblewrap } from "./BubblewrapSandbox";
import { probeDevContainer, probeDevContainerAsync, wrapWithDevContainer, type DevContainerOptions } from "./DevContainerSandbox";
import { probeSeatbelt, probeSeatbeltAsync, wrapWithSeatbelt } from "./SeatbeltSandbox";
import {
  filterSandboxEnv, resolveSandboxProfile, validateCommand,
  type SandboxBackend, type SandboxLaunch, type SandboxProfile,
} from "./SandboxProfile";

export interface SandboxCapabilities {
  platform: NodeJS.Platform;
  seatbelt: boolean;
  bubblewrap: boolean;
  devcontainer: boolean;
}

export interface SandboxWrapOptions extends DevContainerOptions {
  env?: NodeJS.ProcessEnv;
}

export interface WrappedSandboxCommand extends SandboxLaunch {
  backend: Exclude<SandboxBackend, "auto">;
  env: NodeJS.ProcessEnv;
  fallbackReason?: string;
}

export function detectCapabilities(options: DevContainerOptions = {}): SandboxCapabilities {
  return {
    platform: process.platform,
    seatbelt: probeSeatbelt(),
    bubblewrap: Boolean(probeBubblewrap()),
    devcontainer: Boolean(probeDevContainer(options)),
  };
}

export async function detectCapabilitiesAsync(options: DevContainerOptions = {}): Promise<SandboxCapabilities> {
  const [seatbelt, bubblewrap, devcontainer] = await Promise.all([
    probeSeatbeltAsync(), probeBubblewrapAsync(), probeDevContainerAsync(options),
  ]);
  return { platform: process.platform, seatbelt, bubblewrap: Boolean(bubblewrap), devcontainer: Boolean(devcontainer) };
}

function prepareCommand(command: string, args: readonly string[], profile: SandboxProfile, options: SandboxWrapOptions) {
  validateCommand(command, args);
  const policy = resolveSandboxProfile(profile);
  const requested = policy.mode === "off" ? "none" : policy.backend ?? "auto";
  if (requested === "none" && policy.required) throw new Error("Sandbox is required but disabled by policy");
  if (requested === "devcontainer") {
    // Exec uses an existing container's mounts and network. It cannot enforce this host policy.
    if (policy.required || policy.mode !== "workspace-write" || profile.networkAccess !== "full" ||
        profile.additionalReadPaths?.length || profile.additionalWritePaths?.length || profile.denyReadPaths?.length) {
      throw new Error("DevContainer requires an explicit container-managed policy (workspace-write, full network, no host path overrides, required disabled)");
    }
  }
  return { command, args, policy, requested, options, env: filterSandboxEnv(options.env ?? process.env, policy.envAllowlist) };
}

function completeCommand(
  launch: ReturnType<typeof prepareCommand>,
  probes: { seatbelt?: boolean; bubblewrap?: string; devcontainer?: string },
): WrappedSandboxCommand {
  const { command, args, policy, requested, options, env } = launch;
  const unwrapped = { command, args: [...args], cwd: policy.workspaceRoot, env, backend: "none" as const };
  if (requested === "none") return unwrapped;
  if (requested === "devcontainer") {
    if (probes.devcontainer) {
      return { ...wrapWithDevContainer(command, args, policy, options, probes.devcontainer), env, backend: "devcontainer" };
    }
    throw new Error("Requested DevContainer backend is unavailable");
  }

  const allowTmpdir = policy.envAllowlist === undefined || policy.envAllowlist.includes("TMPDIR");
  if (probes.seatbelt) {
    const { tempDirectory, ...launch } = wrapWithSeatbelt(command, args, policy);
    if (tempDirectory && allowTmpdir) env.TMPDIR = tempDirectory;
    return { ...launch, env, backend: "seatbelt" };
  }
  if (probes.bubblewrap) {
    if (allowTmpdir) env.TMPDIR = "/tmp";
    return { ...wrapWithBubblewrap(command, args, policy, probes.bubblewrap), env, backend: "bubblewrap" };
  }

  const fallbackReason = `No compatible OS sandbox backend is available for ${requested}`;
  if (policy.required || requested !== "auto") throw new Error(fallbackReason);
  return { ...unwrapped, fallbackReason };
}

export function wrapCommand(
  command: string, args: readonly string[], profile: SandboxProfile, options: SandboxWrapOptions = {},
): WrappedSandboxCommand {
  const launch = prepareCommand(command, args, profile, options);
  const { requested, policy } = launch;
  const seatbelt = (requested === "auto" || requested === "seatbelt") && probeSeatbelt();
  const bubblewrap = !seatbelt && (requested === "auto" || requested === "bubblewrap") ? probeBubblewrap(policy.networkAccess) : undefined;
  const devcontainer = requested === "devcontainer" ? probeDevContainer(options) : undefined;
  return completeCommand(launch, { seatbelt, bubblewrap, devcontainer });
}

export async function wrapCommandAsync(
  command: string, args: readonly string[], profile: SandboxProfile, options: SandboxWrapOptions = {},
): Promise<WrappedSandboxCommand> {
  const launch = prepareCommand(command, args, profile, options);
  const { requested, policy } = launch;
  const seatbelt = (requested === "auto" || requested === "seatbelt") && await probeSeatbeltAsync();
  const bubblewrap = !seatbelt && (requested === "auto" || requested === "bubblewrap") ? await probeBubblewrapAsync(policy.networkAccess) : undefined;
  const devcontainer = requested === "devcontainer" ? await probeDevContainerAsync(options) : undefined;
  return completeCommand(launch, { seatbelt, bubblewrap, devcontainer });
}
