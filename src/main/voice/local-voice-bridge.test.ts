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
  it("sends the managed Qwen server's token on its requests, and no header when there is none", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ voices: [] })));
    await new LocalVoiceBridge({ fetch: fetcher, qwenToken: () => "secret" }).voices();
    await new LocalVoiceBridge({ fetch: fetcher }).voices();
    expect(fetcher.mock.calls[0][1]?.headers).toEqual({ "X-Moshi-Token": "secret" });
    expect(fetcher.mock.calls[1][1]?.headers).toBeUndefined();
  });

  it("reports an error when the speech stream ends without a final event", async () => {
    const bridge = new LocalVoiceBridge({ fetch: vi.fn(async () => stream([
      `data: ${JSON.stringify({ type: "text", delta: "你好" })}\n\n`,
    ])) as unknown as typeof fetch });
    const events: LocalVoiceEvent[] = [];
    bridge.on("event", (event: LocalVoiceEvent) => events.push(event));
    await expect(bridge.run({ requestId: "cut-off", target: "vivian", text: "你好", mode: "direct" })).rejects.toThrow();
    expect(events.at(-1)).toMatchObject({ requestId: "cut-off", type: "error" });
  });

  it("releases a local model request id when the request is rejected before it starts", async () => {
    const fetcher = vi.fn(async () => json({ choices: [{ message: { content: "好的" } }] }));
    const bridge = new LocalVoiceBridge({ fetch: fetcher as unknown as typeof fetch });
    await expect(bridge.agentText({ requestId: "reuse", backend: "ollama", kind: "chat", context, messages: "bad" as unknown as VoiceMessage[] }))
      .rejects.toThrow("对话记录无效");
    await expect(bridge.agentText({ requestId: "reuse", backend: "ollama", kind: "chat", context, messages }))
      .resolves.toEqual({ text: "好的" });
  });

  it("delivers a complete spoken section while the screen answer is still streaming", async () => {
    const encoder = new TextEncoder();
    let producer!: ReadableStreamDefaultController<Uint8Array>;
    const response = new Response(new ReadableStream({ start(controller) { producer = controller; } }),
      { headers: { "Content-Type": "text/event-stream" } });
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response);
    const bridge = new LocalVoiceBridge({ fetch: fetcher });
    const progress = vi.fn();
    bridge.on("progress", progress);
    const task = bridge.agentText({ requestId: "early", backend: "ollama", kind: "chat", delivery: "voice", context, messages });
    let finished = false;
    void task.then(() => { finished = true; });
    const send = (content: string): void => producer.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\r\n\r\n`));
    send("<spoken_reply>还需要测试，不能确认已修复。");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(progress.mock.calls.some(([event]) => event.speech)).toBe(false);
    send("</spoken_reply>## 完整文字");
    await vi.waitFor(() => expect(progress).toHaveBeenCalledWith(expect.objectContaining({ speech: "还需要测试，不能确认已修复。" })));
    expect(finished).toBe(false);
    send("\n包含完整的验证步骤。");
    producer.enqueue(encoder.encode("data: [DONE]\n\n"));
    producer.close();
    expect(await task).toEqual({ text: "## 完整文字\n包含完整的验证步骤。", speech: "还需要测试，不能确认已修复。" });
    expect(progress.mock.calls.filter(([event]) => event.speech)).toHaveLength(1);
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body)).stream).toBe(true);
    bridge.dispose();
  });

  it("does not accept a truncated model stream as a complete answer", async () => {
    const bridge = new LocalVoiceBridge({ fetch: vi.fn<typeof fetch>().mockResolvedValue(stream([
      'data: {"choices":[{"delta":{"content":"一段未完成的回答"}}]}\n\n',
    ])) });
    await expect(bridge.agentText({ requestId: "truncated", backend: "ollama", kind: "chat", delivery: "voice", context, messages })).rejects.toThrow("提前断开");
    bridge.dispose();
  });

  it("bounds a stalled voice preparation request", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      const fetcher = vi.fn<typeof fetch>().mockResolvedValue(json({ target: "vivian", warmup_s: 1, reused: false }));
      const bridge = new LocalVoiceBridge({ fetch: fetcher });
      expect(await bridge.prepare({ target: "vivian" })).toMatchObject({ target: "vivian" });
      expect(timeout).toHaveBeenCalledWith(180_000);
      expect(fetcher.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
    } finally { timeout.mockRestore(); }
  });

  it("prewarms different selected models independently", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(json({ response: "" }));
    const bridge = new LocalVoiceBridge({ fetch: fetcher });
    await Promise.all([bridge.warmupOllama({ localModel: "first" }), bridge.warmupOllama({ localModel: "second" })]);
    expect(fetcher.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).model)).toEqual(["first", "second"]);
    bridge.dispose();
  });

  it("streams native Ollama in automatic voice mode without reasoning and keeps it resident", async () => {
    const content = "<spoken_reply>先讲结论。</spoken_reply>完整说明";
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response([
      JSON.stringify({ message: { content } }),
      JSON.stringify({ done: true, done_reason: "stop" }),
    ].join("\n"), { headers: { "Content-Type": "application/x-ndjson" } }));
    const bridge = new LocalVoiceBridge({ fetch: fetcher });
    expect(await bridge.agentText({ requestId: "native-stream", backend: "ollama", kind: "chat", delivery: "voice", context, messages }))
      .toEqual({ text: "完整说明", speech: "先讲结论。" });
    expect(fetcher.mock.calls[0][0]).toBe("http://127.0.0.1:11434/api/chat");
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toMatchObject({ stream: true, think: false, keep_alive: "1h" });
    bridge.dispose();
  });

  it("preserves explicit reasoning depth for voice replies and compatible remote servers", async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => json({ choices: [{ message: { content: "回答" } }] }));
    const bridge = new LocalVoiceBridge({ fetch: fetcher });
    await bridge.agentText({ requestId: "explicit", backend: "ollama", kind: "chat", delivery: "voice", reasoningEffort: "high", context, messages });
    const body = JSON.parse(String(fetcher.mock.calls[0][1]?.body));
    expect(body).toMatchObject({ reasoning_effort: "high", stream: true });
    expect(body.think).toBeUndefined();
    await bridge.agentText({ requestId: "remote", backend: "ollama", kind: "chat", delivery: "voice", localModelUrl: "http://localhost:1234/v1", context, messages });
    expect(fetcher.mock.calls[1][0]).toBe("http://localhost:1234/v1/chat/completions");
    expect(JSON.parse(String(fetcher.mock.calls[1][1]?.body)).think).toBeUndefined();
    bridge.dispose();
  });

  it("keeps recognition when correction exceeds its budget instead of disabling later corrections", async () => {
    vi.useFakeTimers();
    try {
      const fetcher = vi.fn<typeof fetch>().mockImplementation((_url, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      }));
      const bridge = new LocalVoiceBridge({ fetch: fetcher });
      const result = bridge.agentText({ requestId: "slow-correction", backend: "ollama", kind: "correction", context, messages });
      await vi.advanceTimersByTimeAsync(3001);
      expect(await result).toEqual({ text: messages[0].text });
      bridge.dispose();
    } finally { vi.useRealTimers(); }
  });
  it("separates Ollama's spoken conclusion from its complete screen answer", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(json({ message: { content: "<spoken_reply>改动完成了，还需要运行测试。</spoken_reply>## 详细结果\n\n修改完成，测试未运行。" } }));
    const bridge = new LocalVoiceBridge({ fetch: fetcher });
    expect(await bridge.agentText({ requestId: "spoken-ollama", backend: "ollama", kind: "chat", delivery: "voice", context, messages }))
      .toEqual({ text: "## 详细结果\n\n修改完成，测试未运行。", speech: "改动完成了，还需要运行测试。" });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(fetcher.mock.calls[0][1]?.body));
    expect(body.messages[0].content).toContain("<spoken_reply>");
    expect(body.options.num_predict).toBeGreaterThan(280);
    expect(body).toMatchObject({ think: false, stream: true, keep_alive: "1h" });
    bridge.dispose();
  });
  it("checks health with one request and leaves voice-list errors to the voice list", async () => {
    // As 0.7.3 did: a one-off voice-list failure must reach the phone ("临时音色列表不可用"), not be used up here.
    const fetcher = vi.fn<typeof fetch>(async (url) =>
      String(url).endsWith("/api/voices") ? json({ error: "busy" }, 503) : json({ status: "ready" }));
    const bridge = new LocalVoiceBridge({ fetch: fetcher });
    expect(await bridge.health()).toMatchObject({ available: true, endpoint: "http://127.0.0.1:8768" });
    expect(fetcher).toHaveBeenCalledTimes(1);
    await expect(bridge.voices()).rejects.toThrow();
    bridge.dispose();
  });

  it("uses the dynamic qwenUrl endpoint when the configured port changes", async () => {
    let port = 8768;
    const fetcher = vi.fn<typeof fetch>(async () => json({ status: "ready" }));
    const bridge = new LocalVoiceBridge({ fetch: fetcher, qwenUrl: () => `http://127.0.0.1:${port}` });
    expect(await bridge.health()).toMatchObject({ available: true, endpoint: "http://127.0.0.1:8768" });
    port = 8769;
    expect(await bridge.health()).toMatchObject({ available: true, endpoint: "http://127.0.0.1:8769" });
    expect(fetcher).toHaveBeenLastCalledWith("http://127.0.0.1:8769/", expect.anything());
    bridge.dispose();
  });

  it("only lists supported, usable IDs reported by the active Qwen endpoint", async () => {
    let port = 8768;
    const imported = { id: "custom_0123456789abcdef", label: "Recording" };
    const vivian = { id: "vivian", label: "Vivian" };
    const fetcher = vi.fn<typeof fetch>(async (url) => json({ voices: String(url).includes(":8768/")
      ? [vivian, imported, imported, { id: "retired_voice", label: "Retired" }, { id: "serena", label: " " }]
      : [{ id: "vivian", label: "vivian" }] }));
    const bridge = new LocalVoiceBridge({ fetch: fetcher, qwenUrl: () => `http://127.0.0.1:${port}` });
    await expect(bridge.voices()).resolves.toEqual([vivian, imported]);
    port = 8769;
    await expect(bridge.voices()).resolves.toEqual([vivian]);
  });

  it("says another program answers on the port when its voice list is not one", async () => {
    const fetcher = vi.fn<typeof fetch>(async (url) => String(url).endsWith("/api/voices") ? json({ unknown: true }) : json({ status: "ready" }));
    const bridge = new LocalVoiceBridge({ fetch: fetcher });
    await expect(bridge.voices()).rejects.toThrow("端口上不是兼容的 Qwen 语音服务");
    bridge.dispose();
  });

  it("uses the current app language for local voice validation", async () => {
    let language: "en" | "zh-CN" = "en";
    const bridge = new LocalVoiceBridge({ language: () => language });
    const request = { target: "" as "vivian" };
    await expect(bridge.prepare(request)).rejects.toThrow("Select a valid voice.");
    language = "zh-CN";
    await expect(bridge.prepare(request)).rejects.toThrow("请选择有效音色");
  });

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
  it("uses Vivian for obsolete voice IDs and forwards SSE events with the request id", async () => {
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

    const target = "obsolete-preset" as "vivian";
    await expect(bridge.prepare({ target })).resolves.toMatchObject({ reused: true });
    await bridge.run({ requestId: "run-1", target, text: "你好", mode: "direct" });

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
    fetcher.mockImplementationOnce(async () => new Promise<Response>((resolve) => { release = () => resolve(stream([`data: ${JSON.stringify({ type: "done", text: "第一条" })}\n\n`])); }));
    const first = bridge.run({ requestId: "same", target: "serena", text: "第一条", mode: "direct" });
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    await expect(bridge.run({ requestId: "same", target: "serena", text: "第二条", mode: "direct" })).rejects.toThrow("正在运行");
    release();
    await first;
  });
});
