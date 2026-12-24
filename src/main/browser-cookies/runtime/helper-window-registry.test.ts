import { EventEmitter } from "node:events";
import type { BrowserWindow, Session } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHelperWindowRegistry } from "./helper-window-registry";

const created = vi.hoisted(() => vi.fn());

vi.mock("electron", () => ({
  BrowserWindow: class extends EventEmitter {
    private destroyed = false;

    constructor(options: unknown) {
      super();
      created(this, options);
    }

    isDestroyed = () => this.destroyed;
    destroy = vi.fn(() => {
      this.emit("closing");
      this.destroyed = true;
      this.emit("closed");
    });
  },
}));

const target = {} as Session;

describe("helper window registry", () => {
  beforeEach(() => {
    created.mockReset();
  });

  it("flags synchronous Electron creation and subsequently identifies only its own windows", () => {
    const registry = createHelperWindowRegistry();
    created.mockImplementation((win: BrowserWindow) => {
      expect(registry.isCreatingHelperWindow()).toBe(true);
      expect(registry.isHelperWindow(win)).toBe(false);
    });
    const win = registry.createHiddenHelperWindow(target);
    expect(created).toHaveBeenCalledWith(win, {
      show: false,
      width: 1,
      height: 1,
      focusable: false,
      skipTaskbar: true,
      webPreferences: {
        session: target,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    expect(registry.isCreatingHelperWindow()).toBe(false);
    expect(registry.isHelperWindow(win)).toBe(true);
    expect(registry.isHelperWindow(null)).toBe(false);
    expect(registry.isHelperWindow(undefined)).toBe(false);
    createHelperWindowRegistry().retireHelperWindow(win);
    expect(win.destroy).not.toHaveBeenCalled();
    registry.retireHelperWindow(win);
    registry.retireHelperWindow(win);
    expect(win.destroy).toHaveBeenCalledTimes(1);
    expect(registry.isHelperWindow(win)).toBe(false);
  });

  it("restores the outer construction flag after a nested constructor throws", () => {
    const registry = createHelperWindowRegistry();
    created.mockImplementationOnce(() => {
      created.mockImplementationOnce(() => {
        throw new Error("nested");
      });
      expect(() => registry.createHiddenHelperWindow(target)).toThrow("nested");
      expect(registry.isCreatingHelperWindow()).toBe(true);
      throw new Error("outer");
    });
    expect(() => registry.createHiddenHelperWindow(target)).toThrow("outer");
    expect(registry.isCreatingHelperWindow()).toBe(false);
  });

  it("handles reentrant destruction and externally closed windows", () => {
    const registry = createHelperWindowRegistry();
    const first = registry.createHiddenHelperWindow(target);
    const second = registry.createHiddenHelperWindow(target);
    (first as unknown as EventEmitter).on("closing", () => {
      expect(registry.isHelperWindow(first)).toBe(true);
      registry.retireHelperWindow(first);
    });
    registry.retireHelperWindow(first);
    expect(first.destroy).toHaveBeenCalledTimes(1);
    expect(registry.isHelperWindow(second)).toBe(true);
    second.destroy();
    expect(registry.isHelperWindow(second)).toBe(false);
    registry.retireHelperWindow(second);
    expect(second.destroy).toHaveBeenCalledTimes(1);
  });
});
