/** Provider-key IPC shared by Agent access and plugin models. The key is never sent back. */
export const pluginModelChannels = {
  catalog: "bot:plugin-model-catalog",
  /** Keychain saved flags: `{ [agentId]: boolean }`. */
  agentSecretStatus: "bot:agent-secret-status",
  agentSecretSet: "bot:agent-secret-set",
  agentSecretClear: "bot:agent-secret-clear",
} as const;

export const pluginModelInvokeChannels: readonly string[] = Object.values(pluginModelChannels);

/** DeepSeek's shared Agent/plugin key and the other plugin providers' Keychain slots. */
export const agentSecretIds: readonly string[] = ["deepseek", "openai", "openai-compatible"];
