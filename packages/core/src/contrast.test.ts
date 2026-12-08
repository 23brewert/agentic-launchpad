import { describe, expect, it } from "vitest";
import { accentForeground, contrastRatio } from "./contrast.js";

describe("contrast", () => {
  it("computes WCAG ratios", () => {
    expect(contrastRatio("#000000", "#FFFFFF")).toBeCloseTo(21, 1);
    expect(contrastRatio("#FFFFFF", "#FFFFFF")).toBeCloseTo(1, 5);
  });

  it("uses white text on dark accents and near-black on light ones", () => {
    expect(accentForeground("#2952CC")).toBe("#FFFFFF");
    expect(accentForeground("#7C9CFF")).toBe("#111827");
  });
});
