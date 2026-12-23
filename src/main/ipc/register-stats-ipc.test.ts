import { describe, expect, it, vi } from "vitest";
import { statsChannels } from "../../shared/settings/stats-channels";
import { registerStatsIpc } from "./register-stats-ipc";

describe("stats date-range IPC", () => {
  it("passes validated ranges to cached reports, refresh and provider changes", async () => {
    const handlers = new Map<string, (event: never, value: unknown) => unknown>();
    const service = { report: vi.fn(), scan: vi.fn(), setProvider: vi.fn() };
    registerStatsIpc((channel, handler) => handlers.set(channel, handler), { usageStats: service });
    await handlers.get(statsChannels.statsGet)!(null as never, { range: "1d" });
    expect(service.report).toHaveBeenCalledWith({ range: "1d" });
    await handlers.get(statsChannels.statsGet)!(null as never, { range: "7d", ignored: "value" });
    expect(service.report).toHaveBeenCalledWith({ range: "7d" });
    await handlers.get(statsChannels.statsScan)!(null as never, { range: "30d", force: true });
    expect(service.scan).toHaveBeenCalledWith({ range: "30d", force: true });
    await handlers.get(statsChannels.statsProviderSet)!(null as never, { provider: "google", enabled: false, range: "90d" });
    expect(service.setProvider).toHaveBeenCalledWith({ provider: "google", enabled: false, range: "90d" });
    for (const channel of Object.values(statsChannels)) {
      await expect(handlers.get(channel)!(null as never, { range: "forever", provider: "codex", enabled: true })).rejects.toThrow("无效的统计范围");
    }
  });
});
