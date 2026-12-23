// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recentAvatarImages, rememberAvatarImage } from "./avatars";

const picture = (name: string): string => `data:image/png;base64,${name}`;

/** localStorage in memory, refusing any value longer than `quota` characters. */
let quota = Infinity;
const stored = new Map<string, string>();

describe("recent avatar pictures", () => {
  beforeEach(() => {
    quota = Infinity;
    stored.clear();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (value.length > quota) throw new DOMException("full", "QuotaExceededError");
        stored.set(key, value);
      },
      removeItem: (key: string) => stored.delete(key),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("keeps the three newest, without repeats", () => {
    for (const name of ["a", "b", "c", "d", "b"]) rememberAvatarImage(picture(name));
    expect(recentAvatarImages()).toEqual([picture("b"), picture("d"), picture("c")]);
  });

  it("lets older pictures go when storage is full, and clears the list when even one does not fit", () => {
    rememberAvatarImage(picture("a"));
    rememberAvatarImage(picture("b"));
    quota = JSON.stringify([picture("c")]).length;
    rememberAvatarImage(picture("c"));
    expect(recentAvatarImages()).toEqual([picture("c")]);

    quota = 0;
    rememberAvatarImage(picture("d"));
    expect(recentAvatarImages()).toEqual([]);
  });
});
