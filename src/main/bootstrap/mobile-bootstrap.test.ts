import { expect, it, vi } from "vitest";
import { createMobileCommandRegistry } from "./mobile-bootstrap";

const usage = vi.hoisted(() => ({
  loaded: vi.fn(),
  created: vi.fn(),
  snapshot: vi.fn(),
  switchAccount: vi.fn(),
}));

vi.mock("../mobile/mobile-usage", () => {
  usage.loaded();
  return {
    MobileUsage: class {
      constructor() { usage.created(); }
      snapshot = usage.snapshot;
      switchAccount = usage.switchAccount;
    },
  };
});

it("loads phone usage on its first command and shares the account switch queue across requests", async () => {
  const registry = createMobileCommandRegistry({} as Parameters<typeof createMobileCommandRegistry>[0]);
  expect(usage.loaded).not.toHaveBeenCalled();

  const target = { provider: "codex", accountId: "work" };
  usage.snapshot.mockResolvedValue("snapshot");
  usage.switchAccount.mockResolvedValue("switched");
  await expect(Promise.all([
    registry.get("mobile:usage")!({ refresh: true }),
    registry.get("mobile:account-switch")!(target),
  ])).resolves.toEqual(["snapshot", "switched"]);
  expect(usage.created).toHaveBeenCalledOnce();
  expect(usage.snapshot).toHaveBeenCalledWith({ refresh: true });
  expect(usage.switchAccount).toHaveBeenCalledWith(target);
});
