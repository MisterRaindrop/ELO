import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { terminalAgents, type TerminalAgentId } from "../../shared/agent-catalog";
import type { HostRecord } from "../../shared/contracts";
import { AgentDetectionService } from "../agent-catalog/AgentDetectionService";
import { AgentLaunchDefaultsStore } from "../agent-catalog/AgentLaunchDefaultsStore";
import { WorktreeSettingsStore } from "../worktrees/worktree-settings-store";
import { createMobileAgentDefaultsHandlers } from "./mobile-agent-defaults";

let directory: string;
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "moshi-mobile-agent-defaults-")); });
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

function fixture(installed: TerminalAgentId[] = ["codex"]) {
  const credentials = new Map<string, string>();
  const secrets = {
    get: vi.fn(async (ref: string) => credentials.get(ref)),
    set: vi.fn(async (ref: string, value: string) => { credentials.set(ref, value); }),
    delete: vi.fn(async (ref: string) => { credentials.delete(ref); }),
  };
  const agentLaunchDefaults = new AgentLaunchDefaultsStore({ dataDirectory: directory, secrets });
  const worktreeSettings = new WorktreeSettingsStore({ dataDirectory: directory });
  const detectInstalledAgents = vi.fn(async () => ({ installed }));
  const handlers = createMobileAgentDefaultsHandlers({ agentLaunchDefaults, worktreeSettings, detectInstalledAgents });
  return { handlers, agentLaunchDefaults, worktreeSettings, detectInstalledAgents, secrets, credentials };
}

describe("mobile agent defaults", () => {
  it("serves reads and saves before the first probe finishes and distinguishes unknown from absent", async () => {
    const { agentLaunchDefaults, worktreeSettings } = fixture();
    let finish!: () => void;
    const run = vi.fn(() => new Promise<{ stdout: string; stderr: string; exitCode: number }>((resolve) => {
      finish = () => resolve({ stdout: "FOUND codex\n__MOSHI_AGENTS_DONE__", stderr: "", exitCode: 0 });
    }));
    const service = new AgentDetectionService({ runner: { run }, host: async () => ({ id: "local" }) as HostRecord });
    const mobile = createMobileAgentDefaultsHandlers({
      agentLaunchDefaults, worktreeSettings,
      detectInstalledAgents: () => service.mobileSnapshot("local"),
    });
    expect((await mobile.get()).agents.every((entry) => entry.installationPending)).toBe(true);
    expect((await mobile.save({ defaultAgent: "codex" })).defaultAgent).toBe("codex");
    expect(run).toHaveBeenCalledOnce();
    finish();
    await service.detect("local");
    const ready = await mobile.get();
    expect(ready.agents.some((entry) => entry.installationPending)).toBe(false);
    expect(ready.agents.find((entry) => entry.id === "codex")?.installed).toBe(true);
    await service.mobileSnapshot("local", true);
    const stale = await mobile.get();
    expect(stale.agents.find((entry) => entry.id === "codex")).toMatchObject({ installed: true, installationPending: true });
    finish();
    await service.detect("local", true);
  });

  it("returns the exact wire shape for every known agent, with installation flags", async () => {
    const { handlers, detectInstalledAgents } = fixture(["codex", "qwen-code"]);
    expect(await handlers.get()).toEqual({
      defaultAgent: "",
      defaultWorktreeMode: false,
      agents: terminalAgents.map(({ id, label }) => ({
        id, label, installed: id === "codex" || id === "qwen-code",
        model: "", reasoningEffort: "", permissionMode: "",
      })),
    });
    detectInstalledAgents.mockResolvedValueOnce({ installed: ["claude"] });
    expect((await handlers.get()).agents.filter((agent) => agent.installed).map(({ id }) => id)).toEqual(["claude"]);
  });

  it("saves launch preferences with both stores and keeps unrelated launch fields and credentials", async () => {
    const { handlers, agentLaunchDefaults, secrets, credentials } = fixture();
    const env = { OPENAI_API_KEY: "fixture-key", NOTE: "keep this value" };
    const existing = {
      defaultAgent: "codex",
      defaultPermission: "read-only",
      agents: {
        codex: { model: "old/model", commandOverride: "/opt/bin/codex-wrapper", extraArgs: "--verbose", env },
        claude: { model: "old-claude", permission: "auto" },
        gemini: { enabled: false },
      },
    };
    await agentLaunchDefaults.setMasked(existing);
    const oldCredentials = new Map(credentials);
    secrets.set.mockClear();

    const saved = await handlers.save({
      defaultAgent: "claude",
      defaultWorktreeMode: true,
      agentId: "codex",
      model: "custom/model-v1:stable",
      reasoningEffort: "xhigh",
      permissionMode: "auto",
    });
    expect(saved).toEqual(await handlers.get());
    expect(saved.defaultAgent).toBe("claude");
    expect(saved.defaultWorktreeMode).toBe(true);
    expect(saved.agents.find(({ id }) => id === "codex")).toEqual({
      id: "codex", label: "Codex", installed: true,
      model: "custom/model-v1:stable", reasoningEffort: "xhigh", permissionMode: "auto",
    });
    expect(saved.agents.find(({ id }) => id === "claude")).toEqual({
      id: "claude", label: "Claude Code", installed: false,
      model: "old-claude", reasoningEffort: "", permissionMode: "auto",
    });
    expect(secrets.get).not.toHaveBeenCalled();
    expect(secrets.set).not.toHaveBeenCalled();
    expect(secrets.delete).not.toHaveBeenCalled();
    expect(credentials).toEqual(oldCredentials);
    expect(await agentLaunchDefaults.getResolved()).toEqual({
      ...existing,
      defaultAgent: "claude",
      agents: {
        ...existing.agents,
        codex: { ...existing.agents.codex, model: "custom/model-v1:stable", effort: "xhigh", permission: "auto" },
      },
    });
  });

  it("persists both worktree modes separately from repository settings and agent defaults", async () => {
    const first = fixture();
    const host = { id: "local", address: "localhost", sshPort: 22, username: "dev" };
    const repo = "/workspace/project";
    const settings = await first.worktreeSettings.save(host, repo, {
      launchMode: "worktree", setupScript: "npm ci", sharedDirectories: ["node_modules"],
    });
    const agentWrite = vi.spyOn(first.agentLaunchDefaults, "updateMasked");
    expect((await first.handlers.save({ defaultWorktreeMode: true })).defaultWorktreeMode).toBe(true);
    expect(agentWrite).not.toHaveBeenCalled();
    const reopened = fixture();
    expect((await reopened.handlers.get()).defaultWorktreeMode).toBe(true);
    expect((await reopened.handlers.save({ defaultWorktreeMode: false })).defaultWorktreeMode).toBe(false);
    expect((await fixture().handlers.get()).defaultWorktreeMode).toBe(false);
    expect(await reopened.worktreeSettings.get(host, repo)).toEqual(settings);
  });

  it("keeps omitted settings and clears explicitly emptied fields", async () => {
    const { handlers, agentLaunchDefaults, worktreeSettings } = fixture();
    await agentLaunchDefaults.set({
      defaultAgent: "codex",
      defaultPermission: "auto",
      agents: { codex: { model: "before", effort: "max", permission: "full", extraArgs: "--verbose" } },
    });
    const worktreeWrite = vi.spyOn(worktreeSettings, "save");
    const maxLengthModel = "a".repeat(160);
    await handlers.save({ agentId: "codex", model: maxLengthModel });
    expect((await agentLaunchDefaults.getMasked()).agents.codex).toEqual({
      model: maxLengthModel, effort: "max", permission: "full", extraArgs: "--verbose",
    });
    const useCliPermission = await handlers.save({ agentId: "codex", permissionMode: "default" });
    expect(useCliPermission.agents.find(({ id }) => id === "codex")?.permissionMode).toBe("default");

    const cleared = await handlers.save({
      defaultAgent: "", agentId: "codex", model: "", reasoningEffort: "", permissionMode: "",
    });
    expect(cleared.defaultAgent).toBe("");
    expect(cleared.agents.find(({ id }) => id === "codex")).toMatchObject({
      model: "", reasoningEffort: "", permissionMode: "",
    });
    expect(await agentLaunchDefaults.getMasked()).toEqual({
      defaultPermission: "auto", agents: { codex: { extraArgs: "--verbose" } },
    });
    expect(worktreeWrite).not.toHaveBeenCalled();
  });

  it("treats an empty request or an agent id alone as a snapshot read", async () => {
    const { handlers, agentLaunchDefaults, worktreeSettings } = fixture();
    const agentWrite = vi.spyOn(agentLaunchDefaults, "updateMasked");
    const worktreeWrite = vi.spyOn(worktreeSettings, "save");
    const initial = await handlers.get();
    expect(await handlers.save({})).toEqual(initial);
    expect(await handlers.save({ agentId: "codex" })).toEqual(initial);
    expect(agentWrite).not.toHaveBeenCalled();
    expect(worktreeWrite).not.toHaveBeenCalled();
  });

  it("does not copy a credential pasted in a model field to a phone's defaults cache", async () => {
    const { handlers, agentLaunchDefaults } = fixture();
    await agentLaunchDefaults.setMasked({ agents: { codex: { model: "sk-proj-private" } } });
    expect((await handlers.get()).agents.find((entry) => entry.id === "codex")?.model).toBe("");
    await expect(handlers.save({ agentId: "codex", model: "sk-proj-private" })).rejects.toThrow("Invalid model");
  });

  it.each([
    { input: undefined, field: "request" },
    { input: null, field: "request" },
    { input: [], field: "request" },
    { input: "codex", field: "request" },
    { input: { defaultAgent: 42 }, field: "defaultAgent" },
    { input: { defaultAgent: "unknown" }, field: "defaultAgent" },
    { input: { defaultAgent: "codex\n" }, field: "defaultAgent" },
    { input: { defaultAgent: "a".repeat(65) }, field: "defaultAgent" },
    { input: { defaultWorktreeMode: "true" }, field: "defaultWorktreeMode" },
    { input: { defaultWorktreeMode: null }, field: "defaultWorktreeMode" },
    { input: { agentId: "__proto__" }, field: "agentId" },
    { input: { agentId: "" }, field: "agentId" },
    { input: { agentId: ["codex"] }, field: "agentId" },
    { input: { agentId: "codex\u0000" }, field: "agentId" },
    { input: { agentId: "a".repeat(65) }, field: "agentId" },
    { input: { model: "gpt" }, field: "agentId" },
    { input: { reasoningEffort: "" }, field: "agentId" },
    { input: { permissionMode: "auto" }, field: "agentId" },
    { input: { agentId: "codex", model: null }, field: "model" },
    { input: { agentId: "codex", model: "a".repeat(161) }, field: "model" },
    { input: { agentId: "codex", model: "gpt with spaces" }, field: "model" },
    { input: { agentId: "codex", model: "gpt\n" }, field: "model" },
    { input: { agentId: "codex", reasoningEffort: true }, field: "reasoningEffort" },
    { input: { agentId: "codex", reasoningEffort: "invalid" }, field: "reasoningEffort" },
    { input: { agentId: "codex", reasoningEffort: "a".repeat(17) }, field: "reasoningEffort" },
    { input: { agentId: "codex", reasoningEffort: "high\u0085" }, field: "reasoningEffort" },
    { input: { agentId: "codex", permissionMode: 1 }, field: "permissionMode" },
    { input: { agentId: "codex", permissionMode: "unsafe" }, field: "permissionMode" },
    { input: { agentId: "codex", permissionMode: "a".repeat(17) }, field: "permissionMode" },
    { input: { agentId: "codex", permissionMode: "auto\t" }, field: "permissionMode" },
    { input: { agentId: "codex", commandOverride: "command" }, field: "Unknown field" },
    { input: { agentId: "codex", env: { NOTE: "new value" } }, field: "Unknown field" },
  ])("rejects invalid $field before persisting either store (case $#)", async ({ input, field }) => {
    const { handlers, agentLaunchDefaults, worktreeSettings } = fixture();
    const agentWrite = vi.spyOn(agentLaunchDefaults, "updateMasked");
    const worktreeWrite = vi.spyOn(worktreeSettings, "save");
    const saveInput = input && typeof input === "object" && !Array.isArray(input)
      ? { defaultAgent: "claude", defaultWorktreeMode: true, ...input }
      : input;
    await expect(handlers.save(saveInput)).rejects.toThrow(field);
    expect(agentWrite).not.toHaveBeenCalled();
    expect(worktreeWrite).not.toHaveBeenCalled();
  });

  it("rejects selection of a disabled default and keeps the prior values", async () => {
    const { handlers, agentLaunchDefaults, worktreeSettings } = fixture();
    await agentLaunchDefaults.set({ defaultAgent: "codex", agents: { claude: { enabled: false } } });
    const worktreeWrite = vi.spyOn(worktreeSettings, "save");
    await expect(handlers.save({ defaultAgent: "claude", defaultWorktreeMode: true })).rejects.toThrow("disabled");
    expect(await agentLaunchDefaults.getMasked()).toEqual({ defaultAgent: "codex", agents: { claude: { enabled: false } } });
    expect(worktreeWrite).not.toHaveBeenCalled();
  });

  it("serializes overlapping mobile patches so they retain each other's changes", async () => {
    const { handlers, agentLaunchDefaults, worktreeSettings, detectInstalledAgents } = fixture();
    const second = createMobileAgentDefaultsHandlers({ agentLaunchDefaults, worktreeSettings, detectInstalledAgents });
    await Promise.all([
      handlers.save({ agentId: "codex", model: "custom/model" }),
      second.save({ agentId: "codex", reasoningEffort: "high", defaultWorktreeMode: true }),
      handlers.save({ agentId: "claude", permissionMode: "read-only", defaultAgent: "claude" }),
    ]);
    expect(await agentLaunchDefaults.getMasked()).toEqual({
      defaultAgent: "claude",
      agents: { codex: { model: "custom/model", effort: "high" }, claude: { permission: "read-only" } },
    });
    expect((await handlers.get()).defaultWorktreeMode).toBe(true);
  });

  it("propagates persistence failures and continues processing later saves", async () => {
    const { handlers, agentLaunchDefaults, worktreeSettings } = fixture();
    vi.spyOn(agentLaunchDefaults, "updateMasked").mockRejectedValueOnce(new Error("write failed"));
    const worktreeWrite = vi.spyOn(worktreeSettings, "save");
    const patch = { defaultAgent: "codex", defaultWorktreeMode: true };
    await expect(handlers.save(patch)).rejects.toThrow("write failed");
    expect(worktreeWrite).not.toHaveBeenCalled();
    await expect(handlers.save(patch)).resolves.toMatchObject(patch);
  });

  it("retries a failed worktree write after the launch store has committed", async () => {
    const { handlers, worktreeSettings } = fixture();
    vi.spyOn(worktreeSettings, "save").mockRejectedValueOnce(new Error("worktree write failed"));
    const patch = { defaultAgent: "codex", defaultWorktreeMode: true };
    await expect(handlers.save(patch)).rejects.toThrow("worktree write failed");
    expect(await handlers.get()).toMatchObject({ defaultAgent: "codex", defaultWorktreeMode: false });
    await expect(handlers.save(patch)).resolves.toMatchObject(patch);
  });
});
