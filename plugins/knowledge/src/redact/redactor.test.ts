import { describe, expect, it } from "vitest";
import { createRedactor, isHighEntropySecret } from "./redactor";

const redact = createRedactor({ key: "test-key" });
const MARKER = /\[已脱敏:([a-z0-9-]+):([0-9a-f]{8})\]/u;

/** Built at runtime so no scanner mistakes the fixtures for real credentials. */
const fake = {
  openai: ["sk", "proj", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6"].join("-"),
  github: ["ghp", "Zq8vT3kLm9Np2Rs5Wx7Yb4Cd6Ef1Gh0Jk3Lm"].join("_"),
  githubPat: ["github", "pat", "11ABCDEFG0123456789abcdefghijKLMNOP"].join("_"),
  slack: ["xoxb", "123456789012", "abcdefghijklmnopQRSTUV"].join("-"),
  aws: ["AKIA", "Z7Q4M2N8P5R3T6V9"].join(""),
  jwt: ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk"].join("."),
  random: "q8Z3vN7wL2xK9mB4tR6yH1cJ5dF0gS8a",
};

describe("redactor", () => {
  it("masks well-known key formats with a typed, stable short code", () => {
    for (const [value, type] of [
      [fake.openai, "api-key"],
      [fake.github, "github-token"],
      [fake.githubPat, "github-token"],
      [fake.slack, "slack-token"],
      [fake.aws, "aws-key"],
      [fake.jwt, "jwt"],
    ] as const) {
      const out = redact(`value ${value} end`);
      expect(out, value).not.toContain(value);
      expect(out.match(MARKER)?.[1], value).toBe(type);
    }
  });

  it("gives the same value the same code and different values different codes", () => {
    const a = redact(`first ${fake.github} then again ${fake.github}`);
    const codes = [...a.matchAll(new RegExp(MARKER, "gu"))].map((match) => match[2]);
    expect(codes).toHaveLength(2);
    expect(codes[0]).toBe(codes[1]);
    expect(redact(fake.openai).match(MARKER)?.[2]).not.toBe(codes[0]);
    // A different install key gives different codes.
    expect(createRedactor({ key: "other" })(fake.github).match(MARKER)?.[2]).not.toBe(codes[0]);
  });

  it("masks private key blocks, also when the END line is missing", () => {
    const body = "synthetic-key-body\nabcdefABCDEF0123456789+/==\n";
    const whole = `before\n${"-----BEGIN"} RSA PRIVATE KEY-----\n${body}${"-----END"} RSA PRIVATE KEY-----\nafter`;
    const out = redact(whole);
    expect(out).not.toContain("synthetic-key-body");
    expect(out).toMatch(/before\n\[已脱敏:rsa-private-key:[0-9a-f]{8}\]\nafter/u);
    const cut = redact(`${"-----BEGIN"} OPENSSH PRIVATE KEY-----\n${body}`);
    expect(cut).not.toContain("synthetic-key-body");
    expect(cut).toContain("[已脱敏:openssh-private-key:");
  });

  it("masks bearer tokens, URL passwords and secret assignments but keeps the surrounding text", () => {
    expect(redact("curl -H 'Authorization: Bearer abcDEF123456ghiJKL789'")).toMatch(/Authorization: Bearer \[已脱敏:bearer:[0-9a-f]{8}\]'/u);
    expect(redact("git clone https://alice:hunter2pass@example.com/repo.git")).toMatch(/https:\/\/alice:\[已脱敏:url-password:[0-9a-f]{8}\]@example\.com\/repo\.git/u);
    expect(redact("psql postgres://app:S3cr3t!@db:5432/x")).not.toContain("S3cr3t!");
    expect(redact("password=hunter2")).toMatch(/^password=\[已脱敏:password:/u);
    expect(redact('{"api_key": "abc123def456"}')).toMatch(/"api_key": "\[已脱敏:password:[0-9a-f]{8}\]"/u);
    expect(redact("mysql --password=Tr0ub4dor -u root")).not.toContain("Tr0ub4dor");
    expect(redact("export GITHUB_TOKEN=abc123xyz789")).toMatch(/export GITHUB_TOKEN=\[已脱敏:env-secret:/u);
    expect(redact("DEEPSEEK_API_KEY='zzz-secret-value' node run.js")).not.toContain("zzz-secret-value");
    expect(redact("DB_PASSWORD=\"p@ss word\"\nOTHER=1")).toMatch(/DB_PASSWORD="\[已脱敏:env-secret:[0-9a-f]{8}\]"\nOTHER=1/u);
  });

  it("masks long random strings", () => {
    expect(redact(`key is ${fake.random}.`)).toMatch(/key is \[已脱敏:high-entropy:[0-9a-f]{8}\]\./u);
    expect(isHighEntropySecret("Xk92mQpL0vR7tY3wZ8nB5cD1fG6hJ4sA2eU9iO0p")).toBe(true);
    // Must not allow secret bypass via session-key exemption (high-entropy host segment).
    expect(isHighEntropySecret("K9xP2mQ8vR4tY7wZ1nB5cD3fG6hJ/claude/0123456789abcdef")).toBe(true);
    expect(isHighEntropySecret("K9xP2mQ8vR4tY7wZ1nB5cD3fG6hJ0aB2/codex/019a0000-0000-7000-8000-000000000001")).toBe(true);
  });

  it("leaves ids, hashes, paths, identifiers and code alone", () => {
    const keep = [
      "commit 1ead324a9c4f0b2e8d7c6b5a4f3e2d1c0b9a8f7e",
      "sha256 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
      "session 3f0c9a52-8a1e-4c55-9d0b-1f2e3d4c5b6a",
      "local/claude/3f0c9a52-8a1e-4c55-9d0b-1f2e3d4c5b6a",
      "gpu-dev-01/codex/019a0000-0000-7000-8000-000000000001",
      "/Users/someone/projects/moshihub/plugins/knowledge/src/raw/collector.ts",
      "~/.claude/projects/-Users-someone-github-moshihub/3f0c9a52-8a1e-4c55-9d0b-1f2e3d4c5b6a.jsonl",
      "https://github.com/owner/repository-name/blob/main/src/some/deeply/nested/file.ts",
      "SomeVeryLongCamelCaseIdentifierNameForTesting",
      "some_long_snake_case_identifier_name_for_tests",
      "const token = await getToken();",
      "password: string;",
      "token = os.environ['TOKEN']",
      "API_KEY=${API_KEY}",
      "TOKEN=$GITHUB_TOKEN",
      "SSH_KEY_PATH=/home/me/.ssh/id_ed25519",
      "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl me@laptop",
      "integrity sha512-Q4AKxIjk8gG0Y4j6Wq1f2N9rTzP3hB7vL5cX0mE8sD2kU6yR1oA9wF3jH7nM5bV4cZ2xS8qL0tE6gK1pW3yR7u==",
      "max_tokens: 20000, input_tokens=512",
      "connect to 10.0.0.42 as dev@example.com",
      "git@github.com:owner/repo.git",
      "TestAppendOnlyStorageWriterHandlesLargeBlocks2And3",
      "toolu_01ABCdefGHIjklMNOpqrSTUvwx",
      "/Users/me/.codex/sessions/2026/11/19/rollout-2026-11-19T10-20-30-019a0000-0000-7000-8000-000000000001.jsonl",
      "github.com/owner/repo/actions/runs/123456789012/job/98765432101",
      "VERSION_2026_11_19_RELEASE_CANDIDATE_BUILD_42",
      "1EAD324A9C4F0B2E8D7C6B5A4F3E2D1C0B9A8F7E",
    ];
    for (const value of keep) expect(redact(value), value).toBe(value);
  });

  it("shortens inline base64 payloads instead of indexing them", () => {
    const image = `![x](data:image/png;base64,${"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk".repeat(4)})`;
    expect(redact(image)).toBe("![x](data:image/png;base64,[已省略:240字符])");
  });

  it("masks contacts only when asked", () => {
    const contacts = createRedactor({ key: "k", contacts: true });
    const out = contacts("mail dev@example.com about 10.0.0.42, 192.168.1.20 and 172.20.0.1; public 8.8.8.8; git@github.com:o/r");
    expect(out).not.toContain("dev@example.com");
    expect(out).not.toContain("10.0.0.42");
    expect(out).not.toContain("192.168.1.20");
    expect(out).not.toContain("172.20.0.1");
    expect(out).toContain("8.8.8.8");
    expect(out).toContain("git@github.com:o/r");
    expect(out).toMatch(/\[已脱敏:email:[0-9a-f]{8}\]/u);
    expect(out).toMatch(/\[已脱敏:private-ip:[0-9a-f]{8}\]/u);
  });

  it("honours always and never lists", () => {
    const custom = createRedactor({ key: "k", always: ["ProjectFalcon"], never: ["hunter2"] });
    expect(custom("about projectfalcon and ProjectFalcon")).toMatch(/^about \[已脱敏:custom:([0-9a-f]{8})\] and \[已脱敏:custom:\1\]$/u);
    expect(custom("password=hunter2")).toBe("password=hunter2");
    expect(custom("password=hunter3")).not.toContain("hunter3");
  });

  it("never re-masks its own markers", () => {
    const once = redact(`token=${fake.github} and password: "${fake.random}"`);
    expect(redact(once)).toBe(once);
  });

  it("handles a large input quickly", () => {
    const line = `ok ${fake.github} path /usr/local/bin/node sha 1ead324a9c4f0b2e8d7c6b5a4f3e2d1c0b9a8f7e text 编译成功\n`;
    const big = line.repeat(20_000);
    const started = performance.now();
    const out = redact(big);
    expect(performance.now() - started).toBeLessThan(3_000);
    expect(out).not.toContain(fake.github);
  });
});
