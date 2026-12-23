import { describe, expect, it } from "vitest";
import { completedSpeech, parseSpokenReply, splitSpokenText } from "./spoken-reply";

describe("spoken discussion replies", () => {
  it("keeps complete Markdown separate from the conversational reply", () => {
    const speech = "测试通过了，但远端部署还没验证。接下来先确认远端结果。";
    const text = "## 验证结果\n\n|项目|结果|\n|---|---|\n|本地测试|通过|\n\n```sh\nnpm test\n```\n\n远端未验证。";
    expect(parseSpokenReply(`<spoken_reply>\n${speech}\n</spoken_reply>\n${text}`)).toEqual({ speech, text });
  });
  it("does not mistake a long answer without a speech section for something to read aloud", () => {
    const text = "## 执行结果\n\n" + "完整技术细节。".repeat(100) + "最后一行。";
    const reply = parseSpokenReply(text);
    expect(reply.text).toBe(text);
    expect(reply.speech).toContain("概要没有生成成功");
    expect(reply.speech).not.toContain("完整技术细节");
    expect(parseSpokenReply("还没有通过，仍有 2 项失败。").speech).toBe("还没有通过，仍有 2 项失败。");
  });
  it("finds the spoken section after a preamble and never leaves its tags in the text", () => {
    const reply = parseSpokenReply("好的，我看了一下。\n<spoken_reply>\n测试都过了。\n</spoken_reply>\n## 结果\n全部通过。");
    expect(reply).toEqual({ speech: "测试都过了。", text: "好的，我看了一下。\n\n## 结果\n全部通过。" });
    expect(completedSpeech("先说一句。<spoken_reply>结论在这里。</spoken_reply>正文")).toBe("结论在这里。");
    expect(completedSpeech("先说一句。<spoken_reply>还没说完")).toBeUndefined();
    // A second or broken section is stripped too.
    const twice = parseSpokenReply("<spoken_reply>一</spoken_reply>正文<spoken_reply>二</spoken_reply>结尾 <spoken_reply>");
    expect(twice.speech).toBe("一");
    expect(twice.text).not.toMatch(/spoken_reply/u);
    expect(twice.text).toBe("正文\n\n结尾");
  });
  it("preserves an explicitly detailed spoken explanation through chunking", () => {
    const speech = "先解释这一部分。".repeat(60) + "最后的限制也要保留。";
    const chunks = splitSpokenText(parseSpokenReply(`<spoken_reply>${speech}</spoken_reply>屏幕全文`).speech!);
    expect(chunks.every((chunk) => chunk.length <= 220)).toBe(true);
    expect(chunks.join("")).toBe(speech);
  });
});
