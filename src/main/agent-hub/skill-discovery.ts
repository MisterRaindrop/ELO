import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { basename, dirname } from "node:path";
import type { HostRecord } from "../../shared/contracts";
import type { DiscoveredSkillCandidate, SkillMarketplaceRecord, SkillUpstreamInfo } from "../../shared/settings/agent-hub-channels";
import type { ManagedSkillRecord, ManagedSkillStore } from "./managed-skill-store";
import { forEachHost } from "./remote-checks";
import { readRemoteCandidates, type RemoteDiscoveryOptions } from "./remote-skill-discovery";
import {
  computeSkillTreeDigest, isManagedSkillSlug, managedSkillLimits, readSkillTree, skillMetadata,
} from "./skill-catalog";
import { hasSkill, internalSkillPath, localOrigins, skipSkillDirectory, type Origin } from "./skill-discovery-sources";
import { skillOriginPath } from "./skill-receipt";

export { pullRemoteSkillTree } from "./remote-skill-discovery";

type ScanOptions = {
  managedSkills?: readonly Pick<ManagedSkillRecord, "slug" | "digest">[];
  excludedSlugs?: ReadonlySet<string>;
};
interface LocalScanOptions extends ScanOptions {
  homeDir?: string;
  hostName?: string;
  marketplaces?: readonly SkillMarketplaceRecord[];
}

function candidate(hostId: string, hostName: string, { head, ...item }: Origin & { head: string; digest: string; files: string[]; excludedSensitiveFiles: string[] }): DiscoveredSkillCandidate | undefined {
  const dir = item.originClient === "agy" && item.version ? basename(dirname(item.originPath)) : basename(item.originPath);
  const slug = dir.toLowerCase().replace(/[^a-z0-9-]+/gu, "-").replace(/^-+/u, "").slice(0, 64);
  if (skipSkillDirectory(dir) || dir === "synced" || internalSkillPath(item.originPath)) return;
  if (!isManagedSkillSlug(slug) || !skillOriginPath.safeParse(item.originPath).success) return;
  return {
    candidateId: `${hostId}:${item.originClient}:${item.originPath}`, hostId, hostName, ...item,
    slug, ...skillMetadata(slug, head), alreadyManaged: false,
  };
}

export function markDiscoveredSkills(candidates: readonly DiscoveredSkillCandidate[], options: ScanOptions) {
  const digests = new Map(options.managedSkills?.map(item => [item.slug, item.digest]));
  const unique = new Map<string, DiscoveredSkillCandidate>();
  const priority = (item: DiscoveredSkillCandidate) =>
    item.originClient.endsWith("-plugin") ? 2 : item.originClient === "agents" ? 0 : 1;
  for (const item of candidates) {
    if (options.excludedSlugs?.has(item.slug)) continue;
    const key = JSON.stringify([item.hostId, item.slug]);
    const previous = unique.get(key);
    if (!previous || priority(item) > priority(previous)) unique.set(key, item);
  }
  return [...unique.values()].map(item => {
    const digest = digests.get(item.slug);
    return { ...item, alreadyManaged: !!digest, differsFromManaged: digest ? digest !== item.digest : undefined };
  });
}

export async function readLocalSkillTree(path: string) {
  const files = await readSkillTree(await realpath(path), managedSkillLimits);
  return { files, digest: computeSkillTreeDigest(files) };
}

export async function readLocalSkillSources(options: LocalScanOptions) {
  const origins = await localOrigins(options.homeDir ?? homedir(), options.marketplaces);
  const unique = new Map<string, Origin>();
  for (const item of origins) {
    if (!await hasSkill(item.originPath)) continue;
    const path = await realpath(item.originPath).catch(() => undefined);
    if (path && !internalSkillPath(path) && !unique.has(path)) unique.set(path, item);
  }
  const results = new Map<string, DiscoveredSkillCandidate>();
  // Preserve source precedence even when a lower-priority tree finishes hashing first.
  await forEachHost([...unique], async ([path, origin]) => {
    try {
      const excluded: string[] = [];
      const files = await readSkillTree(path, managedSkillLimits, excluded);
      const item = candidate("local", options.hostName ?? hostname(), {
        ...origin, files: Object.keys(files).sort(), excludedSensitiveFiles: excluded.sort(), head: Buffer.from(files["SKILL.md"]).toString(), digest: computeSkillTreeDigest(files),
      });
      if (item) results.set(path, item);
    } catch { /* Unsafe or transient trees are not candidates. */ }
  });
  return [...unique.keys()].flatMap(path => results.get(path) ?? []);
}

export async function scanLocalSkills(options: LocalScanOptions = {}): Promise<DiscoveredSkillCandidate[]> {
  return markDiscoveredSkills(await readLocalSkillSources(options), options)
    .sort((a, b) => a.candidateId.localeCompare(b.candidateId));
}

// Keep distinct physical sources for upstream checks: a distributed copy can have the same
// slug as its upstream on the same host. Only the public discovery result collapses those.
export async function readRemoteSkillSources(host: HostRecord, options: RemoteDiscoveryOptions) {
  const rows = await readRemoteCandidates(host, options).catch(() => []);
  const results: DiscoveredSkillCandidate[] = [];
  for (const row of rows) {
    const item = candidate(host.id, host.displayName, row);
    if (item) results.push(item);
  }
  return results;
}

export async function scanRemoteSkills(host: HostRecord, options: RemoteDiscoveryOptions & ScanOptions) {
  return markDiscoveredSkills(await readRemoteSkillSources(host, options), options);
}

export function candidateUpstream(item: DiscoveredSkillCandidate): SkillUpstreamInfo {
  const { hostId, hostName, originClient, originPath, marketplace, pluginId, version, gitCommitSha, lockSource } = item;
  return { originHostId: hostId, originHostName: hostName, originClient, originPath, marketplace, pluginId, version, gitCommitSha, lockSource };
}

export function findUpstream(record: ManagedSkillRecord, candidates: readonly DiscoveredSkillCandidate[]) {
  const source = record.upstream;
  const matches = candidates.filter(item => item.hostId === source.originHostId &&
    item.originClient === source.originClient && item.pluginId === source.pluginId && item.marketplace === source.marketplace);
  if (source.pluginId && source.marketplace && source.originClient.endsWith("-plugin")) {
    return matches.filter(item => basename(item.originPath) === basename(source.originPath))
      .sort((a, b) => (b.version ?? "").localeCompare(a.version ?? "", "en", { numeric: true }))[0];
  }
  return matches.find(item => item.originPath === source.originPath);
}

interface CheckOptions extends LocalScanOptions {
  refreshMarketplaces?: boolean;
  pathEnv?: string;
  remoteCandidates?: readonly DiscoveredSkillCandidate[];
}

export async function checkManagedSkillUpdates(store: ManagedSkillStore, options: CheckOptions = {}) {
  if (options.refreshMarketplaces) {
    // Direct argv execution. Missing CLI, offline and timed-out refreshes all fall back to local indexes.
    await new Promise<void>(resolve => {
      execFile("claude", ["plugin", "marketplace", "update"], {
        env: { ...process.env, HOME: options.homeDir ?? homedir(), PATH: options.pathEnv ?? process.env.PATH },
        timeout: 20_000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024,
      }, () => resolve()).stdin?.end();
    });
  }
  const local = await readLocalSkillSources(options);
  const candidates = [...local, ...options.remoteCandidates ?? []];
  for (const record of store.list()) {
    const upstream = record.upstream;
    const latest = findUpstream(record, candidates);
    const digest = latest?.digest;
    if (!digest) continue; // Unreachable is not evidence that a previous update disappeared.
    const changed = digest !== record.digest || (upstream.originClient.endsWith("-plugin") && (
      (!!latest?.version && latest.version !== upstream.version) ||
      (!!latest?.gitCommitSha && latest.gitCommitSha !== upstream.gitCommitSha)
    ));
    const patch = {
      upstreamUpdateAvailable: changed, latestUpstreamVersion: changed ? latest?.version : undefined,
      latestUpstreamDigest: changed ? digest : undefined,
    };
    if (upstream.upstreamUpdateAvailable !== patch.upstreamUpdateAvailable ||
        upstream.latestUpstreamVersion !== patch.latestUpstreamVersion || upstream.latestUpstreamDigest !== patch.latestUpstreamDigest) {
      await store.updateUpstreamStatus(record.slug, patch, record.updatedAt);
    }
  }
  return markDiscoveredSkills(local, options).sort((a, b) => a.candidateId.localeCompare(b.candidateId));
}
