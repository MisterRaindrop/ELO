import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HiddenSessionStore } from "./HiddenSessionStore";

describe("HiddenSessionStore", () => {
  let dataDirectory: string;

  beforeEach(async () => {
    dataDirectory = await fs.mkdtemp(path.join(tmpdir(), "moshi-hidden-sessions-"));
  });

  afterEach(async () => {
    await fs.rm(dataDirectory, { recursive: true, force: true });
  });

  it("persists hidden remote sessions without touching the remote provider", async () => {
    const store = new HiddenSessionStore({ dataDirectory });
    await store.hide("host-1:ccmux-session-1");

    await expect(new HiddenSessionStore({ dataDirectory }).list()).resolves.toEqual([
      "host-1:ccmux-session-1",
    ]);
  });

  it("allows a newly created session id to become visible again", async () => {
    const store = new HiddenSessionStore({ dataDirectory });
    await store.hide("host-1:ccmux-session-1");
    await store.show("host-1:ccmux-session-1");

    await expect(store.list()).resolves.toEqual([]);
  });

  it("clears only hidden sessions belonging to a deleted host", async () => {
    const store = new HiddenSessionStore({ dataDirectory });
    await store.hide("ccmux:host-1:session-1");
    await store.hide("ccmux:host-2:session-2");

    await store.removeHost("host-1");

    await expect(store.list()).resolves.toEqual(["ccmux:host-2:session-2"]);
  });
});
