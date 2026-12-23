import { execFile, spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import type { LspDocumentSyncRequest, LspPositionRequest, SurfaceWorkbenchEvent } from "../../shared/surface-workbench";
import type { RemoteCommandRunner } from "../providers/ccmux/ssh-runner";
import { killProcessTree } from "../terminal/process-tree";
import { LspFrameParser, LspManagerService, mapMonacoLanguageToLsp } from "./LspManagerService";
import { WorkspaceSymbolIndexService } from "./WorkspaceSymbolIndexService";

const host: HostRecord = {
  id: "host", displayName: "test", address: "test.invalid", username: "test", sshPort: 22,
  authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "",
};
const temporary: string[] = [];
const services: Array<{ dispose(): void | Promise<void> }> = [];
afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.dispose()));
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
async function directory() {
  const path = await mkdtemp(join(tmpdir(), "moshi-lsp-index-"));
  temporary.push(path);
  return path;
}

function runner() {
  const run = vi.fn<RemoteCommandRunner["run"]>(async (_host, argv, options) => new Promise((resolve, reject) => {
    const child = execFile(argv[0], argv.slice(1), { encoding: "utf8", timeout: options?.timeoutMs, signal: options?.signal,
      maxBuffer: 24 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") reject(error);
      else resolve({ exitCode: Number(error?.code ?? 0), stdout, stderr });
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(options?.stdin);
  }));
  return { run };
}
function frame(msg: unknown) {
  const body = JSON.stringify(msg);
  return Buffer.from(`Content-Length: ${Buffer.byteLength(body)}\r\nContent-Type: application/vscode-jsonrpc; charset=utf-8\r\n\r\n${body}`);
}

describe("LSP transport", () => {
  it("decodes split headers and UTF-8 code points, followed by multiple concatenated frames", () => {
    const messages = [{ jsonrpc: "2.0", id: 1, result: "初😀" }, { id: 2 }, { id: 3 }];
    const received: unknown[] = [];
    const parser = new LspFrameParser((m) => received.push(m));
    const bytes = frame(messages[0]);
    const split = bytes.indexOf(Buffer.from("😀")) + 1;
    parser.push(bytes.subarray(0, 5));
    parser.push(bytes.subarray(5, split));
    expect(received).toEqual([]);
    parser.push(Buffer.concat([bytes.subarray(split), ...messages.slice(1).map(frame)]));
    expect(received).toEqual(messages);
  });
  it("rejects missing, duplicate and oversized lengths", () => {
    for (const header of ["Other: 2", "Content-Length: 2\r\nContent-Length: 3", "Content-Length: 999999999"]) {
      expect(() => new LspFrameParser(() => {}).push(Buffer.from(header + "\r\n\r\n{}"))).toThrow(/Content-Length/u);
    }
  });
  it("maps the registered Monaco language families", () => {
    for (const id of ["c", "cpp", "objective-c", "objective-cpp", "cuda-cpp"]) expect(mapMonacoLanguageToLsp(id)).toBe("cpp");
    for (const id of ["javascript", "typescript", "javascriptreact", "typescriptreact"]) expect(mapMonacoLanguageToLsp(id)).toBe("typescript");
    for (const id of ["python", "java", "rust", "go"]) expect(mapMonacoLanguageToLsp(id)).toBe(id);
    expect(mapMonacoLanguageToLsp("markdown")).toBeNull();
  });
});
// A separate executable with its own frame reader; the fixture doesn't share the production transport.
const MOCK_SERVER = String.raw`
const fs = require("node:fs");
const {pathToFileURL, fileURLToPath} = require("node:url");
const windows = process.env.ELO_LSP_TEST_WIN32 === "1" ? true : undefined;
let input = Buffer.alloc(0), opened, version, root;
const log = (record) => fs.appendFileSync("requests.jsonl", JSON.stringify(record) + "\n");
const send = (message) => {
  const bytes = Buffer.from(JSON.stringify({jsonrpc:"2.0", ...message}));
  process.stdout.write(Buffer.concat([Buffer.from("Content-Length: " + bytes.length + "\r\n\r\n"), bytes]));
};
const serverUri = (uri) => windows
  ? pathToFileURL(fileURLToPath(uri, {windows}).toLowerCase(), {windows}).href.replace(/^file:\/\/\/([a-z]):/, (_, drive) => "file:///" + drive + "%3A")
  : uri;
const span = (a, b, line = 0) => ({start: { line, character: a }, end: { line, character: b }});
function receive({id, method, params}) {
  log({id, method, params});
  const doc = params?.textDocument;
  let result;
  if (method === "initialize") {
    root = fileURLToPath(params.rootUri, {windows});
    log({args:process.argv.slice(2), pid:process.pid});
    result = {capabilities: {textDocumentSync:1}};
  } else if (method === "textDocument/didOpen" || method === "textDocument/didChange") {
    opened = doc.uri; version = doc.version;
    send({method:"textDocument/publishDiagnostics", params:{uri:serverUri(doc.uri), version, diagnostics:[
      {range:span(4,7),severity:2,source:"mock",code:42,message:"警告😀"}]}});
  } else if (method === "textDocument/definition" && doc.uri === opened) {
    const loc = {uri:serverUri(opened), range:span(4,7)};
    result = params.position.character === 0 ? loc : params.position.character === 1 ? [loc] : [{targetUri:loc.uri, targetRange:span(0,7), targetSelectionRange:span(4,7)}];
  } else if (method === "textDocument/references") {
    result = params.context.includeDeclaration ? [{uri:opened,range:span(4,7)}] : [];
  } else if (method === "textDocument/completion") {
    const items = Array.from({length:83}, (_, i) => ({ label:"n"+i, kind:6, documentation:{kind:"markdown",value:"**doc**"}, textEdit:{newText:"insert",range:span(4,7)} }));
    items[1].textEdit = {newText:"replace",insert:span(4,5),replace:span(4,7)};
    items[1].additionalTextEdits = [{range:span(0,0),newText:"#include <utility>\n"}];
    result = params.position.character ? {isIncomplete:false,items} : items;
  } else if (method === "textDocument/hover") {
    if (params.position.line === 98) process.exit(17);
    if (params.position.line === 97) return;
    result = {contents:["说明",{language:"cpp",value:"int old;"},{kind:"markdown",value:"**ok**"}],range:span(4,7)};
  } else if (method === "textDocument/rename") {
    const change = (range) => ({range,newText:params.newName});
    const other = {textDocument:{uri:pathToFileURL(root+"/other.hpp", {windows}).href,version:null},edits:[change(span(0,3,1))]};
    result = windows
      ? {changes:{[opened]:[change(span(4,7))]}, documentChanges:[
        {textDocument:{uri:serverUri(opened),version},edits:[change(span(10,13))]}, other]}
      : {changes:{[opened]:[change(span(4,7)),change(span(10,13))]}, documentChanges:[other]};
  } else if (method === "textDocument/formatting" || method === "textDocument/rangeFormatting") {
    result = [{range:params.range || span(0,3),newText:"formatted"}];
  } else if (method === "shutdown") {
    if (process.env.ELO_LSP_TEST_HANG === "1") return;
    result = null;
  }
  else if (method === "exit") process.exit(0);
  if (id !== undefined) send({id,result:result ?? null});
}
process.stdin.on("data", (data) => {
  input = Buffer.concat([input,data]);
  for (;;) {
    const end = input.indexOf("\r\n\r\n");
    if (end < 0) break;
    const n = Number(/Content-Length: (\d+)/i.exec(input.toString("ascii",0,end))[1]);
    if (input.length < end+4+n) break;
    receive(JSON.parse(input.toString("utf8",end+4,end+4+n)));
    input = input.subarray(end+4+n);
  }
});
`;

async function lspFixture(local: boolean) {
  const root = await directory();
  const windows = local && process.platform === "win32";
  const server = join(root, windows ? "mock clangd.cmd" : "mock clangd");
  if (windows) {
    await writeFile(join(root, "mock-server.cjs"), MOCK_SERVER);
    await writeFile(server, `@"${process.execPath}" "%~dp0mock-server.cjs" %*\r\n`);
  } else {
    await writeFile(server, "#!" + process.execPath + "\n" + MOCK_SERVER, { mode: 0o700 });
  }
  await mkdir(join(root, "cpp", "build"), { recursive: true });
  await writeFile(join(root, "cpp/build/compile_commands.json"), "[]");
  const path = join(root, "含 #%.cpp");
  const source = "int old = old;\r\n";
  await writeFile(path, source);
  await writeFile(join(root, "other.hpp"), "// 😀\r\nold\r\n");
  await chmod(path, 0o640);
  const remote = runner();
  const procs: ChildProcessWithoutNullStreams[] = [];
  const spawnStream = vi.fn(async (_host: HostRecord, argv: readonly string[]) => {
    const p = spawn(argv[0], argv.slice(1), { stdio: "pipe" });
    procs.push(p);
    return p;
  });
  const events: SurfaceWorkbenchEvent[] = [];
  const service = new LspManagerService({ runner: remote, spawner: { spawnStream }, platform: local ? undefined : "win32",
    emit: (e) => { events.push(e); } });
  services.push(service);
  const req: LspPositionRequest = { hostId: host.id, rootPath: root, path, languageId: "cpp", line: 1, column: 5,
    customPaths: { cpp: server }, newName: "replacement" };
  const doc: LspDocumentSyncRequest = { ...req, version: 1, text: source, action: "open" };
  const trace = async (): Promise<Array<{id?: number; method?: string; params?: any; args?: string[]}>> =>
    (await readFile(join(root, "requests.jsonl"), "utf8")).trim().split("\n").map((s) => JSON.parse(s));
  return { root, path, server, source, remote, spawnStream, procs, events, service, req, doc, local, trace };
}

describe("LspManagerService over real stdio", () => {
  it.each(process.platform === "win32" ? [true] : [true, false])("synchronizes and queries a server, applies a multi-file rename and exits (local=%s)", async (local) => {
    const { root, path, server, source, remote, spawnStream, procs, events, service, req, doc, trace } = await lspFixture(local);
    expect((await service.getStatus(host, local, req)).find((s) => s.language === "cpp")).toMatchObject({ command: server, state: "idle" });
    expect((await service.getStatus(host, local, req)).every((s) => !!s.installHint)).toBe(true);
    await Promise.all([service.syncDocument(host, local, doc), service.syncDocument(host, local, doc)]);
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ type: "lsp-diagnostics", path, hostId: host.id, rootPath: root,
      diagnostics: [expect.objectContaining({ startLine: 1, startColumn: 5, endColumn: 8, severity: "warning", code: "42", message: "警告😀" })] })));
    expect(spawnStream).toHaveBeenCalledTimes(local ? 0 : 1);
    expect(remote.run).toHaveBeenCalledTimes(local ? 0 : 1);
    for (const column of [1, 2, 5]) {
      expect(await service.definition(host, local, { ...req, column })).toEqual([expect.objectContaining({ path, line: 1, column: 5, kind: "definition" })]);
    }
    expect(await service.references(host, local, req)).toEqual([expect.objectContaining({ path, kind: "reference" })]);
    for (const column of [1, 5]) {
      const completions = await service.completion(host, local, { ...req, column });
      expect(completions).toHaveLength(80);
      expect(completions[0]).toMatchObject({ label: "n0", insertText: "insert", documentation: "**doc**",
        range: { startLine: 1, startColumn: 5, endLine: 1, endColumn: 8 } });
      expect(completions[1]).toMatchObject({ insertText: "replace", range: { startLine: 1, startColumn: 5, endLine: 1, endColumn: 8 },
        additionalTextEdits: [{ startLine: 1, startColumn: 1, endLine: 1, endColumn: 1, newText: "#include <utility>\n" }] });
    }
    expect(await service.hover(host, local, req)).toMatchObject({ contents: "说明\n\n```cpp\nint old;\n```\n\n**ok**",
      range: { startLine: 1, startColumn: 5, endLine: 1, endColumn: 8 } });
    expect(await service.formatDocument(host, local, { ...req, insertSpaces: true, tabSize: 2 })).toMatchObject([{ startColumn: 1, endColumn: 4, newText: "formatted" }]);
    const range = { startLine: 1, startColumn: 2, endLine: 1, endColumn: 6 };
    expect(await service.formatDocument(host, local, { ...req, range, tabSize: 4, insertSpaces: false })).toEqual([{ ...range, newText: "formatted" }]);
    expect(await service.renamePreview(host, local, req)).toMatchObject({ totalEdits: 3, editsByFile: [{ path, edits: [{ startColumn: 5 }, { startColumn: 11 }] }, { relativePath: "other.hpp", edits: [{ startLine: 2 }] }] });
    await service.syncDocument(host, local, { ...doc, action: "change", version: 2, text: source + "// unsaved" });
    await expect(service.renameApply(host, local, req)).rejects.toThrow(/Save changes/u);
    await service.syncDocument(host, local, { ...doc, action: "change", version: 3 });
    await service.syncDocument(host, local, { ...doc, action: "save", version: 3 });
    expect(await service.renameApply(host, local, req)).toEqual({ filesChanged: 2, totalEdits: 3, changedPaths: [path, join(root, "other.hpp")] });
    expect(await readFile(path, "utf8")).toBe("int replacement = replacement;\r\n");
    expect(await readFile(join(root, "other.hpp"), "utf8")).toBe("// 😀\r\nreplacement\r\n");
    if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o640);
    await service.syncDocument(host, local, { ...doc, action: "close", version: 3 });
    await service.dispose();
    const log = await trace();
    expect(log.find((m) => m.args)?.args).toEqual(["--background-index", "--clang-tidy=false", "--header-insertion=never", expect.stringContaining(join("cpp", "build"))]);
    expect(log.filter((m) => m.method === "textDocument/didOpen")).toHaveLength(1);
    expect(log.find((m) => m.method === "textDocument/didOpen")?.params.textDocument.uri).toBe(pathToFileURL(path).href);
    expect(log.find((m) => m.method === "textDocument/didChange")?.params.contentChanges).toEqual([{ text: source + "// unsaved" }]);
    expect(log.map((m) => m.method)).toEqual(expect.arrayContaining(["initialize", "initialized", "textDocument/didSave", "textDocument/didClose", "shutdown", "exit"]));
    expect(procs.every((p) => p.exitCode === 0)).toBe(true);
  });

  it("clears stale diagnostics on crash and replays open documents after restart", async () => {
    const { service, doc, req, events, trace } = await lspFixture(true);
    await service.syncDocument(host, true, doc);
    expect(await service.hover(host, true, { ...req, line: 99 })).toBeNull();
    expect((await service.getStatus(host, true, req))[0]).toMatchObject({ state: "error" });
    expect(events).toContainEqual(expect.objectContaining({ type: "lsp-diagnostics", path: req.path, diagnostics: [] }));
    await service.restart(host, true, { ...req, language: "cpp" });
    expect(await service.definition(host, true, req)).toHaveLength(1);
    expect((await trace()).filter((m) => m.method === "textDocument/didOpen")).toHaveLength(2);
  });

  it("reaps an idle server and restores the open text on the next semantic request", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    try {
      const { service, doc, req, trace } = await lspFixture(true);
      await service.syncDocument(host, true, doc);
      vi.advanceTimersByTime(15 * 60_000);
      expect((await service.getStatus(host, true, req))[0].state).toBe("idle");
      expect(await service.definition(host, true, req)).toHaveLength(1);
      const log = await trace();
      expect(log.filter((m) => m.method === "initialize")).toHaveLength(2);
      expect(log.filter((m) => m.method === "textDocument/didOpen")).toHaveLength(2);
      expect(log.map((m) => m.method)).toContain("exit");
    } finally { vi.useRealTimers(); }
  });

  it("times out an unanswered query, cancels its id and continues serving requests", async () => {
    const { service, doc, req, trace } = await lspFixture(true);
    await service.syncDocument(host, true, doc);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = service.hover(host, true, { ...req, line: 98 });
      await vi.advanceTimersByTimeAsync(8001);
      expect(await pending).toBeNull();
    } finally { vi.useRealTimers(); }
    expect(await service.definition(host, true, req)).toHaveLength(1);
    const log = await trace();
    expect(log.find((m) => m.method === "$/cancelRequest")?.params.id).toBe(log.find((m) => m.method === "textDocument/hover")?.id);
  });

  it.skipIf(process.platform === "win32")("restores the first file if the second remote write fails during rename", async () => {
    const { service, doc, req, source, root, remote } = await lspFixture(false);
    await service.syncDocument(host, false, doc);
    const actual = remote.run.getMockImplementation()!;
    remote.run.mockImplementation(async (h, argv, opts) => {
      if (argv[5] === join(root, "other.hpp") && opts?.stdin !== undefined) throw new Error("Filesystem full");
      return actual(h, argv, opts);
    });
    await expect(service.renameApply(host, false, req)).rejects.toThrow("Filesystem full");
    expect(await readFile(req.path, "utf8")).toBe(source);
    expect(await readFile(join(root, "other.hpp"), "utf8")).toBe("// 😀\r\nold\r\n");
  });

  it("cancels a pending request on dispose and reports missing servers without spawning", async () => {
    const { service, doc, req, trace } = await lspFixture(true);
    await service.syncDocument(host, true, doc);
    const pending = service.hover(host, true, { ...req, line: 98 });
    await vi.waitFor(async () => expect((await trace()).at(-1)?.method).toBe("textDocument/hover"));
    await service.dispose();
    expect(await pending).toBeNull();
    expect((await trace()).map((m) => m.method)).toContain("$/cancelRequest");

    const other = new LspManagerService({ runner: { run: async () => ({ stdout: "", stderr: "", exitCode: 0 }) },
      spawner: { spawnStream: async () => { throw new Error("unexpected spawn"); } }, emit: () => {} });
    services.push(other);
    expect((await other.getStatus(host, false, req)).every((s) => !s.available && s.state === "unavailable" && !!s.installHint)).toBe(true);
    await other.syncDocument(host, false, doc);
    expect(await other.definition(host, false, req)).toEqual([]);
    expect(await other.formatDocument(host, false, { ...req, tabSize: 2, insertSpaces: true })).toEqual([]);
  });
});

const windowsRoot = String.raw`C:\work space\repo`;
const windowsBin = String.raw`C:\Program Files\LSP`;
const windowsComSpec = String.raw`C:\Windows\System32\cmd.exe`;
const clangd = win32.join(windowsBin, "clangd.exe");
const clangdArgs = ["--background-index", "--clang-tidy=false", "--header-insertion=never"];

async function windowsFixture(files: string[], hang = false) {
  const root = await directory();
  const script = join(root, "mock-server.cjs");
  await writeFile(script, MOCK_SERVER);
  const children: ChildProcessWithoutNullStreams[] = [];
  const start = vi.fn((_file: string, args: string[], _options: SpawnOptionsWithoutStdio) => {
    // Exercise the production command selection with a real LSP transport on any host.
    const child = spawn(process.execPath, [script, ...args], {
      cwd: root, stdio: "pipe", env: { ...process.env, ELO_LSP_TEST_WIN32: "1", ELO_LSP_TEST_HANG: hang ? "1" : "0" },
    });
    children.push(child);
    return child;
  });
  const taskkill = vi.fn((_file: string, _args: string[], _options: unknown, callback: (error: Error | null) => void) => {
    children.at(-1)!.kill();
    callback(null);
  });
  const killTree = vi.fn<typeof killProcessTree>((child, signal, options) => killProcessTree(child, signal, { ...options, execFile: taskkill }));
  const run = vi.fn<RemoteCommandRunner["run"]>().mockRejectedValue(new Error("Unexpected SSH command"));
  const spawnStream = vi.fn().mockRejectedValue(new Error("Unexpected SSH spawn"));
  const emit = vi.fn();
  const env = { Path: `"${windowsBin}";C:\\Fallback`, Pathext: ".cmd;.exe;.bat", ComSpec: windowsComSpec };
  const service = new LspManagerService({
    runner: { run }, spawner: { spawnStream }, emit, platform: "win32", env,
    spawn: start, isFile: (path) => files.includes(path), killTree,
  });
  services.push(service);
  const req = { hostId: host.id, rootPath: windowsRoot };
  const trace = async (): Promise<Array<{ method?: string; params?: any }>> =>
    (await readFile(join(root, "requests.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  return { service, req, emit, env, start, run, spawnStream, trace, killTree, taskkill, children };
}

describe("local Windows LSP", () => {
  it("probes PATH and PATHEXT in order and launches an npm .cmd shim through ComSpec", async () => {
    const shim = win32.join(windowsBin, "typescript-language-server.cmd");
    const native = win32.join(windowsBin, "typescript-language-server.exe");
    const { service, req, env, start, run, spawnStream, killTree } = await windowsFixture([native, shim, clangd]);
    const status = await service.getStatus(host, true, req);
    expect(status.find((s) => s.language === "typescript")).toMatchObject({ command: shim, serverName: "typescript-language-server.cmd", state: "idle" });
    expect(status.find((s) => s.language === "cpp")).toMatchObject({ command: clangd, serverName: "clangd.exe", state: "idle" });
    expect(status.find((s) => s.language === "python")).toMatchObject({ command: null, state: "unavailable" });
    expect(start).not.toHaveBeenCalled();
    await service.syncDocument(host, true, { ...req, languageId: "typescript", path: win32.join(windowsRoot, "a.ts"),
      version: 1, text: "export {};", action: "open" });
    expect(start).toHaveBeenCalledExactlyOnceWith(windowsComSpec, ["/d", "/v:off", "/s", "/c", `""${shim}" "--stdio""`],
      { cwd: windowsRoot, env, stdio: "pipe", windowsHide: true, windowsVerbatimArguments: true });
    await service.dispose();
    expect(killTree).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(spawnStream).not.toHaveBeenCalled();
  });

  it("prefers a workspace-relative custom .bat executable and keeps its probe scoped to that workspace", async () => {
    const shim = win32.join(windowsRoot, "tools", "pylsp.bat");
    const native = win32.join(windowsBin, "pyright-langserver.exe");
    const { service, req, start } = await windowsFixture([native, shim]);
    const customPaths = { python: "tools/pylsp" };
    expect((await service.getStatus(host, true, { ...req, customPaths })).find((s) => s.language === "python")?.command).toBe(shim);
    expect((await service.getStatus(host, true, { ...req, customPaths, rootPath: "D:\\other" }))
      .find((s) => s.language === "python")?.command).toBe(native);
    await service.syncDocument(host, true, { ...req, customPaths, languageId: "python", path: win32.join(windowsRoot, "a.py"),
      version: 1, text: "print(1)", action: "open" });
    expect(start).toHaveBeenCalledExactlyOnceWith(windowsComSpec, ["/d", "/v:off", "/s", "/c", `""${shim}""`],
      expect.objectContaining({ cwd: windowsRoot, windowsVerbatimArguments: true }));
  });

  const db = (directory: string) => win32.resolve(windowsRoot, directory, "compile_commands.json");
  it.each([
    { configured: "D:\\external db", files: [db("D:\\external db"), db(".")], expected: "D:\\external db" },
    { configured: "configured/compile_commands.json", files: [db("configured"), db(".")], expected: "configured" },
    { configured: "missing", files: [db("."), db("build")], expected: "." },
    { configured: undefined, files: [db("build"), db("cpp/build")], expected: "build" },
    { configured: undefined, files: [db("cpp/build"), db("out")], expected: "cpp/build" },
    { configured: undefined, files: [db("out")], expected: "out" },
    { configured: undefined, files: [], expected: undefined },
  ])("launches clangd.exe with compile database directory $expected", async ({ configured, files, expected }) => {
    const { service, req, start } = await windowsFixture([clangd, ...files]);
    await service.syncDocument(host, true, { ...req, compileCommandsPath: configured, languageId: "cpp", path: win32.join(windowsRoot, "a.cpp"),
      version: 1, text: "int old;", action: "open" });
    expect(start).toHaveBeenCalledExactlyOnceWith(clangd,
      expected ? [...clangdArgs, `--compile-commands-dir=${win32.resolve(windowsRoot, expected)}`] : clangdArgs,
      expect.objectContaining({ cwd: windowsRoot, stdio: "pipe", windowsHide: true, windowsVerbatimArguments: undefined }));
  });

  it("round-trips a Windows path through initialization, document sync, diagnostics and definitions", async () => {
    const { service, req, emit, trace, start } = await windowsFixture([clangd]);
    const path = win32.join(windowsRoot, "Src", "Ä含 #%.CPP");
    const rootUri = "file:///C:/work%20space/repo";
    const uri = `${rootUri}/Src/%C3%84%E5%90%AB%20%23%25.CPP`;
    const relativePath = win32.join("Src", "Ä含 #%.CPP");
    const text = "int old;";
    const query = { ...req, rootPath: "C:/work space/repo", path, languageId: "cpp", line: 1, column: 5 };
    await service.syncDocument(host, true, { ...query, version: 1, text, action: "open" });
    const alias = { ...query, rootPath: "c:/WORK SPACE/REPO", path: path.toLowerCase() };
    const updated = "int old;\nint old;";
    await service.syncDocument(host, true, { ...alias, version: 2, text: updated, action: "change" });
    expect(await service.definition(host, true, alias)).toMatchObject([{ path, relativePath, preview: text }]);
    expect(await service.renamePreview(host, true, { ...alias, newName: "updated" })).toMatchObject({
      totalEdits: 3,
      editsByFile: [{ path, relativePath, edits: [{ startColumn: 5 }, { startColumn: 11 }] }, { relativePath: "other.hpp" }],
    });
    expect(start).toHaveBeenCalledOnce();
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: "lsp-diagnostics", rootPath: query.rootPath, path,
      diagnostics: [expect.objectContaining({ relativePath, message: "警告😀" })] }));
    await service.syncDocument(host, true, { ...alias, version: 2, text: updated, action: "close" });
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: "lsp-diagnostics", path, diagnostics: [] }));
    // A subsequent request flushes the close notification through the fixture's transport.
    await service.hover(host, true, query);
    expect(await trace()).toEqual(expect.arrayContaining([
      expect.objectContaining({ method: "initialize", params: expect.objectContaining({ rootUri, workspaceFolders: [{ uri: rootUri, name: "repo" }] }) }),
      expect.objectContaining({ method: "textDocument/didOpen", params: { textDocument: { uri, languageId: "cpp", version: 1, text } } }),
      expect.objectContaining({ method: "textDocument/didChange", params: expect.objectContaining({ textDocument: { uri, version: 2 } }) }),
      expect.objectContaining({ method: "textDocument/didClose", params: { textDocument: { uri } } }),
    ]));
  });

  it("uses a single trailing slash in a Windows drive root URI", async () => {
    const { service, req, trace } = await windowsFixture([clangd]);
    await service.syncDocument(host, true, { ...req, rootPath: "c:/", languageId: "cpp", path: "c:/a.cpp",
      version: 1, text: "int old;", action: "open" });
    expect((await trace()).find((entry) => entry.method === "initialize")?.params.rootUri).toBe("file:///C:/");
  });

  it("terminates the Windows process tree when the server ignores shutdown", async () => {
    const { service, req, trace, killTree, taskkill, children } = await windowsFixture([clangd], true);
    await service.syncDocument(host, true, { ...req, languageId: "cpp", path: win32.join(windowsRoot, "a.cpp"),
      version: 1, text: "int old;", action: "open" });
    await service.dispose();
    expect((await trace()).map((entry) => entry.method)).toContain("shutdown");
    expect(killTree).toHaveBeenCalledExactlyOnceWith(children[0], "SIGKILL", { platform: "win32" });
    expect(taskkill).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/taskkill\.exe$/iu),
      ["/PID", String(children[0].pid), "/T", "/F"], { windowsHide: true, timeout: 5_000 }, expect.any(Function));
  });
});


// These integration cases execute the POSIX remote indexing scripts on the test host.
describe.skipIf(process.platform === "win32")("persistent workspace symbol index", () => {
  it("scans in one host invocation, reuses a clean snapshot and refreshes changed, deleted and reverted files", async () => {
    const dir = await directory();
    const repository = join(dir, "repo");
    const root = join(repository, "nested");
    const cacheDirectory = join(dir, "cache");
    await mkdir(root, { recursive: true });
    await Promise.all(Array.from({ length: 133 }, (_, i) => writeFile(join(root, `file ${i}.ts`), `export const symbol${i} = 0;\n`)));
    const transport = runner();
    const git = async (...args: string[]) => {
      const result = await transport.run(host, ["git", "-C", repository, ...args]);
      expect(result.exitCode, result.stderr).toBe(0);
    };
    await git("init", "-q");
    await git("add", ".");
    await git("-c", "user.name=Moshi", "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false", "commit", "-qm", "baseline");
    transport.run.mockClear();
    const open = () => {
      const index = new WorkspaceSymbolIndexService(transport, { cacheDirectory });
      services.push(index);
      return index;
    };
    let index = open();
    const request = { hostId: host.id, rootPath: root };
    await index.ready(host, root);
    expect(index.status(host, request)).toMatchObject({ state: "ready", fileCount: 133, symbolCount: 133 });
    expect(transport.run).toHaveBeenCalledTimes(1);
    const cache = createHash("sha256").update(host.id + "::" + root).digest("hex") + ".json";
    expect(await readdir(cacheDirectory)).toEqual([cache]);
    expect((await stat(join(cacheDirectory, cache))).mode & 0o777).toBe(0o600);
    index.dispose();
    transport.run.mockClear();
    index = open();
    const start = performance.now();
    await index.ready(host, root);
    expect(performance.now() - start).toBeLessThan(200);
    expect(index.definitions(host, root, "symbol132")).toHaveLength(1);
    expect(transport.run.mock.calls.map(([, argv]) => argv[3])).toEqual(["moshi-index-fingerprint"]);
    index.dispose();

    let release!: () => void;
    const delayed = new Promise<void>((resolve) => { release = resolve; });
    const normal = transport.run.getMockImplementation()!;
    transport.run.mockImplementationOnce(async (...args) => { await delayed; return normal(...args); });
    index = open();
    index.status(host, request);
    try {
      await vi.waitFor(() => expect(index.definitions(host, root, "symbol132")).toHaveLength(1), { timeout: 200, interval: 5 });
      expect(index.status(host, request).state).toBe("indexing");
    } finally { release(); }
    await index.ready(host, root);
    index.dispose();

    await writeFile(join(root, "file 1.ts"), "export const changed = 1;\n");
    await rm(join(root, "file 2.ts"));
    await writeFile(join(root, "-new 'file.ts"), "export const created = 2;\n");
    const checkDirty = async (symbol: string, removed: string) => {
      transport.run.mockClear();
      index = open();
      await index.ready(host, root);
      expect(index.status(host, request)).toMatchObject({ state: "ready", fileCount: 133 });
      expect(index.definitions(host, root, symbol)).toHaveLength(1);
      expect(index.definitions(host, root, removed)).toHaveLength(0);
      expect(index.definitions(host, root, "created")).toHaveLength(1);
      expect(index.definitions(host, root, "symbol2")).toHaveLength(0);
      expect(transport.run.mock.calls.map(([, argv]) => argv[3])).toEqual(["moshi-index-fingerprint", "moshi-index-scan"]);
      const stdin = transport.run.mock.calls[1][2]?.stdin?.trimEnd().split("\n").sort();
      expect(stdin).toEqual(["./file 1.ts", "./file 2.ts", "./-new 'file.ts"].sort());
      index.dispose();
    };
    await checkDirty("changed", "symbol1");
    await writeFile(join(root, "file 1.ts"), "export const changedAgain = 1;\n");
    await checkDirty("changedAgain", "changed");
    await git("restore", "nested/file 1.ts");
    await checkDirty("symbol1", "changedAgain");
  });

  it("uses a file-count/mtime fingerprint outside git and bypasses disk cache on explicit rebuild", async () => {
    const tmp = await directory();
    const root = join(tmp, "plain");
    const cacheDirectory = join(tmp, "cache");
    await mkdir(root);
    await writeFile(join(root, "foo.py"), "def first(): pass\n");
    const transport = runner();
    const req = { hostId: host.id, rootPath: root };
    const first = new WorkspaceSymbolIndexService(transport, { cacheDirectory });
    services.push(first);
    await first.ready(host, root);
    expect(first.definitions(host, root, "first")).toHaveLength(1);
    const second = new WorkspaceSymbolIndexService(transport, { cacheDirectory });
    services.push(second);
    transport.run.mockClear();
    await second.ready(host, root);
    expect(second.definitions(host, root, "first")).toHaveLength(1);
    expect(transport.run).toHaveBeenCalledTimes(1);
    await writeFile(join(root, "foo.py"), "def second(): pass\n");
    second.status(host, { ...req, rebuild: true });
    await second.ready(host, root);
    expect(second.definitions(host, root, "second")).toHaveLength(1);
    expect(transport.run.mock.calls.at(-1)?.[1][3]).toBe("moshi-index-files");
    await writeFile(join(root, "other.py"), "def third(): pass\n");
    const third = new WorkspaceSymbolIndexService(transport, { cacheDirectory });
    services.push(third);
    await third.ready(host, root);
    expect(third.definitions(host, root, "third")).toHaveLength(1);
  });

  it("prioritizes the translation unit's -I and -isystem flags, including quoted and generated paths", async () => {
    const root = await directory();
    const dirs = ["cpp/build", "src", "module A/inc", "module B/inc", "build/gen", "third_party/quoted space"];
    await Promise.all(dirs.map((dir) => mkdir(join(root, dir), { recursive: true })));
    const a = join(root, "src/a.cpp");
    const b = join(root, "src/b.cpp");
    await Promise.all([a, b, ...["src/same.h", "module A/inc/same.h", "module B/inc/same.h", "build/gen/gen.h",
      "third_party/quoted space/sdk.h"].map((f) => join(root, f))].map((p) => writeFile(p, "// source\n")));
    await writeFile(join(root, "cpp/build/compile_commands.json"), JSON.stringify([
      { file: "../src/a.cpp", directory: join(root, "cpp"), arguments: ["clang++", "-I", "../module A/inc", "-isystem../build/gen", "-c", "../src/a.cpp"] },
      { file: b, directory: root, command: "clang++ -I'module B/inc' -isystem \"third_party/quoted space\" -c src/b.cpp" },
    ]));
    const transport = runner();
    const spawnStream = vi.fn(async (_host: HostRecord, argv: readonly string[]) => spawn(argv[0], argv.slice(1), { stdio: "pipe" }));
    const index = new WorkspaceSymbolIndexService(transport, { spawner: { spawnStream } });
    services.push(index);
    await index.ready(host, root);
    expect(spawnStream).toHaveBeenCalledTimes(1);
    expect(await index.resolveImport(host, root, a, "<same.h>")).toBe(join(root, "module A/inc/same.h"));
    expect(await index.resolveImport(host, root, b, "same.h")).toBe(join(root, "module B/inc/same.h"));
    expect(await index.resolveImport(host, root, a, "gen.h")).toBe(join(root, "build/gen/gen.h"));
    expect(await index.resolveImport(host, root, b, "sdk.h")).toBe(join(root, "third_party/quoted space/sdk.h"));
    expect(transport.run.mock.calls.filter(([, argv]) => argv[3] === "moshi-index-includes")).toHaveLength(1);
  });
});

describe("workspace symbol query cache", () => {
  it("evicts the least recently used completed workspace and reopens its disk snapshot", async () => {
    const cacheDirectory = await directory();
    const run = vi.fn(async (_host: HostRecord, argv: readonly string[]) => ({
      stdout: argv[3] === "moshi-index-fingerprint" ? "FS\t1\t0\n" :
        'FS\t1\t0\na.ts\n\0ctags\n{"_type":"tag","name":"hit","path":"a.ts","line":1}\n',
      stderr: "", exitCode: 0,
    }));
    const index = new WorkspaceSymbolIndexService({ run }, { cacheDirectory });
    services.push(index);
    for (const root of ["/a", "/b", "/c", "/a", "/d", "/a", "/b"]) await index.ready(host, root);
    expect(run.mock.calls.map(([, argv]) => argv[3])).toEqual([
      "moshi-index-files", "moshi-index-files", "moshi-index-files", "moshi-index-files", "moshi-index-fingerprint",
    ]);
    expect(index.definitions(host, "/b", "hit")).toHaveLength(1);
  });

  it("matches stable full-sort ranking across batches, ties, fuzzy hits and edits", async () => {
    const rootPath = "/work";
    const names = ["ab", "AB", "Ab", "abSuffix", "xAby", "a-b", "A__b", "axb", "a1b", "no"];
    const tags = Array.from({ length: 8200 }, (_, i) => JSON.stringify({
      _type: "tag", name: names[i % names.length], path: "a.ts", line: i + 1,
    }));
    const index = new WorkspaceSymbolIndexService({
      run: async () => ({ stdout: "a.ts\n\0ctags\n" + tags.join("\n"), stderr: "", exitCode: 0 }),
    });
    services.push(index);
    await index.ready(host, rootPath);
    const symbols = names.flatMap((name) => index.definitions(host, rootPath, name)).sort((a, b) => a.line - b.line);
    const search = (query: string) => index.symbols(host, { hostId: host.id, rootPath, query, limit: 37 });
    for (const query of ["", "ab", "a", "xy", "bf", "asuf", "1", "abs", "missing"]) {
      const score = (value: string) => {
        const name = value.toLowerCase();
        if (name === query) return 0;
        if (name.startsWith(query)) return 1;
        if (name.includes(query)) return 2;
        return new RegExp(query.split("").join(".*")).test(name) ? 3 + name.length / 1000 : Infinity;
      };
      const expected = symbols.filter((s) => Number.isFinite(score(s.name)))
        .sort((a, b) => score(a.name) - score(b.name) || a.name.localeCompare(b.name)).slice(0, 37);
      expect(search(query)).toEqual(expected);
    }
    index.updateFile(host, "/work/a.ts", "const afterEdit = 1;");
    expect(search("ab")).toEqual([]);
    await index.ready(host, rootPath);
    expect(search("ae")[0].name).toBe("afterEdit");
  });
});
