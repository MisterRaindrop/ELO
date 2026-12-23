import { describe, expect, it } from "vitest";
import { agentBackendLabel, isAgentBackendId } from "../../shared/execution-contracts";
import { AcpBackend } from "./acp-backend";
import { AgentBackendRegistry } from "./agent-backend";
import { catalogAcpSpecs } from "./catalog-acp";

describe("catalogAcpSpecs", () => {
  it("starts each catalog Agent's own ACP server, named by its catalog id", () => {
    const specs = catalogAcpSpecs();
    const byId = Object.fromEntries(specs.map((spec) => [spec.id, spec]));
    expect(byId.gemini).toEqual({ id: "gemini", label: "Gemini", command: "gemini", args: ["--acp", "--approval-mode", "default"] });
    expect(byId["qwen-code"]).toMatchObject({ command: "qwen", args: ["--acp"] });
    expect(byId.kiro).toMatchObject({ command: "kiro-cli", args: ["acp", "--agent-engine", "v3", "--auth-method", "cli"] });
    expect(byId.aug).toMatchObject({ label: "Auggie", command: "auggie" });
    expect(byId.claude).toBeUndefined();
    expect(byId.codex).toBeUndefined();
    for (const spec of specs) expect(isAgentBackendId(spec.id), spec.id).toBe(true);
  });

  it("registers beside Moshi's own backends without a clash, and names them in shared code", () => {
    const registry = new AgentBackendRegistry([new AcpBackend({ id: "deepseek", label: "DeepSeek（OpenCode）", command: "opencode", args: ["acp"] }), ...catalogAcpSpecs().map((spec) => new AcpBackend(spec))]);
    expect(registry.get("opencode")?.label).toBe("OpenCode");
    expect(registry.get("gemini")?.capabilities).toMatchObject({ enforcesReadOnly: false, locations: ["local"] });
    expect(agentBackendLabel("qwen-code")).toBe("Qwen Code");
    expect(agentBackendLabel("deepseek")).toBe("DeepSeek（OpenCode）");
    expect(agentBackendLabel("something")).toBe("something");
  });
});
