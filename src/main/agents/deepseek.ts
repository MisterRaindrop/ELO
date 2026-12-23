import type { AcpAgentSpec } from "./acp-backend";

/** Reads and writes one Agent's API key; the key never leaves the main process except into the Agent's environment. */
export interface AgentSecret {
  get(): Promise<string | null>;
}

/**
 * OpenCode's permissions for a Core-owned session, matched to Codex's workspace-write: edits inside
 * the project run, while shell commands, the network and other directories ask Moshi first.
 */
const OPENCODE_CONFIG = {
  $schema: "https://opencode.ai/config.json",
  share: "disabled",
  autoupdate: false,
  permission: { edit: "allow", bash: "ask", webfetch: "ask", external_directory: "ask" },
};

export const DEEPSEEK_MODEL = "deepseek/deepseek-v4-pro";

/** DeepSeek through OpenCode's ACP server. */
export function deepseekSpec(secret: AgentSecret): AcpAgentSpec {
  return {
    id: "deepseek",
    label: "DeepSeek（OpenCode）",
    command: "opencode",
    args: ["acp"],
    model: DEEPSEEK_MODEL,
    missing: async () => await secret.get() ? undefined : "还没有设置 DeepSeek API 密钥，请在推进设置里保存。",
    environment: async () => ({ DEEPSEEK_API_KEY: await secret.get() ?? "", OPENCODE_CONFIG_CONTENT: JSON.stringify(OPENCODE_CONFIG) }),
  };
}
