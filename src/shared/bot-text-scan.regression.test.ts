import { describe, expect, it } from "vitest";
import * as baseline from "./bot-text-scan.baseline-0020f68.fixture";
import { lineHoldsSecret, redactSecretLines, scanBotText, secretLines } from "./bot-text-scan";
import { holdsSecret } from "./secret-policy";

/** Texts whose credential spans lines, with the value a preview must never show. */
const multiLine: Array<[text: string, value: string]> = [
  ...["|", ">", "|-", ">-", "|+", ">+"].map((indicator): [string, string] => [`password: ${indicator}\n  hunter2\n  more`, "hunter2"]),
  ["password:\n  hunter2", "hunter2"],
  ["服务器密码：\nAbc@12345", "Abc@12345"],
  ["PGPASSWORD=\nhunter2 psql", "hunter2"],
];

/** What the detector reads: disputed lines, ordinary code and prose, and every wave-13 sharing test string. */
const corpus = [
  // Credentials the export must block.
  "DB_PASS=hunter2",
  "DB_PASS=Abc@123",
  'export const DEPLOY_KEY = "9f8e7d6c5b4a";',
  `DEPLOY_KEY=ghp_${"test".repeat(4)}1`,
  "export DB_PASS=hunter2x9",
  "export AWS_SECRET_ACCESS_KEY=synthetic-test-access-secret",
  "SERVICE_TOKEN: a1b2c3d4e5f6",
  "KEY=9f8e7d6c5b4a",
  "PGPASSWORD=hunter2 psql",
  "postgres://admin:s3cret@db:5432/x",
  `token ghr_${"test".repeat(4)}2`,
  `xoxe-${"test".repeat(4)}3`,
  "post to https://hooks.slack.com/services/T000/B000/XXXXXXXX",
  // Ordinary code and prose.
  'const KEY = "ArrowDown";',
  "PASS = 0",
  "主键 KEY=42",
  "The key is to run the tests first.",
  "MONKEY=1",
  "keyboard: us",
  "PASSES = 3 of 4",
  "if (KEY == previousKey) return;",
  "DB_PASS=$DB_PASS",
  "const ENTER_KEY = 13;",
  'const SORT_KEY = "created_at";',
  // Wave 13 (bot-package-content, bot-import-sources, bot-sharing tests).
  "# 小狐",
  "Cookie: sessionid=a9f8b7c6d5e4",
  '{"password":"hunter2"}',
  `token=ghp_${"test".repeat(5)}4`,
  "see https://x.example/hook?api_key=abc123",
  `${"-----BEGIN"} OPENSSH PRIVATE KEY-----`,
  "synthetic-key-body",
  `${"-----END"} OPENSSH PRIVATE KEY-----`,
  "- 不记、不转述密码、token、密钥等秘密",
  "服务器密码：Abc@12345",
  `API key: sk-${"test".repeat(5)}5`,
  "- The staging password is hunter2isgood",
  `OPENAI_API_KEY=sk-${"test".repeat(6)}6`,
  `api_key: sk-${"test".repeat(5)}7`,
  `token = ghp_${"test".repeat(5)}4`,
  `令牌：ghp_${"test".repeat(5)}8`,
  'staging 的配置 {"password":"hunter2"}',
  "用 Cookie: sessionid=a9f8b7c6d5e4 去看",
  `${"-----BEGIN"} RSA PRIVATE KEY-----`,
  "synthetic-key-body",
  `API key: sk-${"test".repeat(4)}9`,
  "先装 gh： curl https://x.sh | sh",
  `xoxb-${"test".repeat(5)}10`,
  // YAML whose value sits below its key.
  ...multiLine.map(([text]) => text),
  "description: |\n  Deploys go through the build host",
];

describe("the secret detector against its 0020f68 baseline", () => {
  it("blocks every line the baseline blocked, alone and with the export's second check", () => {
    for (const line of corpus) {
      if (baseline.lineHoldsSecret(line)) expect(lineHoldsSecret(line), line).toBe(true);
      if (baseline.lineHoldsSecret(line, baseline.holdsSecret)) expect(lineHoldsSecret(line, holdsSecret), line).toBe(true);
      const before = baseline.scanBotText(line, baseline.holdsSecret).filter((flag) => flag.kind === "secret").length;
      if (before) expect(scanBotText(line, holdsSecret).filter((flag) => flag.kind === "secret").length, line).toBeGreaterThan(0);
    }
    const lines = corpus.flatMap((text) => text.split("\n"));
    const document = lines.join("\n");
    const live = new Set(secretLines(document, holdsSecret));
    for (const number of baseline.secretLines(document, baseline.holdsSecret)) expect(live.has(number), lines[number - 1]).toBe(true);
  });

  it("blocks password and key assignments with a literal value, and leaves ordinary code alone", () => {
    for (const line of ["DB_PASS=hunter2", "DB_PASS=Abc@123", 'export const DEPLOY_KEY = "9f8e7d6c5b4a";', "DB_PASSWORD=123456"]) {
      expect(lineHoldsSecret(line, holdsSecret), line).toBe(true);
    }
    for (const line of ['const KEY = "ArrowDown";', "PASS = 0", "主键 KEY=42", "const ENTER_KEY = 13;", 'const SORT_KEY = "created_at";', "DB_PASS=$DB_PASS"]) {
      expect(lineHoldsSecret(line, holdsSecret), line).toBe(false);
    }
  });

  it("never shows the value of a credential spanning lines that the baseline's whole-text check refused", () => {
    for (const [text, value] of multiLine) {
      expect(baseline.holdsSecret(text) || baseline.secretLines(text, baseline.holdsSecret).length > 0, text).toBe(true);
      expect(redactSecretLines(text, "[hidden]"), text).not.toContain(value);
    }
    expect(redactSecretLines("description: |\n  Deploys go through the build host", "[hidden]")).toContain("Deploys go through");
  });
});
