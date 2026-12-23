import { EventEmitter } from "node:events";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import type { spawn } from "node:child_process";
import { describe, expect, it, vi } from "vitest";

import type { LocalVoiceEvent, VoiceContext, VoiceMessage } from "../../shared/voice";
import { LocalVoiceBridge } from "./local-voice-bridge";

const context: VoiceContext = {
  mode: "work",
  capturedAt: "2026-09-28T00:00:00.000Z",
  terminalSnapshot: "npm test",
};

const messages: VoiceMessage[] = [{
  id: "message-1",
  role: "user",
  text: "下一步做什么？",
  timestamp: 1,
  origin: "text",
}];

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function stream(blocks: string[]): Response {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream({
    start(controller) {
      for (const block of blocks) controller.enqueue(encoder.encode(block));
      controller.close();
    },
  }), { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

describe("LocalVoiceBridge", () => {
  it("runs Claude with native tools and answers a host permission request", async () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
    });
    const approveClaude = vi.fn(async () => true);
    const spawnMock = vi.fn((_executable: string, _args: string[], _options: unknown) => child);
    const launch = spawnMock as unknown as typeof spawn;
    const localProject = realpathSync(tmpdir());
    const bridge = new LocalVoiceBridge({ claudeCandidates: [process.execPath], spawnClaude: launch, approveClaude });
    const sent: Record<string, any>[] = [];
    child.stdin.setEncoding("utf8");
    child.stdin.on("data", (line: string) => {
      const frame = JSON.parse(line) as Record<string, any>;
      sent.push(frame);
      if (frame.type === "user") queueMicrotask(() => child.stdout.write(`${JSON.stringify({
        type: "control_request", request_id: "approval-1", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "pwd" } },
      })}\n`));
      if (frame.type === "control_response") queueMicrotask(() => {
        child.stdout.write(`${JSON.stringify({ type: "result", result: "已查看项目", is_error: false })}\n`);
        child.emit("close", 0);
      });
    });
    await expect(bridge.agentText({ requestId: "claude-agent", backend: "claude", kind: "chat", projectPath: localProject, context, messages })).resolves.toEqual({ text: "已查看项目" });
    expect(spawnMock).toHaveBeenCalledWith(process.execPath, expect.arrayContaining(["--input-format", "stream-json", "--permission-mode", "manual", "--permission-prompts", "host"]), expect.anything());
    expect(spawnMock.mock.calls[0][1]).not.toContain("--allowedTools");
    expect(sent[1].response.response).toEqual({ behavior: "allow", updatedInput: { command: "pwd" } });
    expect(approveClaude).toHaveBeenCalledExactlyOnceWith({ tool: "Bash", detail: '{"command":"pwd"}', cwd: localProject }, expect.any(AbortSignal));
  });
  it("cancels Claude during executable discovery before any process starts", async () => {
    const spawnMock = vi.fn(); const fetcher = vi.fn<typeof fetch>();
    const localProject = realpathSync(tmpdir());
    const bridge = new LocalVoiceBridge({ fetch: fetcher, claudeCandidates: [process.execPath], spawnClaude: spawnMock });
    const input = { requestId: "early-cancel", backend: "claude" as const, kind: "chat" as const, projectPath: localProject, context, messages };
    const pending = bridge.agentText(input); const failure = expect(pending).rejects.toThrow();
    await expect(bridge.agentText(input)).rejects.toThrow("正在运行");
    expect(await bridge.cancel("early-cancel")).toEqual({ cancelled: true }); await failure;
    expect(spawnMock).not.toHaveBeenCalled(); expect(fetcher).not.toHaveBeenCalled(); bridge.dispose();
  });
  it("cancels a pending Claude approval with its process and never sends an allow response", async () => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(() => { queueMicrotask(() => child.emit("close", 1)); return true; }) });
    let approvalSignal: AbortSignal | undefined;
    const approveClaude = vi.fn(async (_request: unknown, signal?: AbortSignal) => {
      approvalSignal = signal;
      return new Promise<boolean>((resolve) => signal!.addEventListener("abort", () => resolve(true), { once: true }));
    });
    const sent: Record<string, any>[] = [];
    child.stdin.setEncoding("utf8"); child.stdin.on("data", (line: string) => {
      const frame = JSON.parse(line); sent.push(frame);
      if (frame.type === "user") queueMicrotask(() => child.stdout.write(JSON.stringify({ type: "control_request", request_id: "approval-cancel", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "fixture-only" } } }) + "\n"));
    });
    const fetcher = vi.fn<typeof fetch>(async () => { throw new Error("No network in this fixture"); });
    const localProject = realpathSync(tmpdir());
    const bridge = new LocalVoiceBridge({ fetch: fetcher, claudeCandidates: [process.execPath], spawnClaude: vi.fn(() => child) as unknown as typeof spawn, approveClaude });
    const response = bridge.agentText({ requestId: "cancel-approval", backend: "claude", kind: "chat", projectPath: localProject, context, messages });
    const failure = expect(response).rejects.toThrow();
    await vi.waitFor(() => expect(approveClaude).toHaveBeenCalled()); await bridge.cancel("cancel-approval"); await failure;
    expect(fetcher).not.toHaveBeenCalled();
    expect(approvalSignal?.aborted).toBe(true); expect(sent.some((frame) => frame.type === "control_response")).toBe(false);
    bridge.dispose();
  });
  it("uses the speech cancel endpoint only for an active speech request", async () => {
    const fetcher = vi.fn<typeof fetch>(async (url, options) => {
      if (String(url).endsWith("/api/cancel")) return json({ cancelled: true });
      return new Promise<Response>((_resolve, reject) => options!.signal!.addEventListener("abort", () => reject(new Error("Cancelled fixture fetch")), { once: true }));
    });
    const bridge = new LocalVoiceBridge({ fetch: fetcher });
    expect(await bridge.cancel("missing")).toEqual({ cancelled: false }); expect(fetcher).not.toHaveBeenCalled();
    const speech = bridge.run({ requestId: "speech", target: "vivian", text: "temporary", mode: "direct" });
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    expect(await bridge.cancel("speech")).toEqual({ cancelled: true }); await speech;
    const text = bridge.agentText({ requestId: "ollama-text", backend: "ollama", kind: "chat", context, messages });
    const failed = expect(text).rejects.toThrow("Cancelled fixture fetch");
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
    expect(await bridge.cancel("ollama-text")).toEqual({ cancelled: true }); await failed;
    expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith("/api/cancel"))).toHaveLength(1);
    bridge.dispose();
  });
  it("uses the existing Qwen Base service for prepare and forwards SSE events with the request id", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ target: "vivian", warmup_s: 0.15, reused: true }))
      .mockResolvedValueOnce(stream([
        'data: {"type":"text","delta":"你好"}\n',
        '\ndata: {"type":"audio","pcm":"AAAAAA==","samples":1,"sample_rate":24000}\n\n',
        'data: {"type":"done","text":"你好","first_sentence_s":0.1,"first_tts_chunk_s":0.2,"audio_duration_s":1,"total_wall_s":0.3,"sentences":1,"blocks":1,"recording":""}\n\n',
      ]));
    const bridge = new LocalVoiceBridge({ baseUrl: "http://127.0.0.1:8768/", fetch: fetcher });
    const events: LocalVoiceEvent[] = [];
    bridge.on("event", (event: LocalVoiceEvent) => events.push(event));

    await expect(bridge.prepare({ target: "vivian" })).resolves.toMatchObject({ reused: true });
    await bridge.run({ requestId: "run-1", target: "vivian", text: "你好", mode: "direct" });

    expect(fetcher).toHaveBeenNthCalledWith(1, "http://127.0.0.1:8768/api/prepare", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ target: "vivian" }),
    }));
    expect(fetcher).toHaveBeenNthCalledWith(2, "http://127.0.0.1:8768/api/run", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ target: "vivian", text: "你好", mode: "direct" }),
    }));
    expect(events.map(({ type, requestId }) => ({ type, requestId }))).toEqual([
      { type: "text", requestId: "run-1" },
      { type: "audio", requestId: "run-1" },
      { type: "done", requestId: "run-1" },
    ]);
  });

  it("keeps Ollama as a text backend while redacting secrets before the request", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(json({ choices: [{ message: { content: "可以先补定向测试。" } }] }));
    const bridge = new LocalVoiceBridge({ fetch: fetcher });

    await expect(bridge.agentText({
      requestId: "agent-1",
      backend: "ollama",
      kind: "chat",
      context,
      messages: [{ ...messages[0], text: "API_KEY=secret-value 下一步做什么？" }],
    })).resolves.toEqual({ text: "可以先补定向测试。" });

    expect(fetcher).toHaveBeenCalledOnce();
    const [url, init] = fetcher.mock.calls[0];
    expect(url).toBe("http://127.0.0.1:11434/v1/chat/completions");
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({ model: "qwen3.8:latest", stream: false });
    expect(JSON.stringify(body.messages)).toContain("API_KEY=[credential omitted]");
    expect(JSON.stringify(body.messages)).not.toContain("secret-value");
  });

  it("deduplicates concurrent Ollama warmups and refreshes residency for later calls", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(json({ response: "" }));
    const bridge = new LocalVoiceBridge({ fetch: fetcher });
    await Promise.all([bridge.warmupOllama(), bridge.warmupOllama()]);
    expect(fetcher).toHaveBeenCalledOnce();
    const [url, init] = fetcher.mock.calls[0];
    expect(url).toBe("http://127.0.0.1:11434/api/generate");
    expect(JSON.parse(String(init?.body))).toMatchObject({ model: "qwen3.8:latest", prompt: "", stream: false, keep_alive: "1h" });
    await bridge.warmupOllama();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("uses the configured OpenAI-compatible local endpoint and model", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(json({ choices: [{ message: { content: "继续讨论" } }] }));
    const bridge = new LocalVoiceBridge({ fetch: fetcher });
    await bridge.agentText({ requestId: "custom-model", backend: "ollama", kind: "chat", context, messages,
      localModelUrl: "http://127.0.0.1:1234/v1/", localModel: "local-qwen" });
    expect(fetcher).toHaveBeenCalledWith("http://127.0.0.1:1234/v1/chat/completions", expect.objectContaining({
      body: expect.stringContaining('"model":"local-qwen"'),
    }));
  });
  it("corrects an ASR technical term without answering or changing numbers", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ message: { content: "DataFusion 55 的架构" } }))
      .mockResolvedValueOnce(json({ message: { content: "DataFusion 56 的架构" } }))
      .mockResolvedValueOnce(json({ choices: [{ message: { content: "DataFusion 55 的架构" } }] }))
      .mockResolvedValueOnce(json({ message: { content: "DataFusion 的向量化执行后端怎么设计" } }));
    const bridge = new LocalVoiceBridge({ fetch: fetcher });
    const input = { backend: "ollama" as const, kind: "correction" as const, context,
      recognitionTerms: "DataFusion, SQLite",
      messages: [{ ...messages[0], text: "DataFuse 55 的架构" }] };
    await expect(bridge.agentText({ ...input, requestId: "correct-1" })).resolves.toEqual({ text: "DataFusion 55 的架构" });
    await expect(bridge.agentText({ ...input, requestId: "correct-2" })).resolves.toEqual({ text: "DataFuse 55 的架构" });
    await expect(bridge.agentText({ ...input, requestId: "correct-3", localModelUrl: "http://127.0.0.1:1234/v1" })).resolves.toEqual({ text: "DataFusion 55 的架构" });
    await expect(bridge.agentText({ ...input, requestId: "correct-4", messages: [{ ...messages[0], text: "DataFuse 的项链化后端怎么设计" }] })).resolves.toEqual({ text: "DataFusion 的向量化执行后端怎么设计" });
    const body = JSON.parse(String(fetcher.mock.calls[0][1]?.body));
    expect(fetcher.mock.calls[0][0]).toBe("http://127.0.0.1:11434/api/chat");
    expect(body).toMatchObject({ think: false, options: { temperature: 0, num_predict: 220 } });
    expect(body.messages[0].content).toContain("DataFusion, SQLite");
    expect(fetcher.mock.calls[2][0]).toBe("http://127.0.0.1:1234/v1/chat/completions");
    expect(JSON.parse(String(fetcher.mock.calls[2][1]?.body))).toMatchObject({ temperature: 0, max_tokens: 220 });
  });

  it("passes a selected reasoning depth to the compatible local model", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(json({ choices: [{ message: { content: "已分析" } }] }));
    const bridge = new LocalVoiceBridge({ fetch: fetcher });
    await bridge.agentText({ requestId: "effort", backend: "ollama", kind: "chat", context, messages, reasoningEffort: "high" });
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body)).reasoning_effort).toBe("high");
  });

  it("rejects invalid role, oversized text and duplicate active request ids", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const bridge = new LocalVoiceBridge({ fetch: fetcher });
    await expect(bridge.prepare({ target: "" as "vivian" })).rejects.toThrow("有效音色");
    await expect(bridge.run({ requestId: "long", target: "vivian", text: "a".repeat(221), mode: "direct" })).rejects.toThrow("过长");

    let release!: () => void;
    fetcher.mockImplementationOnce(async () => new Promise<Response>((resolve) => { release = () => resolve(stream([])); }));
    const first = bridge.run({ requestId: "same", target: "serena", text: "第一条", mode: "direct" });
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    await expect(bridge.run({ requestId: "same", target: "serena", text: "第二条", mode: "direct" })).rejects.toThrow("正在运行");
    const failure = expect(first).rejects.toThrow("提前结束");
    release();
    await failure;
  });
});
