import { describe, expect, it } from "vitest";
import { CoreDatabase } from "../core/database";
import { AgentNotificationPreferencesStore } from "./notification-preferences";

describe("Agent notification preferences before a window opens", () => {
  it("defaults to on in an existing database and remembers the switch across store instances", () => {
    const database = new CoreDatabase(":memory:");
    try {
      const store = new AgentNotificationPreferencesStore(database);
      expect(store.get()).toEqual({ enabled: true, language: "zh-CN" });
      store.save({ enabled: false, language: "en", exposedSessions: [{ hostId: "h1", sessionId: "s1" }] });
      const restored = new AgentNotificationPreferencesStore(database);
      expect(restored.get()).toEqual({ enabled: false, language: "en" });
      restored.save({ enabled: true, language: "zh-CN", exposedSessions: [] });
      expect(store.get()).toEqual({ enabled: true, language: "zh-CN" });
      // Visibility is transient: it cannot suppress notifications after a restart.
      expect(JSON.stringify(restored.get())).not.toContain("s1");
    } finally { database.close(); }
  });
});
