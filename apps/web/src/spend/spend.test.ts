import { describe, expect, it } from "vitest";
import { formatMoney, meterWidths, monthLabel, parseThresholds, recentMonths } from "./spend.js";

describe("spend helpers", () => {
  it("formats money with cents for small amounts only", () => {
    expect(formatMoney(1234.5, "USD")).toBe("$1,234.50");
    expect(formatMoney(12345.67, "USD")).toBe("$12,346");
  });

  it("lists recent months across a year boundary", () => {
    expect(recentMonths(new Date("2027-01-15T00:00:00Z"), 3)).toEqual(["2027-01", "2026-12", "2026-11"]);
    expect(monthLabel("2026-12")).toBe("December 2026");
  });

  it("parses alert thresholds", () => {
    expect(parseThresholds("100, 80 80")).toEqual([80, 100]);
    expect(parseThresholds("90%")).toEqual([90]);
    expect(parseThresholds("")).toBeUndefined();
    expect(parseThresholds("0, 50")).toBeUndefined();
    expect(parseThresholds("eighty")).toBeUndefined();
  });

  it("clamps the meter to the bar", () => {
    expect(meterWidths(130, 250)).toEqual({ used: 100, forecast: 100 });
    expect(meterWidths(40, 75)).toEqual({ used: 40, forecast: 75 });
  });
});
