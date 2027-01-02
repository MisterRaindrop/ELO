import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  root: import.meta.dirname,
  base: "/",
  publicDir: resolve(import.meta.dirname, "public"),
  plugins: [react()],
  build: {
    outDir: resolve(import.meta.dirname, "../../out/web-remote"),
    emptyOutDir: true,
    target: "es2022",
    sourcemap: false,
    cssCodeSplit: false,
  },
  server: {
    port: 5178,
    proxy: {
      "/v1": {
        target: "http://127.0.0.1:7420",
        changeOrigin: false,
        ws: true,
      },
    },
  },
});
