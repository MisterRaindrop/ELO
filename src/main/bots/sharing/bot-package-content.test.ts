import { describe, expect, it } from "vitest";
import { redactBotText, secretLines } from "../../../shared/bot-text-scan";
import { holdsSecret } from "../BotMemory";
import { scanBotPackage } from "./bot-package-content";

const bot = { schemaVersion: 1 as const, name: "x", purpose: "", skills: [], memory: [], schedules: [], exportedAt: "" };
const text = [
  "# 小狐",
  "Cookie: sessionid=a9f8b7c6d5e4",
  '{"password":"hunter2"}',
  `token=ghp_${"test".repeat(5)}1`,
  "see https://x.example/hook?api_key=abc123",
  `${"-----BEGIN"} OPENSSH PRIVATE KEY-----`,
  "synthetic-key-body",
  `${"-----END"} OPENSSH PRIVATE KEY-----`,
  "- 不记、不转述密码、token、密钥等秘密",
  "服务器密码：Abc@12345",
].join("\n");

describe("one secret detector for both directions", () => {
  it("flags on export exactly the lines an import leaves out", () => {
    const flagged = scanBotPackage(bot, [{ path: "SOUL.md", text }]).filter((flag) => flag.kind === "secret").map((flag) => flag.line);
    expect(flagged).toEqual(secretLines(text, holdsSecret));
    expect(flagged).toEqual([2, 3, 4, 5, 6, 7, 8, 10]);
    const redacted = redactBotText(text, holdsSecret).text;
    for (const secret of ["a9f8b7c6d5e4", "hunter2", "ghp_", "api_key=abc123", "b3BlbnNz", "Abc@12345"]) expect(redacted).not.toContain(secret);
    // Naming a kind of secret is not one.
    expect(redacted).toContain("不记、不转述密码、token、密钥等秘密");
  });
});
