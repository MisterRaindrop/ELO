import { describe, expect, it } from "vitest";

import { isAllowedExternalUrl } from "./external-links";

describe("isAllowedExternalUrl", () => {
  it("allows ordinary web links", () => {
    expect(isAllowedExternalUrl("https://claude.ai/code/artifact/example")).toBe(true);
    expect(isAllowedExternalUrl("http://localhost:3000/docs")).toBe(true);
  });

  it("rejects local, executable, and malformed URLs", () => {
    expect(isAllowedExternalUrl("file:///Users/example/.ssh/id_rsa")).toBe(false);
    expect(isAllowedExternalUrl("javascript:alert(1)")).toBe(false);
    expect(isAllowedExternalUrl("not a url")).toBe(false);
  });
});
