import { describe, expect, it } from "vitest";
import { encodeKeys } from "./send-keys";

const normal = { applicationCursorKeys: false };
const application = { applicationCursorKeys: true };

describe("encodeKeys", () => {
  it("encodes the keys Moshi sends for menus, approvals and starting an Agent", () => {
    expect(encodeKeys(["Up", "Down", "Space", "Enter"], normal)).toBe("\x1b[A\x1b[B \r");
    expect(encodeKeys(["y"], normal)).toBe("y");
    expect(encodeKeys(["1"], normal)).toBe("1");
    expect(encodeKeys(["Escape"], normal)).toBe("\x1b");
    expect(encodeKeys(["C-c"], normal)).toBe("\x03");
    expect(encodeKeys(["BSpace", "Tab", "BTab"], normal)).toBe("\x7f\t\x1b[Z");
  });

  it("follows the program's cursor-key mode (DECCKM) like tmux send-keys", () => {
    expect(encodeKeys(["Up", "Down", "Right", "Left"], application)).toBe("\x1bOA\x1bOB\x1bOC\x1bOD");
    expect(encodeKeys(["Home", "End"], application)).toBe("\x1bOH\x1bOF");
    expect(encodeKeys(["Home", "End"], normal)).toBe("\x1b[H\x1b[F");
  });

  it("handles control and meta prefixes and sends unknown names literally", () => {
    expect(encodeKeys(["C-a", "C-Z", "C-[", "C-Space"], normal)).toBe("\x01\x1a\x1b\x00");
    expect(encodeKeys(["M-b", "M-Up"], normal)).toBe("\x1bb\x1b\x1b[A");
    expect(encodeKeys(["hello world"], normal)).toBe("hello world");
    expect(encodeKeys(["PageUp", "NPage", "DC", "F1", "F12"], normal)).toBe("\x1b[5~\x1b[6~\x1b[3~\x1bOP\x1b[24~");
  });
});
