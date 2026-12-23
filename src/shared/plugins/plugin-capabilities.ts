/**
 * What a plugin may ask of the Hub (DESIGN §8.1). Closed set: a manifest naming anything else is
 * refused. Bundled plugins get every capability they declare without a consent step; the gate
 * (plugin-capability-gate.ts) still refuses any host call whose capability was not declared.
 */
export const PLUGIN_CAPABILITY_KINDS = [
  "hosts:read",
  /** Read files on a host (this Mac or over ssh) under the globs the manifest declares. */
  "remote:read",
  "agent:read",
  "storage:own",
  "secrets:own",
  "settings:own",
  "model:complete",
  "notifications:show",
  "mcp:provide",
] as const;
export type PluginCapabilityKind = (typeof PLUGIN_CAPABILITY_KINDS)[number];

/** How the settings page describes a capability. */
export const PLUGIN_CAPABILITY_LABELS: Record<PluginCapabilityKind, string> = {
  "hosts:read": "读取主机列表（不含地址和凭据）",
  "remote:read": "读取主机上声明过的路径",
  "agent:read": "读取 Agent 会话信息",
  "storage:own": "自己的数据目录",
  "secrets:own": "自己的钥匙串密钥",
  "settings:own": "自己的设置项",
  "model:complete": "调用「插件用的模型」（设置 → AI 提供商账户）",
  "notifications:show": "显示系统通知",
  "mcp:provide": "向 Agent 提供 MCP 工具",
};
