import { expect, it, vi } from "vitest";
import { readMacOptionAuto } from "./mac-option-auto";
it("enables Auto only for an explicitly selected standard ABC/US keyboard, preserving IME composition", async () => {
  const read = vi.fn(async (key: string): Promise<string> => key === "AppleSelectedInputSources" ? '({ InputSourceKind = "Keyboard Layout"; })' : "com.apple.keylayout.ABC\n");
  expect(await readMacOptionAuto(read, "darwin")).toBe(true);
  read.mockImplementation(async (key) => key === "AppleSelectedInputSources" ? '({ InputSourceKind = "Keyboard Input Method"; })' : "com.apple.keylayout.US");
  expect(await readMacOptionAuto(read, "darwin")).toBe(false);
  read.mockImplementation(async (key) => key === "AppleSelectedInputSources" ? '({ InputSourceKind = "Keyboard Layout"; })' : "com.apple.keylayout.USInternational-PC");
  expect(await readMacOptionAuto(read, "darwin")).toBe(false);
  expect(await readMacOptionAuto(vi.fn().mockRejectedValue(new Error("unavailable")), "darwin")).toBe(false);
});

it.each(["linux", "win32"])("leaves the Option key alone on %s", async (platform) => {
  const read = vi.fn();
  await expect(readMacOptionAuto(read, platform)).resolves.toBe(false);
  expect(read).not.toHaveBeenCalled();
});
