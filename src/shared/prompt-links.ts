export const PROMPT_LINK_MAX_CHARS = 8_000;
export const ALLOWED_FORGE_HOSTS = ["github.com", "gitlab.com", "bitbucket.org", "codeberg.org"] as const;

export interface PromptLinkDraft {
  kind: "new" | "thread";
  prompt?: string;
  repo?: string;
  pr?: string;
  provider?: string;
  model?: string;
  environmentId?: string;
  threadId?: string;
  hadInvisibleChars: boolean;
  strippedCharCount: number;
  warnings: string[];
}

type DraftKind = Pick<PromptLinkDraft, "kind" | "environmentId" | "threadId">;
const draftFields = ["prompt", "repo", "pr", "provider", "model"] as const;
type DraftFields = Pick<PromptLinkDraft, (typeof draftFields)[number]>;

type ParseResult = { ok: true; draft: PromptLinkDraft } | { ok: false; error: string };

const INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u{E0000}-\u{E007F}]/gu;
// Match their UTF-8 escapes before URL parsing can normalize a hostname or path.
const ENCODED_INVISIBLE = /%e2%80%(?:8[b-f]|a[a-e])|%e2%81%a[0-9a-f]|%ef%bb%bf|%f3%a0%8[01]%[89ab][0-9a-f]/giu;
const REPO_PART = /^[A-Za-z0-9_.-]+$/u;
const PR_NUMBER = /^0*[1-9]\d*$/u;

function linkUrl(value: string): URL | undefined {
  if (!/^(?:elo|https?):\/\//iu.test(value)) return undefined;
  try {
    const url = new URL(value);
    if (url.username || url.password || (url.protocol === "elo:" && url.port)) return undefined;
    return url;
  } catch {
    return undefined;
  }
}

function validId(value: string): boolean {
  return value.trim().length > 0 && !/[\p{Cc}]/u.test(value) && value !== "." && value !== "..";
}

function readRoute(url: URL): DraftKind | undefined {
  const parts = url.pathname.replace(/\/$/u, "").split("/").slice(1);
  if (url.protocol === "elo:") parts.unshift(url.hostname.toLowerCase());
  if (parts.length === 1 && parts[0] === "new") return { kind: "new" };
  if (parts.length !== 3 || parts[0] !== "threads") return undefined;

  try {
    const environmentId = decodeURIComponent(parts[1]);
    const threadId = decodeURIComponent(parts[2]);
    if (validId(environmentId) && validId(threadId)) return { kind: "thread", environmentId, threadId };
  } catch {
    return undefined;
  }
  return undefined;
}

function validRepoPath(parts: string[]): boolean {
  return parts.length >= 2 && parts.every((part) => REPO_PART.test(part) && part !== "." && part !== "..");
}

function validForgeReference(raw: string, kind: "repo" | "pr", allowedHosts: Set<string>): boolean {
  if (!raw.includes("://")) {
    const parts = raw.split("/");
    if (kind === "repo") return parts.length === 2 && validRepoPath(parts);
    return parts.length === 3 && validRepoPath(parts.slice(0, 2)) && PR_NUMBER.test(parts[2]);
  }

  const url = linkUrl(raw);
  if (!url || url.protocol === "elo:" || !allowedHosts.has(url.host)) return false;
  let parts: string[];
  try {
    parts = url.pathname.replace(/\/$/u, "").slice(1).split("/").map(decodeURIComponent);
  } catch {
    return false;
  }
  if (kind === "pr") {
    if (!PR_NUMBER.test(parts.pop() ?? "")) return false;
    const marker = parts.pop();
    if (marker === "merge_requests" && parts.at(-1) === "-") {
      parts.pop();
    } else if (marker !== "pull" && marker !== "pulls" && marker !== "pull-requests") {
      return false;
    }
  }
  if (["github.com", "bitbucket.org", "codeberg.org"].includes(url.hostname) && parts.length !== 2) return false;
  return validRepoPath(parts);
}

export function parsePromptLink(
  rawUrl: string,
  options?: { extraAllowedHosts?: string[] },
): ParseResult {
  let strippedCharCount = 0;
  const strip = (value: string) => value.replace(INVISIBLE, () => {
    strippedCharCount += 1;
    return "";
  });
  const stripEscapes = (value: string) => value.replace(ENCODED_INVISIBLE, () => {
    strippedCharCount += 1;
    return "";
  });

  const url = linkUrl(stripEscapes(strip(rawUrl)).trim());
  if (!url) return { ok: false, error: "Expected an elo://, http://, or https:// prompt link." };
  const route = readRoute(url);
  if (!route) return { ok: false, error: "Expected /new or /threads/<environment>/<thread>." };

  const fields: DraftFields = {};
  let ignoredUnsafeParameter = false;
  for (const [rawKey, rawValue] of url.searchParams) {
    const key = strip(rawKey);
    const value = strip(rawValue);
    if (/^(?:autosend|yolo)$/iu.test(key)) ignoredUnsafeParameter = true;
    const field = draftFields.find((field) => field === key);
    if (field && fields[field] === undefined) {
      fields[field] = field === "repo" || field === "pr" ? stripEscapes(value) : value;
    }
  }

  if ((fields.prompt?.length ?? 0) > PROMPT_LINK_MAX_CHARS) {
    return { ok: false, error: "Prompt exceeds 8,000 characters." };
  }
  if (!fields.prompt?.trim() && !fields.pr) {
    return { ok: false, error: "Provide a prompt or a pull request." };
  }
  const allowedHosts = new Set([
    ...ALLOWED_FORGE_HOSTS,
    ...(options?.extraAllowedHosts ?? []).map((host) => host.trim().toLowerCase()),
  ]);
  for (const field of ["repo", "pr"] as const) {
    const reference = fields[field];
    if (reference !== undefined && !validForgeReference(reference, field, allowedHosts)) {
      return {
        ok: false,
        error: field === "repo"
          ? "Use an owner/name repository or a repository URL on an allowed forge host."
          : "Use an owner/name/number pull request or a pull request URL on an allowed forge host.",
      };
    }
  }

  const warnings: string[] = [];
  if (strippedCharCount > 0) {
    const noun = strippedCharCount === 1 ? "character" : "characters";
    warnings.push(`Removed ${strippedCharCount} invisible Unicode ${noun}. Review the draft before sending.`);
  }
  if (ignoredUnsafeParameter) warnings.push("Ignored autoSend or yolo. Prompt links only prefill drafts.");
  return {
    ok: true,
    draft: { ...route, ...fields, hadInvisibleChars: strippedCharCount > 0, strippedCharCount, warnings },
  };
}

export function buildPromptLink(
  input: DraftFields & Partial<DraftKind> & { baseUrl?: string },
): string {
  let route = "new";
  if (input.kind === "thread") {
    const { environmentId, threadId } = input;
    if (!environmentId || !threadId || !validId(environmentId) || !validId(threadId)) {
      throw new Error("A thread prompt link requires valid environment and thread IDs.");
    }
    route = `threads/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`;
  }
  let base = "elo://";
  if (input.baseUrl !== undefined) {
    const url = linkUrl(input.baseUrl);
    if (!url) throw new Error("Expected an elo://, http://, or https:// prompt link base URL.");
    if (url.protocol !== "elo:") base = `${url.origin}/`;
  }
  const query = new URLSearchParams();
  for (const field of draftFields) {
    const value = input[field];
    if (value !== undefined) query.set(field, value);
  }
  return `${base}${route}${query.size ? `?${query}` : ""}`;
}
