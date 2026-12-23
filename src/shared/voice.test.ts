import { describe, expect, it } from "vitest";
import { redactVoiceSecrets } from "./voice";

describe("discussion credential redaction", () => {
  it.each([
    ["password=syntheticsecret", "password=[credential omitted]"],
    ["API_KEY: syntheticsecret; authorization=Bearer fakevalue", "API_KEY: [credential omitted]; authorization=[credential omitted]"],
    ["TOKEN=[credential omitted]\nSECRET=newvalue", "TOKEN=[credential omitted]\nSECRET=[credential omitted]"],
    [`sk-${"test".repeat(5)}1`, "[credential omitted]"],
  ])("remains stable across repeated save and baseline cleanup: %s", (input, expected) => {
    const clean = redactVoiceSecrets(input);
    expect(clean).toBe(expected);
    expect(redactVoiceSecrets(clean)).toBe(clean);
    expect(redactVoiceSecrets(redactVoiceSecrets(clean))).toBe(clean);
  });
});
