# ELO Plugin SDK

`@elo/plugin-sdk` provides the version 1 manifest, worker, MCP tool, and panel APIs for ELO. Use Node.js 22 or later. ELO currently loads first-party plugins bundled with the desktop app. You can build and test third-party plugins locally with this SDK.

Install with `npm install @elo/plugin-sdk` once it is available from your registry. To use this checkout, run `npm pack` in the SDK directory and install the resulting `elo-plugin-sdk-0.1.0.tgz` in your plugin project.

## Write a plugin

Create `plugin.mjs` in your project.

```js
import { defineMcpTool, definePlugin } from "@elo/plugin-sdk";

const greet = defineMcpTool({
  name: "hello_greet",
  description: "Greet someone by name",
  readOnly: true,
  inputSchema: {
    type: "object",
    properties: { name: { type: "string", maxLength: 80 } },
    required: ["name"],
  },
}, ({ name }) => ({ text: `Hello, ${name}!` }));

export const plugin = definePlugin({
  manifest: {
    manifestVersion: 1,
    publisher: "example",
    id: "hello",
    name: "Hello",
    version: "0.1.0",
    engines: { moshi: ">=0.18.0" },
    execution: "trusted-worker",
    pluginApi: 1,
    main: "dist/worker.mjs",
    capabilities: [{ kind: "mcp:provide" }],
    contributes: { mcpTools: [greet.contribution] },
  },
  activate() {
    return {
      callMcpTool(tool, args, caller, signal) {
        if (tool === greet.contribution.name) return greet.call(args, caller, signal);
        return { text: "Unknown tool", isError: true };
      },
    };
  },
});
```

Create `worker.mjs` to start the fork IPC runtime.

```js
import { runPluginWorker } from "@elo/plugin-sdk/worker";
import { plugin } from "./plugin.mjs";

runPluginWorker(plugin.activate);
```

Generate the manifest and bundle the worker with its dependencies.

```sh
node --input-type=module -e 'import {plugin} from "./plugin.mjs"; console.log(JSON.stringify(plugin.manifest, null, 2))' > moshi-plugin.json
npm install --save-dev esbuild
npx esbuild worker.mjs --bundle --platform=node --format=esm --outfile=dist/worker.mjs
```

Use `createMockPluginHost` from `@elo/plugin-sdk/testing` to activate the plugin in a test. The mock records host calls, panel events, and logs, and keeps storage and secrets in memory. Set `capabilities` to exercise permission errors.

```js
import { createMockPluginHost } from "@elo/plugin-sdk/testing";
import { plugin } from "./plugin.mjs";

const { host } = createMockPluginHost({ capabilities: ["mcp:provide"] });
const worker = await plugin.activate(host, () => {});
const result = await worker.callMcpTool(
  "hello_greet", { name: "Pat" }, { label: "Test", scope: "local-full" },
  new AbortController().signal,
);
console.log(result.text);
```

Use the browser entry `@elo/plugin-sdk/panel` in panel code. `createPanelBridge()` wraps the `window.moshi` API that ELO injects into panel pages.
