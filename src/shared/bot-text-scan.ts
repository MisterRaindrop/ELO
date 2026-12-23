// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// After src/shared/bots/bot-text-scan.ts: the one place that reads Bot text for risk. Lines that look
// like they hold a secret are left out of what is imported, and what an exported Bot carries is
// flagged (secrets, setup commands that run downloads, hidden characters). A flag is a reason to
// look; no flag never means the text is safe.
import { holdsSecret } from "./secret-policy";

// "password: x", "API key is x", "Authorization: Bearer x": a secret word, then a value. Matched against
// the line with camelCase and snake_case split, so accessToken and DATABASE_PASSWORD read as words.
const SECRET_LINE =
  /\b(passwords?|passwd|passcodes?|pins?|api ?keys?|secrets?|tokens?|private ?keys?|cookies?|credentials?|authorization)\b.*?(:|=|\bis\b)\s*\S|\bbearer\s+\S/iu;
// Shapes keys have even where no word names them (Slack's incoming webhooks carry theirs in the path).
const SECRET_SHAPE =
  /\b(sk-[\w-]{8,}|sk-ant-[\w-]{8,}|xox[abeprs]-[\w-]{8,}|xapp-[\w-]{8,}|gh[oprsu]_[\w]{8,}|github_pat_\w{8,}|glpat-[\w-]{8,}|AKIA[0-9A-Z]{12,}|AIza[\w-]{20,}|tvly-[\w-]{8,}|eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{5,}|hooks\.slack\.com\/services\/[\w/]{8,})/u;
// A credential assigned as in a .env file, a shell or code: an upper-case name ending in KEY, TOKEN,
// SECRET, PASSWORD, PASSWD, PASS or PWD (DB_PASS=…, DEPLOY_KEY: …, export const DEPLOY_KEY = "…").
// This rule only adds to the ones above, which still block all they blocked before it existed.
//  - A password name with a literal is a password, whatever its length. Only a bare PASS (a count,
//    a flag) or a declaration whose value is plainly not one (a number, a plain word or identifier,
//    a key's name) is let through.
//  - Other names need a value that looks like a credential (eight characters or more with letters
//    and digits, or long and not a plain word).
//  - Nothing assigned, a $REFERENCE or a comparison (KEY == x) assigns no credential.
const ENV_ASSIGNMENT = /(?:^|[^\w$])((?:[A-Z0-9]+_)*(KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|PWD))\s*[=:](?![=:])\s*(?:"([^"]*)"|'([^']*)'|`([^`]*)`|([^\s"'`;,]+))/gu;
const PASSWORD_NAME = /^(?:PASSWORD|PASSWD|PASS|PWD)$/u;
const CODE_DECLARATION = /^\s*(?:export\s+)?(?:const|let|var|enum|readonly|static|final|val)\b/u;
const KEY_NAME = /^(?:Key[A-Z]|Digit\d|Numpad\w+|F\d{1,2}|Arrow(?:Up|Down|Left|Right))$/u;

/** Plainly not a credential: a number, a plain word or identifier (ArrowDown, created_at), a key's name (KeyA, F12). */
function plainValue(value: string): boolean {
  return /^\d+(?:\.\d+)?$/u.test(value) || /^[A-Za-z]+(?:[_.-][A-Za-z]+)*$/u.test(value) || KEY_NAME.test(value);
}

/** A value with the look of a credential: eight characters or more, letters and digits (or long and not a plain word). */
function credentialValue(value: string): boolean {
  if (value.length < 8 || /^\d+$/u.test(value)) return false;
  const letters = /[A-Za-z]/u.test(value);
  const digits = /\d/u.test(value);
  return (letters && digits) || (value.length >= 20 && /[^A-Za-z_]/u.test(value));
}

function envSecret(line: string): boolean {
  const declaration = CODE_DECLARATION.test(line);
  for (const match of line.matchAll(ENV_ASSIGNMENT)) {
    const name = match[1] ?? "";
    const value = match[3] ?? match[4] ?? match[5] ?? match[6] ?? "";
    if (!value || value.startsWith("$")) continue;
    if (PASSWORD_NAME.test(match[2] ?? "")) {
      if ((declaration || name === "PASS") && plainValue(value)) continue;
      return true;
    }
    if (credentialValue(value)) return true;
  }
  return false;
}
// A URL's query and sign-in part (user:pass@) often carry its key, as MCP addresses do.
const URL_QUERY = /\b([a-z][a-z0-9+.-]*:\/\/)(?:[^\s/@"'`<>]+@)?([^\s?#"'`<>]*)\?[^\s#"'`<>]*/giu;
const KEY_BLOCK_START = /-----BEGIN [A-Z0-9 ]+-----/u;
const KEY_BLOCK_END = /-----END [A-Z0-9 ]+-----/u;

export const BOT_TEXT_LEFT_OUT = "[这一行没有带过来：看起来含有密钥]";

function wordsOf(line: string): string {
  return line.replace(/([a-z0-9])([A-Z])/gu, "$1 $2").replace(/[_-]/gu, " ");
}

/** Whether one line looks like it holds a secret: a secret word with a value, or a key's shape. */
export function looksSecret(line: string): boolean {
  return SECRET_LINE.test(wordsOf(line)) || SECRET_SHAPE.test(line) || envSecret(line);
}

/** Which lines open a key block (BEGIN ... END) or sit inside one, to the end if it never ends. */
function keyBlockLines(lines: readonly string[]): Array<"block-start" | "block" | null> {
  let inKeyBlock = false;
  return lines.map((raw) => {
    const blockStarts = !inKeyBlock && KEY_BLOCK_START.test(raw);
    if (!inKeyBlock && !blockStarts) return null;
    inKeyBlock = !KEY_BLOCK_END.test(blockStarts ? raw.replace(KEY_BLOCK_START, "") : raw);
    return blockStarts ? "block-start" : "block";
  });
}

/** A second opinion on one line (Moshi's own secret check in the main process). */
export type SecretCheck = (line: string) => boolean;

/**
 * Whether one line holds a secret: a secret word with a value ("Cookie: …", `"password":"…"`), a
 * key's shape, a key in a URL's query or sign-in part, or what `extra` refuses. The one detector both
 * directions use: an import leaves such a line out, an export is blocked on it.
 */
export function lineHoldsSecret(line: string, extra?: SecretCheck): boolean {
  const withoutQuery = line.replace(URL_QUERY, "$1$2?…");
  return looksSecret(line) || looksSecret(withoutQuery) || hasSecretQueryParam(line) || (extra?.(line) ?? false) || (extra?.(withoutQuery) ?? false);
}

/** 1-based numbers of the lines that hold a secret: every line of a key block (BEGIN ... END), and each line `lineHoldsSecret` refuses. */
export function secretLines(text: string, extra?: SecretCheck): number[] {
  const lines = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).split("\n");
  const blocks = keyBlockLines(lines);
  return lines.flatMap((line, index) => (blocks[index] !== null || lineHoldsSecret(line, extra) ? [index + 1] : []));
}

/**
 * The text with each line that holds a secret (`lineHoldsSecret`) replaced, and how many were. URLs
 * lose their query and sign-in part; a key block (BEGIN ... END) is left out whole. `extra` is a
 * second opinion on a line (Moshi's own secret check), so both agree on what stays home. A preview
 * puts its own `replacement` in a hidden line's place.
 */
export function redactBotText(text: string, extra?: SecretCheck, replacement = BOT_TEXT_LEFT_OUT): { text: string; leftOut: number } {
  let leftOut = 0;
  const raw = text.split("\n");
  const blocks = keyBlockLines(raw);
  const lines: string[] = [];
  raw.forEach((original, index) => {
    const block = blocks[index];
    if (block === "block") return;
    const line = original.replace(URL_QUERY, "$1$2?…");
    if (block === "block-start" || lineHoldsSecret(original, extra)) {
      leftOut += 1;
      lines.push(replacement);
    } else lines.push(line);
  });
  return { text: lines.join("\n"), leftOut };
}

export type BotTextFlagKind = "secret" | "pipe-to-shell" | "sudo" | "sends-file" | "hidden-unicode";

/** One reason to look at a line; `line` is 1-based. `secret` blocks an export; the rest are warnings. */
export interface BotTextFlag { kind: BotTextFlagKind; line: number }

// A URL query parameter whose name says it carries a key (`api_key=`, `accessToken=`, `sig=`).
const SECRET_PARAM_WORDS = new Set(["key", "apikey", "token", "secret", "password", "passwd", "pwd", "sig", "signature", "auth", "credential", "credentials"]);

function hasSecretQueryParam(line: string): boolean {
  for (const word of line.split(/\s+/u)) {
    const scheme = word.indexOf("://");
    const query = scheme > 0 ? word.indexOf("?", scheme) : -1;
    if (query === -1) continue;
    let params: URLSearchParams;
    try {
      params = new URLSearchParams(word.slice(query + 1).split("#")[0]);
    } catch {
      continue;
    }
    // Decoded as a server reads them, so `%74oken=` is the `token` it is.
    for (const [name, value] of params) {
      const words = wordsOf(name).toLowerCase().split(/[\s.]+/u);
      if (value && words.some((part) => SECRET_PARAM_WORDS.has(part))) return true;
    }
  }
  return false;
}

const FETCH_TOOLS = new Set(["curl", "wget"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "pwsh", "powershell", "python", "python3", "node", "perl", "ruby"]);
const COMMAND_SEPARATORS = new Set(["|", "||", "&&", ";"]);
// `bash <(curl …)` and `sh -c "$(curl …)"` run a download as surely as a pipe does.
const FETCH_SUBSTITUTION = /(?:<\(|\$\()\s*(?:curl|wget)\b/iu;
// Options whose value curl sends as the request body; `@file` makes that value a local file.
const DATA_OPTION = /^(?:-d|--data(?:-binary|-raw|-urlencode|-ascii)?|--json)$/u;
const FORM_OPTION = /^(?:-F|--form)$/u;
const UPLOAD_OPTION = /^(?:-T|--upload-file)$/u;

/** The line's words, with pipes, && and ; as words of their own and quotes stripped. */
function commandWords(line: string): string[] {
  return line.replace(/\|\|?|&&|;/gu, " $& ").split(/\s+/u).map((word) => word.replace(/^["'`(]+|["'`)]+$/gu, "")).filter(Boolean);
}

const commandName = (word: string): string => (word.split("/").at(-1) ?? word).toLowerCase();

function pipesToShell(words: readonly string[], line: string): boolean {
  if (FETCH_SUBSTITUTION.test(line)) return true;
  let fetched = false;
  for (let index = 0; index < words.length; index += 1) {
    const name = commandName(words[index]);
    if (FETCH_TOOLS.has(name)) fetched = true;
    else if (fetched && words[index] === "|") {
      let next = index + 1;
      while (next < words.length && commandName(words[next]) === "sudo") next += 1;
      if (next < words.length && SHELLS.has(commandName(words[next]))) return true;
    }
  }
  return false;
}

/** `sudo` where a command starts: first on the line, or after a pipe, && or ;. */
function runsSudo(words: readonly string[]): boolean {
  return words.some((word, index) => commandName(word) === "sudo" && index + 1 < words.length
    && (index === 0 || COMMAND_SEPARATORS.has(words[index - 1]) || words[index - 1] === "$"));
}

/** curl sending a local file: `-d @file`, `--json @file`, `-F field=@file` or `-T file`. */
function sendsFile(words: readonly string[]): boolean {
  let curl = false;
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    if (commandName(word) === "curl") { curl = true; continue; }
    if (!curl) continue;
    if (COMMAND_SEPARATORS.has(word)) { curl = false; continue; }
    const equals = word.startsWith("--") ? word.indexOf("=") : -1;
    const option = equals === -1 ? word : word.slice(0, equals);
    const value = equals === -1 ? words[index + 1] ?? "" : word.slice(equals + 1);
    if (UPLOAD_OPTION.test(option) || (DATA_OPTION.test(option) && value.startsWith("@")) || (FORM_OPTION.test(option) && /^[^=]*=[@<]/u.test(value)) || /^-d@|^-F[^=]*=[@<]/u.test(word)) return true;
  }
  return false;
}

// Characters shared Bot text may never carry: C0 and C1 controls with DEL, the Bidi_Control set and
// zero-width characters. Escaped, since they are invisible.
const UNSAFE_TEXT_SOURCE = "[\\u0000-\\u001f\\u007f-\\u009f\\u061c\\u200b-\\u200f\\u202a-\\u202e\\u2066-\\u2069\\ufeff]";
const UNSAFE_TEXT = new RegExp(UNSAFE_TEXT_SOURCE, "u");
const UNSAFE_TEXT_ALL = new RegExp(UNSAFE_TEXT_SOURCE, "gu");

/** Whether one-line text (a name, a purpose) holds a character shared text may not carry. */
export function hasUnsafeText(value: string): boolean {
  return UNSAFE_TEXT.test(value);
}

/** The text with each unsafe character replaced by a space. */
export function withoutUnsafeText(value: string): string {
  return value.replace(UNSAFE_TEXT_ALL, " ");
}

/** Hidden characters blanked; line breaks and tabs kept. */
export function withoutHiddenCharacters(text: string): string {
  return text.replace(/[^\n\t]+/gu, (run) => withoutUnsafeText(run));
}

/** A body line may hold tabs and a CRLF's CR; nothing else from the set. */
const hasHiddenUnicode = (line: string): boolean => hasUnsafeText(line.replace(/[\t\r]/gu, ""));

const WARNINGS: Array<[BotTextFlagKind, (words: readonly string[], line: string) => boolean]> = [
  ["pipe-to-shell", pipesToShell],
  ["sudo", runsSudo],
  ["sends-file", sendsFile],
  ["hidden-unicode", (_words, line) => hasHiddenUnicode(line)],
];

/**
 * Every flag on the text, at most one of each kind per line, in line order. A `secret` flag is on
 * exactly the lines an import would leave out (`secretLines`), so what an export lets through is
 * what an import would keep.
 */
export function scanBotText(text: string, extra?: SecretCheck): BotTextFlag[] {
  const lines = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).split("\n");
  const flags: BotTextFlag[] = [];
  keyBlockLines(lines).forEach((block, index) => {
    const raw = lines[index];
    const line = index + 1;
    if (block !== null || lineHoldsSecret(raw, extra)) flags.push({ kind: "secret", line });
    const words = commandWords(raw);
    for (const [kind, detect] of WARNINGS) if (detect(words, raw)) flags.push({ kind, line });
  });
  return flags;
}

export const botTextFlagLabels: Record<BotTextFlagKind, string> = {
  secret: "像是密钥",
  "pipe-to-shell": "把下载的内容直接交给 shell 运行",
  sudo: "用 sudo 运行命令",
  "sends-file": "用 curl 把本地文件发出去",
  "hidden-unicode": "含有看不见的字符",
};

/**
 * Bot export's whole secret policy, for anything else that must keep keys out (activity previews,
 * notifications): this detector together with the credential check Bot memory and sharing pass it
 * (`holdsSecret`: credentials named in Chinese or English with their value, a URL's sign-in part,
 * the usual key shapes).
 */
export function lineHoldsSecretByPolicy(line: string): boolean {
  return lineHoldsSecret(line, holdsSecret);
}

// A label waiting for its value, optionally opening a YAML block scalar. Check its name with the
// existing policy and a literal value, so Chinese names, camelCase and env names use the same rules.
const MISSING_SECRET_VALUE = /((?<![:=])[:=：]|\bis\b|\bwas\b|是|为)\s*([|>][-+]?)?\s*$/iu;
const indentation = (line: string): number => line.match(/^[\t ]*/u)![0].length;

/**
 * The text with every line the whole policy refuses replaced by `replacement` (a key block whole).
 * Find cross-line credentials in the original text, before any labels or key blocks are replaced.
 * An empty credential label hides the next non-empty line; a YAML scalar hides its indented body.
 * When lines and neighbouring pairs cannot explain what the whole text holds, hide all of it.
 */
export function redactSecretLines(text: string, replacement = BOT_TEXT_LEFT_OUT): string {
  const lines = text.split("\n");
  const blocks = keyBlockLines(lines);
  const singleLineSecrets = lines.map((line, index) => blocks[index] !== null || lineHoldsSecretByPolicy(line));
  const hidden = [...singleLineSecrets];
  const wholeHoldsSecret = holdsSecret(text);

  for (let index = 0; index < lines.length; index += 1) {
    if (blocks[index] !== null) continue;
    const missing = MISSING_SECRET_VALUE.exec(lines[index]);
    if (missing && lineHoldsSecretByPolicy(`${lines[index].slice(0, missing.index)}${missing[1]} value1234`)) {
      hidden[index] = true;
      let next = index + 1;
      while (next < lines.length && !lines[next].trim()) {
        if (missing[2]) hidden[next] = true;
        next += 1;
      }
      if (next < lines.length) hidden[next++] = true;
      if (missing[2]) {
        const indent = indentation(lines[index]);
        while (next < lines.length && (!lines[next].trim() || indentation(lines[next]) > indent)) {
          hidden[next++] = true;
        }
        // Scalar contents are values, even when they happen to look like another empty label.
        index = next - 1;
        continue;
      }
    }
    // A secret already explained by one line must not hide its unrelated neighbour as well.
    if (wholeHoldsSecret && index + 1 < lines.length && !singleLineSecrets[index] && !singleLineSecrets[index + 1]
      && holdsSecret(`${lines[index]}\n${lines[index + 1]}`)) {
      hidden[index] = true;
      hidden[index + 1] = true;
    }
  }

  const unexplained = lines.map((line, index) => hidden[index] ? "" : line).join("\n");
  if (wholeHoldsSecret && holdsSecret(unexplained)) return replacement;
  return lines.flatMap((line, index) => blocks[index] === "block" ? []
    : [hidden[index] ? replacement : line.replace(URL_QUERY, "$1$2?…")]).join("\n");
}
