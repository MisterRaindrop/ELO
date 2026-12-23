import type { Language } from "../../shared/contracts";

/** Consume OpenAI-compatible SSE without treating reasoning/tool deltas as speech. */
export async function readCompletionStream(response: Response, onText: (text: string) => void, nativeOllama = false, language: Language = "zh-CN"): Promise<string> {
  const message = (zh: string, en: string) => language === "en" ? en : zh;
  if (!response.body) throw new Error(message("本地模型没有返回回答流。", "The local model returned no response stream."));
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  let text = "";
  let complete = false;
  const block = (value: string): void => {
    const data = nativeOllama ? value.trim() : value.split(/\r?\n/u).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
    if (!data) return;
    if (data.trim() === "[DONE]") { complete = true; return; }
    const event = JSON.parse(data);
    if (event.error) throw new Error(event.error.message || message("本地模型生成失败。", "The local model failed to generate a response."));
    const choice = event.choices?.[0];
    const content = nativeOllama ? event.message?.content : choice?.delta?.content;
    if (typeof content === "string") {
      text += content;
      if (text.length > 400_000) throw new Error(message("本地模型回答过长。", "The local model response is too long."));
      onText(text);
    }
    const reason = nativeOllama && event.done ? event.done_reason || "stop" : choice?.finish_reason;
    if (reason) {
      if (reason !== "stop") throw new Error(message(`本地模型回答未完整生成：${reason}`, `The local model response ended with ${reason}.`));
      complete = true;
    }
  };
  try {
    while (true) {
      const { value, done } = await reader.read();
      pending += done ? decoder.decode() : decoder.decode(value, { stream: true });
      if (pending.length > 400_000) throw new Error(message("本地模型事件过长。", "The local model event is too large."));
      let boundary: RegExpExecArray | null;
      while ((boundary = (nativeOllama ? /\r?\n/u : /\r?\n\r?\n/u).exec(pending))) {
        block(pending.slice(0, boundary.index));
        pending = pending.slice(boundary.index + boundary[0].length);
      }
      if (done) { if (pending.trim()) block(pending); break; }
    }
    if (!complete) throw new Error(message("本地模型回答流提前断开，请重试。", "The local model response stream ended early. Try again."));
    return text;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
