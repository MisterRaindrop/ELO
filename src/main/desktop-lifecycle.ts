import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";

export function desktopUserHome(env: NodeJS.ProcessEnv, platform = process.platform, fallback = homedir()): string {
  return (platform === "win32" ? env.USERPROFILE?.trim() : undefined) || env.HOME?.trim() || fallback;
}

/** Ordered locations for applications which use the OS desktop config conventions. */
export function desktopConfigDirectories(env: NodeJS.ProcessEnv, platform = process.platform): string[] {
  const home = desktopUserHome(env, platform);
  if (platform === "win32") {
    return [...new Set([
      env.APPDATA?.trim() || win32.join(home, "AppData", "Roaming"),
      env.LOCALAPPDATA?.trim() || win32.join(home, "AppData", "Local"),
    ])];
  }
  if (platform === "darwin") return [posix.join(home, "Library", "Application Support")];
  const xdg = env.XDG_CONFIG_HOME?.trim();
  return [xdg && posix.isAbsolute(xdg) ? xdg : posix.join(home, ".config")];
}

interface LoginItemApp {
  isPackaged: boolean;
  setLoginItemSettings(settings: { openAtLogin: boolean }): void;
  getLoginItemSettings(): { wasOpenedAtLogin?: boolean };
}

export function shouldOpenWindowAtStartup(app: LoginItemApp, platform = process.platform): boolean {
  if (platform !== "darwin") return true;
  try { return !app.getLoginItemSettings().wasOpenedAtLogin; } catch { return true; }
}

export function applyLaunchAtLogin(
  app: LoginItemApp,
  enabled: boolean,
  { platform = process.platform, env = process.env, executable = process.execPath }: {
    platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; executable?: string;
  } = {},
): void {
  if (!app.isPackaged) return;
  if (platform === "darwin" || platform === "win32") {
    app.setLoginItemSettings({ openAtLogin: enabled });
    return;
  }
  if (platform !== "linux") return;

  const directory = posix.join(desktopConfigDirectories(env, platform)[0], "autostart");
  const entry = posix.join(directory, "moshi-hub.desktop");
  if (!enabled) {
    rmSync(entry, { force: true });
    return;
  }

  // AppImage's mounted executable lives at a new path on each launch.
  const appImage = env.APPIMAGE;
  const launchPath = appImage && posix.isAbsolute(appImage) ? appImage : executable;
  const exec = launchPath.replace(/[%"`$\\\r\n\t]/gu, (char) => {
    if (char === "%") return "%%";
    if (char === "\\") return "\\\\\\\\";
    if (char === "\r") return "\\r";
    if (char === "\n") return "\\n";
    if (char === "\t") return "\\t";
    return `\\\\${char}`;
  });
  const content = `[Desktop Entry]\nType=Application\nName=ELO\nExec="${exec}"\n`;
  try {
    if (readFileSync(entry, "utf8") === content) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  mkdirSync(directory, { recursive: true });
  const temporary = `${entry}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, content, { flag: "wx" });
    renameSync(temporary, entry);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/**
 * macOS applications conventionally remain active after their last window is
 * closed. Moshi Hub v0.7 relies on that process lifetime for its local Core:
 * polling, task supervision, and future phone connections must not be tied to
 * the renderer window.
 */
export function shouldQuitAfterLastWindowClosed(platform: NodeJS.Platform): boolean {
  return platform !== "darwin";
}

interface RendererEvents {
  on(
    event: "did-start-navigation",
    listener: (details: { isMainFrame: boolean; isSameDocument: boolean }) => void,
  ): unknown;
  on(event: "render-process-gone", listener: () => void): unknown;
}

/**
 * Terminal PTYs live in the main process while their xterm views live in the
 * renderer. A reload (View → Reload) or renderer crash discards every view
 * without running React cleanup, so the main process must release the PTYs
 * itself or the ssh/mosh processes stay orphaned until the app quits.
 * In-page History API routing keeps the same document and is ignored.
 */
export function releaseOnRendererReset(contents: RendererEvents, release: () => void): void {
  contents.on("did-start-navigation", (details) => {
    if (details.isMainFrame && !details.isSameDocument) release();
  });
  contents.on("render-process-gone", () => release());
}
