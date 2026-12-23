/** Read SSE data lines until the callback returns true. Opt into event framing for multiline data. */
export async function readSseLines(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onData: (data: string) => boolean | void,
  { joinDataLines = false }: { joinDataLines?: boolean } = {},
): Promise<boolean> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const dataLines: string[] = [];
  const dispatch = (): boolean => {
    if (dataLines.length === 0) return false;
    const data = dataLines.join("\n");
    dataLines.length = 0;
    return onData(data) === true;
  };
  const readLine = (line: string): boolean => {
    if (joinDataLines && line === "") return dispatch();
    if (!line.startsWith("data:")) return false;
    const data = line.slice(5);
    if (!joinDataLines) return onData(data.trim()) === true;
    dataLines.push(data.replace(/^ /u, ""));
    return false;
  };
  const abort = (): void => { void reader.cancel(signal.reason).catch(() => undefined); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    while (true) {
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, idx).replace(/\r$/u, "");
        buffer = buffer.slice(idx + 1);
        if (readLine(line)) return true;
      }
    }
    return readLine(joinDataLines ? buffer.replace(/\r$/u, "") : buffer) || dispatch();
  } finally {
    signal.removeEventListener("abort", abort);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

interface StreamData {
  type?: string;
  error?: string | { message?: string };
  delta?: { text?: string; stop_reason?: string };
  choices?: Array<{ delta?: { content?: string }; finish_reason?: string }>;
  candidates?: Array<{ content?: { parts?: Array<{ text?: string }> }; finishReason?: string }>;
}

export function parseStreamData(data: string): StreamData | null {
  let parsed: StreamData;
  try { parsed = JSON.parse(data); } catch { return null; }
  if (!parsed || typeof parsed !== "object") return null;
  if (parsed.error || parsed.type === "error") {
    const message = typeof parsed.error === "string" ? parsed.error : parsed.error?.message;
    throw new Error(typeof message === "string" ? message : "Provider stream failed");
  }
  return parsed;
}
