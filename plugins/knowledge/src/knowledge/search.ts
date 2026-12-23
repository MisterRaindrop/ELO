// The knowledge repository is small enough for in-memory substring search.
import type { EntryKind, KnowledgeEntry } from "./entries";

export interface KnowledgeSearchHit {
  id: string;
  kind: EntryKind;
  title: string;
  path: string;
  tags: string[];
  keywords?: string[];
  project?: string;
  updated: number;
  score: number;
  snippet: string;
  isPending?: boolean;
  pendingId?: string;
  pendingAction?: "create" | "update";
  targetId?: string;
}

export function normalizeSearchText(text: string): string {
  return text.normalize("NFKC").toLowerCase();
}

export function queryTerms(query: string): string[] {
  return [...new Set(normalizeSearchText(query).split(/[\s,、;]+/).filter(Boolean))].slice(0, 12);
}

function countOccurrences(haystack: string, needle: string, cap = 5): number {
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index >= 0 && count < cap) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

export function makeSnippet(text: string, terms: string[], radius = 80): string {
  const normalized = normalizeSearchText(text);
  let at = -1;
  for (const term of terms) {
    const found = normalized.indexOf(term);
    if (found >= 0 && (at < 0 || found < at)) at = found;
  }
  const flat = (from: number, to: number) => text.slice(from, to).replace(/\s+/g, " ").trim();
  if (at < 0) return flat(0, radius * 2);
  // NFKC can expand a character (for example, a ligature). Map the match back for slicing.
  if (normalized.length !== text.length) {
    let low = 0;
    let high = text.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (normalizeSearchText(text.slice(0, mid + 1)).length > at) high = mid;
      else low = mid + 1;
    }
    at = low;
  }
  const start = Math.max(0, at - radius);
  const end = Math.min(text.length, at + radius);
  return `${start > 0 ? "…" : ""}${flat(start, end)}${end < text.length ? "…" : ""}`;
}

function* hanBigrams(text: string): Generator<string> {
  for (const [run] of text.matchAll(/\p{Script=Han}{2,}/gu)) {
    let previous = "";
    for (const char of run) {
      if (previous) yield previous + char;
      previous = char;
    }
  }
}

function hasKeyword(query: string, keyword: string): boolean {
  if (Array.from(keyword).length < 2) return false;
  if (/\p{Script=Han}/u.test(keyword)) return query.includes(keyword);
  // An ASCII alias matches on a word boundary even when surrounded by Chinese characters.
  for (let at = query.indexOf(keyword); at >= 0; at = query.indexOf(keyword, at + 1)) {
    if (!/[a-z0-9_]/.test(query[at - 1] ?? "") && !/[a-z0-9_]/.test(query[at + keyword.length] ?? "")) return true;
  }
  return false;
}

export function searchEntries(
  entries: KnowledgeEntry[],
  query: string,
  options: { project?: string; limit?: number } = {},
): KnowledgeSearchHit[] {
  const terms = queryTerms(query);
  if (terms.length === 0) return [];
  const project = options.project && normalizeSearchText(options.project);
  const normalizedQuery = normalizeSearchText(query);
  const grams = new Set(hanBigrams(normalizedQuery));
  const words = [...new Set(normalizedQuery.match(/[a-z0-9]+(?:[_.\/-]+[a-z0-9]+)*/g) ?? [])].filter((word) => word.length >= 2);
  const strict: KnowledgeSearchHit[] = [];
  const fallback: KnowledgeSearchHit[] = [];

  for (const entry of entries) {
    if (project && normalizeSearchText(entry.project ?? "") !== project) continue;
    const title = normalizeSearchText(entry.title);
    const tags = entry.tags.map(normalizeSearchText);
    const keywords = (entry.keywords ?? []).map(normalizeSearchText).filter(Boolean);
    const extra = normalizeSearchText(`${entry.name ?? ""} ${entry.description ?? ""} ${entry.project ?? ""} ${entry.id}`);
    const body = normalizeSearchText(entry.body);
    const weight = (term: string) =>
      (title.includes(term) ? 6 : 0) +
      (keywords.some((keyword) => keyword.includes(term)) ? 5 : 0) +
      (tags.some((tag) => tag.includes(term)) ? 4 : 0) +
      (extra.includes(term) ? 2 : 0) +
      countOccurrences(body, term);
    const hit = (score: number, matched: string[]): KnowledgeSearchHit => ({
      id: entry.id, kind: entry.kind, title: entry.title, path: entry.path, tags: entry.tags,
      keywords: entry.keywords, project: entry.project, updated: entry.updated, score,
      snippet: makeSnippet(entry.body, matched),
    });
    const scores = terms.map(weight);
    if (scores.every((score) => score > 0)) {
      strict.push(hit(scores.reduce((sum, score) => sum + score, 0), terms));
      continue;
    }
    if (strict.length > 0) continue;

    const direct = terms.filter((_term, i) => scores[i] > 0);
    const reverse = keywords.filter((keyword) => hasKeyword(normalizedQuery, keyword));
    const wordMatches = words.filter((word) => weight(word) > 0);
    const gramMatches = new Set<string>();
    if (grams.size) {
      for (const field of [title, ...tags, ...keywords, body]) {
        for (const gram of hanBigrams(field)) {
          if (grams.has(gram)) gramMatches.add(gram);
          if (gramMatches.size === grams.size) break;
        }
        if (gramMatches.size === grams.size) break;
      }
    }
    if (direct.length === 0 && reverse.length === 0 && wordMatches.length === 0 &&
        (gramMatches.size === 0 || gramMatches.size < Math.min(2, grams.size))) continue;

    const directScore = scores.reduce((sum, score) => sum + score, 0) * direct.length / terms.length;
    const wordScore = words.length ? wordMatches.reduce((sum, word) => sum + weight(word), 0) * wordMatches.length / words.length : 0;
    const gramScore = grams.size ? 8 * gramMatches.size / grams.size : 0;
    const score = Math.max(directScore, wordScore) + gramScore + Math.min(3, reverse.length) * 5;
    fallback.push(hit(score, [...new Set([...direct, ...reverse, ...wordMatches, ...gramMatches])]));
  }

  const hits = strict.length ? strict : fallback;
  hits.sort((left, right) => right.score - left.score || right.updated - left.updated);
  return hits.slice(0, Math.max(1, Math.floor(options.limit ?? 20)));
}

/** Character-bigram Jaccard similarity, for "is this the same topic" checks on short titles. */
export function titleSimilarity(left: string, right: string): number {
  const grams = (text: string) => {
    const clean = normalizeSearchText(text).replace(/[\s\p{P}]+/gu, "");
    const set = new Set<string>();
    for (let index = 0; index < clean.length - 1; index += 1) set.add(clean.slice(index, index + 2));
    if (clean.length === 1) set.add(clean);
    return set;
  };
  const a = grams(left);
  const b = grams(right);
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const gram of a) if (b.has(gram)) shared += 1;
  return shared / (a.size + b.size - shared);
}
