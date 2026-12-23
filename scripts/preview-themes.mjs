// Isolated, loopback-only UI preview. No Electron app or user-data access.
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { createServer } from "vite";
import react from "@vitejs/plugin-react";
const root = fileURLToPath(new URL("..", import.meta.url));
const server = await createServer({
  configFile: false, root: resolve(root, "src/renderer"),
  cacheDir: resolve(root, ".vite-cache/theme-preview"), plugins: [react()],
  server: { host: "127.0.0.1", port: 5173, strictPort: true, fs: { allow: [root] } },
});
await server.listen(); server.printUrls();
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { void server.close().then(() => process.exit()); });
