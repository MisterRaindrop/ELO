export interface DiscussionReply {
  text: string;
  speech?: string;
}

/** Wait for the complete spoken section, so caveats aren't lost mid-sentence. */
export function completedSpeech(answer: string): string | undefined {
  return answer.match(SPOKEN_BLOCK)?.[1]?.trim() || undefined;
}

// The section may follow a preamble; models don't always put it first.
const SPOKEN_BLOCK = /<spoken_reply>\s*([\s\S]*?)\s*<\/spoken_reply>/u;

/** Screen text never shows the tags: extra sections and stray tags go too. */
function withoutSpokenTags(text: string): string {
  return text.replace(/<spoken_reply>[\s\S]*?<\/spoken_reply>/gu, "\n\n").replace(/<\/?spoken_reply>/gu, "")
    .replace(/[ \t]+\n/gu, "\n").replace(/\n{3,}/gu, "\n\n").trim();
}

export const conversationalSpeechInstructions = `语音答复要像当面讨论：直接回答用户刚才的问题，先说结论，再说明关键原因或下一步。默认用两到四句自然口语，约 80 到 180 个汉字；简单问题可以更短。保留影响结论的限制、否定、数字和未验证事项，不虚构执行结果。
不要照读长篇报告、Markdown 标题、代码、表格、日志或文件路径清单。复杂细节留在屏幕上，口头解释它们意味着什么。根据用户追问逐步展开；用户明确要求详细讲解或逐字朗读时遵从，不强制压缩。不要每次都机械地重复“总结如下”或追问。`;

export const spokenReplyInstructions = `${conversationalSpeechInstructions}
屏幕需要保留完整答案，声音需要口头答复。请在同一轮最终回答中分别生成这两份内容，严格按以下格式输出（不要把整个回答包进代码块）：
<spoken_reply>
适合直接说给用户听的口头答复
</spoken_reply>
这里是屏幕显示的完整答案，保留需要的 Markdown、代码、表格和依据。不要因为有了口头答复而省略屏幕内容，也不要为凑完整而扩写；简单问题一两句即可。`;

/** Parse the final answer only; commentary and tool outputs must never enter TTS. */
export function parseSpokenReply(answer: string): DiscussionReply {
  const match = answer.match(SPOKEN_BLOCK);
  if (match?.[1].trim() && match.index !== undefined) {
    const speech = match[1].trim();
    const text = withoutSpokenTags(`${answer.slice(0, match.index)}\n\n${answer.slice(match.index + match[0].length)}`);
    return { text: text || speech, speech };
  }
  // An older/local model may ignore the format. Keep its full answer visible,
  // but don't turn a long report into an accidental monologue or a cut-off sentence.
  const text = withoutSpokenTags(answer);
  const shortPlainReply = text.length <= 220 && !/[\n`|#]|https?:\/\//u.test(text);
  return { text, speech: shortPlainReply ? text : "完整结果已显示在屏幕上，但这次语音概要没有生成成功。你可以让我重新讲一下结论。" };
}

export function splitSpokenText(text: string, limit = 220): string[] {
  const chunks: string[] = [];
  let rest = text.trim();
  while (rest.length > limit) {
    const prefix = rest.slice(0, limit);
    const boundary = Math.max(...[..."。！？；，、.!?;, \n"].map((mark) => prefix.lastIndexOf(mark) + 1));
    const end = boundary >= limit / 2 ? boundary : limit;
    chunks.push(rest.slice(0, end).trim());
    rest = rest.slice(end).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}
