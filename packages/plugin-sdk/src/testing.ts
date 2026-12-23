import { createPluginHost, type PluginHostInfo } from "./host.js";
import type { PluginCapabilityKind } from "./manifest.js";

interface MockHostOptions<Settings extends Record<string, unknown>> {
  settings?: Settings;
  dataDir?: string;
  hosts?: PluginHostInfo[];
  capabilities?: readonly PluginCapabilityKind[];
  handlers?: Record<string, (params: unknown, signal?: AbortSignal) => unknown>;
}

const capabilities: Partial<Record<string, PluginCapabilityKind>> = {
  "hosts.list": "hosts:read",
  "remote.list": "remote:read",
  "remote.readFile": "remote:read",
  "remote.readWrittenFile": "remote:read",
  "agents.listSessions": "agent:read",
  "storage.dataDir": "storage:own",
  "storage.get": "storage:own",
  "storage.set": "storage:own",
  "secrets.get": "secrets:own",
  "secrets.set": "secrets:own",
  "secrets.delete": "secrets:own",
  "settings.get": "settings:own",
  "model.complete": "model:complete",
  "model.status": "model:complete",
  "mcp.status": "mcp:provide",
  "notifications.show": "notifications:show",
};

/** In-memory worker host. Supply capabilities to exercise denials and handlers for external calls. */
export function createMockPluginHost<Settings extends Record<string, unknown> = Record<string, unknown>>(
  options: MockHostOptions<Settings> = {},
) {
  const calls: Array<{ method: string; params: unknown }> = [];
  const posts: Array<{ event: string; payload: unknown }> = [];
  const logs: Array<{ level: "info" | "warn" | "error"; message: string }> = [];
  const storage = new Map<string, unknown>();
  const secrets = new Map<string, unknown>();

  const host = createPluginHost<Settings>({
    async call(method, params, signal) {
      signal?.throwIfAborted();
      calls.push({ method, params: structuredClone(params) });
      const capability = capabilities[method];
      if (capability && options.capabilities && !options.capabilities.includes(capability)) {
        throw Object.assign(new Error(`Missing capability ${capability}`), { code: "capability_denied" });
      }
      if (options.handlers && Object.hasOwn(options.handlers, method)) {
        return options.handlers[method](params, signal);
      }
      const { key, value } = (params ?? {}) as { key: string; value: unknown };
      switch (method) {
        case "hosts.list": return structuredClone(options.hosts ?? []);
        case "agents.listSessions": return [];
        case "settings.get": return structuredClone(options.settings ?? {});
        case "storage.dataDir": return options.dataDir ?? "/mock-plugin-data";
        case "storage.get": return structuredClone(storage.get(key));
        case "storage.set": storage.set(key, structuredClone(value)); return undefined;
        case "secrets.get": return secrets.get(key);
        case "secrets.set": secrets.set(key, value); return undefined;
        case "secrets.delete": secrets.delete(key); return undefined;
        case "badge.set":
        case "notifications.show": return undefined;
        default: throw Object.assign(new Error(`No mock handler for ${method}`), { code: "unavailable" });
      }
    },
    post: (event, payload) => { posts.push({ event, payload: structuredClone(payload) }); },
    log: (level, message) => { logs.push({ level, message }); },
  });
  return { host, calls, posts, logs };
}
