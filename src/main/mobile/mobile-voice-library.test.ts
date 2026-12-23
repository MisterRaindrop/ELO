import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createWriteStream } from "node:fs";
import { createServer, type Server } from "node:http";
import { request } from "node:https";
import { LocalVoiceBridge } from "../voice/local-voice-bridge";
import { MobileServer } from "./mobile-server";
import { MobileVoiceLibrary, validateVoiceWav, VOICE_IMPORT_BYTES, type MobileVoiceRuntimeStatus } from "./mobile-voice-library";

// Synthesized silent PCM only. Neither production recordings nor services are read.
function wav(seconds = 1): Buffer {
  const buffer = Buffer.alloc(44 + seconds * 16_000);
  buffer.write("RIFF"); buffer.writeUInt32LE(buffer.length - 8, 4); buffer.write("WAVEfmt ", 8);
  buffer.writeUInt32LE(16, 16); buffer.writeUInt16LE(1, 20); buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(8_000, 24); buffer.writeUInt32LE(16_000, 28); buffer.writeUInt16LE(2, 32); buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36); buffer.writeUInt32LE(buffer.length - 44, 40);
  return buffer;
}

describe("mobile voice runtime status", () => {
  const statusCases = [
    [{ installed: false }, "runtime-not-installed", "尚未安装"],
    [{ installed: true, reason: "protocol-mismatch" }, "protocol-mismatch", "协议版本不兼容"],
    [{ installed: false, reason: "unsupported-platform" }, "unsupported-platform", "不支持"],
  ] as const satisfies readonly (readonly [MobileVoiceRuntimeStatus, string, string])[];

  it.each(statusCases)("blocks reads and writes before touching the service for %j", async (status, reason, error) => {
    const bridge = { health: vi.fn(), voices: vi.fn(), importVoice: vi.fn() };
    const library = new MobileVoiceLibrary(bridge, () => ({ ...status, detail: "OPENAI_API_KEY=sk-proj-" + "a".repeat(30) }));
    expect(await library.read()).toEqual({ available: false, reason, voices: [], error: expect.stringContaining(error) });
    expect(library.runtimeStatusSummary()).toMatchObject({ installed: status.installed, reason, detail: "OPENAI_API_KEY=[credential omitted]" });
    await expect(library.import("名称", "用于测试的文本", wav())).rejects.toThrow(error);
    expect(bridge.health).not.toHaveBeenCalled();
    expect(bridge.voices).not.toHaveBeenCalled();
    expect(bridge.importVoice).not.toHaveBeenCalled();
  });

  it("preserves the legacy offline response and uses fresh status after installation", async () => {
    let installed = false;
    const bridge = {
      health: vi.fn(async () => ({ available: false, endpoint: "local" })),
      voices: vi.fn(async () => []),
      importVoice: vi.fn(async () => ({ id: "custom_0123456789abcdef" as const, label: "测试" })),
    };
    const legacy = new MobileVoiceLibrary(bridge);
    expect(legacy.runtimeStatusSummary()).toEqual({ installed: null });
    const offline = { available: false, voices: [], error: "Mac 本地语音服务未启动。" };
    expect(await legacy.read()).toEqual(offline);
    const library = new MobileVoiceLibrary(bridge, () => ({ installed }));
    expect(await library.read()).toHaveProperty("reason", "runtime-not-installed");
    installed = true;
    expect(library.runtimeStatusSummary()).toEqual({ installed: true });
    expect(await library.read()).toEqual(offline);
    await expect(library.import("测试", "用于测试的文本", wav())).resolves.toEqual({ id: "custom_0123456789abcdef", label: "测试" });
  });
});

describe("mobile WAV validation", () => {
  it("returns only public catalog fields and never accepts a preset as an imported custom voice", async () => {
    const library = new MobileVoiceLibrary({
      health: vi.fn(async () => ({ available: true, endpoint: "http://test.invalid" })),
      voices: vi.fn(async () => [
        { id: "obsolete-preset" as "vivian", label: "Obsolete preset" },
        { id: "vivian" as const, label: "Conflicting preset label" },
        { id: "custom_0123456789abcdef" as const, label: "测试", recording: "/private/audio.wav", source_text: "private transcript" },
      ]),
      importVoice: vi.fn(async () => ({ id: "vivian" as const, label: "Unexpected preset" })),
    });
    const value = await library.read();
    expect(value.voices.map(({ id }) => id)).toEqual(["vivian", "serena", "ryan", "aiden", "custom_0123456789abcdef"]);
    expect(value.voices[0]).toEqual({ id: "vivian", label: "Vivian" });
    expect(value.voices.at(-1)).toEqual({ id: "custom_0123456789abcdef", label: "测试" });
    expect(value).not.toHaveProperty("endpoint");
    await expect(library.import("test", "synthetic", wav())).rejects.toThrow("音色导入结果无效");
  });
  it("accepts bounded PCM and floating point containers and rejects malformed or unbounded input", () => {
    expect(() => validateVoiceWav(wav())).not.toThrow();
    const float = wav(); float.writeUInt16LE(3, 20); float.writeUInt16LE(32, 34); float.writeUInt16LE(4, 32); float.writeUInt32LE(32_000, 28);
    expect(() => validateVoiceWav(float)).not.toThrow();
    const badCodec = wav(); badCodec.writeUInt16LE(99, 20);
    const badRate = wav(); badRate.writeUInt32LE(0, 24);
    const badAlignment = wav(); badAlignment.writeUInt16LE(3, 32);
    const badChunk = wav(); badChunk.writeUInt32LE(0xffffffff, 40);
    const noData = wav(); noData.write("JUNK", 36);
    const badRiff = wav(); badRiff.write("RIFX");
    for (const bad of [Buffer.alloc(0), wav().subarray(0, 43), Buffer.concat([wav(), Buffer.from([0])]), badCodec, badRate, badAlignment, badChunk, noData, badRiff, wav(121), Buffer.alloc(VOICE_IMPORT_BYTES + 1)]) {
      expect(() => validateVoiceWav(bad)).toThrow("WAV");
    }
  });
});

describe("mobile voice library over temporary HTTPS and loopback voice service", () => {
  let directory: string; let engine: Server; let server: MobileServer; let bridge: LocalVoiceBridge;
  let library: MobileVoiceLibrary; let token: string; let imported = 0; let offline = false; let catalogFailure = false;
  let releaseImport: (() => void) | undefined; let delayImport = false;
  let healthFailures = 0; let catalogFailures = 0;
  let catalog: Array<{ id: string; label: string }>;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "moshi-voice-library-"));
    imported = 0; offline = false; catalogFailure = false; delayImport = false; releaseImport = undefined; catalog = [];
    healthFailures = 0; catalogFailures = 0;
    engine = createServer((req, res) => {
      void (async () => {
        if (offline) { res.statusCode = 503; res.end(); return; }
        if (req.url === "/") { if (healthFailures-- > 0) res.statusCode = 503; res.end("temporary voice fixture"); return; }
        if (req.url === "/api/voices") {
          res.setHeader("Content-Type", "application/json");
          if (catalogFailure || catalogFailures-- > 0) { res.statusCode = 503; res.end(JSON.stringify({ error: "临时音色列表不可用" })); return; }
          res.end(JSON.stringify({ voices: catalog })); return;
        }
        if (req.url !== "/api/import-voice" || req.method !== "POST") throw new Error("Unexpected fixture route");
        const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk);
        const input = JSON.parse(Buffer.concat(chunks).toString()); const audio = Buffer.from(input.audio, "base64");
        imported++;
        if (delayImport) await new Promise<void>((resolve) => { releaseImport = resolve; });
        const voice = { id: `custom_${createHash("sha256").update(audio).digest("hex").slice(0, 16)}`, label: input.label };
        catalog = [voice];
        await writeFile(join(directory, "imported.wav"), audio);
        await writeFile(join(directory, "imported.json"), JSON.stringify({ ...voice, sourceText: input.source_text }));
        res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(voice));
      })().catch((error) => { res.statusCode = 500; res.end(JSON.stringify({ error: String(error) })); });
    });
    await new Promise<void>((resolve, reject) => { engine.once("error", reject); engine.listen(0, "127.0.0.1", resolve); });
    const baseUrl = `http://127.0.0.1:${(engine.address() as { port: number }).port}`;
    bridge = new LocalVoiceBridge({ baseUrl, fetch: (url, init) => {
      if (![baseUrl + "/", baseUrl + "/api/voices", baseUrl + "/api/import-voice"].includes(String(url))) throw new Error("Only this temporary loopback engine is allowed");
      return fetch(url, init);
    }, claudeCandidates: [], spawnClaude: vi.fn(() => { throw new Error("No CLI allowed"); }) });
    library = new MobileVoiceLibrary(bridge);
    await writeFile(join(directory, "cert.conf"), "[req]\ndistinguished_name=dn\nx509_extensions=v3\nprompt=no\n[dn]\nCN=Moshi Test\n[v3]\nsubjectAltName=IP:127.0.0.1\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n");
    execFileSync("/usr/bin/openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-keyout", join(directory, "key.pem"), "-out", join(directory, "cert.pem"), "-days", "1", "-config", join(directory, "cert.conf")], { stdio: "ignore" });
    server = new MobileServer({ dataDirectory: join(directory, "mobile"), address: "127.0.0.1", port: 0, certificate: await readFile(join(directory, "cert.pem"), "utf8"), privateKey: await readFile(join(directory, "key.pem"), "utf8"), name: "Temporary voice Mac", version: "test",
      snapshot: () => ({ hosts: [], tasks: [], stages: [], sessions: [], bots: [], messages: [] }), voiceLibrary: library,
      commands: new Map([["mobile:voice-library", () => library.read()]]),
      terminal: { open: vi.fn(), ready: vi.fn(), write: vi.fn(), resize: vi.fn(), close: vi.fn(), onData: () => () => undefined, onExit: () => () => undefined },
    });
    await server.start(); token = "";
    token = (await call("/v1/pair", { code: new URL(server.createPairing()).searchParams.get("code"), name: "Fixture phone" })).body.token;
  });
  afterEach(async () => {
    releaseImport?.(); bridge?.dispose(); await server?.stop();
    if (engine) { engine.closeAllConnections(); await new Promise<void>((resolve) => engine.close(() => resolve())); }
    await rm(directory, { recursive: true, force: true });
  });
  async function call(path: string, body?: unknown) {
    return send(path, body === undefined ? undefined : Buffer.from(JSON.stringify(body)), { "Content-Type": "application/json" });
  }
  async function send(path: string, body?: Buffer, headers: Record<string, string> = {}, betweenChunks?: () => Promise<void>): Promise<{ status: number; body: any }> {
    return new Promise((resolve, reject) => {
      const req = request(server.url + path, { method: body ? "POST" : "GET", rejectUnauthorized: false, headers: { Authorization: `Bearer ${token}`, Connection: "close", ...headers } }, (res) => {
        const chunks: Buffer[] = []; res.on("data", (c) => chunks.push(c)); res.on("end", () => resolve({ status: res.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString()) }));
      });
      req.on("error", reject);
      if (betweenChunks && body) {
        req.write(body.subarray(0, 20)); void betweenChunks().then(() => req.end(body.subarray(20)), reject);
      } else req.end(body);
    });
  }
  function importAudio(audio = wav(), requestId = randomUUID(), overrides: Record<string, unknown> = {}, headers: Record<string, string> = {}, betweenChunks?: () => Promise<void>) {
    const metadata = { requestId, label: "测试音色", sourceText: "这是一段合成静音测试。", ...overrides };
    return send("/v1/voice/import", audio, { "Content-Type": "audio/wav", "X-Moshi-Voice": Buffer.from(JSON.stringify(metadata)).toString("base64"), ...headers }, betweenChunks);
  }
  function readCatalog() { return call("/v1/command", { command: "mobile:voice-library", requestId: randomUUID(), input: {} }); }
  it("preserves synthesized WAV bytes and metadata, deduplicates retries, and reads back the added voice", async () => {
    expect((await call("/v1/snapshot")).body.capabilities).toEqual(expect.arrayContaining(["mobile:voice-library", "mobile:voice-import"]));
    const initial = await readCatalog(); expect(initial.body.result.voices).toHaveLength(4);
    const id = randomUUID(); const first = await importAudio(wav(), id); expect(first.status).toBe(200);
    expect(await importAudio(wav(), id)).toEqual(first); expect(imported).toBe(1);
    expect(await readFile(join(directory, "imported.wav"))).toEqual(wav());
    expect(JSON.parse(await readFile(join(directory, "imported.json"), "utf8"))).toMatchObject({ label: "测试音色", sourceText: "这是一段合成静音测试。" });
    const reopened = new MobileVoiceLibrary(bridge); expect((await reopened.read()).voices).toContainEqual(first.body);
    expect((await readCatalog()).body.result.voices).toContainEqual(first.body);
    expect((await importAudio(wav(), id, { label: "changed" })).status).toBe(409);
    expect((await importAudio(wav(2), id)).status).toBe(409); expect(imported).toBe(1);
  });
  it("rejects unauthorized, browser, oversized and malformed input before the engine import", async () => {
    expect((await importAudio(wav(), randomUUID(), {}, { Authorization: "Bearer invalid" })).status).toBe(401);
    expect((await importAudio(wav(), randomUUID(), {}, { Origin: "https://example.invalid" })).status).toBe(403);
    expect((await importAudio(wav(), randomUUID(), {}, { "Content-Type": "application/json" })).status).toBe(415);
    expect((await importAudio(wav(), randomUUID(), {}, { "Content-Length": String(VOICE_IMPORT_BYTES + 1) })).status).toBe(413);
    expect((await importAudio(wav(), randomUUID(), {}, { "X-Moshi-Voice": "invalid" })).status).toBe(400);
    expect((await importAudio(Buffer.from("not a recording"))).status).toBe(400);
    expect((await importAudio(wav(121))).status).toBe(400);
    expect((await importAudio(wav(), randomUUID(), { label: " " })).status).toBe(400);
    expect((await importAudio(wav(), randomUUID(), { sourceText: "x".repeat(301) })).status).toBe(400);
    expect(imported).toBe(0);
  });
  it("revocation during upload prevents dispatch to the voice service", async () => {
    const result = await importAudio(wav(), randomUUID(), {}, {}, async () => { await server.revokeAll(); });
    expect(result.status).toBe(401); expect(imported).toBe(0);
  });
  it("coalesces concurrent identical requests and refuses another import until the first finishes", async () => {
    delayImport = true; const id = randomUUID(); const first = importAudio(wav(), id);
    await vi.waitFor(() => expect(imported).toBe(1)); const repeated = importAudio(wav(), id);
    // Direct library invocation represents another paired device or a future caller.
    await expect(library.import("other", "synthetic", wav())).rejects.toThrow("正在导入");
    releaseImport!(); expect((await first).status).toBe(200); expect(await repeated).toEqual(await first); expect(imported).toBe(1);
  });
  it("reports service and catalog failures without inventing a successful list, then recovers", async () => {
    offline = true; expect((await readCatalog()).body.result).toMatchObject({ available: false, voices: [] });
    expect((await importAudio()).status).toBe(400);
    offline = false; catalogFailure = true;
    expect((await readCatalog()).body.result).toMatchObject({ available: true, voices: [], error: "临时音色列表不可用" });
    catalogFailure = false; expect((await readCatalog()).body.result.voices).toHaveLength(4);
    expect((await importAudio()).status).toBe(200);
  });
  it.runIf(process.env.MOSHI_VOICE_LIBRARY_UI_PROJECT)("reads catalog and recovers from two service failures in native iPhone UI without importing audio", async () => {
    const project = process.env.MOSHI_VOICE_LIBRARY_UI_PROJECT!;
    healthFailures = 1; catalogFailures = 1;
    catalog = [{ id: "custom_0123456789abcdef", label: "临时自定义音色" }];
    const fixture = join(project, "MoshiUITests", "VoiceLibraryFixture.json");
    await writeFile(fixture, JSON.stringify({ invitation: server.createPairing() }), { mode: 0o600 });
    try {
      await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project });
      const log = createWriteStream("/private/tmp/moshi-native-voice-library-result.log");
      try {
        await new Promise<void>((resolve, reject) => {
          const child = spawn("/usr/bin/xcodebuild", ["-project", "Moshi.xcodeproj", "-scheme", "Moshi", "-destination", process.env.MOSHI_UI_DESTINATION ?? "platform=iOS Simulator,id=6A0653E3-41D7-421D-B62C-669C2CDE8AB9", "-derivedDataPath", "/private/tmp/moshi-ios-live-derived", "-only-testing:MoshiUITests/MacVoiceLibraryUITests", "test"], { cwd: project, timeout: 420_000 });
          child.stdout.pipe(log, { end: false }); child.stderr.pipe(log, { end: false }); child.on("error", reject);
          child.on("close", (code) => code === 0 ? resolve() : reject(new Error(`Native voice catalog failed (${code}); see /private/tmp/moshi-native-voice-library-result.log`)));
        });
      } finally { await new Promise<void>((resolve) => log.end(resolve)); }
    } finally { await rm(fixture, { force: true }); await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project }); }
    expect(imported).toBe(0); expect(healthFailures).toBeLessThanOrEqual(0); expect(catalogFailures).toBeLessThanOrEqual(0);
  }, 450_000);
});
