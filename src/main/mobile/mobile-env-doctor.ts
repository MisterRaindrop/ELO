import { execFile } from "node:child_process";
import { statfs } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { startupUpdateSuppressionArgs, startupUpdateSuppressionEnv } from "../../shared/agent-startup-update-prompt";
import type { AgentCliUpdateService } from "../agent-cli-update/AgentCliUpdateService";
import { compareSemver, parseCliVersion } from "../agent-cli-update/agent-cli-update-registry";
import { remoteExecutablePath } from "../remote-environment";

export interface CliToolStatus {
  id: string;
  name: string;
  installed: boolean;
  version?: string;
  latestVersion?: string;
  updateAvailable: boolean;
  binaryPath?: string;
  error?: string;
}

export interface EnvDoctorCheck {
  id: string;
  category: string;
  title: string;
  status: "ok" | "warn" | "error";
  summary: string;
  detail?: string;
}

interface CliUpdateResult {
  ok: boolean;
  toolId: string;
  previousVersion?: string;
  newVersion?: string;
  message: string;
}

interface BridgeHealth {
  directEndpoints?: number;
  relayConnected?: boolean;
  activeSessions?: number;
}

interface MobileEnvDoctorOptions {
  checkCliStatus?: () => Promise<CliToolStatus[]>;
  updateCliTool?: (toolId: string) => Promise<CliUpdateResult>;
  getBridgeHealth?: () => BridgeHealth | Promise<BridgeHealth>;
  now?: () => number;
}

// This registry entry supplies main-process dependencies. It has no mobile protocol entry.
export const mobileEnvDoctorBridgeCommand = "internal:mobile-env-doctor";
export interface MobileEnvDoctorBridge extends Pick<MobileEnvDoctorOptions, "checkCliStatus" | "updateCliTool"> {
  getRelayConnected?: () => Promise<boolean>;
}

const TOOLS = { claude: "Claude Code", codex: "Codex", gemini: "Gemini CLI", opencode: "OpenCode" } as const;
type ToolId = keyof typeof TOOLS;
const TOOL_IDS = Object.keys(TOOLS) as ToolId[];
const CHECK_TIMEOUT_MS = 4_000;
const MIN_FREE_BYTES = 5_000_000_000;

function isToolId(value: unknown): value is ToolId {
  return typeof value === "string" && Object.hasOwn(TOOLS, value);
}

function execute(command: string, args: string[], extraEnv?: Record<string, string>): Promise<string> {
  const path = [
    process.env.PATH, remoteExecutablePath, join(homedir(), ".local", "bin"),
    join(homedir(), ".opencode", "bin"), join(homedir(), ".npm-global", "bin"), join(homedir(), ".volta", "bin"),
  ].filter(Boolean).join(delimiter);
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, {
      env: { ...process.env, ...extraEnv, PATH: path },
      timeout: CHECK_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 16 * 1024, windowsHide: true,
    }, (error, stdout, stderr) => {
      if (error) reject(error);
      else resolve(stdout.trim() || stderr.trim());
    });
    child.stdin?.end();
  });
}

function probeError(error: unknown) {
  const failure = error as NodeJS.ErrnoException & { killed?: boolean };
  if (failure?.code === "ENOENT") return "Executable was not found on the Mac.";
  if (failure?.killed) return "The command timed out.";
  return "The command failed. Check the installation on the Mac.";
}

async function probeCliTool(id: ToolId): Promise<CliToolStatus> {
  const status = { id, name: TOOLS[id], updateAvailable: false };
  try {
    const output = await execute(id, [...startupUpdateSuppressionArgs(id), "--version"], startupUpdateSuppressionEnv(id));
    const version = parseCliVersion(output);
    return { ...status, installed: true, ...(version ? { version } : { error: "Could not read the installed version." }) };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return { ...status, installed: code !== "ENOENT" && code !== "EACCES", error: probeError(error) };
  }
}

const probeCliTools = () => Promise.all(TOOL_IDS.map(probeCliTool));

/** Use the desktop updater's own discovery, installation identity and concurrency checks. */
export function mobileCliUpdateBridge(service: Pick<AgentCliUpdateService, "getState" | "check" | "runUpdate">): MobileEnvDoctorBridge {
  const localHost = () => service.getState().hosts.find(({ isLocal }) => isLocal);
  const checkLocal = async () => {
    const host = localHost();
    if (!host) return undefined;
    const snapshot = await service.check({ hostId: host.hostId });
    return snapshot.hosts.find(({ hostId, isLocal }) => hostId === host.hostId && isLocal);
  };
  return {
    checkCliStatus: async () => {
      const [tools, host] = await Promise.all([probeCliTools(), checkLocal().catch(() => undefined)]);
      return tools.map((tool) => {
        const candidate = host?.updates.find(({ agent }) => agent === tool.id);
        if (!candidate) return tool;
        const phase = host?.runs[candidate.agent]?.phase;
        const error = phase === "pending-restart" ? "Restart the CLI on the Mac to finish applying the update."
          : phase === "queued" || phase === "running" ? "A CLI update is already in progress."
          : candidate.stale ? "Could not verify this update. Check the updater in Moshi Hub on the Mac."
          : !candidate.runnable ? "Update this installation on the Mac using its original package manager." : undefined;
        return {
          id: tool.id, name: tool.name, installed: true, version: candidate.installedVersion,
          latestVersion: candidate.latestVersion, updateAvailable: true,
          ...(error ? { error } : {}),
        };
      });
    },
    updateCliTool: async (toolId) => {
      if (!isToolId(toolId)) throw new Error("Unsupported CLI tool.");
      const host = await checkLocal();
      if (!host || !service.getState().hosts.some(({ hostId, isLocal }) => hostId === host.hostId && isLocal)) {
        return { ok: false, toolId, message: "Add This Mac in Moshi Hub’s Hosts settings, or update the CLI on the Mac." };
      }
      const candidate = host.updates.find(({ agent }) => agent === toolId);
      if (!candidate) return { ok: false, toolId, message: "No update was detected. Check the CLI installation in Moshi Hub on the Mac." };
      if (candidate.stale || !candidate.runnable) {
        return { ok: false, toolId, message: "This installation requires checking the updater in Moshi Hub on the Mac." };
      }
      const result = await service.runUpdate({ hostId: host.hostId, agentId: toolId, expectedInstallId: candidate.installId });
      const { installedVersion: previousVersion, latestVersion } = candidate;
      const version = result.outcome === "applied" ? (await probeCliTool(toolId)).version : undefined;
      const comparison = version ? compareSemver(version, latestVersion) : null;
      return {
        ok: result.ok, toolId, previousVersion,
        ...(comparison !== null && comparison >= 0 ? { newVersion: version } : {}),
        message: result.message ?? result.diagnostic?.summary ??
          (result.ok ? "CLI update applied." : "CLI update failed. Check the updater in Moshi Hub on the Mac."),
      };
    },
  };
}

async function boundedCheck<T>(run: () => Promise<T> | T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(run),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("The check timed out.")), CHECK_TIMEOUT_MS);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

async function versionCheck(id: string, title: string): Promise<EnvDoctorCheck> {
  const check = { id, title, category: "tools" };
  try {
    const version = parseCliVersion(await execute(id, ["--version"]));
    return { ...check, status: "ok", summary: version ? `Installed · ${version}` : "Installed" };
  } catch (error) {
    return { ...check, status: id === "git" ? "error" : "warn", summary: probeError(error) };
  }
}

async function githubCheck(): Promise<EnvDoctorCheck> {
  const [check, auth] = await Promise.all([
    versionCheck("gh", "GitHub CLI"),
    execute("gh", ["auth", "status"], { GH_PROMPT_DISABLED: "1" }).then(
      () => ({ status: "ok" as const, detail: "Authenticated" }),
      (error: NodeJS.ErrnoException & { killed?: boolean }) => ({
        status: "warn" as const,
        detail: error.killed ? "Authentication check timed out." : "Check authentication with gh auth login on the Mac.",
      }),
    ),
  ]);
  return check.status === "ok" ? { ...check, ...auth } : check;
}

async function diskCheck(): Promise<EnvDoctorCheck> {
  const check = { id: "disk", category: "storage", title: "Free disk space" };
  try {
    const { bavail, bsize } = await boundedCheck(() => statfs(homedir()));
    const bytes = bavail * bsize;
    const summary = `${(bytes / 1_000_000_000).toFixed(1)} GB available in the home directory`;
    return { ...check, status: bytes < MIN_FREE_BYTES ? "warn" : "ok", summary };
  } catch {
    return { ...check, status: "warn", summary: "Could not check free space in the home directory." };
  }
}

export class MobileEnvDoctor {
  private readonly now: () => number;

  constructor(private readonly options: MobileEnvDoctorOptions = {}) {
    this.now = options.now ?? Date.now;
  }

  async cliStatus(): Promise<{ tools: CliToolStatus[]; checkedAt: number }> {
    const tools = await (this.options.checkCliStatus ?? probeCliTools)();
    return { tools, checkedAt: this.now() };
  }

  async cliUpdate(value: unknown): Promise<CliUpdateResult> {
    const toolId = value && typeof value === "object" && !Array.isArray(value) && "toolId" in value ? value.toolId : undefined;
    if (!isToolId(toolId)) throw new Error("Unsupported CLI tool.");
    if (!this.options.updateCliTool) {
      return { ok: false, toolId, message: `Update ${TOOLS[toolId]} on the Mac using its original installer or package manager.` };
    }
    try {
      return { ...await this.options.updateCliTool(toolId), toolId };
    } catch {
      return { ok: false, toolId, message: "CLI update failed. Check the updater in Moshi Hub on the Mac." };
    }
  }

  async doctor(): Promise<{ checks: EnvDoctorCheck[]; checkedAt: number }> {
    const checks = await Promise.all([
      versionCheck("git", "Git"), githubCheck(), versionCheck("node", "Node.js"),
      versionCheck("npm", "npm"), this.bridgeCheck(), diskCheck(),
    ]);
    return { checks, checkedAt: this.now() };
  }

  private async bridgeCheck(): Promise<EnvDoctorCheck> {
    const check = { id: "bridge", category: "network", title: "Mobile bridge" };
    try {
      const health = await boundedCheck(() => this.options.getBridgeHealth?.());
      if (health) {
        const { directEndpoints, relayConnected, activeSessions } = health;
        const detail = [
          directEndpoints === undefined ? undefined : `Tailscale/LAN endpoints: ${directEndpoints}`,
          relayConnected === undefined ? undefined : `Relay: ${relayConnected ? "connected" : "disconnected"}`,
          activeSessions === undefined ? undefined : `Active sessions: ${activeSessions}`,
        ].filter(Boolean).join(" · ");
        const reachable = Boolean(directEndpoints || relayConnected);
        return { ...check, status: reachable ? "ok" : "warn",
          summary: reachable ? "Mobile bridge is reachable" : "No active mobile bridge connection", detail };
      }
    } catch { /* Return the same unavailable status when the bridge cannot provide health. */ }
    return { ...check, status: "warn", summary: "Mobile bridge health is unavailable." };
  }
}
