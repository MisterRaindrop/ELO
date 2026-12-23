import { describe, expect, it } from "vitest";
import { BOT_TEXT_LEFT_OUT, lineHoldsSecret, lineHoldsSecretByPolicy, redactBotText, redactSecretLines } from "./bot-text-scan";
import { holdsSecret as holdsSecretText } from "./secret-policy";

describe("the secret detector", () => {
  it("catches credential assignments, GitHub refresh tokens and Slack webhook URLs", () => {
    for (const line of [
      "KEY=9f8e7d6c5b4a",
      `DEPLOY_KEY=ghp_${"test".repeat(4)}1`,
      "export DB_PASS=hunter2x9",
      "export AWS_SECRET_ACCESS_KEY=synthetic-test-access-secret",
      "SERVICE_TOKEN: a1b2c3d4e5f6",
      `token ghr_${"test".repeat(4)}2`,
      `xoxe-${"test".repeat(4)}3`,
      "post to https://hooks.slack.com/services/T000/B000/XXXXXXXX",
    ]) expect(lineHoldsSecret(line), line).toBe(true);
  });

  it("leaves prose, code and look-alike names alone", () => {
    for (const line of [
      "The key is to run the tests first.",
      "MONKEY=1",
      "keyboard: us",
      "PASSES = 3 of 4",
      'const KEY = "ArrowDown";',
      "PASS = 0",
      "主键 KEY=42",
      "if (KEY == previousKey) return;",
      "DB_PASS=$DB_PASS",
    ]) expect(lineHoldsSecret(line), line).toBe(false);
  });

  it("puts the caller's own text in a hidden line's place", () => {
    expect(redactBotText("a\nKEY=9f8e7d6c5b4a", undefined, "[hidden]").text).toBe("a\n[hidden]");
    expect(redactBotText("a\nKEY=9f8e7d6c5b4a").text).toBe(`a\n${BOT_TEXT_LEFT_OUT}`);
  });
});

describe("the whole secret policy (Bot export's, previews', notifications')", () => {
  it("also refuses credentials named in Chinese, in a URL's sign-in part, or glued to a word", () => {
    for (const line of ["服务器密码：Abc@12345", "postgres://admin:s3cret@db:5432/x", "PGPASSWORD=hunter2 psql"]) {
      expect(lineHoldsSecretByPolicy(line), line).toBe(true);
      expect(redactSecretLines(`ok\n${line}`, "[hidden]")).toBe("ok\n[hidden]");
    }
    expect(lineHoldsSecretByPolicy("不要在代码里写 API key")).toBe(false);
  });
});

describe("a credential split over two lines", () => {
  it("hides the label and the line that completes it", () => {
    expect(redactSecretLines("连上去：\n服务器密码：\nAbc@12345\n再跑测试", "[hidden]")).toBe("连上去：\n[hidden]\n[hidden]\n再跑测试");
    expect(redactSecretLines("run:\nPGPASSWORD=\nhunter2 psql\ndone", "[hidden]")).toBe("run:\n[hidden]\n[hidden]\ndone");
  });

  it("hides everything when no pair of lines explains what the whole text holds", () => {
    // Three lines together name a credential that no two neighbouring lines do.
    const text = "the password\n\nis Zx9!long-secret";
    expect(holdsSecretText(text)).toBe(true);
    expect(redactSecretLines(text, "[hidden]")).toBe("[hidden]");
  });
});

describe("a credential whose value sits on the lines below its label", () => {
  it.each(["|", ">", "|-", ">-", "|+", ">+"])("hides every value line of a YAML %s scalar and stops at its sibling", (indicator) => {
    const text = `db:\n  password: ${indicator}\n\n    hunter2\n\n      more\n  user: bob\n    still visible`;
    expect(redactSecretLines(text, "[hidden]"))
      .toBe("db:\n[hidden]\n[hidden]\n[hidden]\n[hidden]\n[hidden]\n  user: bob\n    still visible");
    expect(redactSecretLines(`token: ${indicator}\n  ghx_notashape\nnext: 1`, "[hidden]"))
      .toBe("[hidden]\n[hidden]\nnext: 1");
  });

  it("hides the next line under a credential label left empty or dangling", () => {
    expect(redactSecretLines("password:\n  hunter2\nnext", "[hidden]")).toBe("[hidden]\n[hidden]\nnext");
    expect(redactSecretLines("API_KEY =\n\nabcdef\nok", "[hidden]")).toBe("[hidden]\n\n[hidden]\nok");
    expect(redactSecretLines("服务器密码：\n\nAbc@12345\nnext", "[hidden]")).toBe("[hidden]\n\n[hidden]\nnext");
  });

  it("uses original line positions after a private-key block and across consecutive credentials", () => {
    const text = `Here:\n${"-----BEGIN"} PRIVATE KEY-----\nopaque\n${"-----END"} PRIVATE KEY-----\npassword: |\n  hunter2\ntoken: >-\n  another-value\nDone.`;
    expect(redactSecretLines(text, "[hidden]"))
      .toBe("Here:\n[hidden]\n[hidden]\n[hidden]\n[hidden]\n[hidden]\nDone.");
  });

  it("handles a block scalar in CRLF text", () => {
    expect(redactSecretLines("db:\r\n  password: >+\r\n    hunter2\r\n    more\r\n  user: bob", "[hidden]"))
      .toBe("db:\r\n[hidden]\n[hidden]\n[hidden]\n  user: bob");
  });

  it("treats a credential label inside a scalar as part of that scalar's value", () => {
    expect(redactSecretLines("password: |\n  token:\nDone.", "[hidden]"))
      .toBe("[hidden]\n[hidden]\nDone.");
  });

  it("still hides an unexplained whole-text credential beside a line that is already hidden", () => {
    const text = "password: hunter2\nthe password\n\nis Zx9!long-secret";
    expect(redactSecretLines(text, "[hidden]")).toBe("[hidden]");
  });

  it("leaves a YAML block under an ordinary key as it is", () => {
    const text = "description: |\n  Deploys go through the build host\n  on Thursdays\ntokenizer: |\n  splits words";
    expect(redactSecretLines(text, "[hidden]")).toBe(text);
    expect(redactSecretLines("password: hunter2\nDone.", "[hidden]")).toBe("[hidden]\nDone.");
  });
});
