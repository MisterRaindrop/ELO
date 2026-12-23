import { describe, expect, it, vi } from "vitest";
import { botChannels } from "../../shared/bot-contracts";
import { pluginModelSettingsHandlers } from "./register-plugin-model-ipc";
import { pluginModelChannels } from "../../shared/settings/plugin-model-channels";

function fixture() {
  const keychain = {
    referenceForAgent: (id: string) => `fake:${id}`,
    getSecret: vi.fn(async (ref: string) => {
      if (ref === "fake:openai-compatible") throw new Error("locked");
      return ref === "fake:deepseek" ? "fake-secret" : null;
    }),
    setSecret: vi.fn(async () => undefined),
    deleteSecret: vi.fn(async () => true),
  };
  const availabilityChanged = vi.fn();
  const retryHeldHandoffs = vi.fn();
  return { keychain, availabilityChanged, retryHeldHandoffs, handlers: pluginModelSettingsHandlers({ keychain, availabilityChanged, retryHeldHandoffs }) };
}

describe("provider key settings handlers", () => {
  it("returns only saved flags and treats unavailable Keychain entries as unset", async () => {
    const { handlers } = fixture();
    expect(await handlers[botChannels.agentSecretStatus]()).toEqual({ deepseek: true, openai: false, "openai-compatible": false });
  });

  it("treats a broken local Keychain reference as an unset flag", async () => {
    const { keychain } = fixture();
    const handlers = pluginModelSettingsHandlers({
      keychain: { ...keychain, referenceForAgent: (id) => {
        if (id === "openai") throw new Error("private-reference");
        return keychain.referenceForAgent(id);
      } },
      availabilityChanged() {},
      retryHeldHandoffs() {},
    });
    await expect(handlers[botChannels.agentSecretStatus]()).resolves.toEqual({ deepseek: true, openai: false, "openai-compatible": false });
  });

  it("validates before writing, trims keys, and refreshes Agent availability after set and clear", async () => {
    const { handlers, keychain, availabilityChanged, retryHeldHandoffs } = fixture();
    for (const input of [null, { agentId: "unknown", secret: "x" }, { agentId: "openai", secret: "a b" }, { agentId: "openai", secret: " " }, { agentId: "openai", secret: "x".repeat(501) }]) {
      await expect(handlers[botChannels.agentSecretSet](input)).rejects.toThrow();
    }
    expect(keychain.setSecret).not.toHaveBeenCalled();
    expect(availabilityChanged).not.toHaveBeenCalled();
    await expect(handlers[botChannels.agentSecretSet]({ agentId: "openai", secret: " fake-key " })).resolves.toBe(true);
    expect(keychain.setSecret).toHaveBeenCalledWith("fake:openai", "fake-key");
    expect(availabilityChanged).toHaveBeenCalledOnce();
    expect(retryHeldHandoffs).toHaveBeenCalledOnce();
    await expect(handlers[botChannels.agentSecretClear]({ agentId: "openai" })).resolves.toBe(true);
    expect(keychain.deleteSecret).toHaveBeenCalledWith("fake:openai");
    expect(availabilityChanged).toHaveBeenCalledTimes(2);
    expect(retryHeldHandoffs).toHaveBeenCalledOnce();
  });
});

it("wires discovery without eager requests, keeps credentials out of IPC, and invalidates on key writes", async () => {
  let key: string | null = "private-main-key";
  const keychain = {
    referenceForAgent: (id: string) => id,
    getSecret: vi.fn(async () => key),
    setSecret: vi.fn(async (_ref: string, secret: string) => { key = secret; }),
    deleteSecret: vi.fn(async () => { key = null; return true; }),
  };
  const fetchModels = vi.fn<typeof fetch>().mockImplementation(async () => new Response(JSON.stringify({ data: [{ id: "chat", name: "Chat", secret: key }] })));
  const handlers = pluginModelSettingsHandlers({ keychain, fetchModels, availabilityChanged() {}, retryHeldHandoffs() {} });
  expect(fetchModels).not.toHaveBeenCalled();
  const get = handlers[pluginModelChannels.catalog];
  const request = { provider: "deepseek", refresh: true };
  const result = await get(request);
  expect(result).toMatchObject({ status: "fetched", models: [{ id: "chat", label: "Chat" }] });
  expect(JSON.stringify(result)).not.toContain("private-main-key");
  await handlers[botChannels.agentSecretSet]({ agentId: "deepseek", secret: "new-private-key" });
  expect(await get({ ...request, refresh: false })).toMatchObject({ status: "built-in-fallback" });
  expect(fetchModels).toHaveBeenCalledOnce();
  await get(request);
  await handlers[botChannels.agentSecretClear]({ agentId: "deepseek" });
  expect(await get({ ...request, refresh: false })).toMatchObject({ problem: "missing-key" });
  expect(fetchModels).toHaveBeenCalledTimes(2);
});

it("rejects malformed catalog requests without a fetch", async () => {
  const { handlers } = fixture();
  for (const value of [null, {}, { provider: "other", refresh: true }, { provider: "deepseek", refresh: "yes" }, { provider: "custom", customBaseUrl: 4, refresh: true }]) {
    await expect(handlers[pluginModelChannels.catalog](value)).rejects.toThrow("Invalid model catalog request");
  }
});

it("never returns a raw Keychain write error that could contain a credential", async () => {
  const { handlers, keychain } = fixture();
  keychain.setSecret.mockRejectedValueOnce(new Error("private-secret-from-command"));
  await expect(handlers[botChannels.agentSecretSet]({ agentId: "deepseek", secret: "private-secret-from-command" })).rejects.toThrow("Could not save API key");
  keychain.deleteSecret.mockRejectedValueOnce(new Error("private-secret-from-command"));
  await expect(handlers[botChannels.agentSecretClear]({ agentId: "deepseek" })).rejects.toThrow("Could not clear API key");
});
