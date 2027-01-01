/** Provider-reported windows take precedence over these catalog defaults. */
export function inferModelContextWindow(agent: string, model = ""): number | undefined {
  if (/\[1m\]|gemini/iu.test(model)) return 1_000_000;
  if (/claude/iu.test(model)) return /1m/iu.test(model) ? 1_000_000 : 200_000;
  if (/gpt-[56]|codex/iu.test(model)) return 258_400;
  if (/grok/iu.test(model)) return 256_000;
  if (/qwen|kimi|deepseek/iu.test(model)) return 128_000;
  switch (agent.toLowerCase()) {
    case "antigravity":
    case "gemini": return 1_000_000;
    case "claude": return 200_000;
    case "codex": return 258_400;
    case "grok": return 256_000;
    default: return undefined;
  }
}

export function formatContextTokens(tokens: number): string {
  const unit = tokens >= 1_000_000 ? 1_000_000 : tokens >= 1_000 ? 1_000 : 1;
  if (unit === 1) return String(tokens);
  return (tokens / unit).toFixed(1).replace(/\.0$/u, "") + (unit === 1_000 ? "k" : "M");
}

/** Live SDK frames and restored transcripts should describe the same boundary identically. */
export function formatCompactionNotice(pre: unknown, post: unknown): string {
  const tokens = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0 ? formatContextTokens(n) : undefined;
  const before = tokens(pre);
  const after = tokens(post);
  if (before && after) return `上下文已压缩（${before} → ${after} tokens）`;
  if (before) return `上下文已压缩（压缩前 ${before} tokens）`;
  if (after) return `上下文已压缩（压缩后 ${after} tokens）`;
  return "上下文已压缩。";
}
