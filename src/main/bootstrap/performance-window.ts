import { readFileSync } from "node:fs";
import { rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { nativeTheme } from "electron";

type Scheme = "light" | "dark";

export function opaqueBackground(scheme: Scheme): string {
  return scheme === "dark" ? "#111114" : "#f5f5f7";
}

export function shouldUseOpaqueWindow(requested: boolean, platform: NodeJS.Platform): boolean {
  return requested || (platform === "darwin" && nativeTheme.prefersReducedTransparency === true);
}

// Read only the small bootstrap preference, before constructing the native window.
export function initialWindowMaterial(userData: string, systemDark: boolean, platform: NodeJS.Platform) {
  let opaque = false;
  let dark = systemDark;
  try {
    const saved = JSON.parse(readFileSync(join(userData, "performance-window.json"), "utf8"));
    opaque = saved?.opaqueWindow === true;
    if (saved?.preference !== "system" && (saved?.colorScheme === "dark" || saved?.colorScheme === "light")) {
      dark = saved.colorScheme === "dark";
    }
  } catch { /* First launch or a damaged preference. */ }
  if (shouldUseOpaqueWindow(opaque, platform)) return { backgroundColor: opaqueBackground(dark ? "dark" : "light") };
  return platform === "darwin"
    ? { backgroundColor: "#00000000", vibrancy: "sidebar" as const, visualEffectState: "followWindow" as const }
    : {};
}

let writing = Promise.resolve();
let latest: { path: string; contents: string } | undefined;

export function saveWindowMaterial(userData: string, opaqueWindow: boolean, colorScheme: Scheme, preference: Scheme | "system") {
  const path = join(userData, "performance-window.json");
  const contents = JSON.stringify({ opaqueWindow, colorScheme, preference });
  // Share an in-flight write too. A failed write must be retryable.
  if (latest?.path === path && latest.contents === contents) return writing;
  const request = { path, contents };
  latest = request;
  const temporary = path + "." + process.pid + ".tmp";
  writing = writing.then(async () => {
    await writeFile(temporary, contents, { mode: 0o600 });
    await rename(temporary, path);
  }).catch(async (error) => {
    if (latest === request) latest = undefined;
    await rm(temporary, { force: true }).catch(() => undefined);
    console.warn("Could not save window appearance", error);
  });
  return writing;
}
