import { describe, expect, it } from "vitest";
import { linesPerWheelReport, WheelReportPacer } from "./WheelReportPacer";

describe("WheelReportPacer", () => {
  it("sends one report per five lines of steady travel, the first one at once", () => {
    const pacer = new WheelReportPacer();
    let sent = 0;
    for (let step = 0; step < 100; step += 1) sent += pacer.reports(0.25, step * 10);
    expect(sent).toBe(25 / linesPerWheelReport);
  });

  it("counts travel that lands on a report boundary only after rounding, as 10px steps on 15px rows do", () => {
    const pacer = new WheelReportPacer();
    let sent = 0;
    for (let step = 0; step < 30; step += 1) sent += pacer.reports(-10 / 15, step * 16);
    expect(sent).toBe(-20 / linesPerWheelReport);
  });

  it("starts over when the direction turns or after a pause", () => {
    const pacer = new WheelReportPacer();
    expect(pacer.reports(0.5, 0)).toBe(1);
    expect(pacer.reports(-0.5, 10)).toBe(-1);
    expect(pacer.reports(-0.5, 20)).toBe(0);
    expect(pacer.reports(-0.5, 1_000)).toBe(-1);
  });

  it("sends several reports for one large step", () => {
    const pacer = new WheelReportPacer();
    expect(pacer.reports(12, 0)).toBe(2);
    expect(pacer.reports(3, 10)).toBe(1);
  });
});
