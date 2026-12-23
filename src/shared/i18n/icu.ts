export type IcuParams = Readonly<Record<string, string | number | boolean | null | undefined>>;

type Part =
  | { kind: "text"; value: string }
  | { kind: "pound" }
  | { kind: "argument"; name: string; source: string }
  | {
      kind: "plural" | "select";
      name: string;
      source: string;
      branches: Map<string, Part[]>;
      fallback: Part[];
    };

type ParsedPattern = { parts: Part[]; placeholders: Set<string> } | { error: string };

const IDENTIFIER = /^[\p{L}\p{N}_][\p{L}\p{N}_.-]*$/u;
const EXACT_NUMBER = /^=-?\d+(?:\.\d+)?$/u;
const PLURAL_CATEGORIES = new Set(["zero", "one", "two", "few", "many", "other"]);
const MAX_NESTING = 64;

class Parser {
  readonly placeholders = new Set<string>();
  private readonly pattern: string;
  private position = 0;

  constructor(pattern: string) {
    this.pattern = pattern;
  }

  readMessage(depth = 0, inPlural = false): Part[] {
    const parts: Part[] = [];
    let pendingText = "";
    const flushText = () => {
      if (pendingText) parts.push({ kind: "text", value: pendingText });
      pendingText = "";
    };

    while (this.position < this.pattern.length) {
      const char = this.pattern[this.position];
      if (char === "}") {
        if (depth === 0) this.fail('Unexpected "}"');
        break;
      }
      if (char === "{") {
        flushText();
        parts.push(this.readArgument(depth, inPlural));
      } else if (char === "#" && inPlural) {
        flushText();
        parts.push({ kind: "pound" });
        this.position++;
      } else if (char === "'") {
        pendingText += this.readApostrophe(inPlural);
      } else {
        pendingText += char;
        this.position++;
      }
    }
    flushText();
    return parts;
  }

  private readApostrophe(inPlural: boolean): string {
    const next = this.pattern[++this.position];
    if (next === "'") {
      this.position++;
      return "'";
    }
    // An apostrophe starts a quoted literal when it precedes ICU syntax.
    if (next !== "{" && next !== "}" && !(next === "#" && inPlural)) return "'";

    let literal = "";
    while (this.position < this.pattern.length) {
      const char = this.pattern[this.position++];
      if (char === "'") {
        if (this.pattern[this.position] !== "'") return literal;
        this.position++;
      }
      literal += char;
    }
    return this.fail("Unclosed quoted literal");
  }

  private readArgument(depth: number, inPlural: boolean): Part {
    const start = this.position++;
    const name = this.readToken();
    if (!IDENTIFIER.test(name)) this.fail(`Invalid argument name ${JSON.stringify(name)}`);
    this.placeholders.add(name);

    this.skipWhitespace();
    if (this.pattern[this.position] === "}") {
      this.position++;
      return { kind: "argument", name, source: this.pattern.slice(start, this.position) };
    }

    this.expect(",");
    const kind = this.readToken();
    if (kind !== "select" && kind !== "plural") {
      this.fail(`Unsupported argument type ${JSON.stringify(kind)} for "${name}"`);
    }
    this.expect(",");
    if (depth >= MAX_NESTING) this.fail(`Message nesting exceeds ${MAX_NESTING} levels`);

    const branches = new Map<string, Part[]>();
    this.skipWhitespace();
    while (this.pattern[this.position] !== "}") {
      if (this.position === this.pattern.length) this.fail(`Unclosed ${kind} argument "${name}"`);
      const selector = this.readToken();
      let key = selector;
      if (kind === "plural" && EXACT_NUMBER.test(selector) && Number.isFinite(Number(selector.slice(1)))) {
        key = `=${Number(selector.slice(1))}`;
      } else if (!(kind === "plural" ? PLURAL_CATEGORIES.has(selector) : IDENTIFIER.test(selector))) {
        this.fail(`Invalid ${kind} selector ${JSON.stringify(selector)} for "${name}"`);
      }
      if (branches.has(key)) this.fail(`Duplicate ${kind} selector "${selector}" for "${name}"`);

      this.expect("{");
      branches.set(key, this.readMessage(depth + 1, inPlural || kind === "plural"));
      this.expect("}");
      this.skipWhitespace();
    }
    const fallback = branches.get("other");
    if (!fallback) this.fail(`Missing "other" branch for ${kind} argument "${name}"`);
    this.position++;
    return { kind, name, source: this.pattern.slice(start, this.position), branches, fallback };
  }

  private readToken(): string {
    this.skipWhitespace();
    const start = this.position;
    while (this.position < this.pattern.length && !/[\s{},]/u.test(this.pattern[this.position])) {
      this.position++;
    }
    return this.pattern.slice(start, this.position);
  }

  private skipWhitespace(): void {
    while (this.position < this.pattern.length && /\s/u.test(this.pattern[this.position])) {
      this.position++;
    }
  }

  private expect(char: string): void {
    this.skipWhitespace();
    if (this.pattern[this.position] !== char) this.fail(`Expected "${char}"`);
    this.position++;
  }

  private fail(message: string): never {
    throw new SyntaxError(`${message} at offset ${this.position}`);
  }
}

const parsedPatterns = new Map<string, ParsedPattern>();

function parsePattern(pattern: string): ParsedPattern {
  const cached = parsedPatterns.get(pattern);
  if (cached) return cached;

  let parsed: ParsedPattern;
  try {
    const parser = new Parser(pattern);
    parsed = { parts: parser.readMessage(), placeholders: parser.placeholders };
  } catch (error) {
    parsed = { error: error instanceof Error ? error.message : "Invalid ICU pattern" };
  }
  if (parsedPatterns.size >= 512) parsedPatterns.clear();
  parsedPatterns.set(pattern, parsed);
  return parsed;
}

/** Returns a syntax diagnostic with a character offset, or null for a valid pattern. */
export function validateIcuPattern(pattern: string): string | null {
  const parsed = parsePattern(pattern);
  return "error" in parsed ? parsed.error : null;
}

/** Collects argument names from every branch. Throws a SyntaxError for an invalid pattern. */
export function extractPlaceholders(pattern: string): Set<string> {
  const parsed = parsePattern(pattern);
  if ("error" in parsed) throw new SyntaxError(parsed.error);
  return new Set(parsed.placeholders);
}

const localeFormats = new Map<string, { plural: Intl.PluralRules; number: Intl.NumberFormat }>();

function getLocaleFormats(locale: string) {
  const cached = localeFormats.get(locale);
  if (cached) return cached;

  let resolvedLocale = locale;
  try {
    // Use a deterministic fallback for invalid tags or locales absent from the runtime.
    resolvedLocale = Intl.PluralRules.supportedLocalesOf(locale)[0] ?? "en";
  } catch {
    resolvedLocale = "en";
  }
  const formats = {
    plural: new Intl.PluralRules(resolvedLocale),
    number: new Intl.NumberFormat(resolvedLocale),
  };
  if (localeFormats.size >= 32) localeFormats.clear();
  localeFormats.set(locale, formats);
  return formats;
}

function render(parts: Part[], locale: string, params: IcuParams, count?: number): string {
  let result = "";
  for (const part of parts) {
    if (part.kind === "text") {
      result += part.value;
      continue;
    }
    if (part.kind === "pound") {
      result += count === undefined ? "#" : getLocaleFormats(locale).number.format(count);
      continue;
    }

    const value = Object.hasOwn(params, part.name) ? params[part.name] : undefined;
    if (value == null) {
      result += part.source;
    } else if (part.kind === "argument") {
      result += String(value);
    } else if (part.kind === "select") {
      const branch = part.branches.get(String(value)) ?? part.fallback;
      result += render(branch, locale, params, count);
    } else if (typeof value === "number" && Number.isFinite(value)) {
      const branch = part.branches.get(`=${value}`)
        ?? part.branches.get(getLocaleFormats(locale).plural.select(value))
        ?? part.fallback;
      result += render(branch, locale, params, value);
    } else {
      result += part.source;
    }
  }
  return result;
}

/** Formats a pattern, preserving the original text for invalid syntax or unresolved arguments. */
export function formatIcu(pattern: string, locale: string, params: IcuParams = {}): string {
  const parsed = parsePattern(pattern);
  if ("error" in parsed) return pattern;
  try {
    return render(parsed.parts, locale, params);
  } catch {
    return pattern;
  }
}
