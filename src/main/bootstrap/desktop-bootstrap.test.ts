import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  allowRendererRecoveryReload,
  clampPersistedWindowBounds,
  installUpdateMenuItem,
  parsePersistedWindowState,
  refreshUpdateMenuItem,
  shouldPersistWindowState,
} from "./desktop-bootstrap";

const { Menu, MenuItem } = vi.hoisted(() => {
  class MenuItem {
    constructor(readonly options: { id?: string; label: string; role?: string; submenu?: Menu; click?: () => void }) {}
    get id() { return this.options.id; }
    get label() { return this.options.label; }
    get role() { return this.options.role; }
    get submenu() { return this.options.submenu; }
  }

  class Menu {
    static applicationMenu: Menu | null = null;
    static getApplicationMenu() { return this.applicationMenu; }
    static setApplicationMenu(menu: Menu | null) { this.applicationMenu = menu; }

    readonly items: MenuItem[] = [];
    append(item: MenuItem) { this.items.push(item); }
    insert(index: number, item: MenuItem) { this.items.splice(index, 0, item); }
  }

  return { Menu, MenuItem };
});

vi.mock("electron", () => ({
  app: {},
  BrowserWindow: class {},
  dialog: {},
  ipcMain: {},
  Menu,
  MenuItem,
  screen: {},
  shell: {},
}));

beforeEach(() => Menu.setApplicationMenu(null));

describe("desktop update menu", () => {
  it("inserts one update item and relabels it in place when the language changes", () => {
    const appMenu = new Menu();
    const submenu = new Menu();
    const about = new MenuItem({ label: "About" });
    const phone = new MenuItem({ label: "Phone connection" });
    const edit = new MenuItem({ label: "Edit" });
    submenu.append(about);
    submenu.append(phone);
    appMenu.append(new MenuItem({ label: "ELO", role: "appMenu", submenu }));
    appMenu.append(edit);
    Menu.setApplicationMenu(appMenu);
    const checkForUpdates = vi.fn();

    installUpdateMenuItem("en", checkForUpdates);
    installUpdateMenuItem("en", checkForUpdates);
    expect(submenu.items.map((item) => item.label)).toEqual(["About", "Check for Updates…", "Phone connection"]);

    refreshUpdateMenuItem("zh-CN", checkForUpdates);
    const [elo, other] = Menu.getApplicationMenu()!.items;
    expect(other).toBe(edit);
    expect(elo.label).toBe("ELO");
    expect(elo.role).toBe("appMenu");
    const [existingAbout, update, existingPhone] = elo.submenu!.items;
    expect(existingAbout).toBe(about);
    expect(existingPhone).toBe(phone);
    expect(update.label).toBe("检查更新…");
    expect(update.id).toBe("moshi-check-for-updates");
    update.options.click?.();
    expect(checkForUpdates).toHaveBeenCalledOnce();
  });

  it("does nothing when the menu has not been installed", () => {
    const checkForUpdates = vi.fn();
    installUpdateMenuItem("en", checkForUpdates);
    refreshUpdateMenuItem("zh-CN", checkForUpdates);
    expect(Menu.getApplicationMenu()).toBeNull();
    expect(checkForUpdates).not.toHaveBeenCalled();
  });
});

describe("desktop window recovery and bounds", () => {
  it("validates and clamps saved normal bounds to a display work area", () => {
    expect(parsePersistedWindowState({
      bounds: { x: 2200.4, y: -300, width: 1600, height: 900 }, isMaximized: true,
    })).toEqual({ bounds: { x: 2200, y: -300, width: 1600, height: 900 }, isMaximized: true });
    expect(clampPersistedWindowBounds(
      { x: 2200, y: -300, width: 1600, height: 900 },
      { x: 0, y: 0, width: 1280, height: 800 },
    )).toEqual({ x: 0, y: 0, width: 1280, height: 800 });
    expect(parsePersistedWindowState({ bounds: { x: 0, y: 0, width: -1, height: 600 } })).toBeUndefined();
  });

  it("does not persist geometry in test or isolated profiles", () => {
    expect(shouldPersistWindowState(true)).toBe(false);
    vi.stubEnv("MOSHI_TEST_MODE", "1");
    expect(shouldPersistWindowState(false)).toBe(false);
    vi.stubEnv("MOSHI_TEST_MODE", "");
    vi.stubEnv("MOSHI_TEST_PROFILE_DIR", "/tmp/isolated-gui");
    expect(shouldPersistWindowState(false)).toBe(false);
    vi.unstubAllEnvs();
  });

  it("limits renderer crash reloads to two attempts per minute and resets after the window", () => {
    const attempts: number[] = [];
    expect(allowRendererRecoveryReload(attempts, 10_000)).toBe(true);
    expect(allowRendererRecoveryReload(attempts, 10_001)).toBe(true);
    expect(allowRendererRecoveryReload(attempts, 10_002)).toBe(false);
    expect(allowRendererRecoveryReload(attempts, 70_001)).toBe(true);
    expect(attempts).toEqual([70_001]);
  });
});
