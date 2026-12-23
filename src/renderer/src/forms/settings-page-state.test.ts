// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as state from "./settings-page-state";

beforeEach(() => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: vi.fn((key: string) => values.get(key) ?? null), setItem: vi.fn((key: string, value: string) => values.set(key, value)) });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
it("restores legacy and descriptive last-page values without repurposing Agent access", () => {
  localStorage.setItem("moshi-hub.settings-page", "agents");
  expect(state.readSettingsPage()).toBe("agents");
  localStorage.setItem("moshi-hub.settings-page", "agentAccess");
  expect(state.readSettingsPage()).toBe("agents");
  localStorage.setItem("moshi-hub.settings-page", "bot:release%2Fchecks");
  expect(state.readSettingsPage()).toBe("bot:release%2Fchecks");
  localStorage.setItem("moshi-hub.settings-page", "bot:%broken");
  expect(state.readSettingsPage()).toBe("appearance");
});
it("remembers canonical pages, maps legacy bot pages to Bots subpages, and tolerates unavailable browser storage", () => {
  state.persistSettingsPage("bots");
  expect(state.readSettingsPage()).toBe("bots");
  state.persistSettingsPage("bots:connectors");
  expect(state.readSettingsPage()).toBe("bots:connectors");
  localStorage.setItem("moshi-hub.settings-page", "runtime");
  expect(state.readSettingsPage()).toBe("bots:runtime");
  localStorage.setItem("moshi-hub.settings-page", "connectors");
  expect(state.readSettingsPage()).toBe("bots:connectors");
  vi.mocked(localStorage.getItem).mockImplementation(() => { throw new Error("denied"); });
  vi.mocked(localStorage.setItem).mockImplementation(() => { throw new Error("denied"); });
  expect(state.readSettingsPage()).toBe("appearance");
  expect(() => state.persistSettingsPage("appearance")).not.toThrow();
});
