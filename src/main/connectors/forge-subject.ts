import { parseMergeRequestRef, parsePullRequestRef } from "../../shared/bot-items";

export interface ForgeSubject {
  provider: "github" | "gitlab";
  instanceId: string;
  host: string;
  webBaseUrl: string;
  apiBaseUrl: string;
  repositoryPath: string;
  number: number;
  url: string;
  subjectKey: string;
}

/** Validate the authority before URL can reinterpret userinfo, backslashes or an option as a host. */
function httpsUrl(raw: string): URL | undefined {
  const authority = /^https:\/\/([^/?#]+)/iu.exec(raw)?.[1];
  if (!authority || /[@%\\\s\x00-\x1f\x7f]/u.test(authority) || authority.endsWith(":")) return;
  if (raw.includes("\\") || /\/(?:\.|%2e){1,2}(?:[/?#]|$)/iu.test(raw)) return;
  try {
    const url = new URL(raw);
    if (url.port === "0" || url.hostname.length > 253 || !url.hostname.split(".").every(
      (part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(part),
    )) return;
    return url;
  } catch {
    return;
  }
}

/** A known instance can be supplied as an authority or as a complete HTTPS installation root. */
export function forgeInstanceId(value: string): string | undefined {
  const url = httpsUrl(value.includes("://") ? value : `https://${value}`);
  if (!url || url.search || url.hash) return;
  const path = url.pathname.replace(/\/+$/u, "");
  return /^(?:\/[\w.-]+)*$/u.test(path) ? url.origin + path : undefined;
}

function gitLabBase(url: URL, project: string, knownInstances: readonly string[]): string {
  // A group and an installation prefix are indistinguishable in an MR URL. Prefer the longest
  // configured base on this exact origin, always leaving at least namespace/project.
  const full = `${url.origin}/${project}`;
  let base: string | undefined;
  for (const entry of knownInstances) {
    const candidate = forgeInstanceId(entry);
    if (!candidate || !full.startsWith(`${candidate}/`) || candidate.length <= (base?.length ?? url.origin.length)) continue;
    if (full.slice(candidate.length + 1).includes("/")) base = candidate;
  }
  if (base) return base;
  // The conventional relative URL root on a previously unseen self-managed instance.
  if (url.hostname !== "gitlab.com" && /^gitlab\/[^/]+\//u.test(project)) return `${url.origin}/gitlab`;
  return url.origin;
}

/** Short forms retain the shared parsers' public-forge defaults. Offers only accept explicit URLs. */
export function parseForgeSubject(value: string, knownInstances: readonly string[] = []): ForgeSubject | null {
  const raw = value.trim();
  const link = raw.includes("://") ? raw : parsePullRequestRef(raw)?.url ?? parseMergeRequestRef(raw)?.url;
  const url = link && httpsUrl(link);
  if (!url) return null;
  const canonical = url.origin + url.pathname;
  const ref = parsePullRequestRef(canonical) ?? parseMergeRequestRef(canonical);
  if (!ref?.number) return null;
  const { number } = ref;
  const github = "repo" in ref;
  const provider = github ? "github" : "gitlab";
  const instanceId = github ? url.origin : gitLabBase(url, ref.project, knownInstances);
  const repositoryPath = github ? ref.repo : `${url.origin}/${ref.project}`.slice(instanceId.length + 1);
  const apiBaseUrl = !github ? `${instanceId}/api/v4`
    : url.host === "github.com" || url.hostname.endsWith(".ghe.com") ? `https://api.${url.host}` : `${instanceId}/api/v3`;
  return {
    provider, instanceId, host: url.hostname, webBaseUrl: instanceId, apiBaseUrl, repositoryPath, number,
    url: `${instanceId}/${repositoryPath}/${github ? "pull" : "-/merge_requests"}/${number}`,
    subjectKey: `forge:${provider}:${instanceId}:${repositoryPath}${github ? "#" : "!"}${number}`,
  };
}

/** Keep repeated links in source order so a linkIndex always refers to the same occurrence. */
export function extractForgeLinksFromMessage(text: string, knownInstances: readonly string[] = []): ForgeSubject[] {
  const subjects: ForgeSubject[] = [];
  for (const [raw] of text.matchAll(/https:\/\/[^\s<>"'`()[\]{};,，。；！？、：）】》]+/giu)) {
    const subject = parseForgeSubject(raw.replace(/[.,;:!?]+$/u, ""), knownInstances);
    if (subject) subjects.push(subject);
  }
  return subjects;
}

function withinTwoEdits(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 2) return false;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row.push(Math.min(row[j - 1] + 1, previous[j] + 1, previous[j - 1] + Number(a[i - 1] !== b[j - 1])));
    }
    if (Math.min(...row) > 2) return false;
    previous = row;
  }
  return previous[b.length] <= 2;
}

export function detectLookalikeHost(candidateHost: string, knownHosts: readonly string[]): string | undefined {
  const candidate = forgeInstanceId(candidateHost);
  const host = candidate && new URL(candidate).hostname;
  if (/[^\x00-\x7f]/u.test(candidateHost) || /(?:^|\.)xn--/iu.test(host ?? candidateHost)) {
    return "该主机名包含国际化域名（Punycode），请仔细核对完整地址。";
  }
  if (!host) return;
  const known = knownHosts.map(forgeInstanceId).flatMap((base) => base ? [new URL(base).hostname] : []);
  if (known.includes(host)) return;
  const similar = known.find((other) => withinTwoEdits(host, other));
  if (similar) return `该主机名与已知主机 ${similar} 拼写相近，可能是仿冒域名。`;
}

export function gitLabPatScopes(writeAccess?: boolean): string[] {
  return writeAccess === true ? ["api"] : ["read_api", "read_repository"];
}

export function buildGitLabPatDeepLink(webBaseUrl: string, options: { writeAccess?: boolean; name?: string } = {}): string {
  const base = forgeInstanceId(webBaseUrl);
  if (!base || !/^https:\/\//iu.test(webBaseUrl)) throw new Error("GitLab 实例地址无效。");
  const name = encodeURIComponent(options.name ?? "Moshi Hub");
  return `${base}/-/user_settings/personal_access_tokens?name=${name}&scopes=${gitLabPatScopes(options.writeAccess).join(",")}`;
}
