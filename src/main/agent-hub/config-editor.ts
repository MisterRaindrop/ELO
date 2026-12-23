import { basename, isAbsolute } from "node:path";
import type { McpConfigInstallState } from "../../shared/settings/agent-hub-channels";

export interface ManagedMcpEntry {
  command: string;
  args: readonly string[];
  profile: string;
}

export interface McpConfigInspection {
  state: McpConfigInstallState;
  detectedProfile?: string;
  existingSummary?: string;
  detail?: string;
}

interface HostedOptions {
  knownHostedUrl?: string;
}

interface InstallOptions extends HostedOptions {
  force?: boolean;
}

export type McpConfigEdit =
  | { ok: true; text: string | null }
  | { ok: false; reason: "parse_error" | "conflict" | "other_profile"; needsConfirmation?: true; detail?: string };

const absent = { state: "not_installed" } as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isAbsoluteCommand(value: unknown): value is string {
  return typeof value === "string" && isAbsolute(value) && !value.includes("\0");
}

function validExpected(expected: ManagedMcpEntry): boolean {
  return isAbsoluteCommand(expected.command) && expected.profile.length > 0
    && expected.args.length === 2 && expected.args[0] === "--profile" && expected.args[1] === expected.profile;
}

const invalidExpected = { ok: false, reason: "parse_error", detail: "Moshi 托管 MCP 条目无效。" } as const;

function inspectEntry(
  value: unknown,
  expected: ManagedMcpEntry,
  client: "claude" | "codex",
  knownHostedUrl?: string,
): McpConfigInspection {
  if (value === undefined) return absent;
  if (isRecord(value)) {
    const { command, args, type, url } = value;
    if (url === undefined && (type === undefined || type === "stdio") && isAbsoluteCommand(command)
        && (command === expected.command || (basename(command) === "moshi-mcp-stdio" && command.endsWith("moshi-mcp-stdio")))
        && Array.isArray(args) && args.length === 2 && args[0] === "--profile"
        && typeof args[1] === "string" && args[1].length > 0) {
      if (args[1] !== expected.profile) return { state: "other_profile", detectedProfile: args[1] };
      const matches = command === expected.command && args.length === expected.args.length
        && expected.args.every((arg, index) => arg === args[index]);
      return { state: matches ? "installed" : "outdated" };
    }

    // An arbitrary loopback server can use the same path and auth scheme. Match the known endpoint too.
    const port = typeof url === "string" ? /^http:\/\/127\.0\.0\.1:(\d{1,5})\/mcp$/u.exec(url) : null;
    const headers = client === "claude" ? value.headers : value.http_headers;
    if (port && Number(port[1]) > 0 && Number(port[1]) <= 65535 && url === knownHostedUrl
        && command === undefined && (type === undefined || type === "http")
        && isRecord(headers) && typeof headers.Authorization === "string"
        && /^Bearer \S+$/u.test(headers.Authorization)) {
      return { state: "outdated" };
    }
  }

  // Never build this from config values or keys, which may contain secrets.
  return { state: "conflict", existingSummary: "已有自定义 moshi MCP 条目" };
}

function rejected(
  inspection: McpConfigInspection,
  action: "install" | "uninstall",
  force = false,
): McpConfigEdit | undefined {
  const { state, detail } = inspection;
  if (state === "parse_error") return { ok: false, reason: state, detail };
  if (state === "conflict" || state === "other_profile") {
    if (action === "uninstall") return { ok: false, reason: state, detail };
    if (!force) return { ok: false, reason: state, needsConfirmation: true, detail };
  }
}

interface JsonProperty {
  key: string;
  start: number;
  valueStart: number;
  end: number;
}

interface JsonObject {
  open: number;
  close: number;
  properties: JsonProperty[];
}

/** Walk only the objects being edited. JSON.parse validates the grammar before collecting offsets. */
function jsonObjectAt(raw: string, open: number): JsonObject {
  const token = /[ \t\r\n]*("(?:\\[\s\S]|[^"\\])*"|[{}\[\]:,]|[^ \t\r\n{}\[\]:,]+)/yu;
  token.lastIndex = open + 1;
  function next() {
    const match = token.exec(raw)!;
    return { value: match[1], start: token.lastIndex - match[1].length, end: token.lastIndex };
  }

  const properties: JsonProperty[] = [];
  let key = next();
  while (key.value !== "}") {
    next(); // colon
    const value = next();
    let depth = 0;
    let end = value.end;
    let current = value.value;
    do {
      if (current === "{" || current === "[") depth++;
      if (current === "}" || current === "]") depth--;
      if (depth === 0) break;
      ({ value: current, end } = next());
    } while (true);
    properties.push({ key: JSON.parse(key.value), start: key.start, valueStart: value.start, end });
    key = next();
    if (key.value === ",") key = next();
  }
  return { open, close: key.start, properties };
}

function onlyProperty(object: JsonObject, key: string): JsonProperty | undefined {
  const matches = object.properties.filter((property) => property.key === key);
  if (matches.length > 1) throw new Error("Duplicate config key");
  return matches[0];
}

function checkClaudeEntryKeys(raw: string, entry: JsonProperty): void {
  if (raw[entry.valueStart] !== "{") return;
  const config = jsonObjectAt(raw, entry.valueStart);
  for (const key of ["type", "command", "args", "url"]) onlyProperty(config, key);
  const headers = onlyProperty(config, "headers");
  if (headers && raw[headers.valueStart] === "{") onlyProperty(jsonObjectAt(raw, headers.valueStart), "Authorization");
}

function readJsonServer(raw: string | null, name: string) {
  // Antigravity can create a blank placeholder before any servers are configured.
  if (!raw?.trim()) return {};
  const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/u, ""));
  if (!isRecord(parsed)) throw new Error("Invalid config root");
  const root = jsonObjectAt(raw, raw.search(/\{/u));
  const property = onlyProperty(root, "mcpServers");
  if (!property) return { root };
  if (!isRecord(parsed.mcpServers)) throw new Error("Invalid mcpServers");
  const servers = jsonObjectAt(raw, property.valueStart);
  const field = onlyProperty(servers, name);
  if (field) checkClaudeEntryKeys(raw, field);
  return { root, servers, field, value: field ? parsed.mcpServers[name] : undefined };
}

function readClaude(raw: string | null, expected: ManagedMcpEntry, knownHostedUrl?: string) {
  try {
    return { inspection: inspectEntry(readJsonServer(raw, "moshi").value, expected, "claude", knownHostedUrl) };
  } catch {
    return { inspection: { state: "parse_error", detail: "MCP 配置不是可安全编辑的 JSON 对象。" } as const };
  }
}

export function inspectClaudeMcpConfig(
  raw: string | null,
  expected: ManagedMcpEntry,
  knownHostedUrl?: string,
): McpConfigInspection {
  return readClaude(raw, expected, knownHostedUrl).inspection;
}

function lineIndent(raw: string, offset: number): string {
  const start = raw.lastIndexOf("\n", offset - 1) + 1;
  return /^[ \t]*/u.exec(raw.slice(start, offset))![0];
}

function newline(raw: string): string {
  return /\r?\n/u.exec(raw)?.[0] ?? "\n";
}

function insertJsonProperty(raw: string, object: JsonObject, key: string, value: object, indent: string): string {
  const last = object.properties.at(-1);
  const multiline = raw.slice(last?.end ?? object.open, object.close).includes("\n")
    || (last !== undefined && raw.slice(object.open, object.properties[0].start).includes("\n"));
  const offset = last?.end ?? object.open + 1;
  const eol = newline(raw);
  const padding = last ? lineIndent(raw, last.start) : lineIndent(raw, object.close) + indent;
  const formatted = JSON.stringify(value, null, multiline ? indent : "").replace(/\n/gu, eol + padding);
  const separator = multiline ? eol + padding : last ? " " : "";
  return raw.slice(0, offset) + (last ? "," : "") + separator
    + JSON.stringify(key) + ": " + formatted + raw.slice(offset);
}

function editJsonServer(raw: string | null, name: string, entry: object | null): string | null {
  const { root, servers, field } = readJsonServer(raw, name);
  if (entry === null) {
    if (!raw || !servers || !field) return raw;
    const index = servers.properties.indexOf(field);
    const previous = servers.properties[index - 1];
    const next = servers.properties[index + 1];
    const start = !next && previous ? previous.end : field.start;
    return raw.slice(0, start) + raw.slice(next?.start ?? field.end);
  }
  if (!root || raw === null) return JSON.stringify({ mcpServers: { [name]: entry } }, null, 2) + "\n";
  const indent = (root.properties[0] && lineIndent(raw, root.properties[0].start))
    || /\r?\n([ \t]+)"/u.exec(raw)?.[1] || "  ";
  if (field) {
    const original = raw.slice(field.valueStart, field.end);
    const text = JSON.stringify(entry, null, original.includes("\n") ? indent : "")
      .replace(/\n/gu, newline(raw) + lineIndent(raw, field.start));
    return raw.slice(0, field.valueStart) + text + raw.slice(field.end);
  }
  return servers
    ? insertJsonProperty(raw, servers, name, entry, indent)
    : insertJsonProperty(raw, root, "mcpServers", { [name]: entry }, indent);
}

function installJson(raw: string | null, expected: ManagedMcpEntry, options: InstallOptions, claude: boolean): McpConfigEdit {
  if (!validExpected(expected)) return invalidExpected;
  const inspection = inspectClaudeMcpConfig(raw, expected, options.knownHostedUrl);
  const blocked = rejected(inspection, "install", options.force);
  if (blocked) return blocked;
  if (inspection.state === "installed") return { ok: true, text: raw };
  const entry = { ...(claude ? { type: "stdio" } : {}), command: expected.command, args: expected.args };
  return { ok: true, text: editJsonServer(raw, "moshi", entry) };
}

export function applyClaudeMcpInstall(raw: string | null, expected: ManagedMcpEntry, options: InstallOptions = {}): McpConfigEdit {
  return installJson(raw, expected, options, true);
}

export function applyAgyMcpInstall(raw: string | null, expected: ManagedMcpEntry, options: InstallOptions = {}): McpConfigEdit {
  return installJson(raw, expected, options, false);
}

export function applyClaudeMcpUninstall(raw: string | null, expected: ManagedMcpEntry, options: HostedOptions = {}): McpConfigEdit {
  const blocked = rejected(inspectClaudeMcpConfig(raw, expected, options.knownHostedUrl), "uninstall");
  return blocked ?? { ok: true, text: editJsonServer(raw, "moshi", null) };
}

type TomlValue =
  | { kind: "value"; value: unknown }
  | { kind: "array-table"; latest: TomlTable }
  | TomlTable;

interface TomlTable {
  kind: "table" | "implicit" | "dotted";
  fields: Map<string, TomlValue>;
}

interface TextRange {
  start: number;
  end: number;
  headerStart?: number;
}

function table(kind: TomlTable["kind"]): TomlTable {
  return { kind, fields: new Map() };
}

function tomlValue(node: TomlValue | undefined): unknown {
  if (!node) return undefined;
  if (node.kind === "value") return node.value;
  if (node.kind === "array-table") return []; // An array of tables is never a managed entry.
  return Object.fromEntries([...node.fields].map(([key, value]) => [key, tomlValue(value)]));
}

const opaqueScalar = Symbol("TOML number or date");

function isTomlDate(token: string): boolean {
  const date = /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](.*))?$/u.exec(token);
  if (date) {
    const [, yearText, monthText, dayText, time] = date;
    const year = Number(yearText);
    const month = Number(monthText);
    const day = Number(dayText);
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const monthDays = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if (month < 1 || month > 12 || day < 1 || day > monthDays[month - 1]) return false;
    if (time === undefined) return true;
    return /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:[Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$/u.test(time);
  }
  return /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?$/u.test(token);
}

function isTomlNumber(token: string): boolean {
  if (/^[+-]?(?:inf|nan)$/u.test(token)) return true;
  if (/^[+-]?(?:0|[1-9](?:_?\d)*)(?:\.\d(?:_?\d)*)?(?:[eE][+-]?\d(?:_?\d)*)?$/u.test(token)) {
    if (/[.eE]/u.test(token)) return true;
  } else if (!/^0(?:x[\da-fA-F](?:_?[\da-fA-F])*|o[0-7](?:_?[0-7])*|b[01](?:_?[01])*)$/u.test(token)) {
    return false;
  }
  const integer = BigInt(token.replace(/_/gu, "").replace(/^\+/u, ""));
  return integer >= -(1n << 63n) && integer < (1n << 63n);
}

/** A conservative TOML 1.0 reader. Only complete statements in the requested server subtree get edit ranges. */
class TomlReader {
  private offset = 0;
  private readonly root = table("table");
  private readonly owned: TextRange[] = [];

  constructor(private readonly raw: string, private readonly name = "moshi") {}

  read() {
    let scope: string[] = [];
    let current = this.root;
    this.skipTrivia();
    while (this.offset < this.raw.length) {
      const start = this.offset;
      let key: string[];
      const header = this.take("[");
      if (header) {
        const array = this.take("[");
        scope = this.readKey();
        this.expect(array ? "]]" : "]");
        current = this.openTable(scope, array);
        key = scope;
      } else {
        const relativeKey = this.readKey();
        this.expect("=");
        this.horizontalSpace();
        this.assign(current, relativeKey, this.readValue(0));
        key = [...scope, ...relativeKey];
      }

      this.horizontalSpace();
      const commentOffset = this.offset;
      const hasComment = this.comment();
      if (this.offset < this.raw.length && !this.eol()) this.fail();
      if (key[0] === "mcp_servers" && key[1] === this.name) {
        const lineStart = this.raw.lastIndexOf("\n", start - 1) + 1;
        this.owned.push({
          start: hasComment ? start : lineStart,
          end: hasComment ? commentOffset : this.offset,
          headerStart: header ? lineStart : undefined,
        });
      }
      this.skipTrivia();
    }
    return { root: this.root, owned: this.owned };
  }

  private fail(): never {
    // Offsets are safe diagnostics even when the invalid syntax contains credentials.
    throw new Error("TOML 语法或表布局无法安全编辑（字符 " + (this.offset + 1) + "）。");
  }

  private take(text: string): boolean {
    if (!this.raw.startsWith(text, this.offset)) return false;
    this.offset += text.length;
    return true;
  }

  private expect(text: string): void {
    if (!this.take(text)) this.fail();
  }

  private match(pattern: RegExp): string {
    pattern.lastIndex = this.offset;
    const match = pattern.exec(this.raw);
    if (!match) return "";
    this.offset = pattern.lastIndex;
    return match[0];
  }

  private horizontalSpace(): void {
    this.match(/[ \t]+/y);
  }

  private eol(): boolean {
    return this.take("\r\n") || this.take("\n");
  }

  private comment(): boolean {
    if (!this.take("#")) return false;
    this.match(/[^\u0000-\u0008\u000A-\u001F\u007F]*/uy);
    return true;
  }

  private skipTrivia(): void {
    do {
      this.horizontalSpace();
      this.comment();
    } while (this.eol());
  }

  private readKey(): string[] {
    const path: string[] = [];
    do {
      this.horizontalSpace();
      const quote = this.raw[this.offset];
      if (quote === '"' || quote === "'") {
        path.push(this.readString(quote, false));
      } else {
        const key = this.match(/[A-Za-z0-9_-]+/y);
        if (!key) this.fail();
        path.push(key);
      }
      this.horizontalSpace();
      if (path.length > 64) this.fail();
    } while (this.take("."));
    return path;
  }

  private openTable(path: string[], array: boolean): TomlTable {
    let parent = this.root;
    for (const key of path.slice(0, -1)) {
      let child = parent.fields.get(key);
      if (!child) {
        child = table("implicit");
        parent.fields.set(key, child);
      }
      if (child.kind === "value") this.fail();
      parent = child.kind === "array-table" ? child.latest : child;
    }
    const key = path.at(-1)!;
    const previous = parent.fields.get(key);
    if (array) {
      if (previous && previous.kind !== "array-table") this.fail();
      const latest = table("table");
      parent.fields.set(key, { kind: "array-table", latest });
      return latest;
    }
    if (previous && previous.kind !== "implicit") this.fail();
    const current = previous ?? table("table");
    current.kind = "table";
    parent.fields.set(key, current);
    return current;
  }

  private assign(parent: TomlTable, path: string[], value: unknown): void {
    for (const key of path.slice(0, -1)) {
      let child = parent.fields.get(key);
      if (!child) {
        child = table("dotted");
        parent.fields.set(key, child);
      }
      if (child.kind !== "dotted") this.fail();
      parent = child;
    }
    const key = path.at(-1)!;
    if (parent.fields.has(key)) this.fail();
    parent.fields.set(key, { kind: "value", value });
  }

  private readValue(depth: number): unknown {
    if (depth > 64) this.fail();
    const char = this.raw[this.offset];
    if (char === '"' || char === "'") return this.readString(char, true);
    if (this.take("[")) {
      const items: unknown[] = [];
      this.skipTrivia();
      while (!this.take("]")) {
        items.push(this.readValue(depth + 1));
        this.skipTrivia();
        if (!this.take(",")) {
          this.expect("]");
          break;
        }
        this.skipTrivia();
      }
      return items;
    }
    if (this.take("{")) {
      const fields = table("table");
      this.horizontalSpace();
      if (this.take("}")) return {};
      do {
        const key = this.readKey();
        this.expect("=");
        this.horizontalSpace();
        this.assign(fields, key, this.readValue(depth + 1));
        this.horizontalSpace();
      } while (this.take(","));
      this.expect("}");
      return tomlValue(fields);
    }
    // A space is legal between the date and time in a datetime.
    const token = this.match(/(?:\d{4}-\d\d-\d\d (?=\d\d:))?[^ \t\r\n,#\]}]+/y);
    if (token === "true" || token === "false") return token === "true";
    if (isTomlNumber(token) || isTomlDate(token)) return opaqueScalar;
    return this.fail();
  }

  private readString(quote: string, allowMultiline: boolean): string {
    this.expect(quote);
    const multiline = allowMultiline && this.take(quote.repeat(2));
    if (multiline) this.eol();

    let value = "";
    while (this.offset < this.raw.length) {
      if (this.take(quote)) {
        if (!multiline) return value;
        if (this.take(quote.repeat(2))) {
          for (let i = 0; i < 2 && this.take(quote); i++) value += quote;
          return value;
        }
        value += quote;
      } else if (multiline && this.eol()) {
        value += "\n";
      } else if (quote === '"' && this.take("\\")) {
        const start = this.offset;
        if (multiline) {
          this.horizontalSpace();
          if (this.eol()) {
            do { this.horizontalSpace(); } while (this.eol());
            continue;
          }
          this.offset = start;
        }
        const escape = this.raw[this.offset++];
        switch (escape) {
          case "b": value += "\b"; break;
          case "t": value += "\t"; break;
          case "n": value += "\n"; break;
          case "f": value += "\f"; break;
          case "r": value += "\r"; break;
          case '"': case "\\": value += escape; break;
          case "u": case "U": {
            const hex = this.match(escape === "u" ? /[\da-fA-F]{4}/y : /[\da-fA-F]{8}/y);
            const code = parseInt(hex, 16);
            if (!hex || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) this.fail();
            value += String.fromCodePoint(code);
            break;
          }
          default: this.fail();
        }
      } else {
        const code = this.raw.codePointAt(this.offset)!;
        if ((code < 0x20 && code !== 0x09) || code === 0x7f || (code >= 0xd800 && code <= 0xdfff)) this.fail();
        const character = String.fromCodePoint(code);
        value += character;
        this.offset += character.length;
      }
    }
    return this.fail();
  }
}

function readCodex(raw: string | null, expected: ManagedMcpEntry, knownHostedUrl?: string) {
  try {
    const { root, owned } = new TomlReader(raw ?? "").read();
    const servers = root.fields.get("mcp_servers");
    if (servers?.kind === "value" || servers?.kind === "array-table") {
      return {
        inspection: { state: "parse_error", detail: "Codex 的 mcp_servers 布局无法单独编辑 moshi 条目。" } as const,
        owned,
      };
    }
    const entry = tomlValue(servers?.fields.get("moshi"));
    return { inspection: inspectEntry(entry, expected, "codex", knownHostedUrl), owned };
  } catch (error) {
    const detail = error instanceof Error && error.message.startsWith("TOML 语法")
      ? error.message : "Codex 配置无法安全解析。";
    return { inspection: { state: "parse_error", detail } as const, owned: [] };
  }
}

export function inspectCodexMcpConfig(
  raw: string | null,
  expected: ManagedMcpEntry,
  knownHostedUrl?: string,
): McpConfigInspection {
  return readCodex(raw, expected, knownHostedUrl).inspection;
}

function removeRanges(raw: string, ranges: TextRange[]): string {
  let start = 0;
  const slices = [];
  for (const range of ranges) {
    slices.push(raw.slice(start, range.start));
    start = range.end;
  }
  return slices.join("") + raw.slice(start);
}

function tomlString(value: string): string {
  // TOML basic strings accept JSON escapes. TOML additionally requires DEL to be escaped.
  return JSON.stringify(value).replace(/\u007F/gu, "\\u007f");
}

function editCodex(
  raw: string | null,
  expected: ManagedMcpEntry,
  action: "install" | "uninstall",
  options: InstallOptions,
): McpConfigEdit {
  if (action === "install" && !validExpected(expected)) return invalidExpected;
  const { inspection, owned } = readCodex(raw, expected, options.knownHostedUrl);
  const blocked = rejected(inspection, action, options.force);
  if (blocked) return blocked;
  if ((action === "install" && inspection.state === "installed") || (action === "uninstall" && !owned.length)) {
    return { ok: true, text: raw };
  }

  let text = removeRanges(raw ?? "", owned);
  const expectedState = action === "install" ? "installed" : "not_installed";
  if (action === "install") {
    const eol = newline(raw ?? "");
    const section = [
      "[mcp_servers.moshi]",
      "command = " + tomlString(expected.command),
      "args = [" + expected.args.map(tomlString).join(", ") + "]",
      "",
    ].join(eol);
    const header = owned.find(({ headerStart }) => headerStart !== undefined);
    if (header) {
      const offset = header.headerStart! - owned.filter(({ end }) => end <= header.headerStart!)
        .reduce((removed, { start, end }) => removed + end - start, 0);
      text = text.slice(0, offset) + section + text.slice(offset);
    } else {
      if (text && !text.endsWith("\n")) text += eol;
      text += section;
    }
  }
  if (inspectCodexMcpConfig(text, expected).state !== expectedState) {
    return { ok: false, reason: "parse_error", detail: "无法安全生成 Codex 配置。" };
  }
  return { ok: true, text };
}

export function applyCodexMcpInstall(raw: string | null, expected: ManagedMcpEntry, options: InstallOptions = {}): McpConfigEdit {
  return editCodex(raw, expected, "install", options);
}

export function applyCodexMcpUninstall(raw: string | null, expected: ManagedMcpEntry, options: HostedOptions = {}): McpConfigEdit {
  return editCodex(raw, expected, "uninstall", options);
}

/** The same span editors are used for arbitrary server names. Never serialize the rest of a user's config. */
export type CustomServerEntry = Record<string, string | readonly string[] | Record<string, string>>;

function readTomlServer(raw: string | null, name: string) {
  const { root, owned } = new TomlReader(raw ?? "", name).read();
  const servers = root.fields.get("mcp_servers");
  if (servers?.kind === "value" || servers?.kind === "array-table") throw new Error("Unsupported mcp_servers layout");
  return { value: tomlValue(servers?.fields.get(name)), owned };
}

export function readCustomServer(raw: string | null, name: string, toml: boolean): unknown {
  return toml ? readTomlServer(raw, name).value : readJsonServer(raw, name).value;
}

function tomlKey(key: string): string {
  return /^[a-zA-Z0-9_-]+$/u.test(key) ? key : tomlString(key);
}

export function editCustomServer(raw: string | null, name: string, toml: boolean, entry: CustomServerEntry | null): string | null {
  if (!toml) return editJsonServer(raw, name, entry);
  const { owned } = readTomlServer(raw, name);
  let text = removeRanges(raw ?? "", owned);
  if (!entry) return text;
  const eol = newline(text);
  const prefix = "mcp_servers." + tomlKey(name);
  const lines = ["[" + prefix + "]"];
  const tables: string[] = [];
  for (const [key, value] of Object.entries(entry)) {
    if (typeof value === "string") lines.push(key + " = " + tomlString(value));
    else if (Array.isArray(value)) lines.push(key + " = [" + value.map(tomlString).join(", ") + "]");
    else {
      tables.push("[" + prefix + "." + key + "]");
      for (const [k, v] of Object.entries(value)) tables.push(tomlKey(k) + " = " + tomlString(v));
    }
  }
  if (text && !text.endsWith("\n")) text += eol;
  return text + [...lines, ...tables, ""].join(eol);
}
