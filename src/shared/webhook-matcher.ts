// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// A Bot webhook's filters ("Only when"): clauses on the call's body and headers, a text the body must
// contain, and a subject. Moshi runs them on each call as it arrives, and says in words which clause
// a call it ignored did not meet.

export const WEBHOOK_FILTER_LIMITS = {
  maxWhere: 8,
  maxValues: 10,
  maxPick: 12,
  maxPathLength: 200,
  maxValueLength: 200,
  maxSubjectLength: 256,
} as const;

/** A parsed body past these is refused before it is matched or kept: JSON.stringify recurses. */
export const WEBHOOK_BODY_LIMITS = { maxDepth: 128, maxNodes: 100_000 } as const;

/** `in` takes up to maxValues values; `=`, `!=` and `contains` one; `exists` and `!exists` none. */
export const WEBHOOK_WHERE_OPS = ["=", "!=", "in", "contains", "exists", "!exists"] as const;
export type WebhookWhereOp = (typeof WEBHOOK_WHERE_OPS)[number];

/** One clause, `path op values`. Clauses are ANDed; there is no OR. */
export type WebhookWhere = { path: string; op: WebhookWhereOp; values?: string[] };

export type WebhookFilters = {
  where?: WebhookWhere[];
  /** Case-insensitive, in the body's text; a JSON or form body is read as its JSON. */
  textContains?: string;
  /** Fields quoted to the Bot, in this order; without any, the whole body is. */
  pick?: string[];
  /** Where each call's subject is (shown in recent calls, and what `subject` compares). */
  subjectFrom?: string;
  /** A fixed value the subject must equal. */
  subject?: string;
};

/**
 * What filters read: a call with the hook's own secret scrubbed, header names in lower case. The body
 * is parsed JSON, a form as an object whose repeated keys are arrays, or any other body as its text.
 */
export type WebhookCallView = { headers: Readonly<Record<string, string>>; body: unknown };

type Step = string | number;

const SEGMENT = /^([^.[\]\s]+)((?:\[\d{1,6}\])*)$/u;
// Refused when a filter is saved, so no path reaches into what an object inherits.
const FORBIDDEN_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);
const ROOTS = new Set(["body", "headers"]);

// "body.data.items[0].id": dot-separated keys, [n] for an array item.
function pathSteps(path: string): Step[] | null {
  if (path.length === 0 || path.length > WEBHOOK_FILTER_LIMITS.maxPathLength) return null;
  const steps: Step[] = [];
  for (const part of path.split(".")) {
    const match = SEGMENT.exec(part);
    const key = match?.[1];
    if (key === undefined || FORBIDDEN_SEGMENTS.has(key)) return null;
    // Header names match in any case, as in HTTP.
    steps.push(steps.length === 1 && steps[0] === "headers" ? key.toLowerCase() : key);
    for (const [, index] of match?.[2]?.matchAll(/\[(\d+)\]/gu) ?? []) steps.push(Number(index));
  }
  return typeof steps[0] === "string" && ROOTS.has(steps[0]) ? steps : null;
}

function valueAt(call: WebhookCallView, path: string): unknown {
  const steps = pathSteps(path);
  let value: unknown = steps ? call : undefined;
  for (const step of steps ?? []) {
    if (typeof step === "number") value = Array.isArray(value) ? value[step] : undefined;
    else value = typeof value === "object" && value !== null && !Array.isArray(value)
      // Own properties only.
      ? Object.getOwnPropertyDescriptor(value, step)?.value
      : undefined;
  }
  return value;
}

// Past 2^53 a JSON number may have lost digits, so two different ids could read as one.
const isExactNumber = (value: number): boolean => Math.abs(value) <= Number.MAX_SAFE_INTEGER;

function scalarText(value: unknown): string | null {
  if (typeof value === "number") return isExactNumber(value) ? String(value) : null;
  return typeof value === "string" || typeof value === "boolean" ? String(value) : null;
}

const NUMBER = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/u;

// Strings compare exactly. Only a JSON number compares as a number, so 3 = "3.0" but "0042" != "42".
function equalsValue(item: unknown, expected: string): boolean {
  if (typeof item !== "number") return scalarText(item) === expected;
  const value = NUMBER.test(expected) ? Number(expected) : Number.NaN;
  return isExactNumber(item) && isExactNumber(value) && item === value;
}

const containsText = (text: string | null, needle: string): boolean => text !== null && text.toLowerCase().includes(needle.toLowerCase());

// Missing and null match only != and !exists. An array matches when any of its items does.
function whereMatches({ path, op, values = [] }: WebhookWhere, call: WebhookCallView): boolean {
  const value = valueAt(call, path);
  const present = value !== undefined && value !== null;
  const items: unknown[] = Array.isArray(value) ? value : [value];
  const equal = (): boolean => present && values.some((expected) => items.some((item) => equalsValue(item, expected)));
  switch (op) {
    case "exists": return present;
    case "!exists": return !present;
    case "=":
    case "in": return equal();
    case "!=": return !equal();
    case "contains": return present && values.some((needle) => items.some((item) => containsText(scalarText(item), needle)));
  }
}

/** The call's subject: the scalar at subjectFrom, or none. */
export function webhookCallSubject(filters: Pick<WebhookFilters, "subjectFrom">, call: WebhookCallView): string | undefined {
  const text = filters.subjectFrom === undefined ? null : scalarText(valueAt(call, filters.subjectFrom));
  return text && text.length <= WEBHOOK_FILTER_LIMITS.maxSubjectLength ? text : undefined;
}

/** Whether a parsed body is within WEBHOOK_BODY_LIMITS, walked without recursion. */
export function webhookBodyFits(body: unknown): boolean {
  const { maxDepth, maxNodes } = WEBHOOK_BODY_LIMITS;
  const containers: Array<{ value: object; depth: number }> = [];
  const push = (value: unknown, depth: number): void => {
    if (typeof value === "object" && value !== null) containers.push({ value, depth });
  };
  push(body, 1);
  let nodes = 1;
  for (let next = containers.pop(); next; next = containers.pop()) {
    const children = Object.values(next.value);
    nodes += children.length;
    if (next.depth > maxDepth || nodes > maxNodes) return false;
    for (const child of children) push(child, next.depth + 1);
  }
  return true;
}

// contains= reads a JSON or form body as its JSON; one past the limits is never serialized.
function bodyText(body: unknown): string | null {
  if (typeof body === "string") return body;
  return webhookBodyFits(body) ? (JSON.stringify(body) ?? "") : null;
}

/** Whether a call passes the filters. Run on the whole scrubbed body, before any of it is cut for keeping. */
export function matchesWebhookCall(filters: WebhookFilters, call: WebhookCallView): boolean {
  return webhookFilterMiss(filters, call) === null;
}

function shown(value: unknown): string {
  if (value === undefined || value === null) return "没有这个字段";
  const text = scalarText(value);
  if (text !== null) return `“${text.length > 60 ? `${text.slice(0, 60)}…` : text}”`;
  return Array.isArray(value) ? "一个列表" : "一个对象";
}

function clauseText({ path, op, values = [] }: WebhookWhere): string {
  return op === "exists" || op === "!exists" ? `${path} ${op}` : `${path} ${op} ${values.map((value) => `“${value}”`).join("、")}`;
}

/** Why a call did not pass the filters, in words for its line in recent calls; null when it passes. */
export function webhookFilterMiss(filters: WebhookFilters, call: WebhookCallView): string | null {
  for (const clause of filters.where ?? []) {
    if (!whereMatches(clause, call)) return `不满足 ${clauseText(clause)}（实际：${shown(valueAt(call, clause.path))}）`;
  }
  if (filters.textContains && !containsText(bodyText(call.body), filters.textContains)) return `内容里没有“${filters.textContains}”`;
  if (filters.subject) {
    const subject = webhookCallSubject(filters, call);
    // In any case, as subject= matches for every trigger.
    if (filters.subject.toLowerCase() !== subject?.toLowerCase()) return `主题不是“${filters.subject}”（实际：${subject ? `“${subject}”` : "没有主题"}）`;
  }
  return null;
}

/** The picked fields the call has, in the filters' order. */
export function webhookPicks(filters: Pick<WebhookFilters, "pick">, call: WebhookCallView): Array<{ path: string; value: unknown }> {
  return (filters.pick ?? []).flatMap((path) => {
    const value = valueAt(call, path);
    return value === undefined ? [] : [{ path, value }];
  });
}

function arityProblem({ path, op, values = [] }: WebhookWhere): string | null {
  const [least, most, words] = op === "in"
    ? [1, WEBHOOK_FILTER_LIMITS.maxValues, `1 到 ${WEBHOOK_FILTER_LIMITS.maxValues} 个值`]
    : op === "exists" || op === "!exists" ? [0, 0, "不带值"] : [1, 1, "一个值"];
  return values.length < least || values.length > most ? `“${path} ${op}” 要${words}。` : null;
}

/** Why the filters can't be saved, in plain words; null when they can. */
export function webhookFiltersProblem(filters: WebhookFilters): string | null {
  const { maxWhere, maxPick, maxValueLength } = WEBHOOK_FILTER_LIMITS;
  const where = filters.where ?? [];
  const pick = filters.pick ?? [];
  if (where.length > maxWhere || pick.length > maxPick) return `一个 Webhook 最多 ${maxWhere} 条条件、${maxPick} 个摘取字段。`;
  if (where.some((clause) => !(WEBHOOK_WHERE_OPS as readonly string[]).includes(clause.op))) return `条件只能用 ${WEBHOOK_WHERE_OPS.join("、")}。`;
  const paths = [...where.map(({ path }) => path), ...pick, ...(filters.subjectFrom === undefined ? [] : [filters.subjectFrom])];
  const badPath = paths.find((path) => !pathSteps(path));
  if (badPath !== undefined) return `“${badPath}” 不是有效的路径：从 body 或 headers 开始，用点连接字段，列表项写成 [0]；不能用 __proto__、prototype、constructor。`;
  const arity = where.map(arityProblem).find((problem) => problem !== null);
  if (arity) return arity;
  const texts = [...where.flatMap(({ values = [] }) => values), ...[filters.textContains, filters.subject].filter((text): text is string => text !== undefined)];
  if (texts.some((text) => text.length === 0 || text.length > maxValueLength)) return `每个值、包含的文字和主题要 1 到 ${maxValueLength} 个字符。`;
  if (filters.subject !== undefined && filters.subjectFrom === undefined) return "要按主题筛选，先写主题在哪个字段。";
  return null;
}

/** Filters as the window and the phone send them: only known fields, trimmed; throws a plain message when malformed. */
export function parseWebhookFilters(value: unknown): WebhookFilters {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("筛选条件无效。");
  const record = value as Record<string, unknown>;
  const text = (key: string): string | undefined => typeof record[key] === "string" && (record[key] as string).trim() ? (record[key] as string).trim() : undefined;
  const list = (key: string): string[] | undefined => Array.isArray(record[key]) ? (record[key] as unknown[]).filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "").map((entry) => entry.trim()) : undefined;
  const where = Array.isArray(record.where) ? record.where.map((entry: unknown) => {
    const clause = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
    const values = Array.isArray(clause.values) ? clause.values.filter((item): item is string => typeof item === "string") : undefined;
    return { path: typeof clause.path === "string" ? clause.path.trim() : "", op: clause.op as WebhookWhereOp, ...(values && values.length ? { values } : {}) };
  }) : undefined;
  const filters: WebhookFilters = {
    ...(where && where.length ? { where } : {}),
    ...(text("textContains") ? { textContains: text("textContains") } : {}),
    ...(list("pick")?.length ? { pick: list("pick") } : {}),
    ...(text("subjectFrom") ? { subjectFrom: text("subjectFrom") } : {}),
    ...(text("subject") ? { subject: text("subject") } : {}),
  };
  const problem = webhookFiltersProblem(filters);
  if (problem) throw new Error(problem);
  return filters;
}
