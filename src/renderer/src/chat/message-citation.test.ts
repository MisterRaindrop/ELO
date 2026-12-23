import { describe, expect, it } from "vitest";
import {
  createChatCitation,
  formatPromptWithCitations,
  normalizeCitationQuote,
  parseCitationsClipboardPayload,
  removeCitation,
  serializeCitationsClipboardPayload,
  stripInvisibleChars,
  updateCitationComment,
  type ChatCitation,
} from "./message-citation";

const citation: ChatCitation = {
  id: "first",
  messageId: "message-1",
  role: "assistant",
  quotedText: "The first paragraph.\n\nThe next paragraph.",
  comment: "Expand on this.",
  sourceLabel: "Assistant",
  createdAt: 42,
};

describe("citation quote normalization", () => {
  it("strips the requested ranges, including supplementary Unicode tags", () => {
    const ranges = [[0x200B, 0x200F], [0x202A, 0x202E], [0x2060, 0x206F], [0xFEFF, 0xFEFF], [0xE0000, 0xE007F]];
    const invisible = ranges.flatMap(([start, end]) => Array.from(
      { length: end - start + 1 }, (_, offset) => String.fromCodePoint(start + offset),
    )).join("");
    expect(stripInvisibleChars(`A${invisible}中文🙂\t\nB`)).toEqual({ cleaned: "A中文🙂\t\nB", hadInvisible: true });
    expect(stripInvisibleChars("A中文🙂\t\nB")).toEqual({ cleaned: "A中文🙂\t\nB", hadInvisible: false });
  });

  it("trims the edges and keeps a single blank line between paragraphs", () => {
    expect(normalizeCitationQuote(" \uFEFFFirst\r\n\r\n  \r\n\t\r\n  indented\rlast\u200B \n")).toBe(
      "First\n\n  indented\nlast",
    );
  });

  it("caps the quote at 2,000 characters by default and accepts a custom cap", () => {
    expect(normalizeCitationQuote("a".repeat(2001))).toBe("a".repeat(2000));
    expect(normalizeCitationQuote("🙂🙂 and more", 2)).toBe("🙂🙂");
    expect(normalizeCitationQuote("word break", 5)).toBe("word");
    expect(normalizeCitationQuote("hello", 0)).toBe("");
    expect(normalizeCitationQuote("hello", -1)).toBe("");
  });
});

describe("citation editing and formatting", () => {
  it("creates a citation with normalized content, source metadata and a unique ID", () => {
    const input = {
      messageId: "message-1",
      role: "plan" as const,
      rawText: "  First\u200B step.  ",
      comment: "  Use this.  ",
      sourceLabel: "  Plan  ",
      now: 0,
    };
    const created = createChatCitation(input);
    expect(created).toEqual({
      id: expect.any(String), messageId: "message-1", role: "plan", quotedText: "First step.",
      comment: "Use this.", sourceLabel: "Plan", createdAt: 0,
    });
    expect(createChatCitation(input)?.id).not.toBe(created?.id);
  });

  it("ignores empty quotes and omits blank optional fields", () => {
    const input = { messageId: "message-2", role: "user" as const, comment: " \n", sourceLabel: "  " };
    expect(createChatCitation({ ...input, rawText: " \u200B\u{E007F}\n" })).toBeNull();
    const created = createChatCitation({ ...input, rawText: "Hello" });
    expect(created).not.toHaveProperty("comment");
    expect(created).not.toHaveProperty("sourceLabel");
  });

  it("updates or clears a comment by ID without mutating the input", () => {
    const second = { ...citation, id: "second" };
    const citations = Object.freeze([Object.freeze(citation), second]);
    const edited = updateCitationComment(citations, "first", "  New comment\nwith two lines.  ");
    expect(edited[0]).toEqual({ ...citation, comment: "New comment\nwith two lines." });
    expect(edited[1]).toBe(second);
    expect(citation.comment).toBe("Expand on this.");
    expect(updateCitationComment(edited, "first", " \n ")[0]).not.toHaveProperty("comment");
    expect(updateCitationComment(citations, "missing", "ignored")).toEqual(citations);
    expect(removeCitation(citations, "first")).toEqual([second]);
    expect(removeCitation(citations, "missing")).toEqual(citations);
  });

  it("places each source, blockquote and note before the draft in order", () => {
    const second: ChatCitation = { ...citation, id: "second", sourceLabel: undefined, quotedText: "One\r\nTwo", comment: " " };
    expect(formatPromptWithCitations("Send this prompt.", [citation, second])).toBe([
      "Assistant",
      "> The first paragraph.\n>\n> The next paragraph.",
      "Note: Expand on this.",
      "> One\n> Two",
      "Send this prompt.",
    ].join("\n\n"));
    expect(formatPromptWithCitations("", [second])).toBe("> One\n> Two");
    expect(formatPromptWithCitations("  keep my spacing\n", [])).toBe("  keep my spacing\n");
  });
});

describe("citation clipboard payloads", () => {
  it("round-trips multiple citations and optional fields in order", () => {
    const second: ChatCitation = { id: "second", messageId: "same-source", role: "plan", quotedText: "✅ With \"quotes\"", createdAt: 0 };
    expect(parseCitationsClipboardPayload(serializeCitationsClipboardPayload([citation, second]))).toStrictEqual([citation, second]);
    expect(parseCitationsClipboardPayload(serializeCitationsClipboardPayload([]))).toEqual([]);
  });

  it("ignores unrelated clipboard text and rejects malformed entries independently", () => {
    for (const text of ["", "plain text", "[", "null", JSON.stringify(citation)]) {
      expect(parseCitationsClipboardPayload(text)).toEqual([]);
    }
    const mixed = [
      null, {}, { ...citation, id: 5 }, { ...citation, messageId: null }, { ...citation, role: "system" },
      { ...citation, quotedText: " \u200B " }, { ...citation, comment: false }, { ...citation, sourceLabel: [] },
      { ...citation, createdAt: "42" }, citation,
    ];
    expect(parseCitationsClipboardPayload(JSON.stringify(mixed))).toEqual([citation]);
  });
});
