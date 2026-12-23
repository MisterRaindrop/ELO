import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { stat, lstat, open, readFile, realpath, rename, rm } from "node:fs/promises";
import { posix, win32 } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import { LSP_LANGUAGE_IDS, type LspLanguageId } from "../../shared/code-editor-settings";
import type { HostRecord } from "../../shared/contracts";
import type {
  LspCompletionItem, LspDiagnosticItem, LspDocumentSyncRequest, LspFormatRequest, LspHoverResult,
  LspPositionRequest, LspRenamePreview, LspServerStatusEntry, LspTextEdit, LspWorkspaceRequest,
  SurfaceSymbolLocation, SurfaceWorkbenchEvent,
} from "../../shared/surface-workbench";
import { ExecFileProcessRunner, type RemoteCommandRunner, type RemoteProcessSpawner } from "../providers/ccmux/ssh-runner";
import { killProcessTree } from "../terminal/process-tree";
import { buildWindowsCommand, windowsExecutableCandidates } from "../terminal/windows-command";

const registry = {
  cpp: { commands: ["/usr/bin/clangd", "/opt/homebrew/opt/llvm/bin/clangd", "/opt/homebrew/bin/clangd", "/usr/local/bin/clangd", "clangd"], hint: "Install clangd from LLVM (brew install llvm)." },
  python: { commands: ["basedpyright-langserver", "pyright-langserver", "pylsp"], hint: "Install with pip install basedpyright." },
  java: { commands: ["jdtls"], hint: "Install Eclipse JDT Language Server (brew install jdtls)." },
  typescript: { commands: ["typescript-language-server"], hint: "Install with npm install -g typescript typescript-language-server." },
  go: { commands: ["gopls"], hint: "Install with go install golang.org/x/tools/gopls@latest." },
  rust: { commands: ["rust-analyzer"], hint: "Install with rustup component add rust-analyzer." },
} satisfies Record<LspLanguageId, { commands: string[]; hint: string }>;

export function mapMonacoLanguageToLsp(languageId: string): LspLanguageId | null {
  switch (languageId.toLowerCase()) {
    case "c": case "cpp": case "objective-c": case "objective-cpp": case "cuda-cpp": return "cpp";
    case "typescript": case "javascript": case "typescriptreact": case "javascriptreact": return "typescript";
    case "python": return "python";
    case "java": return "java";
    case "go": return "go";
    case "rust": return "rust";
    default: return null;
  }
}

const PATH_ENV = 'export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$HOME/.local/bin:$HOME/.cargo/bin:$HOME/go/bin:$PATH"\n';
const PROBE = PATH_ENV + `
while [ "$#" -gt 0 ]; do
  language=$1; count=$2; shift 2; found=''
  while [ "$count" -gt 0 ]; do
    if [ -z "$found" ] && [ -n "$1" ]; then
      candidate=$(command -v -- "$1" 2>/dev/null) || candidate=''
      if [ -f "$candidate" ] && [ -x "$candidate" ]; then found=$candidate; fi
    fi
    shift; count=$((count - 1))
  done
  printf '%s\\t%s\\n' "$language" "$found"
done`;
const LAUNCH = PATH_ENV + `
cd -- "$1" || exit 1
language=$2; db=$3; shift 3
if [ "$language" = cpp ]; then
  for dir in "$db" . build cpp/build out; do
    [ -n "$dir" ] || continue
    if [ -f "$dir" ]; then dir=$(dirname -- "$dir"); fi
    if [ -f "$dir/compile_commands.json" ]; then
      set -- "$@" "--compile-commands-dir=$(cd -- "$dir" && pwd -P)"
      break
    fi
  done
fi
exec "$@"`;

// Keep header parsing bounded and copy each body byte at most once, even for large, fragmented responses.
export class LspFrameParser {
  private header: Buffer = Buffer.alloc(0);
  private body?: Buffer;
  private offset = 0;

  constructor(private readonly receive: (message: unknown) => void) {}

  push(data: Buffer): void {
    while (data.length) {
      if (!this.body) {
        const fragment = data.subarray(0, 8192 - this.header.length);
        const head = this.header.length ? Buffer.concat([this.header, fragment]) : fragment;
        const end = head.indexOf("\r\n\r\n");
        if (end < 0) {
          if (head.length >= 8192) throw new Error("LSP header too long");
          this.header = head;
          return;
        }
        const lengths = [...head.toString("ascii", 0, end).matchAll(/^Content-Length:[ \t]*(\d+)[ \t]*\r?$/gimu)];
        const size = Number(lengths[0]?.[1]);
        if (lengths.length !== 1 || !Number.isSafeInteger(size) || size <= 0 || size > 64 * 1024 * 1024) {
          throw new Error("Invalid LSP Content-Length");
        }
        data = data.subarray(end + 4 - this.header.length);
        this.header = Buffer.alloc(0);
        this.body = Buffer.allocUnsafe(size);
        this.offset = 0;
      }
      const bytes = Math.min(data.length, this.body.length - this.offset);
      data.copy(this.body, this.offset, 0, bytes);
      this.offset += bytes;
      data = data.subarray(bytes);
      if (this.offset === this.body.length) {
        const complete = this.body;
        this.body = undefined;
        this.receive(JSON.parse(complete.toString("utf8")));
      }
    }
  }
}

type Dict = Record<string, unknown>;
function record(value: unknown): Dict {
  return value && typeof value === "object" ? value as Dict : {};
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

class RpcClient {
  private nextId = 0;
  private pending = new Map<number, Pending>();
  private ended = false;
  private closed: Promise<void>;
  private stopped?: Promise<void>;
  private terminating?: Promise<void>;

  constructor(private readonly child: ChildProcessWithoutNullStreams,
    private readonly folder: { uri: string; name: string },
    private readonly notify: (method: string, params: Dict) => void, private readonly onError: (error: Error) => void,
    private readonly terminate: () => void | Promise<void>) {
    const parser = new LspFrameParser((message) => this.receive(record(message)));
    child.stdout.on("data", (chunk: Buffer) => {
      try { parser.push(chunk); } catch (error) { this.fail(asError(error)); }
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-2048); });
    child.stdin.on("error", (e) => this.fail(e));
    child.stdout.on("error", (e) => this.fail(e));
    child.stderr.on("error", (e) => this.fail(e));
    child.once("error", (e) => this.fail(e));
    this.closed = new Promise((resolve) => child.once("close", (code, signal) => {
      this.fail(new Error(stderr.trim() || `Language server exited (${code ?? signal})`));
      resolve();
    }));
  }

  private fail(error: Error): void {
    if (this.ended) return;
    this.ended = true;
    for (const wait of this.pending.values()) { clearTimeout(wait.timer); wait.reject(error); }
    this.pending.clear();
    if (!this.stopped) this.onError(error);
    if (this.child.exitCode === null && this.child.signalCode === null) void this.forceStop();
  }

  private forceStop(): Promise<void> {
    return this.terminating ??= Promise.resolve().then(this.terminate);
  }

  private send(message: Dict): void {
    if (this.ended || !this.child.stdin.writable) throw new Error("Language server connection closed");
    const json = JSON.stringify({ jsonrpc: "2.0", ...message });
    this.child.stdin.write(`Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`, (error) => {
      if (error) this.fail(error);
    });
  }

  notification(method: string, params?: unknown): void { this.send({ method, params }); }

  request(method: string, params?: unknown, timeoutMs = 8000): Promise<unknown> {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
        if (!this.ended) {
          try { this.notification("$/cancelRequest", { id }); } catch (error) { this.fail(asError(error)); }
        }
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try { this.send({ id, method, params }); } catch (error) { this.fail(asError(error)); clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }

  private receive(message: Dict): void {
    if (message.jsonrpc !== "2.0") throw new Error("Invalid JSON-RPC message");
    const { method, id } = message;
    if (typeof method === "string") {
      const params = record(message.params);
      if (id === undefined) this.notify(method, params);
      else if (method === "workspace/configuration") {
        this.send({ id, result: Array.isArray(params.items) ? params.items.map(() => null) : [] });
      } else if (method === "workspace/workspaceFolders") {
        this.send({ id, result: [this.folder] });
      } else if (["window/workDoneProgress/create", "client/registerCapability", "client/unregisterCapability", "window/showMessageRequest"].includes(method)) {
        this.send({ id, result: null });
      } else this.send({ id, error: { code: -32601, message: `Unsupported method: ${method}` } });
    } else if (typeof id === "number") {
      const wait = this.pending.get(id);
      if (!wait) return;
      clearTimeout(wait.timer);
      this.pending.delete(id);
      if (message.error) wait.reject(new Error(String(record(message.error).message ?? "LSP request failed")));
      else wait.resolve(message.result);
    }
  }

  stop(): Promise<void> {
    if (this.stopped) return this.stopped;
    this.stopped = Promise.resolve().then(async () => {
      if (!this.ended) {
        for (const [id, wait] of this.pending) {
          clearTimeout(wait.timer);
          wait.reject(new Error("Language server stopped"));
          this.pending.delete(id);
          try { this.notification("$/cancelRequest", { id }); } catch { break; }
        }
        try {
          await this.request("shutdown", null, 800);
          this.notification("exit");
          this.child.stdin.end();
        } catch { void this.forceStop(); }
      }
      const timer = setTimeout(() => void this.forceStop(), 800);
      try { await this.closed; } finally { clearTimeout(timer); }
      await this.terminating;
    });
    return this.stopped;
  }
}

const position = z.object({ line: z.number().int().nonnegative(), character: z.number().int().nonnegative() });
const range = z.object({ start: position, end: position });
const textEdit = z.object({ range, newText: z.string() });
const diagnostic = z.object({ range, message: z.string(), severity: z.number().optional(), source: z.string().optional(), code: z.union([z.string(), z.number()]).optional() });
const completionItem = z.object({
  label: z.string(), kind: z.number().optional(), detail: z.string().optional(), documentation: z.unknown().optional(),
  insertText: z.string().optional(), insertTextFormat: z.number().optional(), sortText: z.string().optional(), filterText: z.string().optional(),
  textEdit: z.union([textEdit, z.object({ newText: z.string(), insert: range, replace: range })]).optional(),
  additionalTextEdits: textEdit.array().optional(),
});
function editorRange(r: z.infer<typeof range>) {
  return { startLine: r.start.line + 1, startColumn: r.start.character + 1, endLine: r.end.line + 1, endColumn: r.end.character + 1 };
}
function edits(value: unknown): LspTextEdit[] {
  return textEdit.array().parse(value).map((edit) => ({ ...editorRange(edit.range), newText: edit.newText }));
}
function markdown(value: unknown): string {
  if (Array.isArray(value)) return value.map(markdown).filter(Boolean).join("\n\n");
  if (typeof value === "string") return value;
  const { value: body, language } = record(value);
  if (typeof body !== "string") return "";
  if (typeof language !== "string") return body;
  let length = 3;
  for (const match of body.matchAll(/`+/gu)) length = Math.max(length, match[0].length + 1);
  const fence = "`".repeat(length);
  return `${fence}${language}\n${body}\n${fence}`;
}
function asError(e: unknown): Error { return e instanceof Error ? e : new Error(String(e)); }
function filePath(uri: unknown, windows: boolean): string | null {
  try { return typeof uri === "string" ? fileURLToPath(uri, { windows }) : null; } catch { return null; }
}
function fileUri(path: string, windows: boolean): string {
  const url = pathToFileURL(path, { windows });
  // Drive letters are case-insensitive, and a drive root needs exactly one slash after the colon.
  if (windows) url.pathname = url.pathname.replace(/^\/([a-z]):\/+/iu, (_prefix, drive: string) => `/${drive.toUpperCase()}:/`);
  return url.href;
}
function documentKey(path: string, windows: boolean): string {
  return fileUri(windows ? path.toLowerCase() : path, windows);
}
function absolutePath(path: string, windows: boolean): boolean {
  return !path.includes("\0") && (windows ? win32.isAbsolute(path) && win32.parse(path).root.length > 1 : posix.isAbsolute(path));
}
function inside(root: string, path: string, pathApi: typeof posix): boolean {
  const relative = pathApi.relative(root, path);
  return absolutePath(path, pathApi === win32) && !!relative && relative !== ".."
    && !relative.startsWith(".." + pathApi.sep) && !pathApi.isAbsolute(relative);
}
async function isRegularFile(path: string): Promise<boolean> {
  try { return (await stat(path)).isFile(); } catch { return false; }
}

interface Session {
  language: LspLanguageId;
  state: LspServerStatusEntry["state"];
  error?: string;
  client?: RpcClient;
  starting?: Promise<RpcClient | undefined>;
  stopping?: Promise<void>;
  includeSavedText?: boolean;
  generation: number;
  lastUse: number;
  documents: Map<string, LspDocumentSyncRequest>;
  diagnosticPaths: Map<string, string>;
}
interface Workspace {
  host: HostRecord;
  local: boolean;
  windows: boolean;
  pathApi: typeof posix;
  root: string;
  settings: LspWorkspaceRequest;
  sessions: Map<LspLanguageId, Session>;
  available: Map<LspLanguageId, string>;
  renameQueue?: Promise<void>;
}
type LspEvent = Extract<SurfaceWorkbenchEvent, { type: "lsp-status" | "lsp-diagnostics" }>;
interface Options {
  runner: RemoteCommandRunner;
  spawner: RemoteProcessSpawner;
  emit(event: LspEvent): void;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  spawn?: (file: string, args: string[], options: SpawnOptionsWithoutStdio) => ChildProcessWithoutNullStreams;
  isFile?: (path: string) => boolean;
  killTree?: typeof killProcessTree;
}

// Check both the lexical and physical workspace boundary. Work on regular files and
// compare the original bytes again immediately before committing each atomic replacement.
const CHECK_FILE = `
root=$(cd -P -- "$1" && pwd -P) || exit 1
dir=$(cd -P -- "$(dirname -- "$2")" && pwd -P) || exit 1
case "$dir/" in "\${root%/}/"*) ;; *) exit 1;; esac
[ -f "$2" ] && [ ! -L "$2" ] || exit 1
`;
const WRITE_FILE = CHECK_FILE + `
set -eu
umask 077
tmp=$(mktemp "$dir/.moshi-rename.XXXXXXXX")
trap 'rm -f -- "$tmp"' EXIT
cat > "$tmp"
if command -v sha256sum >/dev/null; then digest=$(sha256sum < "$2"); else digest=$(shasum -a 256 < "$2"); fi
[ "\${digest%% *}" = "$3" ] || { echo 'File changed during rename' >&2; exit 1; }
mode=$(stat -c %a -- "$2" 2>/dev/null) || mode=$(stat -f %Lp "$2")
chmod "$mode" "$tmp"
mv -f -- "$tmp" "$2"`;

async function checkedWindowsFile(root: string, path: string) {
  const [physicalRoot, directory] = await Promise.all([realpath(root), realpath(win32.dirname(path))]);
  const file = win32.join(directory, win32.basename(path));
  if (!inside(physicalRoot, file, win32) || win32.basename(file).includes(":")) throw new Error("Rename target outside workspace");
  const info = await lstat(file);
  if (!info.isFile()) throw new Error("Rename requires a regular file");
  return { file, directory, mode: info.mode & 0o777 };
}

async function replaceWindowsFile(root: string, path: string, original: string, replacement: string) {
  const { file, directory, mode } = await checkedWindowsFile(root, path);
  const temporary = win32.join(directory, `.moshi-rename.${randomUUID()}`);
  const handle = await open(temporary, "wx", mode);
  try {
    try { await handle.writeFile(replacement, "utf8"); } finally { await handle.close(); }
    const current = await checkedWindowsFile(root, path);
    if (current.file !== file || !(await readFile(file)).equals(Buffer.from(original))) {
      throw new Error("File changed during rename");
    }
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

function applyEdits(content: string, changes: LspTextEdit[]): string {
  const starts = [0];
  const ends: number[] = [];
  for (const match of content.matchAll(/\r\n|\r|\n/gu)) {
    ends.push(match.index);
    starts.push(match.index + match[0].length);
  }
  ends.push(content.length);
  const offset = (line: number, column: number) => {
    const start = starts[line - 1];
    if (start === undefined || column < 1 || start + column - 1 > ends[line - 1]) throw new Error("Rename range outside file");
    return start + column - 1;
  };
  const spans = changes.map((e, index) => ({ start: offset(e.startLine, e.startColumn), end: offset(e.endLine, e.endColumn), text: e.newText, index }));
  spans.sort((a, b) => b.start - a.start || b.end - a.end || b.index - a.index);
  let boundary = content.length;
  const parts: string[] = [];
  for (const { start, end, text } of spans) {
    if (end < start || end > boundary) throw new Error("Invalid overlapping rename edits");
    parts.push(content.slice(end, boundary), text);
    boundary = start;
  }
  parts.push(content.slice(0, boundary));
  return parts.reverse().join("");
}

export class LspManagerService {
  private workspaces = new Map<string, Workspace>();
  private probes = new Map<string, { until: number; value: Promise<Map<LspLanguageId, string>> }>();
  private localRunner = new ExecFileProcessRunner();
  private disposed = false;
  private readonly gc: NodeJS.Timeout;
  private readonly platform: NodeJS.Platform;

  constructor(private readonly options: Options) {
    this.platform = options.platform ?? process.platform;
    this.gc = setInterval(() => {
      for (const ws of this.workspaces.values()) for (const session of ws.sessions.values()) {
        if (session.state === "running" && Date.now() - session.lastUse >= 15 * 60_000) void this.stop(ws, session);
      }
      for (const [key, probe] of this.probes) if (probe.until <= Date.now()) this.probes.delete(key);
    }, 30_000);
    this.gc.unref();
  }

  private workspace(host: HostRecord, local: boolean, req: LspWorkspaceRequest): Workspace {
    if (this.disposed) throw new Error("LSP manager disposed");
    const windows = local && this.platform === "win32";
    const pathApi = windows ? win32 : posix;
    if (host.id !== req.hostId || !absolutePath(req.rootPath, windows)) throw new Error("Invalid LSP workspace");
    const root = pathApi.resolve(req.rootPath);
    const key = JSON.stringify([host.id, local, windows ? documentKey(root, true) : root]);
    let ws = this.workspaces.get(key);
    if (!ws) {
      ws = { host, local, windows, pathApi, root, settings: { hostId: host.id, rootPath: windows ? req.rootPath : root },
        sessions: new Map(), available: new Map() };
      this.workspaces.set(key, ws);
    }
    if (req.customPaths) ws.settings.customPaths = req.customPaths;
    if (req.compileCommandsPath !== undefined) ws.settings.compileCommandsPath = req.compileCommandsPath;
    return ws;
  }

  private async shell(ws: Workspace, script: string, args: string[], stdin?: string): Promise<string> {
    const argv = ["sh", "-c", script, "moshi-lsp", ...args];
    const options = { timeoutMs: 8000, stdin };
    const res = ws.local ? await this.localRunner.run(argv[0], argv.slice(1), options) : await this.options.runner.run(ws.host, argv, options);
    if (res.exitCode !== 0) throw new Error(res.stderr || "Language server host command failed");
    return res.stdout;
  }

  private windowsCommandOptions(ws: Workspace) {
    return { cwd: ws.root, env: this.options.env ?? process.env, isFile: this.options.isFile ?? isRegularFile };
  }

  private async probeWindows(ws: Workspace, paths: string[]): Promise<Map<LspLanguageId, string>> {
    const found = new Map<LspLanguageId, string>();
    const options = this.windowsCommandOptions(ws);
    await Promise.all(LSP_LANGUAGE_IDS.map(async (language, i) => {
      const defaults = registry[language].commands.filter((command) => !command.startsWith("/"));
      for (const candidate of [paths[i], ...defaults]) {
        if (!candidate) continue;
        for (const file of windowsExecutableCandidates(candidate, options)) {
          if (await options.isFile(file)) { found.set(language, file); return; }
        }
      }
    }));
    return found;
  }

  private async probe(ws: Workspace): Promise<Map<LspLanguageId, string>> {
    const paths = LSP_LANGUAGE_IDS.map((lang) => ws.settings.customPaths?.[lang]?.trim() || "");
    const key = JSON.stringify([ws.host.id, ws.local, paths, ws.windows ? ws.root : null]);
    let cached = this.probes.get(key);
    if (!cached || cached.until <= Date.now()) {
      const args = LSP_LANGUAGE_IDS.flatMap((lang, i) => [lang, String(registry[lang].commands.length + 1), paths[i], ...registry[lang].commands]);
      const value = ws.windows ? this.probeWindows(ws, paths) : this.shell(ws, PROBE, args).then((out) => {
        const found = new Map<LspLanguageId, string>();
        for (const line of out.split("\n")) {
          const tab = line.indexOf("\t");
          if (tab > 0 && line.length > tab + 1) found.set(line.slice(0, tab) as LspLanguageId, line.slice(tab + 1));
        }
        return found;
      });
      cached = { until: Date.now() + 60_000, value };
      this.probes.set(key, cached);
    }
    try { ws.available = await cached.value; } catch (error) { this.probes.delete(key); throw error; }
    return ws.available;
  }

  private statuses(ws: Workspace): LspServerStatusEntry[] {
    return LSP_LANGUAGE_IDS.map((language) => {
      const command = ws.available.get(language) ?? null;
      const session = ws.sessions.get(language);
      return { language, command, available: !!command, serverName: ws.pathApi.basename(command || registry[language].commands[0]),
        state: session && session.state !== "idle" && session.state !== "unavailable" ? session.state : command ? "idle" : "unavailable",
        error: session?.error, installHint: registry[language].hint };
    });
  }
  private transition(ws: Workspace, session: Session, state: Session["state"], error?: string): void {
    session.state = state;
    session.error = error;
    if (!this.disposed) this.options.emit({ type: "lsp-status", hostId: ws.host.id, rootPath: ws.settings.rootPath, statuses: this.statuses(ws) });
  }
  async getStatus(host: HostRecord, isLocal: boolean, req: LspWorkspaceRequest): Promise<LspServerStatusEntry[]> {
    const ws = this.workspace(host, isLocal, req);
    await this.probe(ws);
    return this.statuses(ws);
  }

  private session(ws: Workspace, language: LspLanguageId): Session {
    let session = ws.sessions.get(language);
    if (!session) {
      session = { language, state: "idle", documents: new Map(), diagnosticPaths: new Map(), generation: 0, lastUse: Date.now() };
      ws.sessions.set(language, session);
    }
    session.lastUse = Date.now();
    return session;
  }

  private publish(ws: Workspace, session: Session, path: string, diagnostics: LspDiagnosticItem[]): void {
    const key = documentKey(path, ws.windows);
    if (diagnostics.length) session.diagnosticPaths.set(key, path);
    else session.diagnosticPaths.delete(key);
    if (!this.disposed) this.options.emit({ type: "lsp-diagnostics", hostId: ws.host.id, rootPath: ws.settings.rootPath, path, diagnostics });
  }
  private receive(ws: Workspace, session: Session, method: string, params: Dict): void {
    if (method !== "textDocument/publishDiagnostics" || !Array.isArray(params.diagnostics)) return;
    const decoded = filePath(params.uri, ws.windows);
    if (!decoded) return;
    const key = documentKey(decoded, ws.windows);
    const doc = session.documents.get(key);
    if (typeof params.version === "number" && doc && params.version < doc.version) return;
    const path = ws.windows ? session.diagnosticPaths.get(key) ?? doc?.path ?? decoded : decoded;
    const severities = ["error", "warning", "info", "hint"] as const;
    this.publish(ws, session, path, params.diagnostics.flatMap((raw) => {
      const d = diagnostic.safeParse(raw).data;
      return d ? [{ path, relativePath: ws.pathApi.relative(ws.root, path), ...editorRange(d.range),
        severity: severities[(d.severity ?? 1) - 1] ?? "info", message: d.message, source: d.source, code: d.code?.toString() }] : [];
    }));
  }

  private didOpen(client: RpcClient, uri: string, doc: LspDocumentSyncRequest): void {
    client.notification("textDocument/didOpen", { textDocument: { uri, languageId: doc.languageId, version: doc.version, text: doc.text } });
  }

  private async spawnWindows(ws: Workspace, language: LspLanguageId, command: string, args: string[]) {
    const start = this.options.spawn ?? spawn;
    const options = this.windowsCommandOptions(ws);
    if (language === "cpp") {
      for (const candidate of [ws.settings.compileCommandsPath, ".", "build", "cpp/build", "out"]) {
        if (!candidate) continue;
        const path = win32.resolve(ws.root, candidate);
        const directory = await options.isFile(path) ? win32.dirname(path) : path;
        if (await options.isFile(win32.join(directory, "compile_commands.json"))) {
          args.push(`--compile-commands-dir=${directory}`);
          break;
        }
      }
    }
    const { file, args: commandArgs, windowsVerbatimArguments } = buildWindowsCommand(command, args, {
      ...options, isFile: (file) => file === command, // already resolved by probeWindows
    });
    return start(file, commandArgs, { stdio: "pipe", cwd: options.cwd, env: options.env, windowsHide: true, windowsVerbatimArguments });
  }

  private ensure(ws: Workspace, s: Session): Promise<RpcClient | undefined> {
    if (this.disposed) return Promise.resolve(undefined);
    if (s.stopping) return s.stopping.then(() => this.ensure(ws, s));
    if (s.starting) return s.starting;
    if (s.client) return Promise.resolve(s.client);
    const generation = s.generation;
    const current = () => !this.disposed && s.generation === generation;
    const start = async () => {
      let client: RpcClient | undefined;
      try {
        const command = (await this.probe(ws)).get(s.language);
        if (!current()) return;
        if (!command) { this.transition(ws, s, "unavailable"); return; }
        this.transition(ws, s, "starting");
        const args: string[] = [];
        if (s.language === "cpp") args.push("--background-index", "--clang-tidy=false", "--header-insertion=never");
        const server = ws.windows ? win32.basename(command).replace(/\.(?:com|exe|cmd|bat)$/iu, "").toLowerCase() : posix.basename(command);
        if (s.language === "typescript" || (s.language === "python" && server !== "pylsp")) args.push("--stdio");
        const folder = { uri: fileUri(ws.root, ws.windows), name: ws.pathApi.basename(ws.root) || ws.root };
        const argv = ["sh", "-c", LAUNCH, "moshi-lsp", ws.root, s.language, ws.settings.compileCommandsPath ?? "", command, ...args];
        const child = ws.windows ? await this.spawnWindows(ws, s.language, command, args) : ws.local
          ? (this.options.spawn ?? spawn)(argv[0], argv.slice(1), { stdio: "pipe", detached: true, env: this.options.env })
          : await this.options.spawner.spawnStream(ws.host, argv);
        client = new RpcClient(child, folder, (method, params) => {
          if (current()) this.receive(ws, s, method, params);
        }, (error) => {
          if (!current()) return;
          s.client = undefined;
          for (const path of s.diagnosticPaths.values()) this.publish(ws, s, path, []);
          this.transition(ws, s, "error", error.message);
        }, () => {
          if (ws.local) return (this.options.killTree ?? killProcessTree)(child, "SIGKILL", { platform: this.platform });
          child.kill("SIGKILL");
        });
        if (!current()) { await client.stop(); return; }
        s.client = client;
        const init = await client.request("initialize", {
          processId: ws.local ? process.pid : null, rootUri: folder.uri, workspaceFolders: [folder],
          capabilities: { general: { positionEncodings: ["utf-16"] }, workspace: { workspaceFolders: true, configuration: true, workspaceEdit: { documentChanges: true } },
            textDocument: { synchronization: { didSave: true }, definition: { linkSupport: true },
              hover: { contentFormat: ["markdown", "plaintext"] }, completion: { completionItem: { documentationFormat: ["markdown", "plaintext"], snippetSupport: true } } } },
        }, 12_000);
        if (!current()) return;
        const sync = record(record(record(init).capabilities).textDocumentSync);
        s.includeSavedText = record(sync.save).includeText === true;
        client.notification("initialized", {});
        for (const doc of s.documents.values()) this.didOpen(client, fileUri(doc.path, ws.windows), doc);
        this.transition(ws, s, "running");
        return client;
      } catch (error) {
        if (current()) {
          s.client = undefined;
          if (s.state !== "error") this.transition(ws, s, "error", asError(error).message);
        }
        if (client) await client.stop();
      }
    };
    s.starting = start().finally(() => { if (current()) s.starting = undefined; });
    return s.starting;
  }

  private async stop(ws: Workspace, s: Session): Promise<void> {
    if (s.stopping) return s.stopping;
    s.generation++;
    const { client, starting } = s;
    s.client = undefined;
    s.starting = undefined;
    for (const path of s.diagnosticPaths.values()) this.publish(ws, s, path, []);
    this.transition(ws, s, "idle");
    s.stopping = Promise.all([client?.stop(), starting]).then(() => {}).finally(() => { s.stopping = undefined; });
    await s.stopping;
  }
  async restart(host: HostRecord, isLocal: boolean, req: LspWorkspaceRequest): Promise<LspServerStatusEntry[]> {
    const ws = this.workspace(host, isLocal, req);
    this.probes.clear();
    const sessions = req.language ? [this.session(ws, req.language)] : [...ws.sessions.values()];
    await Promise.all(sessions.map(async (s) => { await this.stop(ws, s); if (!this.disposed) await this.ensure(ws, s); }));
    return this.getStatus(host, isLocal, req);
  }
  async dispose(): Promise<void> {
    this.disposed = true;
    clearInterval(this.gc);
    const stops = [...this.workspaces.values()].flatMap((ws) => [...ws.sessions.values()].map((s) => this.stop(ws, s)));
    this.workspaces.clear();
    this.probes.clear();
    await Promise.all(stops);
  }

  async syncDocument(host: HostRecord, isLocal: boolean, req: LspDocumentSyncRequest): Promise<void> {
    const language = mapMonacoLanguageToLsp(req.languageId);
    if (!language) return;
    const ws = this.workspace(host, isLocal, req);
    const s = this.session(ws, language);
    if (!absolutePath(req.path, ws.windows)) return;
    const key = documentKey(req.path, ws.windows);
    const previous = s.documents.get(key);
    const path = ws.windows ? previous?.path ?? req.path : req.path;
    const uri = fileUri(path, ws.windows);
    if (!previous && req.action !== "open") return;
    const client = s.state === "running" ? s.client : undefined;
    if (req.action === "close") {
      s.documents.delete(key);
      client?.notification("textDocument/didClose", { textDocument: { uri } });
      const diagnosticPath = s.diagnosticPaths.get(key);
      if (diagnosticPath) this.publish(ws, s, diagnosticPath, []);
      return;
    }
    if (previous && req.version < previous.version) return;
    const doc = path === req.path ? req : { ...req, path };
    s.documents.set(key, doc);
    const saved = () => ({ textDocument: { uri }, ...(s.includeSavedText ? { text: req.text } : {}) });
    if (!client) {
      const started = await this.ensure(ws, s);
      if (req.action === "save" && started && s.documents.get(key) === doc) started.notification("textDocument/didSave", saved());
    } else {
      if (!previous) this.didOpen(client, uri, req);
      else if (req.version > previous.version || previous.text !== req.text) {
        client.notification("textDocument/didChange", { textDocument: { uri, version: req.version }, contentChanges: [{ text: req.text }] });
      }
      if (req.action === "save") client.notification("textDocument/didSave", saved());
    }
  }

  private async query(host: HostRecord, isLocal: boolean, req: LspPositionRequest | LspFormatRequest, method: string, extra: Dict = {}): Promise<unknown> {
    const language = mapMonacoLanguageToLsp(req.languageId);
    if (!language || !absolutePath(req.path, isLocal && this.platform === "win32")) return null;
    const ws = this.workspace(host, isLocal, req);
    const session = this.session(ws, language);
    const client = await this.ensure(ws, session);
    if (!client) return null;
    const path = ws.windows ? session.documents.get(documentKey(req.path, true))?.path ?? req.path : req.path;
    const params: Dict = { textDocument: { uri: fileUri(path, ws.windows) }, ...extra };
    if ("line" in req) params.position = { line: Math.max(0, req.line - 1), character: Math.max(0, req.column - 1) };
    return client.request(method, params).catch(() => null);
  }

  private async locations(ws: Workspace, session: Session | null, result: unknown, kind: SurfaceSymbolLocation["kind"]): Promise<SurfaceSymbolLocation[]> {
    const lineCache = new Map<string, string[] | null>();
    const readLine = async (path: string, lineNumber: number): Promise<string> => {
      const key = documentKey(path, ws.windows);
      let lines = lineCache.get(key);
      if (lines === undefined) {
        const openDoc = session?.documents.get(key);
        if (openDoc) {
          lines = openDoc.text.split(/\r?\n/u);
        } else if (ws.local) {
          try {
            const st = await stat(path);
            lines = st.isFile() && st.size <= 2 * 1024 * 1024 ? (await readFile(path, "utf8")).split(/\r?\n/u) : null;
          } catch {
            lines = null;
          }
        } else {
          lines = null;
        }
        lineCache.set(key, lines);
      }
      return (lines?.[lineNumber - 1] ?? "").trim().slice(0, 240);
    };
    const locations: SurfaceSymbolLocation[] = [];
    for (const raw of Array.isArray(result) ? result : [result]) {
      const loc = record(raw);
      const decoded = filePath(loc.uri ?? loc.targetUri, ws.windows);
      const r = range.safeParse(loc.range ?? loc.targetSelectionRange ?? loc.targetRange).data;
      if (!decoded || !r) continue;
      const path = ws.windows ? session?.documents.get(documentKey(decoded, true))?.path ?? decoded : decoded;
      const line = r.start.line + 1;
      locations.push({ path, relativePath: ws.pathApi.relative(ws.root, path), line, column: r.start.character + 1, preview: await readLine(path, line), kind });
    }
    return locations;
  }
  async definition(host: HostRecord, isLocal: boolean, req: LspPositionRequest): Promise<SurfaceSymbolLocation[]> {
    const ws = this.workspace(host, isLocal, req);
    const language = mapMonacoLanguageToLsp(req.languageId);
    const session = language ? this.session(ws, language) : null;
    return this.locations(ws, session, await this.query(host, isLocal, req, "textDocument/definition"), "definition");
  }
  async references(host: HostRecord, isLocal: boolean, req: LspPositionRequest): Promise<SurfaceSymbolLocation[]> {
    const ws = this.workspace(host, isLocal, req);
    const language = mapMonacoLanguageToLsp(req.languageId);
    const session = language ? this.session(ws, language) : null;
    return this.locations(ws, session, await this.query(host, isLocal, req, "textDocument/references", { context: { includeDeclaration: true } }), "reference");
  }
  async completion(host: HostRecord, isLocal: boolean, req: LspPositionRequest): Promise<LspCompletionItem[]> {
    const res = await this.query(host, isLocal, req, "textDocument/completion");
    const items = Array.isArray(res) ? res : record(res).items;
    return Array.isArray(items) ? items.slice(0, 80).flatMap((raw) => {
      const item = completionItem.safeParse(raw).data;
      if (!item) return [];
      const { textEdit: edit, additionalTextEdits, documentation, ...rest } = item;
      return [{ ...rest, insertText: edit?.newText ?? item.insertText, documentation: markdown(documentation) || undefined,
        ...(edit ? { range: editorRange("range" in edit ? edit.range : edit.replace) } : {}),
        ...(additionalTextEdits ? { additionalTextEdits: edits(additionalTextEdits) } : {}),
      }];
    }) : [];
  }
  async hover(host: HostRecord, isLocal: boolean, req: LspPositionRequest): Promise<LspHoverResult | null> {
    const hover = record(await this.query(host, isLocal, req, "textDocument/hover"));
    const contents = markdown(hover.contents);
    const r = range.safeParse(hover.range).data;
    return contents ? { contents, range: r && editorRange(r) } : null;
  }
  async formatDocument(host: HostRecord, isLocal: boolean, req: LspFormatRequest): Promise<LspTextEdit[]> {
    const r = req.range;
    const params: Dict = { options: { tabSize: req.tabSize, insertSpaces: req.insertSpaces } };
    if (r) params.range = { start: { line: r.startLine - 1, character: r.startColumn - 1 }, end: { line: r.endLine - 1, character: r.endColumn - 1 } };
    const result = await this.query(host, isLocal, req, r ? "textDocument/rangeFormatting" : "textDocument/formatting", params);
    return edits(result ?? []);
  }

  async renamePreview(host: HostRecord, isLocal: boolean, req: LspPositionRequest): Promise<LspRenamePreview | null> {
    if (!req.newName?.trim()) return null;
    const res = await this.query(host, isLocal, req, "textDocument/rename", { newName: req.newName });
    if (!res) return null;
    const ws = this.workspace(host, isLocal, req);
    const files = new Map<string, { path: string; edits: LspTextEdit[] }>();
    const add = (uri: unknown, raw: unknown, version?: unknown) => {
      const path = filePath(uri, ws.windows);
      if (!path || !inside(ws.root, path, ws.pathApi)) throw new Error("Rename target outside workspace");
      const key = documentKey(path, ws.windows);
      const open = [...ws.sessions.values()].flatMap((session) => session.documents.get(key) ?? []);
      if (typeof version === "number" && !open.some((doc) => doc.version === version)) {
        throw new Error("Document changed during rename");
      }
      const change = edits(raw);
      if (!change.length) return;
      const existing = files.get(key);
      if (existing) existing.edits.push(...change);
      else files.set(key, { path: ws.windows ? open[0]?.path ?? path : path, edits: change });
    };
    const result = record(res);
    for (const [uri, raw] of Object.entries(record(result.changes))) add(uri, raw);
    if (Array.isArray(result.documentChanges)) for (const value of result.documentChanges) {
      const change = record(value);
      if (change.kind) throw new Error("Rename requires an unsupported file operation");
      const doc = record(change.textDocument);
      add(doc.uri, change.edits, doc.version);
    }
    const editsByFile = [...files.values()].map(({ path, edits }) => ({ path, relativePath: ws.pathApi.relative(ws.root, path), edits }));
    return { editsByFile, totalEdits: editsByFile.reduce((n, file) => n + file.edits.length, 0) };
  }

  async renameApply(host: HostRecord, isLocal: boolean, req: LspPositionRequest): Promise<{ filesChanged: number; totalEdits: number; changedPaths: string[] }> {
    const ws = this.workspace(host, isLocal, req);
    const apply = (ws.renameQueue ?? Promise.resolve()).then(() => this.applyRename(ws, req));
    ws.renameQueue = apply.then(() => {}, () => {});
    return apply;
  }

  private async applyRename(ws: Workspace, req: LspPositionRequest) {
    const snapshots = new Map([...ws.sessions.values()].flatMap((s) => [...s.documents]));
    const preview = await this.renamePreview(ws.host, ws.local, req);
    const checkDocument = (path: string, content: string) => {
      const key = documentKey(path, ws.windows);
      for (const s of ws.sessions.values()) {
        const open = s.documents.get(key);
        if (open && (open.text !== content || open.version !== snapshots.get(key)?.version)) {
          throw new Error(`Save changes before renaming in ${path}`);
        }
      }
    };
    const digest = (text: string) => createHash("sha256").update(text).digest("hex");
    const replace = (path: string, original: string, text: string) => ws.windows
      ? replaceWindowsFile(ws.root, path, original, text)
      : this.shell(ws, WRITE_FILE, [ws.root, path, digest(original)], text);
    const writes = [];
    for (const { path, edits } of preview?.editsByFile ?? []) {
      const bytes = ws.windows
        ? await readFile((await checkedWindowsFile(ws.root, path)).file)
        : Buffer.from(await this.shell(ws, CHECK_FILE + 'base64 < "$2"', [ws.root, path]), "base64");
      const content = bytes.toString("utf8");
      if (!Buffer.from(content).equals(bytes)) throw new Error("Rename requires UTF-8 source text");
      checkDocument(path, content);
      writes.push({ path, original: content, text: applyEdits(content, edits) });
    }
    const committed: typeof writes = [];
    try {
      for (const write of writes) {
        checkDocument(write.path, write.original);
        await replace(write.path, write.original, write.text);
        committed.push(write);
      }
    } catch (error) {
      const conflicts: string[] = [];
      for (const write of committed.reverse()) {
        try { await replace(write.path, write.text, write.original); }
        catch { conflicts.push(write.path); }
      }
      if (conflicts.length) throw new Error(`${asError(error).message}. Unable to restore: ${conflicts.join(", ")}`);
      throw error;
    }
    return { filesChanged: writes.length, totalEdits: preview?.totalEdits ?? 0, changedPaths: writes.map((w) => w.path) };
  }
}
