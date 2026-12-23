import { readFileSync } from "node:fs";
import { rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

type Scheme = "light" | "dark";

export function opaqueBackground(scheme: Scheme): string {
  return scheme === "dark" ? "#141416" : "#f5f5f7";
}

// Read only the small bootstrap preference, before constructing the native window.
export function initialWindowMaterial(userData: string, systemDark: boolean, platform: NodeJS.Platform) {
  try {
    const saved = JSON.parse(readFileSync(join(userData, "performance-window.json"), "utf8"));
    if (saved?.opaqueWindow === true) {
      const dark = saved.preference === "system" ? systemDark : saved.colorScheme === "dark";
      return { backgroundColor: opaqueBackground(dark ? "dark" : "light") };
    }
  } catch { /* First launch or a damaged preference. */ }
  return platform === "darwin"
    ? { backgroundColor: "#00000000", vibrancy: "sidebar" as const, visualEffectState: "followWindow" as const }
    : {};
}

let writing = Promise.resolve();

export function saveWindowMaterial(userData: string, opaqueWindow: boolean, colorScheme: Scheme, preference: Scheme | "system") {
  const path = join(userData, "performance-window.json");
  const temporary = path + "." + process.pid + ".tmp";
  writing = writing.then(async () => {
    await writeFile(temporary, JSON.stringify({ opaqueWindow, colorScheme, preference }), { mode: 0o600 });
    await rename(temporary, path);
  }).catch(async (error) => {
    await rm(temporary, { force: true }).catch(() => undefined);
    console.warn("Could not save window appearance", error);
  });
  return writing;
}
