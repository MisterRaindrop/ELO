import { describe, expect, it } from "vitest";
import {
  ALLOWED_FORGE_HOSTS,
  PROMPT_LINK_MAX_CHARS,
  buildPromptLink,
  parsePromptLink,
} from "./prompt-links";

describe("prompt links", () => {
  it("round-trips a new elo draft and preserves prompt formatting", () => {
    const fields = {
      prompt: "Review café & tests?\n  Include + and #",
      repo: "org/repo",
      pr: "org/repo/42",
      provider: "codex",
      model: "example-model",
    };
    const link = buildPromptLink(fields);
    expect(link).toMatch(/^elo:\/\/new\?/u);
    expect(parsePromptLink(link)).toEqual({
      ok: true,
      draft: {
        kind: "new",
        ...fields,
        hadInvisibleChars: false,
        strippedCharCount: 0,
        warnings: [],
      },
    });
  });

  it("round-trips thread drafts on elo and web URLs with encoded IDs", () => {
    const fields = { kind: "thread" as const, environmentId: "env 你好", threadId: "thread#1", prompt: "Continue" };
    expect(buildPromptLink(fields)).toBe("elo://threads/env%20%E4%BD%A0%E5%A5%BD/thread%231?prompt=Continue");
    const webLink = buildPromptLink({ ...fields, baseUrl: "https://elo.example/old?q=old#old" });
    expect(webLink).toBe("https://elo.example/threads/env%20%E4%BD%A0%E5%A5%BD/thread%231?prompt=Continue");
    for (const link of [buildPromptLink(fields), webLink]) {
      expect(parsePromptLink(link)).toMatchObject({ ok: true, draft: fields });
    }
    expect(buildPromptLink({ baseUrl: "http://localhost:8080", prompt: "Hello" })).toBe("http://localhost:8080/new?prompt=Hello");
    expect(parsePromptLink("http://localhost:8080/new?prompt=Hello")).toMatchObject({
      ok: true, draft: { kind: "new", prompt: "Hello" },
    });
    expect(() => buildPromptLink({ kind: "thread", threadId: "a", prompt: "Hi" })).toThrow(/environment/u);
  });

  it("strips literal and encoded bidi, zero-width, BOM and tag characters once", () => {
    const link = "elo://threads/en%E2%80%8Bv/th\u200Fread?"
      + "prompt=Re\u200Bview%E2%80%AE+this%E2%81%A6%EF%BB%BF%F3%A0%81%BF"
      + "&pro%EF%BB%BFvider=co\u2060dex&model=ui\u{E0001}";
    expect(parsePromptLink(link)).toEqual({
      ok: true,
      draft: {
        kind: "thread",
        environmentId: "env",
        threadId: "thread",
        prompt: "Review this",
        provider: "codex",
        model: "ui",
        hadInvisibleChars: true,
        strippedCharCount: 10,
        warnings: [expect.stringMatching(/removed 10 invisible/iu)],
      },
    });
    const escaped = buildPromptLink({ pr: "https://git%EF%BB%BFhub.com/owner/repo/pull/42" });
    expect(parsePromptLink(escaped)).toMatchObject({
      ok: true,
      draft: { pr: "https://github.com/owner/repo/pull/42", strippedCharCount: 1 },
    });
  });

  it("enforces the prompt limit after stripping and requires a prompt or PR", () => {
    expect(PROMPT_LINK_MAX_CHARS).toBe(8000);
    expect(parsePromptLink(buildPromptLink({ prompt: "a".repeat(8000) + "\u200D" }))).toMatchObject({
      ok: true, draft: { strippedCharCount: 1 },
    });
    expect(parsePromptLink(buildPromptLink({ prompt: "a".repeat(8001), pr: "org/repo/42" }))).toMatchObject({
      ok: false, error: expect.stringContaining("8,000"),
    });
    expect(parsePromptLink("elo://new?repo=org/repo&prompt=+++")).toMatchObject({ ok: false });
    expect(parsePromptLink("elo://new?prompt=%E2%80%8B")).toMatchObject({ ok: false });
    expect(parsePromptLink("elo://new?pr=org/repo/42")).toMatchObject({ ok: true, draft: { pr: "org/repo/42" } });
  });

  it("accepts pull requests and repositories from allowed forges and configured hosts", () => {
    expect(ALLOWED_FORGE_HOSTS).toEqual(["github.com", "gitlab.com", "bitbucket.org", "codeberg.org"]);
    for (const [repo, pr] of [
      ["https://github.com/org/repo", "https://github.com/org/repo/pull/12"],
      ["https://gitlab.com/org/team/repo", "https://gitlab.com/org/team/repo/-/merge_requests/34"],
      ["https://bitbucket.org/org/repo", "https://bitbucket.org/org/repo/pull-requests/56"],
      ["https://codeberg.org/org/repo", "https://codeberg.org/org/repo/pulls/78"],
    ]) {
      expect(parsePromptLink(buildPromptLink({ repo, pr }))).toMatchObject({ ok: true, draft: { repo, pr } });
    }
    const custom = buildPromptLink({
      repo: "https://forge.example:8443/org/repo",
      pr: "https://forge.example:8443/org/repo/pull/42",
    });
    expect(parsePromptLink(custom)).toMatchObject({ ok: false });
    expect(parsePromptLink(custom, { extraAllowedHosts: ["FORGE.EXAMPLE:8443"] })).toMatchObject({ ok: true });
  });

  it.each([
    { repo: "org" },
    { repo: "git@github.com:org/repo" },
    { repo: "https://github.com.evil.example/org/repo" },
    { repo: "https://github.com@evil.example/org/repo" },
    { repo: "https://attacker@github.com/org/repo" },
    { repo: "https://github.com:8443/org/repo" },
    { repo: "https://github.com/org/repo/blob/main" },
    { pr: "https://evil.example/org/repo/pull/1" },
    { pr: "https://github.com/org/repo/issues/1" },
    { pr: "org/repo/0" },
    { pr: "org/repo/not-a-number" },
  ])("rejects invalid forge references %o", (reference) => {
    expect(parsePromptLink(buildPromptLink({ prompt: "Review", ...reference }))).toMatchObject({ ok: false });
  });

  it.each([
    "javascript:alert(1)",
    "file:///new?prompt=hi",
    "data:text/html,new?prompt=hi",
    "//elo.example/new?prompt=hi",
    "elo://user:password@new?prompt=hi",
    "elo://new/other?prompt=hi",
    "elo://threads/environment?prompt=hi",
    "elo://threads/en/%ZZ?prompt=hi",
    "https://evil.example/other?prompt=hi",
  ])("refuses invalid schemes or draft routes %s", (link) => {
    expect(parsePromptLink(link)).toMatchObject({ ok: false });
  });

  it("ignores auto-send and permission escalation parameters and omits them from built links", () => {
    const unsafeFields = { autoSend: "1", yolo: "true", permissions: "full-control" };
    const result = parsePromptLink(
      "elo://new?prompt=Review&auto%53end=1&y%E2%80%8Bolo=true&permissions=full-control",
    );
    expect(result).toEqual({
      ok: true,
      draft: {
        kind: "new",
        prompt: "Review",
        hadInvisibleChars: true,
        strippedCharCount: 1,
        warnings: [
          expect.stringMatching(/invisible/iu),
          expect.stringMatching(/ignored autosend or yolo/iu),
        ],
      },
    });
    expect(parsePromptLink("elo://new?autoSend=1&yolo=1")).toMatchObject({ ok: false });
    expect(buildPromptLink({ baseUrl: "https://elo.example?yolo=1", prompt: "Review", ...unsafeFields }))
      .toBe("https://elo.example/new?prompt=Review");
    expect(() => buildPromptLink({ baseUrl: "javascript:alert(1)", prompt: "Review" })).toThrow();
  });
});
