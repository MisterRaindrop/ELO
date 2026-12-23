import { describe, expect, it } from "vitest";
import { buildUsageFormatValues, renderUsageFormatTemplate } from "./usage-format-template";
import type { ProviderQuotaSnapshot } from "../../../shared/rate-limits";

describe("usage-format-template", () => {
  const snapshot: ProviderQuotaSnapshot = {
    provider: "claude",
    plan: "Pro",
    status: "ok",
    updatedAt: "2026-11-26T10:00:00Z",
    windows: [
      { id: "5h", label: "5h", detailLabel: "5 小时窗口", usedPercent: 25, resetsAt: "2026-11-26T13:15:00Z" },
      { id: "weekly", label: "周", detailLabel: "每周窗口", usedPercent: 40 },
    ],
  };

  it("renders used and remaining percentages and drops empty optional groups", () => {
    const now = Date.parse("2026-11-26T10:00:00Z");
    const usedValues = buildUsageFormatValues("Claude", snapshot, "used", now);
    expect(renderUsageFormatTemplate("{provider}[ | 5h: {5h} ({5h.reset})][ | 7d: {7d}][ | 30d: {30d}]", usedValues))
      .toBe("Claude | 5h: 25% (3h 15m) | 7d: 40%");

    const remainingValues = buildUsageFormatValues("Claude", snapshot, "remaining", now);
    expect(renderUsageFormatTemplate("{provider}[ ({plan})][ {5h}][ / {7d}][ / {30d}]", remainingValues))
      .toBe("Claude (Pro) 75% / 60%");
  });
});
