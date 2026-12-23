import { execFile } from "node:child_process";
import { isIP } from "node:net";
import { promisify } from "node:util";

import type { TailscaleDiscoveryResult, TailscalePeerRecord } from "../../shared/uplink/contracts";

type StatusExecutor = (
  file: string,
  args: string[],
  options: { timeout: number; killSignal: "SIGKILL"; maxBuffer: number; encoding: "utf8" },
) => Promise<{ stdout: string }>;

const macCli = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function peer(value: unknown, isSelf: boolean, key?: string): TailscalePeerRecord | undefined {
  if (!isObject(value)) return;
  const dnsName = typeof value.DNSName === "string" ? value.DNSName.replace(/\.$/u, "") : "";
  const tailscaleIps = strings(value.TailscaleIPs).filter((ip) => isIP(ip) !== 0);
  const hostName = typeof value.HostName === "string" ? value.HostName : "";
  if (!hostName && !dnsName && !tailscaleIps.length) return;
  return {
    id: typeof value.ID === "string" && value.ID ? value.ID : key || dnsName || tailscaleIps[0] || hostName,
    hostName,
    dnsName,
    tailscaleIps,
    ipv4: tailscaleIps.find((ip) => isIP(ip) === 4),
    os: typeof value.OS === "string" ? value.OS : "",
    online: value.Online === true,
    isSelf,
    tags: strings(value.Tags),
  };
}

function parseStatus(stdout: string): TailscaleDiscoveryResult {
  const status: unknown = JSON.parse(stdout);
  if (!isObject(status) || typeof status.BackendState !== "string") {
    return { available: false, peers: [], error: "Tailscale returned invalid status data" };
  }
  const backendState = status.BackendState;
  const self = peer(status.Self, true);
  const selfDnsName = self?.dnsName || undefined;
  if (backendState !== "Running") {
    const error = backendState === "NeedsLogin" ? "Sign in to Tailscale first" : "Tailscale is not running";
    return { available: false, backendState, selfDnsName, peers: [], error };
  }
  const peers = self ? [self] : [];
  if (isObject(status.Peer)) {
    for (const [key, value] of Object.entries(status.Peer)) {
      const record = peer(value, false, key);
      if (record && record.id !== self?.id) peers.push(record);
    }
  }
  return { available: true, backendState, selfDnsName, peers };
}

/** Local status only. Never start the daemon, log in or modify the tailnet. */
export async function discoverTailscalePeers(execute: StatusExecutor = promisify(execFile)): Promise<TailscaleDiscoveryResult> {
  const candidates = process.platform === "darwin" ? [macCli, "tailscale"] : ["tailscale"];
  for (const file of candidates) {
    try {
      const { stdout } = await execute(file, ["status", "--json"], {
        timeout: 5_000, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024, encoding: "utf8",
      });
      return parseStatus(stdout);
    } catch (error) {
      if (isObject(error) && error.code === "ENOENT") continue;
      const timeout = isObject(error) && (error.killed === true || error.code === "ETIMEDOUT");
      return { available: false, peers: [], error: timeout ? "Tailscale status timed out" : "Could not read Tailscale status" };
    }
  }
  return { available: false, peers: [], error: "Tailscale CLI is not installed" };
}
