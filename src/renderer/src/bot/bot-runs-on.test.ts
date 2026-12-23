import { describe, expect, it } from "vitest";
import { botRunsOnBackends, isCatalogAcpBackend } from "./bot-runs-on";

const ok = { ok: true as const };
const missing = { ok: false as const, reason: "未找到" };

describe("botRunsOnBackends", () => {
  it("keeps Moshi's own Agents, the catalog Agents this Mac has, and the Bot's current one", () => {
    const backends = [
      { id: "codex", availability: ok }, { id: "claude", availability: missing }, { id: "deepseek", availability: missing },
      { id: "gemini", availability: ok }, { id: "kimi", availability: missing }, { id: "goose", availability: missing },
    ];
    expect(botRunsOnBackends(backends).map((backend) => backend.id)).toEqual(["codex", "claude", "deepseek", "gemini"]);
    expect(botRunsOnBackends(backends, "kimi").map((backend) => backend.id)).toEqual(["codex", "claude", "deepseek", "gemini", "kimi"]);
    expect(isCatalogAcpBackend("claude")).toBe(false);
    expect(isCatalogAcpBackend("deepseek")).toBe(false);
    expect(isCatalogAcpBackend("qwen-code")).toBe(true);
  });
});
