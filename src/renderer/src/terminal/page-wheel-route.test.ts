import { describe, expect, it } from "vitest";
import { PageWheelRoute } from "./page-wheel-route";

function deferred(): { promise: Promise<boolean>; resolve(value: boolean): void; reject(error: Error): void } {
  let resolve!: (value: boolean) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<boolean>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe("page wheel route", () => {
  it("does not page until a probe says so", async () => {
    const route = new PageWheelRoute();
    const probe = deferred();
    route.observe("alternate");
    route.ask(() => probe.promise);
    expect(route.pages).toBe(false);
    probe.resolve(true);
    await settle();
    expect(route.pages).toBe(true);
  });

  it("keeps a yes while the next probe is out, and drops it when that probe fails or says no", async () => {
    const route = new PageWheelRoute();
    route.ask(async () => true);
    await settle();
    const failing = deferred();
    route.ask(() => failing.promise);
    expect(route.pages).toBe(true);
    failing.reject(new Error("ssh timed out"));
    await settle();
    expect(route.pages).toBe(false);
    route.ask(async () => true);
    await settle();
    route.ask(async () => false);
    await settle();
    expect(route.pages).toBe(false);
  });

  it("forgets a yes once expired, and ignores a probe asked before", async () => {
    const route = new PageWheelRoute();
    route.ask(async () => true);
    await settle();
    const before = deferred();
    route.ask(() => before.promise);
    route.expire();
    expect(route.pages).toBe(false);
    before.resolve(true);
    await settle();
    expect(route.pages).toBe(false);
  });

  it("asks once at a time about the same screen", async () => {
    const route = new PageWheelRoute();
    let asked = 0;
    const probe = deferred();
    const ask = (): Promise<boolean> => { asked += 1; return probe.promise; };
    route.ask(ask);
    route.ask(ask);
    expect(asked).toBe(1);
    route.expire();
    route.ask(ask);
    expect(asked).toBe(2);
  });

  it("drops the answer when the screen switches buffers", async () => {
    const route = new PageWheelRoute();
    expect(route.observe("alternate")).toBe(false);
    route.ask(async () => true);
    await settle();
    expect(route.observe("alternate")).toBe(false);
    expect(route.pages).toBe(true);
    // The program left its full screen: whatever runs now was not asked about.
    expect(route.observe("normal")).toBe(true);
    expect(route.pages).toBe(false);
  });
});
