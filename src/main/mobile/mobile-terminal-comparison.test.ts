import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import { randomUUID, createHash } from "node:crypto";
import { MobilePreview } from "./mobile-preview";
import { MobileSimulator } from "./mobile-simulator";
import type { HostRecord } from "../../shared/contracts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { request } from "node:https";
import { MobileServer, type MobileTerminal, type MobileServerOptions } from "./mobile-server";
import { publicResult } from "./protocol";

describe("isolated iOS terminal comparison", () => {
  let directory: string; let server: MobileServer; let token: string;
  let output: (event: { connectionId: string; data: string }) => void;
  let terminal: MobileTerminal;
  let exited: (event: { connectionId: string; exitCode: number }) => void;
  let terminalDiscussion: ReturnType<typeof vi.fn<NonNullable<MobileServerOptions["terminalDiscussion"]>>>;
  let commands: Map<string, (value: unknown) => unknown>;
  let serverOptions: MobileServerOptions;
  let files: NonNullable<MobileServerOptions["files"]>;
  let clock = 1_800_000_000_000;
  async function call(path: string, body?: unknown, authorization = token, origin?: string): Promise<{ status: number; body: any }> {
    return new Promise((resolve, reject) => {
      const req = request(server.url + path, { method: body === undefined ? "GET" : "POST", rejectUnauthorized: false,
        headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(authorization ? { Authorization: `Bearer ${authorization}` } : {}), ...(origin ? { Origin: origin } : {}) } }, (response) => {
        const data: Buffer[] = []; response.on("data", (chunk) => data.push(chunk));
        response.on("end", () => resolve({ status: response.statusCode!, body: JSON.parse(Buffer.concat(data).toString()) }));
      });
      req.on("error", reject); req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }
  async function pair(): Promise<string> {
    const link = new URL(server.createPairing());
    const response = await call("/v1/pair", { code: link.searchParams.get("code"), name: "test iPhone" }, "");
    expect(response.status).toBe(200); return response.body.token;
  }
  async function binary(path: string, data?: Buffer): Promise<{ status: number; data: Buffer }> {
    return new Promise((resolve, reject) => {
      const req = request(server.url + path, { method: data ? "POST" : "GET", rejectUnauthorized: false, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/octet-stream" } }, (response) => {
        const chunks: Buffer[] = []; response.on("data", (chunk) => chunks.push(chunk)); response.on("end", () => resolve({ status: response.statusCode!, data: Buffer.concat(chunks) }));
      }); req.on("error", reject); req.end(data);
    });
  }
  beforeEach(async () => {
    clock = 1_800_000_000_000;
    directory = await mkdtemp(join(tmpdir(), "moshi-mobile-test-"));
    await writeFile(join(directory, "cert.conf"), "[req]\ndistinguished_name=dn\nx509_extensions=v3\nprompt=no\n[dn]\nCN=Moshi Test\n[v3]\nsubjectAltName=IP:127.0.0.1\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n");
    execFileSync("/usr/bin/openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-keyout", join(directory, "key.pem"), "-out", join(directory, "cert.pem"), "-days", "1", "-config", join(directory, "cert.conf")], { stdio: "ignore" });
    let next = 0;
    terminal = { open: vi.fn(async () => ({ connectionId: `pty-${++next}`, transport: "ssh" })), ready: vi.fn(), write: vi.fn(), resize: vi.fn(), close: vi.fn(), onData: (listener) => { output = listener; return () => undefined; }, onExit: (listener) => { exited = listener; return () => undefined; } };
    terminalDiscussion = vi.fn(async () => ({ id: "phone-discussion" }));
    commands = new Map([["host:save", vi.fn(async () => ({}))], ["task:create", vi.fn(async (input) => ({ ...input as object, authRef: "never-send", privateKeyPath: "/secret/path" }))], ["clipboard:write-text", vi.fn()]]);
    files = {
      upload: vi.fn(async (_hostId, _directory, path) => ({ name: "test", size: (await readFile(path)).length })),
      download: vi.fn(async (_hostId, _remotePath, path) => { await writeFile(path, Buffer.from([0, 1, 2, 255])); return { name: "test.bin" }; }),
    };
    serverOptions = { dataDirectory: directory, address: "127.0.0.1", port: 0, certificate: await readFile(join(directory, "cert.pem"), "utf8"), privateKey: await readFile(join(directory, "key.pem"), "utf8"), name: "test Mac", version: "test", snapshot: () => ({ hosts: [{ id: "h", name: "临时 Mac", address: "127.0.0.1", username: "test", port: 22, online: true, preferredTransport: "mosh" }], tasks: [{ id: "t", title: "跨语言测试", stageID: "todo", sessionID: "s", assistant: "", updatedAt: clock / 1000, note: "", needsAttention: false }], stages: [{ id: "todo", title: "待办" }], sessions: [{ id: "s", hostID: "h", name: "test", kind: "tmux", directory: "/tmp" }], bots: [], messages: [] }), commands, terminal, terminalDiscussion, files, now: () => clock };
    server = new MobileServer(serverOptions);
    await server.start(); token = await pair();
  });
  afterEach(async () => { await server?.stop(); await rm(directory, { recursive: true, force: true }); });
  it.runIf(process.env.MOSHI_CAPABILITIES_UI_PROJECT)("renders paired web and H264 simulator previews on iOS", async () => {
    const project = process.env.MOSHI_CAPABILITIES_UI_PROJECT!;
    let touches = 0;
    const web = createServer((request, response) => {
      if (request.url === "/touch-target") {
        response.setHeader("Content-Type", "text/html; charset=utf-8");
        response.end(`<meta name="viewport" content="width=device-width"><style>body{margin:0;height:100vh;display:grid;place-items:center;background:#eef3fb}button{width:85vw;height:65vh;font:40px system-ui}</style><button onclick="fetch('/touch-confirm');this.textContent='触摸已送达'">点击验证模拟器触摸</button>`);
        return;
      }
      if (request.url === "/touch-confirm") { touches += 1; response.end("ok"); return; }
      if (request.url === "/touch-count") { response.end(String(touches)); return; }
      if (request.url === "/api") { response.end("通过"); return; }
      response.setHeader("Content-Type", "text/html; charset=utf-8");
      response.end(`<meta name="viewport" content="width=device-width"><body>正在验证<script>
      (async()=>{const text=await(await fetch('/api')).text();const ws=new WebSocket('ws://'+location.host+'/socket');ws.onmessage=e=>{document.body.innerText='fetch='+text+';socket='+e.data;ws.close();};})();</script>`);
    });
    web.on("upgrade", (request, socket) => {
      const accept = createHash("sha1").update(String(request.headers["sec-websocket-key"]) + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      const text = Buffer.from("通过"); socket.write(Buffer.concat([Buffer.from([0x81, text.length]), text]));
      socket.on("data", () => socket.end()); socket.on("error", () => {});
    });
    await new Promise<void>((resolve) => web.listen(0, "127.0.0.1", resolve));
    await promisify(execFile)("/usr/bin/xcrun", ["simctl", "openurl", "6A0653E3-41D7-421D-B62C-669C2CDE8AB9",
      `http://127.0.0.1:${(web.address() as { port: number }).port}/touch-target`]);
    const nativeRoot = join(process.cwd(), "build/simulator-preview");
    await server.stop();
    server = new MobileServer({ ...serverOptions,
      previews: new MobilePreview(async () => ({ host: { id: "h", address: "127.0.0.1" } as HostRecord })),
      simulators: new MobileSimulator(join(nativeRoot, "mobile-simulator-helper.cjs"), join(nativeRoot, "dist/native/serve-sim-native.node"), () => "h"),
    });
    await server.start();
    const fixture = join(project, "MoshiTests", "CapabilitiesFixture.json");
    await writeFile(fixture, JSON.stringify({ invitation: server.createPairing(), webPort: (web.address() as { port: number }).port,
      deviceID: "6A0653E3-41D7-421D-B62C-669C2CDE8AB9" }), { mode: 0o600 });
    try {
      await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project });
      const result = await promisify(execFile)("/usr/bin/xcodebuild", ["-project", "Moshi.xcodeproj", "-scheme", "Moshi",
        "-destination", "platform=iOS Simulator,id=AF66C89C-D31F-479F-886A-FE59286C4BBF",
        "-derivedDataPath", "/private/tmp/moshi-capabilities-derived", "-only-testing:MoshiTests/PreviewTransportTests",
        "-only-testing:MoshiTests/LiveTerminalModelTests", "-only-testing:MoshiTests/GhosttyRendererTests", "test"],
      { cwd: project, timeout: 300_000, maxBuffer: 12_000_000 });
      await writeFile("/private/tmp/moshi-capabilities-ui.log", result.stdout + result.stderr);
      expect(result.stdout).toContain("TEST SUCCEEDED");
      expect(touches).toBe(1);
    } catch (error) {
      const e = error as { stdout?: string; stderr?: string };
      await writeFile("/private/tmp/moshi-capabilities-ui.log", `${e.stdout ?? ""}\n${e.stderr ?? ""}`);
      throw error;
    } finally {
      await server.stop(); web.closeAllConnections(); web.close();
      await rm(fixture, { force: true });
      await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project });
    }
  }, 330_000);
  it.runIf(process.env.MOSHI_TERMINAL_COMPARISON_UI_PROJECT)("compares native terminal engines with partial Chinese repaints", async () => {
    const project = process.env.MOSHI_TERMINAL_COMPARISON_UI_PROJECT!;
    // Full-screen synthetic TUI: redraw on every edit and resize, keep a
    // bottom status line, move the cursor for background updates, then restore.
    const screens = new Map<string, { columns: number; rows: number; input: string }>();
    let revision = 0;
    const render = (id: string, full = false): void => {
      const screen = screens.get(id); if (!screen) return;
      const row = Math.max(3, screen.rows - 3);
      const text = screen.input ? `❯ ${screen.input}` : "❯ \u001b[2m明天日报发出后再帮我核对一下\u001b[22m";
      const column = 3 + [...screen.input].reduce((n, c) => n + (c.codePointAt(0)! > 255 ? 2 : 1), 0);
      const header = full ? "\u001b[2J\u001b[H模拟终端 · 仅测试数据\r\n回答：中文输入、局部刷新与键盘缩放。\r\n这段内容来自本机临时服务。" : "";
      output({ connectionId: id, data: `\u001b[?2026h\u001b[?25l${header}\u001b[${row};1H\u001b[0m${text}\u001b[K\u001b[${screen.rows};1H[9] local-test* 更新 ${++revision}\u001b[K\u001b[${row};${column}H\u001b[?25h\u001b[5 q\u001b[?2026l` });
    };
    const open = terminal.open;
    terminal.open = vi.fn(async (input) => {
      const result = await open(input); screens.set(result.connectionId, { ...input, input: "" }); return result;
    });
    terminal.ready = vi.fn((id) => { output({ connectionId: id, data: "\u001b[?1049h" }); render(id, true); });
    terminal.resize = vi.fn((id, columns, rows) => {
      const screen = screens.get(id); if (!screen) return;
      screen.columns = columns; screen.rows = rows; render(id, true);
    });
    terminal.write = vi.fn((id, data) => {
      const screen = screens.get(id); if (!screen) return;
      for (const character of data) {
        if (character === "\x7f") screen.input = [...screen.input].slice(0, -1).join("");
        else if (character === "\r") screen.input = "";
        else screen.input += character;
      }
      render(id);
    });
    const capture = vi.fn(() => Array.from({ length: 120 }, (_, i) => `已保存历史 ${i + 1}`).join("\n") + "\n".repeat(40) + "[9] local-test*");
    commands.set("tmux:capture-history", capture);
    commands.set("mobile:session-chat", () => ({ available: true, agent: "codex", agentSessionID: "fixture-agent-session",
      identity: "fixture-transcript", cursor: "fixture-cursor", reset: false, hasMore: false, state: "idle", sequence: 1,
      events: [
        { id: "model", kind: "metadata", model: "GPT-6 Sol", text: "" },
        { id: "question", kind: "user", text: "今天任务是什么？" },
        { id: "tool", kind: "tool", name: "读取任务列表", text: "临时测试任务", callID: "tool-call" },
        { id: "result", kind: "result", callID: "tool-call", text: "输入测试、历史搜索、预览验收" },
        { id: "answer", kind: "assistant", text: "今天有三项测试：\n\n- 中文输入\n- 历史搜索\n- 模拟器预览\n\n这些是本机临时测试数据。" },
      ] }));
    const ticker = setInterval(() => { for (const id of screens.keys()) render(id); }, 250);
    terminal.close = vi.fn((id) => { screens.delete(id); });
    const fixture = join(project, "MoshiUITests", "TerminalHistoryFixture.json");
    await writeFile(fixture, JSON.stringify({ invitation: server.createPairing() }), { mode: 0o600 });
    try {
      await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project });
      const result = await promisify(execFile)("/usr/bin/xcodebuild", ["-project", "Moshi.xcodeproj", "-scheme", "Moshi", "-destination", process.env.MOSHI_UI_DESTINATION ?? "platform=iOS Simulator,id=6A0653E3-41D7-421D-B62C-669C2CDE8AB9", "-derivedDataPath", process.env.MOSHI_UI_DERIVED_PATH ?? "/private/tmp/moshi-ios-reconnect-ui-derived", "-only-testing:MoshiUITests/TerminalComparisonUITests", "test"], { cwd: project, timeout: 300_000, maxBuffer: 12_000_000 });
      await writeFile(process.env.MOSHI_UI_LOG ?? "/private/tmp/moshi-terminal-comparison-ui.log", result.stdout + result.stderr);
      expect(result.stdout).toContain("TEST SUCCEEDED");
      const sent = vi.mocked(terminal.write).mock.calls.map((call) => call[1]);
      expect(sent.join("")).toBe("草稿测试\r当前什么状态\x7f\x7f进度");
      expect(sent.some((text) => text.includes("\u001b[5~") || text.includes("\u001b[6~"))).toBe(false);
      expect(capture).toHaveBeenCalled();
      // Three keyboard round trips slide the terminal; none of them may resize the remote pty.
      // The first terminal sees one real resize, when the input box gives way to typing straight
      // into the terminal; the keyboard round trips add none (they used to add a burst each).
      const firstRows = vi.mocked(terminal.resize).mock.calls.filter((call) => call[0] === "pty-1").map((call) => call[2]);
      expect(firstRows.filter((rows, index) => index === 0 || rows !== firstRows[index - 1]).length).toBeLessThanOrEqual(2);
      expect(vi.mocked(terminal.open).mock.calls.length).toBeGreaterThanOrEqual(3);
    } catch (error) {
      const failure = error as { stdout?: string; stderr?: string };
      if (failure.stdout || failure.stderr) await writeFile(process.env.MOSHI_UI_LOG ?? "/private/tmp/moshi-terminal-comparison-ui.log", `${failure.stdout ?? ""}\n${failure.stderr ?? ""}`);
      throw error;
    } finally {
      clearInterval(ticker);
      await rm(fixture, { force: true });
      await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project });
    }
  }, 330_000);

  it.runIf(process.env.MOSHI_CHAT_QUEUE_UI_PROJECT)("delivers queued session chat messages one per Agent turn", async () => {
    const project = process.env.MOSHI_CHAT_QUEUE_UI_PROJECT!;
    // Fake Agent pane: Esc ends the busy turn; each delivered message starts a
    // turn that finishes 1.5 s later. Every state change advances the hook
    // sequence, and sends use the same stale-sequence guard as the real service.
    const chat = { state: "working", sequence: 1 };
    const sends: { text: string; sequence: number }[] = [];
    const write = terminal.write;
    terminal.write = vi.fn((id, data) => {
      if (data.includes("\u001b") && chat.state === "working") { chat.state = "idle"; chat.sequence += 1; }
      return write(id, data);
    });
    commands.set("mobile:session-chat", () => ({ available: true, agent: "claude", agentSessionID: "queue-agent-session",
      identity: "queue-transcript", cursor: "queue-cursor", reset: false, hasMore: false, state: chat.state, sequence: chat.sequence,
      events: [{ id: "q", kind: "user", text: "先跑完整测试" }, ...sends.map((send, index) => ({ id: `sent-${index}`, kind: "user", text: send.text }))] }));
    commands.set("mobile:session-chat-send", (value) => {
      const input = value as { text: string; sequence: number };
      if (input.sequence !== chat.sequence || chat.state !== "idle") throw new Error("Agent 状态已变化或正在工作，请刷新后再发送");
      sends.push({ text: input.text, sequence: input.sequence });
      chat.state = "working"; chat.sequence += 1;
      setTimeout(() => { chat.state = "idle"; chat.sequence += 1; }, 1_500);
      return { sent: true };
    });
    const fixture = join(project, "MoshiUITests", "ChatQueueFixture.json");
    await writeFile(fixture, JSON.stringify({ invitation: server.createPairing() }), { mode: 0o600 });
    try {
      await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project });
      const result = await promisify(execFile)("/usr/bin/xcodebuild", ["-project", "Moshi.xcodeproj", "-scheme", "Moshi", "-destination", process.env.MOSHI_UI_DESTINATION ?? "platform=iOS Simulator,id=6A0653E3-41D7-421D-B62C-669C2CDE8AB9", "-derivedDataPath", process.env.MOSHI_UI_DERIVED_PATH ?? "/private/tmp/moshi-ios-reconnect-ui-derived", "-only-testing:MoshiUITests/SessionChatQueueUITests", "test"], { cwd: project, timeout: 300_000, maxBuffer: 12_000_000 });
      await writeFile(process.env.MOSHI_UI_LOG ?? "/private/tmp/moshi-chat-queue-ui.log", result.stdout + result.stderr);
      expect(result.stdout).toContain("TEST SUCCEEDED");
      expect(sends).toEqual([{ text: "排队消息一", sequence: 2 }, { text: "排队消息二", sequence: 4 }]);
    } catch (error) {
      const failure = error as { stdout?: string; stderr?: string };
      if (failure.stdout || failure.stderr) await writeFile(process.env.MOSHI_UI_LOG ?? "/private/tmp/moshi-chat-queue-ui.log", `${failure.stdout ?? ""}\n${failure.stderr ?? ""}`);
      throw error;
    } finally {
      await rm(fixture, { force: true });
      await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project });
    }
  }, 330_000);

  // Claude asks a question with several choices, which Moshi cannot answer for the user: it must be
  // picked in the terminal with the arrow keys and Enter while the phone's prompt card is up.
  it.runIf(process.env.MOSHI_TERMINAL_PROMPT_UI_PROJECT)("lets the user pick a terminal choice while the prompt card is up", async () => {
    const project = process.env.MOSHI_TERMINAL_PROMPT_UI_PROJECT!;
    const options = ["先修登录", "先补测试", "先整理设置页"];
    let selected = 0; let answered: string | undefined;
    const writes: Array<{ at: number; data: string }> = [];
    const screen = () => "\u001b[2J\u001b[H" + [
      "\u001b[1m● 我想先确认顺序\u001b[0m", "", ...Array.from({ length: 60 }, (_, index) => `  上下文第 ${index + 1} 行`), "",
      "\u001b[36m☐ 顺序\u001b[0m", "", "先做哪个？", "",
      ...options.map((option, index) => index === selected ? `\u001b[36m❯ ${index + 1}. ${option}\u001b[0m` : `  ${index + 1}. ${option}`),
      "", answered ? `已选择：${answered}` : "Enter to select · ↑/↓ to navigate · Esc to cancel",
    ].join("\r\n");
    vi.mocked(terminal.ready).mockImplementation((connectionId) => output({ connectionId, data: screen() }));
    vi.mocked(terminal.write).mockImplementation(async (connectionId, data) => {
      writes.push({ at: Date.now(), data });
      if (answered) return;
      if (data === "\u001b[A" || data === "\u001bOA") selected = Math.max(0, selected - 1);
      else if (data === "\u001b[B" || data === "\u001bOB") selected = Math.min(options.length - 1, selected + 1);
      else if (data === "\r") answered = options[selected];
      output({ connectionId, data: screen() });
    });
    // After the choice, Claude asks to run a command: a prompt the phone can answer, floated over the terminal.
    commands.set("mobile:session-chat", () => ({ available: true, agent: "claude", agentSessionID: "prompt-session",
      identity: "prompt-transcript", cursor: "prompt-cursor", reset: false, hasMore: false,
      state: "waiting_permission", sequence: answered ? 6 : 5,
      events: [{ id: "q", kind: "user", text: "帮我排一下顺序" }, { id: "a", kind: "assistant", text: "我想先确认顺序。" }] }));
    commands.set("mobile:session-approval", () => answered ? { open: true, permissionSeq: 12, agent: "claude", tool: "Bash",
      input: JSON.stringify({ command: "npm test" }), prompt: "Do you want to proceed?\n❯ 1. Yes\n  2. No", canAnswer: true } : { open: true, permissionSeq: 11, agent: "claude", tool: "AskUserQuestion",
      input: JSON.stringify({ questions: [{ question: "先做哪个？", header: "顺序", options: options.map((label) => ({ label })) }] }),
      prompt: "先做哪个？\n❯ 1. 先修登录\n  2. 先补测试\n  3. 先整理设置页", canAnswer: false });
    const fixture = join(project, "MoshiUITests", "TerminalPromptFixture.json");
    await writeFile(fixture, JSON.stringify({ invitation: server.createPairing() }), { mode: 0o600 });
    try {
      await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project });
      const result = await promisify(execFile)("/usr/bin/xcodebuild", ["-project", "Moshi.xcodeproj", "-scheme", "Moshi", "-destination", process.env.MOSHI_UI_DESTINATION ?? "platform=iOS Simulator,id=6A0653E3-41D7-421D-B62C-669C2CDE8AB9", "-derivedDataPath", process.env.MOSHI_UI_DERIVED_PATH ?? "/private/tmp/moshi-ios-reconnect-ui-derived", "-only-testing:MoshiUITests/TerminalPromptUITests", "test"], { cwd: project, timeout: 300_000, maxBuffer: 12_000_000 });
      await writeFile("/private/tmp/moshi-terminal-prompt-ui.log", result.stdout + result.stderr);
      expect(result.stdout).toContain("TEST SUCCEEDED");
      expect(answered).toBe("先补测试");
    } catch (error) {
      const failure = error as { stdout?: string; stderr?: string };
      if (failure.stdout || failure.stderr) await writeFile("/private/tmp/moshi-terminal-prompt-ui.log", `${failure.stdout ?? ""}\n${failure.stderr ?? ""}`);
      throw error;
    } finally {
      await writeFile("/private/tmp/moshi-terminal-prompt-writes.json", JSON.stringify(writes));
      await rm(fixture, { force: true });
      await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project });
    }
  }, 330_000);

  // The same prompts, answered in the native card style and in the Claude TUI style.
  for (const style of [
    { env: "MOSHI_CHAT_APPROVAL_UI_PROJECT", name: "answers verified permission prompts from the phone chat", uiTest: "SessionChatApprovalUITests" },
    { env: "MOSHI_TUI_UI_PROJECT", name: "answers the same prompts with numbered choices in the Claude TUI style", uiTest: "ClaudeTUIUITests" },
  ]) it.runIf(process.env[style.env])(style.name, async () => {
    const project = process.env[style.env]!;
    // Prompts in a row: four Moshi recognises (one with an "always allow" choice, one asking two
    // questions), then one it must leave to the terminal.
    const always = "Yes, and don't ask again for npm test commands in /repo";
    const yesNo = [{ id: "1", label: "Yes", deny: false }, { id: "3", label: "No", deny: true }];
    const prompts: Array<Record<string, unknown> & { permissionSeq: number; canAnswer: boolean }> = [
      { permissionSeq: 7, tool: "Bash", input: JSON.stringify({ command: "rm -rf build" }), canAnswer: true, options: yesNo },
      { permissionSeq: 8, tool: "Edit", input: JSON.stringify({ file_path: "/repo/App.swift", old_string: "a", new_string: "b" }), canAnswer: true },
      { permissionSeq: 9, tool: "Bash", input: JSON.stringify({ command: "npm test" }), canAnswer: true,
        options: [yesNo[0], { id: "2", label: always, deny: false }, yesNo[1]] },
      { permissionSeq: 10, tool: "AskUserQuestion", input: "{}", canAnswer: false, questions: [
        { question: "要做哪些？", header: "任务", multiSelect: true, options: [{ label: "登录", description: "修好登录" }, { label: "测试", description: "" }, { label: "设置页", description: "" }] },
        { question: "颜色？", header: "颜色", multiSelect: false, options: [{ label: "红", description: "" }, { label: "蓝", description: "" }] }] },
      { permissionSeq: 11, tool: "Bash", input: JSON.stringify({ command: "curl example.invalid" }), canAnswer: false },
    ];
    let current = 0, sequence = 5;
    const decisions: Array<Record<string, unknown>> = [];
    commands.set("mobile:session-chat", () => ({ available: true, agent: "claude", agentSessionID: "approval-session",
      identity: "approval-transcript", cursor: "approval-cursor", reset: false, hasMore: false, state: "waiting_permission", sequence,
      events: [{ id: "q", kind: "user", text: "清理构建目录" }, { id: "a", kind: "assistant", text: "先看看 `build` 里有什么。" },
        { id: "t1", kind: "tool", name: "Bash", callID: "c1", text: JSON.stringify({ command: "ls build" }) },
        { id: "r1", kind: "result", callID: "c1", text: "App.o\nApp.swiftmodule\ncache" }] }));
    commands.set("mobile:session-approval", () => ({ open: true, agent: "claude", prompt: "Do you want to proceed?\n❯ 1. Yes\n  2. No", ...prompts[current] }));
    commands.set("mobile:session-approval-decide", (value) => {
      const { hostId: _host, sessionId: _session, ...input } = value as { approve: boolean; permissionSeq: number; hostId: string; sessionId: string; answers?: unknown };
      if (input.permissionSeq !== prompts[current].permissionSeq || !(prompts[current].canAnswer || (input.answers && prompts[current].questions))) throw new Error("审批提示已经变化，未发送按键。请刷新后查看。");
      decisions.push(input);
      current += 1; sequence += 1;
      return { sent: true };
    });
    const fixture = join(project, "MoshiUITests", "ChatApprovalFixture.json");
    await writeFile(fixture, JSON.stringify({ invitation: server.createPairing() }), { mode: 0o600 });
    try {
      await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project });
      const result = await promisify(execFile)("/usr/bin/xcodebuild", ["-project", "Moshi.xcodeproj", "-scheme", "Moshi", "-destination", process.env.MOSHI_UI_DESTINATION ?? "platform=iOS Simulator,id=6A0653E3-41D7-421D-B62C-669C2CDE8AB9", "-derivedDataPath", process.env.MOSHI_UI_DERIVED_PATH ?? "/private/tmp/moshi-ios-reconnect-ui-derived", `-only-testing:MoshiUITests/${style.uiTest}`, "test"], { cwd: project, timeout: 300_000, maxBuffer: 12_000_000 });
      await writeFile(process.env.MOSHI_UI_LOG ?? "/private/tmp/moshi-chat-approval-ui.log", result.stdout + result.stderr);
      expect(result.stdout).toContain("TEST SUCCEEDED");
      expect(decisions).toEqual([{ approve: false, permissionSeq: 7 }, { approve: true, permissionSeq: 8 },
        { approve: true, permissionSeq: 9, option: "2", label: always },
        { approve: true, permissionSeq: 10, answers: [["登录", "设置页"], ["蓝"]] }]);
    } catch (error) {
      const failure = error as { stdout?: string; stderr?: string };
      if (failure.stdout || failure.stderr) await writeFile(process.env.MOSHI_UI_LOG ?? "/private/tmp/moshi-chat-approval-ui.log", `${failure.stdout ?? ""}\n${failure.stderr ?? ""}`);
      throw error;
    } finally {
      await rm(fixture, { force: true });
      await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project });
    }
  }, 330_000);
});
