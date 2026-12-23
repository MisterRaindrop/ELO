import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { applyLaunchAtLogin, shouldOpenWindowAtStartup, shouldQuitAfterLastWindowClosed } from "./desktop-lifecycle";

const loginApp = (isPackaged = true) => ({
  isPackaged,
  setLoginItemSettings: vi.fn(),
  getLoginItemSettings: vi.fn(() => ({ wasOpenedAtLogin: true })),
});

describe("desktop lifecycle", () => {
  it("keeps the local Core alive when the last macOS window closes", () => {
    expect(shouldQuitAfterLastWindowClosed("darwin")).toBe(false);
  });

  it.each<NodeJS.Platform>(["linux", "win32"])(
    "retains the existing quit behavior on %s",
    (platform) => {
      expect(shouldQuitAfterLastWindowClosed(platform)).toBe(true);
    },
  );

  it.each(["darwin", "win32"] as const)("applies the packaged Electron login setting on %s", (platform) => {
    const app = loginApp();
    applyLaunchAtLogin(app, true, { platform });
    applyLaunchAtLogin(app, false, { platform });
    expect(app.setLoginItemSettings.mock.calls).toEqual([[{ openAtLogin: true }], [{ openAtLogin: false }]]);
    expect(shouldOpenWindowAtStartup(app, platform)).toBe(platform !== "darwin");
    expect(app.getLoginItemSettings).toHaveBeenCalledTimes(platform === "darwin" ? 1 : 0);
  });

  it.skipIf(process.platform === "win32")("creates, reuses and removes a Linux XDG login entry without Electron login APIs", async () => {
    const directory = await mkdtemp(join(tmpdir(), "moshi-autostart-"));
    try {
      const app = loginApp();
      const env = { HOME: directory, XDG_CONFIG_HOME: join(directory, "config"), APPIMAGE: '/home/me/Moshi 100% $.AppImage' };
      const options = { platform: "linux" as const, env, executable: "/tmp/.mount_moshi/moshi-hub" };
      const autostart = join(env.XDG_CONFIG_HOME, "autostart");
      const entry = join(autostart, "moshi-hub.desktop");
      applyLaunchAtLogin(loginApp(false), true, options);
      await expect(readFile(entry)).rejects.toMatchObject({ code: "ENOENT" });
      applyLaunchAtLogin(app, true, options);
      applyLaunchAtLogin(app, true, options);
      expect(await readFile(entry, "utf8")).toBe('[Desktop Entry]\nType=Application\nName=ELO\nExec="/home/me/Moshi 100%% \\\\$.AppImage"\n');
      expect(await readdir(autostart)).toEqual(["moshi-hub.desktop"]);
      applyLaunchAtLogin(app, false, options);
      applyLaunchAtLogin(app, false, options);
      expect(await readdir(autostart)).toEqual([]);
      expect(shouldOpenWindowAtStartup(app, "linux")).toBe(true);
      expect(app.setLoginItemSettings).not.toHaveBeenCalled();
      expect(app.getLoginItemSettings).not.toHaveBeenCalled();
      applyLaunchAtLogin(app, true, { ...options, env: { HOME: directory, XDG_CONFIG_HOME: "relative" }, executable: "/opt/Moshi Hub/moshi-hub" });
      expect(await readFile(join(directory, ".config", "autostart", "moshi-hub.desktop"), "utf8")).toContain('Exec="/opt/Moshi Hub/moshi-hub"');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("renderer reset", () => {
  it("releases terminals when the page reloads or its process dies, not on in-page routing", async () => {
    const { EventEmitter } = await import("node:events");
    const { releaseOnRendererReset } = await import("./desktop-lifecycle");
    const contents = new EventEmitter();
    let released = 0;
    releaseOnRendererReset(contents, () => {
      released += 1;
    });

    // History API routing inside the Hub must keep live terminals.
    contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
    contents.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false });
    expect(released).toBe(0);

    contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
    expect(released).toBe(1);
    contents.emit("render-process-gone", {}, { reason: "crashed" });
    expect(released).toBe(2);
  });
});
