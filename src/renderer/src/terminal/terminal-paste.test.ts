import { describe, expect, it } from "vitest";
import { shellEscapePath } from "./terminal-paste";

describe("pasting a file path", () => {
  it("leaves a plain path as it is and escapes spaces and shell characters", () => {
    expect(shellEscapePath("/tmp/image-0f3a.png")).toBe("/tmp/image-0f3a.png");
    expect(shellEscapePath("/Users/me/图片/截图.png")).toBe("/Users/me/图片/截图.png");
    expect(shellEscapePath("/a b/it's $x.png")).toBe("/a\\ b/it\\'s\\ \\$x.png");
  });
});
