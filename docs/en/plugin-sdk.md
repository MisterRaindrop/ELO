# ELO Plugin SDK and custom agents

[Simplified Chinese](../zh-CN/plugin-sdk.md)

## Build a plugin

Version 0.1.0 of `@elo/plugin-sdk` targets ELO's version 1 plugin API. The [SDK quickstart](../../packages/plugin-sdk/README.md) includes a complete MCP tool, a worker entry, build commands, and a local test. The package includes ESM and TypeScript declarations. ELO's desktop [`PluginService`](../../src/main/plugins/plugin-service.ts) discovers both bundled first-party plugins and installed third-party plugins under `<userData>/third-party-plugins/` (each in an isolated directory matching its non-reserved `<publisher>.<id>` key, with an installer-owned `.install-consent.json` record approving its declared capabilities).

| Entry point | Use |
| --- | --- |
| `@elo/plugin-sdk/manifest` | Validate parsed JSON with `validatePluginManifest`. It returns a normalized manifest or a validation error. |
| `@elo/plugin-sdk/worker` | Define a plugin and its MCP tools with `definePlugin` and `defineMcpTool`. Start its fork IPC runtime with `runPluginWorker(plugin.activate)`. |
| `@elo/plugin-sdk/panel` | Use `createPanelBridge()` to wrap the injected `window.moshi` bridge in browser code. |
| `@elo/plugin-sdk/testing` | Use `createMockPluginHost` to activate and test worker handlers in memory. |

Put `moshi-plugin.json` (or `elo-plugin.json` for third-party plugins) next to the built worker and optional panel assets. Keep `engines.moshi`, `pluginApi: 1`, and `execution: "trusted-worker"` in the manifest. Declare commands, schedules, panels, settings, MCP tools, and skills under `contributes`. A contributed MCP tool needs `mcp:provide`, declares its argument schema and `readOnly` hint, and returns `{ text, isError? }`. To offer a tool remotely, declare `remote: "read"` or `remote: "write"`. Remote write access also requires authorization on the MCP server.

A panel calls `bridge.plugin.request(name, input, { timeoutMs })` to reach the worker's `handlePanelRequest` and subscribes with `bridge.plugin.on(event, listener)`. The unsubscribe function removes the listener. Workers send events with `host.panels.post(event, payload)`. The shell bridge provides language settings and requires a user gesture for `openExternal` and `openSettings`. Panel requests have a 64 KiB input limit and a 1 MiB result limit.

## Worker isolation and capabilities

ELO forks each worker with only `PATH`, `HOME`, `TMPDIR`, `LANG`, and `NODE_ENV` from the parent environment. The host sets `ELO_PLUGIN_ID`, `ELO_PLUGIN_DATA_DIR`, and the Electron and Git launch flags. Ambient API keys, cloud tokens, SSH agent variables, and Node loader flags are dropped. Use `host.secrets` with `secrets:own` for plugin-scoped secrets.

ELO binds host RPC to the worker's plugin identity and checks the caller surface, manifest capabilities, and argument and result schemas. Declare only the capabilities you use. For example, `hosts:read` gets host metadata, and `remote:read` restricts host file reads to declared path globs or text files verified against an agent transcript. Panel code reaches worker logic through its own panel bridge. Bundled trusted workers run with the desktop user's OS permissions; third-party plugin workers additionally run inside a mandatory OS sandbox with their installed package directory mounted read-only and all declared capabilities verified against `.install-consent.json`. These controls cover the environment passed to the fork, ELO's host RPC, and OS isolation for third-party workers.

Workers have 10 seconds to become ready. MCP calls have a 30-second deadline. Panel requests default to 30 seconds and allow up to 120 seconds. Commands have 30 minutes for long collection jobs. A request timeout sends cancellation, then terminates the worker after a short grace period. Worker-to-host calls are capped at 64 concurrent operations per worker and receive a five-minute deadline. The default crash backoff is 500 ms, 2 s, and 5 s. Calls during backoff return `unavailable`. After the retry budget is exhausted, restart the worker in Settings → Plugins or disable and re-enable the plugin.

## Register a custom agent

`CustomAgentRegistry` reads `custom-agents.json` from the ELO application data directory. It supports `list`, `get`, `validate`, `upsert`, and `remove`. Each mutation writes a private temporary file and atomically renames it. Reads pick up valid declarative file changes. Use one registry instance at runtime to serialize mutations. Invalid file contents cause an error and are preserved for correction.

```json
{
  "version": 1,
  "agents": [
    {
      "id": "my-cli",
      "displayName": "My CLI",
      "protocol": "cli",
      "command": "my-agent",
      "args": ["--interactive"],
      "envKeys": ["MY_AGENT_TOKEN"],
      "workingDirectory": { "kind": "workspace" }
    },
    {
      "id": "my-acp",
      "displayName": "My ACP",
      "protocol": "acp",
      "command": "/opt/agents/my-acp",
      "args": ["--stdio"],
      "workingDirectory": { "kind": "absolute", "path": "/projects/demo" }
    },
    {
      "id": "local-model",
      "displayName": "Local model",
      "protocol": "openai-compatible",
      "baseUrl": "http://127.0.0.1:8080/v1",
      "model": "my-model",
      "apiKeyEnv": "LOCAL_MODEL_API_KEY"
    }
  ]
}
```

IDs match `^[a-z0-9][a-z0-9-]{1,47}$`. Built-in IDs such as `claude`, `codex`, `gemini`, `cursor`, `opencode`, and `antigravity` are reserved. Set a display name for each agent. CLI and ACP agents use an executable name or an absolute path and a separate argument list. The optional working-directory rule is `workspace`, `home`, or `absolute` with an absolute path. The launcher supplies its default directory when the rule is omitted. OpenAI-compatible agents use an HTTP(S) base URL without credentials, a query, or a fragment, and a model name. `envKeys` and `apiKeyEnv` store variable names and leave values to launch-time credential resolution.

Wave 2 can instantiate the registry with `dataDirectory` in [main startup](../../src/main/index.ts), expose CRUD through trusted desktop IPC, and resolve custom entries when routing CLI sessions, ACP sessions, or OpenAI-compatible chats. Launchers should resolve the selected working directory and named environment variables when opening a session. Third-party plugin discovery, capability consent verification, and mandatory OS sandboxing are wired in [`PluginService`](../../src/main/plugins/plugin-service.ts).
