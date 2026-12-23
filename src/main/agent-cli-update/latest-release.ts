import { getMainHttpClient, type MainHttpClient } from "../network/http-client";
import { normalizeCursorVersion, normalizeReleaseVersion } from "./agent-cli-update-registry";
import type { AgentCliReleaseSource, LatestReleaseProvider, LatestReleaseResult } from "./types";

const TTL_MS = 60 * 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
const CLAUDE_LATEST_URL =
  "https://storage.googleapis.com/claude-code-dist-86c565f3-f756-42ad-8dfa-d59b1c096819/claude-code-releases/latest";
const ACP_REGISTRY_URL = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";

type LatestOptions = Parameters<LatestReleaseProvider["getLatest"]>[1];

interface CacheResult<T> {
  value: T | null;
  stale: boolean;
}

interface CacheEntry<T> {
  value: T | null;
  freshUntil: number;
  failedUntil: number;
  pending?: Promise<CacheResult<T>>;
}

function cacheEntry<T>(): CacheEntry<T> {
  return { value: null, freshUntil: 0, failedUntil: 0 };
}

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
}

export interface LatestReleaseOptions {
  fetchFn?: MainHttpClient["fetch"];
  now?: () => number;
}

export class LatestReleaseService implements LatestReleaseProvider {
  private readonly fetchFn: MainHttpClient["fetch"];
  private readonly now: () => number;
  private readonly releases = new Map<string, CacheEntry<string>>();
  private readonly acpRegistry = cacheEntry<ReadonlyMap<string, string>>();
  private readonly acpLastKnown = new Map<string, string>();
  private proxyGeneration = 0;

  constructor(options: LatestReleaseOptions = {}) {
    this.fetchFn = options.fetchFn ?? ((url, init) => getMainHttpClient().fetch(url, init));
    this.now = options.now ?? Date.now;
  }

  async getLatest(source: AgentCliReleaseSource, options?: LatestOptions): Promise<LatestReleaseResult> {
    if (source.kind === "acp-registry") {
      const result = await this.getCached(this.acpRegistry, () => this.fetchAcpRegistry(), options);
      const version = result.value?.get(source.id);
      return version
        ? { version, stale: result.stale }
        : { version: this.acpLastKnown.get(source.id) ?? null, stale: true };
    }

    const key = this.releaseKey(source);
    let entry = this.releases.get(key);
    if (!entry) {
      entry = cacheEntry();
      this.releases.set(key, entry);
    }
    const result = await this.getCached(entry, () => this.fetchVersion(source), options);
    return { version: result.value, stale: result.stale };
  }

  onProxyChanged(): void {
    this.proxyGeneration++;
    for (const entry of this.releases.values()) entry.failedUntil = 0;
    this.acpRegistry.failedUntil = 0;
  }

  private getCached<T>(
    entry: CacheEntry<T>,
    load: () => Promise<T>,
    options: LatestOptions,
  ): Promise<CacheResult<T>> {
    if (options?.bypassCooldown) entry.failedUntil = 0;
    if (entry.pending) return entry.pending;
    const now = this.now();
    if (entry.value !== null && now < entry.freshUntil) {
      return Promise.resolve({ value: entry.value, stale: false });
    }
    if (now < entry.failedUntil) return Promise.resolve({ value: entry.value, stale: true });

    const proxyGeneration = this.proxyGeneration;
    entry.pending = load()
      .then((value) => {
        entry.value = value;
        entry.freshUntil = this.now() + TTL_MS;
        entry.failedUntil = 0;
        return { value, stale: false };
      })
      .catch(() => {
        // A request using the previous proxy must not cool down the new route.
        if (proxyGeneration === this.proxyGeneration) entry.failedUntil = this.now() + TTL_MS;
        return { value: entry.value, stale: true };
      })
      .finally(() => { entry.pending = undefined; });
    return entry.pending;
  }

  private releaseKey(source: Exclude<AgentCliReleaseSource, { kind: "acp-registry" }>): string {
    switch (source.kind) {
      case "claude": return "claude";
      case "npm": return JSON.stringify(["npm", source.package]);
      case "github": return JSON.stringify(["github", source.repo, source.tagPrefix]);
    }
  }

  private async request(url: string, headers?: RequestInit["headers"]): Promise<Response> {
    const response = await this.fetchFn(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), headers });
    if (!response.ok) throw new Error(`Release lookup failed with HTTP ${response.status}`);
    return response;
  }

  private async fetchVersion(source: Exclude<AgentCliReleaseSource, { kind: "acp-registry" }>): Promise<string> {
    let value: unknown;
    switch (source.kind) {
      case "claude": {
        const response = await this.request(CLAUDE_LATEST_URL);
        value = await response.text();
        break;
      }
      case "npm": {
        const response = await this.request(`https://registry.npmjs.org/${encodeURIComponent(source.package)}/latest`);
        value = field(await response.json(), "version");
        break;
      }
      case "github": {
        const response = await this.request(`https://api.github.com/repos/${source.repo}/releases/latest`, {
          Accept: "application/vnd.github+json",
        });
        const tag = field(await response.json(), "tag_name");
        if (typeof tag !== "string" || !tag.startsWith(source.tagPrefix)) {
          throw new Error("Unexpected GitHub release tag");
        }
        value = tag.slice(source.tagPrefix.length);
        break;
      }
    }
    const version = normalizeReleaseVersion(value);
    if (version === null) throw new Error("Invalid release version");
    return version;
  }

  private async fetchAcpRegistry(): Promise<ReadonlyMap<string, string>> {
    const response = await this.request(ACP_REGISTRY_URL);
    const agents = field(await response.json(), "agents");
    if (!Array.isArray(agents)) throw new Error("Invalid ACP registry");
    const versions = new Map<string, string>();
    for (const agent of agents) {
      const id = field(agent, "id");
      const value = field(agent, "version");
      if (typeof id !== "string" || typeof value !== "string") continue;
      // ACP publishes Cursor's padded date as its release version.
      const version = id === "cursor" ? normalizeCursorVersion(value) : normalizeReleaseVersion(value);
      if (version !== null) {
        versions.set(id, version);
        this.acpLastKnown.set(id, version);
      }
    }
    return versions;
  }
}
